/**
 * Conversation shaping + context-window fitting for the provider domain.
 *
 * Two concerns live here:
 *   1. Normalization — make an internal ChatMessage[] safe for either wire
 *      format (drop empties, merge stray same-role text turns, repair
 *      tool_use/tool_result pairing, prune stale images).
 *   2. Fitting — keep the most recent turns that fit the model's context budget
 *      while guaranteeing a valid request (never an empty history → HTTP 400),
 *      with a truncation safety net for a single oversized final turn.
 *
 * All token estimation defers to {@link estimateMessageTokens} (→ tokenService),
 * so fitting is content-aware and consistent with the rest of the app.
 */
import type { ChatMessage } from '@shared/types'
import { estimateMessageTokens } from './TokenService'

/** True when any message carries image content — either a plain message image
 *  OR an image riding inside a tool result (e.g. a desktop/browser screenshot,
 *  which is where vision content usually enters during autonomous work). The
 *  tool-result case is essential: without it the image strip-and-retry fallback
 *  never fires for screenshots on a non-vision model, and the loop hard-fails. */
export function hasImages(messages: ChatMessage[]): boolean {
  return messages.some(
    (m) =>
      (m.images && m.images.length > 0) ||
      (m.toolResults?.some((r) => r.images && r.images.length > 0) ?? false)
  )
}

/**
 * Normalize a conversation for either wire API:
 *  - drop truly empty messages (no text, images, tool calls, or tool results),
 *  - merge consecutive PLAIN same-role turns (which happen after a cancel/
 *    error/empty turn) — but never merge turns that carry tool_use/tool_result
 *    blocks, so the strict tool-call pairing the API requires is preserved,
 *  - keep image content only on the most recent image-bearing turn, so repeated
 *    screenshots don't balloon the context and 400 the request on size.
 */
export function normalizeConvo(msgs: ChatMessage[]): ChatMessage[] {
  // 1. Drop empty turns and COPY every survivor (with its own toolUses /
  //    toolResults arrays), so the repair below never mutates the caller's
  //    persisted messages.
  const cleaned: ChatMessage[] = []
  for (const m of msgs) {
    const hasContent = Boolean(m.content && m.content.trim())
    const hasImg = Boolean(m.images && m.images.length > 0)
    const hasUses = Boolean(m.toolUses && m.toolUses.length > 0)
    const hasResults = Boolean(m.toolResults && m.toolResults.length > 0)
    if (!hasContent && !hasImg && !hasUses && !hasResults) continue
    cleaned.push({
      ...m,
      ...(m.toolUses ? { toolUses: [...m.toolUses] } : {}),
      ...(m.toolResults ? { toolResults: [...m.toolResults] } : {})
    })
  }
  // 2. Repair tool pairing FIRST. Repair can strip a turn's tool blocks or drop
  //    it entirely — which leaves two same-role plain turns adjacent
  //    ([user, user] once an assistant turn holding only an orphaned tool_use
  //    disappears). Merging BEFORE the repair let those reach the wire, and
  //    strict providers 400 on consecutive same-role messages.
  const repaired = repairToolPairs(cleaned)
  // 3. Merge consecutive PLAIN same-role turns on the repaired sequence.
  const kept: ChatMessage[] = []
  for (const m of repaired) {
    const hasImg = Boolean(m.images && m.images.length > 0)
    const hasUses = Boolean(m.toolUses && m.toolUses.length > 0)
    const hasResults = Boolean(m.toolResults && m.toolResults.length > 0)
    const prev = kept[kept.length - 1]
    const mergeable =
      prev &&
      prev.role === m.role &&
      !hasUses &&
      !hasResults &&
      !(prev.toolUses && prev.toolUses.length) &&
      !(prev.toolResults && prev.toolResults.length)
    if (mergeable) {
      prev.content = [prev.content, m.content].filter(Boolean).join('\n\n')
      if (hasImg) prev.images = [...(prev.images ?? []), ...(m.images ?? [])]
    } else {
      kept.push({ ...m })
    }
  }
  pruneOldImages(kept)
  return kept
}

/**
 * Repair tool_use/tool_result pairing so a persisted/rehydrated (or cancelled
 * mid-step) trail can never 400 the API. The wire formats require every
 * assistant `tool_use` to be answered by a `tool_result` in the very next user
 * turn, and every `tool_result` to reference a `tool_use` in the preceding
 * assistant turn. A restart or a cancel can leave a dangling tool_use (results
 * never persisted) — this drops the unmatched blocks on both sides, then drops
 * any turn left empty. Balanced conversations pass through unchanged.
 */
function repairToolPairs(msgs: ChatMessage[]): ChatMessage[] {
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]
    if (!m || m.role !== 'assistant' || !m.toolUses?.length) continue
    const next = msgs[i + 1]
    const resultIds = new Set(
      next && next.role === 'user' ? (next.toolResults ?? []).map((r) => r.toolUseId) : []
    )
    const keep = m.toolUses.filter((t) => resultIds.has(t.id))
    if (keep.length !== m.toolUses.length) m.toolUses = keep.length ? keep : undefined
  }
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]
    if (!m || m.role !== 'user' || !m.toolResults?.length) continue
    const prev = msgs[i - 1]
    const useIds = new Set(
      prev && prev.role === 'assistant' ? (prev.toolUses ?? []).map((t) => t.id) : []
    )
    const keep = m.toolResults.filter((r) => useIds.has(r.toolUseId))
    if (keep.length !== m.toolResults.length) m.toolResults = keep.length ? keep : undefined
  }
  return msgs.filter(
    (m) =>
      Boolean(m.content && m.content.trim()) ||
      (m.images?.length ?? 0) > 0 ||
      (m.toolUses?.length ?? 0) > 0 ||
      (m.toolResults?.length ?? 0) > 0
  )
}

/** Strip image content from every image-bearing turn except the most recent few. */
function pruneOldImages(msgs: ChatMessage[]): void {
  // Keep the 3 most recent image-bearing turns, not just 1. A vision agent
  // driving browser/desktop compares BEFORE/AFTER screenshots across steps
  // ("did the click land?"), and keeping only the newest blinds every such
  // comparison the moment a second capture arrives — the model then re-captures
  // in a loop insisting it cannot see. 3 frames is still bounded (each is a flat
  // ~1.4k-token reservation) while preserving the working visual register.
  const KEEP_RECENT_IMAGES = 3
  let kept = 0
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    if (!m) continue
    const here =
      (m.images?.length ?? 0) > 0 || Boolean(m.toolResults?.some((r) => r.images && r.images.length > 0))
    if (!here) continue
    if (kept < KEEP_RECENT_IMAGES) {
      kept++
      continue
    }
    if (m.images) m.images = undefined
    if (m.toolResults) m.toolResults = m.toolResults.map((r) => ({ ...r, images: undefined }))
  }
}

/** Marker appended to any field trimmed by the context-fitting safety net. */
const TRUNCATION_MARKER = '\n\n…[truncated to fit the model context window]'

/**
 * In-band notice prefixed onto the OLDEST retained turn whenever older turns were
 * dropped to fit the window.
 *
 * WHY THIS EXISTS: the trim used to be completely SILENT — the model received a
 * conversation that simply began mid-task with no indication anything was missing.
 * A model that does not know it lost information CONFABULATES the gap (it "recalls"
 * decisions and file contents that are no longer in front of it) instead of
 * re-reading. Stating the loss plainly converts a hallucination into a tool call.
 * This is prompt-side only: it is applied to a CLONE, so persisted session history
 * is never mutated, and it is re-derived on every request build (it can never
 * accumulate).
 *
 * LOSSLESS-ENOUGH FORM: the notice now carries a MANIFEST of what was dropped —
 * how many turns, which tools ran, which files they touched, and the opening
 * user intents verbatim (bounded) — so the model knows exactly what it can no
 * longer see and, critically, HOW to get it back (re-read the listed file, rerun
 * the listed search). A generic "some turns were trimmed" still invites guessing;
 * "12 turns dropped incl. read_file package.json + run_command npm test" invites
 * a tool call. Built from the dropped slice the caller hands over (see
 * {@link fitToContext}); when absent, degrades to the generic wording.
 */
const TRIM_NOTICE_PREFIX = '[CONTEXT NOTICE:'
const TRIM_NOTICE_GENERIC =
  `${TRIM_NOTICE_PREFIX} earlier turns of this conversation were trimmed to fit the model context window, so ` +
  'you are NOT seeing the full history. Do NOT guess or claim to recall specifics from the missing part. If you ' +
  'need something from earlier — a file, a value, a decision — re-read it with a tool (read_file / ' +
  'search_files) or ask. Any session summary above covers only the gist.]'

/** Max manifest chars appended to the trim notice (bounded so the notice itself
 *  can't blow the budget it exists to enforce). */
const TRIM_MANIFEST_CHARS = 2_000

/**
 * Build the lossless-enough manifest for `dropped` (oldest → newest): turn
 * count, distinct tool names, file-ish tool args, and the first user intents.
 * Pure + cheap (string scans only) so it stays safe on the wire hot path.
 */
function describeDropped(dropped: ChatMessage[]): string {
  if (dropped.length === 0) return ''
  const tools: string[] = []
  const files: string[] = []
  const intents: string[] = []
  const PATH_KEYS = ['path', 'file', 'filePath', 'filename', 'source', 'src', 'dir', 'directory']
  for (const m of dropped) {
    for (const t of m.toolUses ?? []) {
      if (t.name && !tools.includes(t.name)) {
        tools.push(t.name)
        if (tools.length >= 20) break
      }
      const input = t.input ?? {}
      for (const k of PATH_KEYS) {
        const v = input[k]
        if (typeof v === 'string' && v.trim() && !files.includes(v.trim())) {
          files.push(v.trim())
          if (files.length >= 20) break
        }
      }
    }
    if (m.role === 'user' && !(m.toolResults?.length) && m.content?.trim() && intents.length < 3) {
      // Strip our own older trim notice: a re-fit of an already-noticed tail
      // would otherwise nest '[CONTEXT NOTICE:' inside the new manifest's
      // quoted intents, breaking the no-stack invariant (and looking absurd).
      let raw = m.content.trim().replace(/\s+/g, ' ')
      if (raw.startsWith(TRIM_NOTICE_PREFIX)) {
        // Slice after the notice's CLOSING bracket (its last `]`, since quoted
        // intents inside may contain their own): slicing at the first would
        // present mid-notice boilerplate as the user's "earliest request".
        // Over-trimming when the original itself holds `]` only drops quote
        // text — never fabricates it.
        const end = raw.lastIndexOf(']')
        raw = (end >= 0 ? raw.slice(end + 1) : '').trim()
        if (!raw || raw.startsWith(TRIM_NOTICE_PREFIX)) continue
      }
      intents.push(raw.length > 240 ? `${raw.slice(0, 239)}…` : raw)
    }
  }
  const parts: string[] = [`${dropped.length} earlier turn(s) trimmed to fit the window`]
  if (tools.length > 0) parts.push(`tools dropped: ${tools.join(', ')}`)
  if (files.length > 0) parts.push(`files touched in dropped turns: ${files.join(', ')}`)
  if (intents.length > 0) parts.push(`earliest requests: ${intents.map((s) => `"${s}"`).join(' | ')}`)
  parts.push(
    'You are NOT seeing the full history. Do NOT guess or claim to recall specifics from the missing part — ' +
      're-read anything you need with a tool (read_file / search_files) or ask.'
  )
  let out = `${TRIM_NOTICE_PREFIX} ${parts.join('. ')}]`
  if (out.length > TRIM_NOTICE_PREFIX.length + TRIM_MANIFEST_CHARS + 2) {
    out = `${out.slice(0, TRIM_NOTICE_PREFIX.length + TRIM_MANIFEST_CHARS)}…]`
  }
  return out
}

/** Coarse chars-per-token expansion used ONLY to convert a token budget into a
 *  character ceiling for the truncation safety net. The fit DECISION itself is
 *  token-accurate (via estimateMessageTokens); this is a deliberately generous
 *  upper bound for how many characters a token budget may hold. */
const CHARS_PER_TOKEN = 4

/**
 * Session-based context-window management. Keeps the most recent turns that fit
 * the model's context budget (context length − output reservation − system/tool
 * reservation − a safety margin), dropping the oldest. tool_use/tool_result
 * pairing is preserved because we keep a contiguous tail and then strip any
 * orphaned leading tool_result turn whose tool_use was trimmed away.
 *
 * `contextLength` is the model's window (already resolved, incl. the default
 * fallback); `reservedTokens` is the system prompt + tool schemas reservation.
 */
export function fitToContext(
  messages: ChatMessage[],
  contextLength: number,
  maxTokens: number,
  reservedTokens: number
): ChatMessage[] {
  // Room left for history after the output reservation, the system prompt + tool
  // schemas, and a 2k safety margin.
  const available = contextLength - maxTokens - reservedTokens - 2_000
  // The 2k FLOOR must not exceed what the window can actually hold.
  //
  // It used to be unconditional (`Math.max(2_000, available)`), which is right
  // when the window is merely tight but wrong when the fixed overhead genuinely
  // does not leave 2k: on a small local window `available` went NEGATIVE and the
  // floor then forced 2,000 tokens of history into a request that was already
  // full, producing a request larger than the window and a hard provider 400.
  // Forcing a floor cannot create room that does not exist.
  //
  // When the floor does not fit, fall back to the real remainder (dropping the
  // safety margin, which exists to absorb estimator error, not to be mandatory)
  // and clamp at 0. Zero history is degraded but VALID — and `TRIM_NOTICE` below
  // tells the model its history was trimmed, so it re-reads instead of inventing.
  const budget = available >= 2_000 ? available : Math.max(0, contextLength - maxTokens - reservedTokens)

  // Walk newest → oldest, keeping messages until the budget is exhausted.
  let total = 0
  let start = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg) continue
    const cost = estimateMessageTokens(msg)
    if (total + cost > budget && i < messages.length - 1) {
      start = i + 1
      break
    }
    total += cost
  }

  let tail = messages.slice(start)

  // The provider requires the first message to be a `user` turn, and a leading
  // tool_result whose tool_use was trimmed away is invalid. Prefer to strip
  // leading assistant + orphaned tool_result turns until the tail begins with a
  // CLEAN user turn.
  //
  // Why not always strip (the old behavior): a long recursive tool loop has NO
  // "clean" user turn after the very first prompt — every later user turn is a
  // tool_result. Once the budget forced the initial prompt out, stripping
  // cascaded through EVERY valid tool_use/tool_result pair and collapsed the
  // entire recent conversation to nothing, so the model was sent an EMPTY
  // history (a hard 400 on the Anthropic wire; total mid-task context loss on
  // OpenAI). A synthetic user boundary keeps the recent working context valid.
  const CONTINUATION =
    '(Continuing the task — earlier turns were trimmed to fit the model context window.)'
  let cleaned = tail
  while (cleaned.length > 0) {
    const head = cleaned[0]
    if (!head) break
    const orphanResult = head.role === 'user' && Boolean(head.toolResults?.length)
    if (head.role === 'assistant' || orphanResult) {
      cleaned = cleaned.slice(1)
      continue
    }
    break
  }
  if (cleaned.length > 0) {
    tail = cleaned
  } else {
    // No clean user turn exists in the retained window — a long RECURSIVE TOOL
    // loop where every user turn after the first prompt is a tool_result.
    // Retain the recent window behind a synthetic user boundary, dropping only a
    // leading orphaned tool_result whose tool_use was trimmed away.
    let recent = messages.slice(start)
    while (recent.length > 0 && recent[0]!.role === 'user' && Boolean(recent[0]!.toolResults?.length)) {
      recent = recent.slice(1)
    }
    tail =
      recent.length > 0
        ? [{ role: 'user', content: CONTINUATION }, ...recent]
        : [{ role: 'user', content: CONTINUATION }]
  }

  // TELL THE MODEL the history was trimmed — WITH a manifest of what left.
  // Older turns were dropped for budget (`start > 0`), and staying silent about
  // it is what let the model confabulate the missing part instead of re-reading
  // it (see describeDropped). Applied to a CLONE of the oldest retained turn —
  // which the cleaning above guarantees is a plain `user` turn — so message
  // count, roles, and tool pairing are unchanged and durable history is never
  // mutated. The manifest names the dropped tools/files/intents so the model can
  // re-fetch them instead of inventing them.
  //
  // `noticeLen` is the exact length of the notice just prepended (0 when the
  // head already carried one from a previous fit): the token-space enforcement
  // below must preserve the notice byte-for-byte and may only shrink the
  // original content after it.
  let noticeLen = 0
  if (start > 0 && tail.length > 0) {
    const head = tail[0]
    if (head && head.role === 'user' && !(head.content ?? '').startsWith(TRIM_NOTICE_PREFIX)) {
      const notice = describeDropped(messages.slice(0, start)) || TRIM_NOTICE_GENERIC
      const merged = head.content ? `${notice}\n\n${head.content}` : notice
      noticeLen = notice.length
      tail = [{ ...head, content: merged }, ...tail.slice(1)]
    }
  }

  // Safety net: the newest turn is ALWAYS retained (the loop above never trims
  // index length-1), so a single oversized final turn — a huge pasted file, a
  // giant tool_result — could still overflow the window and earn a hard 400. If
  // the retained tail alone exceeds the budget, truncate the text-bearing fields
  // of its largest message so the request fits instead of failing outright.
  //
  // NOTE the notice above is part of the fitted cost: the manifest makes the
  // oldest retained turn larger than the walk measured, so on a tight window the
  // merge alone can push ~tens of tokens over budget. The char-space truncator
  // below is deliberately generous (4 chars/token upper bound) and can pass a
  // tail that is still over in TOKEN space when the notice is punctuation-dense
  // (it estimates at ~3.1 chars/token). The token-space enforcement after it
  // closes that gap while keeping the notice itself intact — the notice is the
  // anti-hallucination part and must never be the thing that gets cut.
  let tailTokens = tail.reduce((n, m) => n + estimateMessageTokens(m), 0)
  if (tailTokens > budget && tail.length > 0) {
    tail = truncateTailToBudget(tail, budget)
    tailTokens = tail.reduce((n, m) => n + estimateMessageTokens(m), 0)
  }
  if (tailTokens > budget && tail.length > 0) {
    tail = enforceTokenFit(tail, budget, noticeLen)
  }
  return tail
}

/**
 * Token-space enforcement for the fitted tail: shrink from the END of the
 * oldest retained turn's original content (never the leading trim notice) until
 * the tail fits `budget`. The char-space truncator above can leave a small
 * token-space overflow when punctuation-dense text (like the trim manifest)
 * estimates below 4 chars/token; this closes it deterministically so
 * `historyTokens + reserved + output <= window` always holds.
 *
 * `knownNoticeLen` is the exact length of a notice prepended by this same call
 * (0 when the head already carried one from a previous fit): the notice is
 * preserved byte-for-byte and only the original content after it may shrink.
 */
function enforceTokenFit(tail: ChatMessage[], budget: number, knownNoticeLen = 0): ChatMessage[] {
  // Degenerate window (budget 0): no history can fit, and the single synthetic
  // boundary (or lone newest turn) is already the minimal VALID request.
  // Trimming it further would break the provider's non-empty requirement to
  // satisfy an unsatisfiable budget — strictly worse. Leave it as-is.
  if (budget <= 0) return tail
  if (tail.length === 1 && (tail[0]?.content ?? '').includes('Continuing the task')) return tail
  const out = tail.map((m) => ({ ...m }))
  for (let guard = 0; guard < 8; guard++) {
    const total = out.reduce((n, m) => n + estimateMessageTokens(m), 0)
    const overflow = total - budget
    if (overflow <= 0) break
    const head = out[0]
    if (!head || head.role !== 'user' || !(head.content ?? '')) break
    const content = head.content ?? ''
    // Preserve the notice byte-for-byte: prefer the EXACT length when this call
    // prepended it (truncateTailToBudget above only ever cuts field ENDS, so a
    // surviving prefix is still the notice verbatim). Otherwise — a re-fit of an
    // already-noticed tail — fall back to the closing bracket (last, so quoted
    // `]` inside can't truncate the guard short). Only the original content
    // after the notice may shrink.
    let keepPrefix = content.length
    if (knownNoticeLen > 0 && content.startsWith(TRIM_NOTICE_PREFIX)) {
      keepPrefix = Math.min(knownNoticeLen, content.length)
    } else if (content.startsWith(TRIM_NOTICE_PREFIX)) {
      const end = content.lastIndexOf(']')
      keepPrefix = end >= 0 ? end + 1 : TRIM_NOTICE_PREFIX.length
    } else {
      keepPrefix = 0
    }
    const minLen = keepPrefix + (content.length > keepPrefix + 2 ? 2 : 0)
    // Cut enough chars for the token overflow plus margin for estimator
    // nonlinearity (punctuation-dense slices estimate under 4 chars/token).
    const cutChars = Math.ceil(overflow * 4) + 64
    const targetLen = Math.max(minLen, content.length - cutChars)
    if (targetLen >= content.length) break
    head.content = content.slice(0, targetLen) + (targetLen > keepPrefix ? TRUNCATION_MARKER : '')
  }
  return out
}

/**
 * Shrink the text-bearing fields of the retained tail so its cost fits within
 * `budget`. Targets `content` and `toolResults[].content`, scaling every field
 * by the same ratio (so context is kept from each message rather than nuking
 * one entirely), then hard-trims the largest remaining field if still over.
 * Operates on shallow clones so persisted session history is never mutated.
 */
function truncateTailToBudget(tail: ChatMessage[], budget: number): ChatMessage[] {
  const budgetChars = Math.max(1_000, budget * CHARS_PER_TOKEN)
  const clones = tail.map((m) => ({ ...m }))
  const textLen = (m: ChatMessage): number =>
    (m.content?.length ?? 0) + (m.toolResults?.reduce((n, r) => n + (r.content?.length ?? 0), 0) ?? 0)
  let totalChars = clones.reduce((n, m) => n + textLen(m), 0)
  if (totalChars <= budgetChars) return clones

  const ratio = budgetChars / totalChars
  for (const m of clones) {
    if (m.content && m.content.length > 200) {
      const keep = Math.max(200, Math.floor(m.content.length * ratio) - TRUNCATION_MARKER.length)
      if (keep < m.content.length) m.content = m.content.slice(0, keep) + TRUNCATION_MARKER
    }
    if (m.toolResults?.length) {
      m.toolResults = m.toolResults.map((r) => {
        if (r.content && r.content.length > 200) {
          const keep = Math.max(200, Math.floor(r.content.length * ratio) - TRUNCATION_MARKER.length)
          if (keep < r.content.length) return { ...r, content: r.content.slice(0, keep) + TRUNCATION_MARKER }
        }
        return r
      })
    }
  }
  // Recompute; if still over (many small fields below the 200-char floor),
  // hard-trim the largest remaining content field.
  totalChars = clones.reduce((n, m) => n + textLen(m), 0)
  if (totalChars > budgetChars) {
    let largest: ChatMessage | undefined
    let largestLen = 0
    for (const m of clones) {
      const len = m.content?.length ?? 0
      if (len > largestLen) {
        largestLen = len
        largest = m
      }
    }
    if (largest?.content) {
      const overflow = totalChars - budgetChars
      const keep = Math.max(200, largest.content.length - overflow - TRUNCATION_MARKER.length)
      largest.content = largest.content.slice(0, keep) + TRUNCATION_MARKER
    }
  }
  return clones
}

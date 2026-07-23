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
  const kept: ChatMessage[] = []
  for (const m of msgs) {
    const hasContent = Boolean(m.content && m.content.trim())
    const hasImg = Boolean(m.images && m.images.length > 0)
    const hasUses = Boolean(m.toolUses && m.toolUses.length > 0)
    const hasResults = Boolean(m.toolResults && m.toolResults.length > 0)
    if (!hasContent && !hasImg && !hasUses && !hasResults) continue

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
  const paired = repairToolPairs(kept)
  pruneOldImages(paired)
  return paired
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

/** Strip image content from every image-bearing turn except the most recent. */
function pruneOldImages(msgs: ChatMessage[]): void {
  let seenLatest = false
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    if (!m) continue
    const here =
      (m.images?.length ?? 0) > 0 || Boolean(m.toolResults?.some((r) => r.images && r.images.length > 0))
    if (!here) continue
    if (!seenLatest) {
      seenLatest = true
      continue
    }
    if (m.images) m.images = undefined
    if (m.toolResults) m.toolResults = m.toolResults.map((r) => ({ ...r, images: undefined }))
  }
}

/** Marker appended to any field trimmed by the context-fitting safety net. */
const TRUNCATION_MARKER = '\n\n…[truncated to fit the model context window]'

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
  const budget = Math.max(2_000, contextLength - maxTokens - reservedTokens - 2_000)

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

  // Safety net: the newest turn is ALWAYS retained (the loop above never trims
  // index length-1), so a single oversized final turn — a huge pasted file, a
  // giant tool_result — could still overflow the window and earn a hard 400. If
  // the retained tail alone exceeds the budget, truncate the text-bearing fields
  // of its largest message so the request fits instead of failing outright.
  const tailTokens = tail.reduce((n, m) => n + estimateMessageTokens(m), 0)
  if (tailTokens > budget && tail.length > 0) {
    tail = truncateTailToBudget(tail, budget)
  }
  return tail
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

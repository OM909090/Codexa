/**
 * Conversational STYLE MIRRORING for the messaging channels.
 *
 * ── The problem ──────────────────────────────────────────────────────────────
 * A desktop-tuned agent answers a two-word text with a three-paragraph briefing.
 * No prompt rule fixes that reliably on its own, because "be brief" has no
 * calibration: the model has no idea whether brief means twelve words or ninety
 * in THIS chat. Meanwhile the answer is sitting right there in the transcript —
 * the human's own messages are a precise, per-chat specification of the register
 * the reply should land in.
 *
 * So instead of another adjective, the bridges MEASURE the conversation and hand
 * the model concrete numbers: this person writes ~3 words per message, lowercase,
 * no punctuation, Hinglish — match that.
 *
 * ── Whose messages we learn from, and why ────────────────────────────────────
 * ONLY the counterpart's INBOUND messages. Never the outbound side.
 *
 * That is not a shortcut, it is a correctness requirement. On WhatsApp the
 * outbound half of a thread contains the AGENT'S OWN past replies (the bridge
 * emits its sends into the same store), so learning from outbound would feed the
 * agent's verbosity back into its own instructions and amplify it every turn —
 * a self-reinforcing loop that gets worse the longer the chat runs. Inbound is
 * always a human, so it is a stable reference signal.
 *
 * It also happens to be the right target on every surface:
 *   • Telegram   → inbound IS the owner, so this is literally "how he replies".
 *   • WhatsApp DM→ inbound is the contact, so the reply matches who is being
 *                  talked to.
 *   • WhatsApp group → inbound is the room's collective register.
 *
 * Pure and dependency-free (no Electron, no renderer imports), like
 * {@link file://./contextFill.ts} — so the bridges, the prompt builder and the
 * tests all compute the identical profile.
 */

/** Script family of the sampled messages, for language mirroring. */
export type StyleScript = 'latin' | 'devanagari' | 'mixed' | 'unknown'

/** A measured conversational style, derived from real messages. */
export interface ReplyStyle {
  /** How many messages the measurement is based on. */
  samples: number
  /** Median word count across samples — the primary length anchor. */
  medianWords: number
  /** 80th-percentile word count — how long their LONGEST normal message runs. */
  p80Words: number
  /** Share (0..1) of samples that are 5 words or fewer. */
  terseShare: number
  /** Share (0..1) of samples containing at least one emoji/pictograph. */
  emojiShare: number
  /** Share (0..1) of samples with letters but no uppercase at all. */
  lowercaseShare: number
  /** Share (0..1) of samples ending in `.`, `!` or `?`. */
  terminalPunctShare: number
  /** Share (0..1) of samples that ask something. */
  questionShare: number
  /** Dominant script, for replying in the same language/script. */
  script: StyleScript
}

/**
 * Minimum samples before a profile is trusted.
 *
 * Below this the numbers are noise — one "ok" would set a 1-word target for a
 * chat that is normally conversational — so {@link deriveReplyStyle} returns null
 * and the caller falls back to the prompt's static guidance.
 */
export const MIN_STYLE_SAMPLES = 4

/** Samples longer than this are structural outliers (a pasted log, a forwarded
 *  article) and would drag the length statistics away from how the person
 *  actually TALKS, so they are excluded from the measurement. */
const OUTLIER_WORD_COUNT = 120

/** Bracketed media placeholders (`[image]`, `[voice message]`) carry no style. */
const PLACEHOLDER_ONLY = /^\[[^\]]*\]$/

/** Speaker prefix the bridges put on group lines (`Alice: hey`) — stripped so the
 *  name is not counted as part of the person's message. */
const SPEAKER_PREFIX = /^[^:\n]{1,32}:\s+/

const DEVANAGARI = /[\u0900-\u097F]/
const EMOJI = /\p{Extended_Pictographic}/u

/**
 * Measure the conversational style of a set of inbound messages.
 *
 * Returns null when there is not enough usable signal, which the caller must
 * treat as "no profile" rather than "a neutral profile" — an invented profile is
 * worse than none, because the model would follow it.
 */
export function deriveReplyStyle(messages: readonly string[]): ReplyStyle | null {
  const usable: string[] = []
  for (const raw of messages) {
    const text = normalizeSample(raw)
    if (!text) continue
    const words = wordCount(text)
    if (words === 0 || words > OUTLIER_WORD_COUNT) continue
    usable.push(text)
  }
  if (usable.length < MIN_STYLE_SAMPLES) return null

  const counts = usable.map(wordCount).sort((a, b) => a - b)
  let emoji = 0
  let lower = 0
  let punct = 0
  let question = 0
  let terse = 0
  let devanagari = 0
  let latin = 0

  for (const text of usable) {
    if (EMOJI.test(text)) emoji++
    if (/[a-z\u0900-\u097F]/.test(text) && !/[A-Z]/.test(text)) lower++
    if (/[.!?]$/.test(text.trim())) punct++
    if (text.includes('?')) question++
    if (wordCount(text) <= 5) terse++
    if (DEVANAGARI.test(text)) devanagari++
    if (/[a-zA-Z]/.test(text)) latin++
  }

  const n = usable.length
  return {
    samples: n,
    medianWords: percentile(counts, 0.5),
    p80Words: percentile(counts, 0.8),
    terseShare: terse / n,
    emojiShare: emoji / n,
    lowercaseShare: lower / n,
    terminalPunctShare: punct / n,
    questionShare: question / n,
    script: resolveScript(devanagari, latin, n)
  }
}

/**
 * The reply-length target implied by a style, as `{ target, ceiling }` word
 * counts.
 *
 * Anchored on the MEDIAN rather than the mean so one long message cannot inflate
 * it, and floored at 2 so the agent is never instructed into single-word replies
 * that read as curt. The ceiling is the person's own p80 with headroom, because a
 * reply may legitimately need to be a little longer than a typical message when
 * it is carrying an actual answer — but not four times longer.
 */
export function replyLengthTarget(style: ReplyStyle): { target: number; ceiling: number } {
  const target = clamp(style.medianWords, 2, 25)
  const ceiling = clamp(Math.max(style.p80Words, target * 2), target + 3, 60)
  return { target, ceiling }
}

/**
 * Render a measured style as a compact instruction block for the turn prompt.
 *
 * Deliberately short (a handful of lines): it is prepended to EVERY turn of the
 * chat, so it has to pay for itself in tokens. Numbers only where a number is
 * more actionable than an adjective.
 */
export function renderReplyStyleBlock(style: ReplyStyle, who: string): string {
  const { target, ceiling } = replyLengthTarget(style)
  const traits: string[] = []
  if (style.terseShare >= 0.6) traits.push('almost always very short')
  if (style.lowercaseShare >= 0.6) traits.push('lowercase, not sentence-cased')
  if (style.terminalPunctShare <= 0.3) traits.push('usually no full stop at the end')
  else if (style.terminalPunctShare >= 0.7) traits.push('ends sentences with punctuation')
  if (style.emojiShare >= 0.4) traits.push('uses emoji naturally')
  else if (style.emojiShare <= 0.05) traits.push('no emoji')
  const script =
    style.script === 'devanagari'
      ? 'writes in Hindi (Devanagari)'
      : style.script === 'mixed'
        ? 'mixes Hindi and English (Hinglish)'
        : ''
  if (script) traits.push(script)

  return [
    `HOW ${who.toUpperCase()} ACTUALLY WRITES IN THIS CHAT (measured from their last ${style.samples} messages — MIRROR IT):`,
    `• Their typical message is ${style.medianWords} word${style.medianWords === 1 ? '' : 's'}; ` +
      `${Math.round(style.terseShare * 100)}% are 5 words or fewer.`,
    `• So aim for about ${target} words. Do NOT exceed ~${ceiling} words unless they explicitly ask for detail.`,
    traits.length > 0 ? `• Register: ${traits.join('; ')}. Match it.` : '',
    '• Reply in the SAME language and script they used. Mirroring their brevity is not rudeness — it is how ' +
      'this chat sounds. A long, formal answer here reads as wrong even when the content is right.'
  ]
    .filter((line) => line.length > 0)
    .join('\n')
}

// ── internals ────────────────────────────────────────────────────────────────

/** Strip a group speaker prefix and collapse whitespace; '' when unusable. */
function normalizeSample(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (!collapsed || PLACEHOLDER_ONLY.test(collapsed)) return ''
  const stripped = collapsed.replace(SPEAKER_PREFIX, '').trim()
  // A line that was ONLY a speaker prefix, or is now just a media placeholder,
  // has no style content left.
  if (!stripped || PLACEHOLDER_ONLY.test(stripped)) return ''
  return stripped
}

function wordCount(text: string): number {
  const m = text.match(/[^\s]+/g)
  return m ? m.length : 0
}

/** Nearest-rank percentile over an ASCENDING array. */
function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = clamp(Math.ceil(p * sorted.length) - 1, 0, sorted.length - 1)
  return sorted[idx] ?? 0
}

function resolveScript(devanagari: number, latin: number, total: number): StyleScript {
  if (total === 0) return 'unknown'
  const devShare = devanagari / total
  const latShare = latin / total
  if (devShare >= 0.25 && latShare >= 0.25) return 'mixed'
  if (devShare >= 0.5) return 'devanagari'
  if (latShare >= 0.5) return 'latin'
  return 'unknown'
}

function clamp(n: number, lo: number, hi: number): number {
  if (!Number.isFinite(n)) return lo
  return Math.max(lo, Math.min(hi, Math.round(n)))
}

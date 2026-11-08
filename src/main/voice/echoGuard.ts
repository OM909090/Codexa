/**
 * Text-level echo guard — recognising the assistant's own voice coming back
 * through the microphone.
 *
 * Defense-in-depth behind the browser's acoustic echo cancellation and the VAD's
 * raised barge-in threshold. Neither of those is reliable enough on their own:
 * without a working AEC source the mic hears the speaker, and a transcript of the
 * assistant's own last sentence is otherwise indistinguishable from the user
 * saying it. This catches that case after recognition, by content.
 *
 * Extracted so the two runtimes share ONE implementation. A heuristic like this
 * drifting between two copies is the kind of divergence that produces a bug
 * reproducible in one code path and not the other.
 */

/**
 * How long a spoken line stays in the window (ms).
 *
 * It has to cover the whole round trip from queueing a line for synthesis to its
 * echo arriving as a transcript: synthesis (~1 s) + playback (a few s) + the
 * endpoint silence + recognition (~0.5–2 s). An earlier 6 s window expired
 * exactly as the echo landed, so the guard missed it and the assistant answered
 * its own greeting — a self-talk loop. The cost of 15 s is that a user repeating
 * the assistant's exact recent words is ignored, which is the correct half-duplex
 * behaviour for a hands-free assistant.
 */
export const ECHO_WINDOW_MS = 15_000

/** Above this shared-token fraction, two lines are treated as the same utterance. */
const OVERLAP_THRESHOLD = 0.6

/** Most recent spoken lines retained. Bounded so a long reply can't grow it. */
const MAX_REMEMBERED = 12

/**
 * Lowercase, strip punctuation, collapse whitespace — in ANY script.
 *
 * This used to keep only `[a-z0-9' ]`, which deleted every Devanagari character.
 * A Hindi line therefore normalised to the empty string, {@link EchoGuard.remember}
 * took its `if (!norm) return` early exit, and nothing was ever recorded: the
 * guard was completely inert for the one language the app added a bilingual voice
 * for. It failed silently and looked like it was working, which is why a Hindi
 * reply could come back through the microphone and be answered as though the user
 * had said it.
 *
 * `\p{L}\p{N}\p{M}` keeps letters, digits of every script AND the combining marks
 * (matras, virama, accents) that are part of a letter in abugidas like Devanagari.
 * Stripping those marks is not cosmetic: "काम" (work) and "कम" (less) both
 * collapse to "कम", so the assistant's "काम" would silence the user's "कम".
 */
export function normalizeForEcho(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}' ]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Fraction of the smaller token set shared by both strings (0–1). */
export function tokenOverlap(a: string, b: string): number {
  const ta = new Set(a.split(' ').filter(Boolean))
  const tb = new Set(b.split(' ').filter(Boolean))
  if (ta.size === 0 || tb.size === 0) return 0
  let common = 0
  for (const t of ta) if (tb.has(t)) common++
  return common / Math.min(ta.size, tb.size)
}

export class EchoGuard {
  private recent: Array<{ norm: string; at: number }> = []

  constructor(private readonly windowMs = ECHO_WINDOW_MS) {}

  /** Record a line about to be spoken, so its echo can be recognised. */
  remember(text: string, now: number): void {
    const norm = normalizeForEcho(text)
    if (!norm) return
    const cutoff = now - this.windowMs
    this.recent = this.recent.filter((r) => r.at >= cutoff)
    this.recent.push({ norm, at: now })
    if (this.recent.length > MAX_REMEMBERED) {
      this.recent.splice(0, this.recent.length - MAX_REMEMBERED)
    }
  }

  /** True when this transcript is really our own recent speech bleeding back. */
  matches(transcript: string, now: number): boolean {
    const norm = normalizeForEcho(transcript)
    if (!norm) return false
    for (const r of this.recent) {
      if (now - r.at > this.windowMs) continue
      // Containment either way: the mic may capture a fragment of a long line, or
      // a long transcript may swallow a short one we said.
      if (r.norm.includes(norm) || norm.includes(r.norm)) return true
      if (tokenOverlap(norm, r.norm) >= OVERLAP_THRESHOLD) return true
    }
    return false
  }

  clear(): void {
    this.recent = []
  }
}

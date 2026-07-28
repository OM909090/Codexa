import type { Emotion, Prosody } from './types'

/**
 * Emotion Layer — infers a coarse emotional/style intent for a line and maps it
 * to concrete synth parameter nudges. Local TTS models expose different knobs
 * (Kokoro takes speed; Piper takes prosody noise), so the runtime speaks in
 * neutral terms — emotion + a {@link Prosody} envelope — and each plugin applies
 * whatever subset it supports. Callers may also pass an explicit emotion to
 * override the heuristic.
 *
 * ── Why this is more than a rate multiplier now ──────────────────────────────
 * Emotion used to be inferred and then collapsed into a single speaking-rate
 * multiplier, so an apology and an announcement were acoustically identical
 * apart from being ~12% apart in tempo. The three dimensions below are the ones
 * that actually carry affect in a sentence-streamed pipeline:
 *
 *   • rate      — tempo (every engine).
 *   • variation — pitch/prosody excursion. Piper's `noise_scale`: low is flat and
 *                 procedural, high is animated.
 *   • cadence   — per-phoneme duration variance. Piper's `noise_w`: this is what
 *                 makes a line sound considered rather than metronomic.
 *   • gapMs     — the pause AFTER the sentence. The only dimension that works on
 *                 EVERY engine including Kokoro (which exposes nothing but
 *                 speed), and perceptually the strongest one: humans signal
 *                 gravity by leaving space, and excitement by leaving none.
 */

/** Neutral baseline. Emotions are expressed as deviations from this. */
const NEUTRAL: Prosody = { rate: 1.0, variation: 1.0, cadence: 1.0, gapMs: 120 }

/**
 * Per-emotion prosody envelope.
 *
 * `gapMs` spans 60–260 ms deliberately: below ~60 ms sentences run together
 * (the old behaviour, which overlapped them by 90 ms), and much above ~260 ms
 * a live reply starts to feel like it has stalled.
 */
const PROSODY_BY_EMOTION: Record<Emotion, Prosody> = {
  neutral: NEUTRAL,
  // Unhurried, evenly paced, generous pauses.
  calm: { rate: 0.96, variation: 0.9, cadence: 1.1, gapMs: 190 },
  // Brighter and a little quicker, but not clipped.
  happy: { rate: 1.04, variation: 1.15, cadence: 0.95, gapMs: 100 },
  // Fast, animated, almost no space between sentences.
  excited: { rate: 1.1, variation: 1.3, cadence: 0.85, gapMs: 60 },
  // Measured and deliberate: flatter pitch, longer holds, clear separation.
  serious: { rate: 0.98, variation: 0.8, cadence: 1.15, gapMs: 220 },
  // Slow, subdued, the longest pauses.
  sad: { rate: 0.92, variation: 0.75, cadence: 1.2, gapMs: 260 }
}

/** Cheap keyword/punctuation heuristic → emotion. Free, sub-millisecond. */
export function inferEmotion(text: string): Emotion {
  const t = text.toLowerCase()
  const exclaims = (text.match(/!/g) ?? []).length
  // Explicit positive-intent words still win as excited (they carry the meaning
  // regardless of punctuation).
  if (/\b(awesome|amazing|great news|congrats|congratulations|yay|let's go)\b/.test(t)) return 'excited'
  // Check sad/serious KEYWORDS before any punctuation-driven happiness: an
  // apologetic/failure line often ends in a single "!" ("Unfortunately it
  // failed!") and must NOT be spoken as cheerful. Word intent beats a stray
  // exclamation mark.
  if (/\b(sorry|unfortunately|failed|error|couldn't|cannot|problem|issue)\b/.test(t)) return 'sad'
  if (/\b(warning|careful|caution|important|critical|danger)\b/.test(t)) return 'serious'
  // Now punctuation-driven excitement/happiness for lines with no sad/serious cue.
  if (exclaims >= 2) return 'excited'
  if (exclaims === 1 || /\b(nice|great|good news|done|success|perfect|thanks)\b/.test(t)) return 'happy'
  if (/\b(let me|one moment|hold on|thinking|working on)\b/.test(t)) return 'calm'
  return 'neutral'
}

/** The full prosody envelope for an emotion. */
export function prosodyFor(emotion: Emotion): Prosody {
  return PROSODY_BY_EMOTION[emotion] ?? NEUTRAL
}

/** The rate multiplier for a given emotion. */
export function speedFor(emotion: Emotion): number {
  return prosodyFor(emotion).rate
}

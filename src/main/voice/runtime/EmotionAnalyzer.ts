import type { Emotion } from './types'

/**
 * Emotion Layer — infers a coarse emotional/style intent for a line and maps it
 * to concrete synth parameter nudges. Local TTS models expose different knobs
 * (Kokoro takes speed; Piper takes prosody noise), so the runtime speaks in
 * neutral terms — emotion + a rate multiplier — and each plugin applies what it
 * can. Callers may also pass an explicit emotion to override the heuristic.
 */

/** Per-emotion speaking-rate multiplier applied on top of the user's rate. */
const SPEED_BY_EMOTION: Record<Emotion, number> = {
  neutral: 1.0,
  calm: 0.96,
  happy: 1.04,
  excited: 1.1,
  serious: 0.98,
  sad: 0.92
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

/** The rate multiplier for a given emotion. */
export function speedFor(emotion: Emotion): number {
  return SPEED_BY_EMOTION[emotion] ?? 1.0
}

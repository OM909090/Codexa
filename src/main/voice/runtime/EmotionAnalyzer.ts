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
  if (exclaims >= 2 || /\b(awesome|amazing|great news|congrats|congratulations|yay|let's go)\b/.test(t)) return 'excited'
  if (exclaims === 1 || /\b(nice|great|good news|done|success|perfect|thanks)\b/.test(t)) return 'happy'
  if (/\b(sorry|unfortunately|failed|error|couldn't|cannot|problem|issue)\b/.test(t)) return 'sad'
  if (/\b(warning|careful|caution|important|critical|danger)\b/.test(t)) return 'serious'
  if (/\b(let me|one moment|hold on|thinking|working on)\b/.test(t)) return 'calm'
  return 'neutral'
}

/** The rate multiplier for a given emotion. */
export function speedFor(emotion: Emotion): number {
  return SPEED_BY_EMOTION[emotion] ?? 1.0
}

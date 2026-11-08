/**
 * Whisper can hallucinate short stock phrases when it receives silence, echo,
 * room noise, or clipped non-speech. These guards are deliberately conservative:
 * they only drop empty/filler snippets and assistant-like chatter that should
 * never become a user command.
 */

const STT_NOISE = new Set([
  'you',
  'thank you',
  'thanks',
  'thanks for watching',
  'thank you for watching',
  'please subscribe',
  'subscribe',
  'bye',
  'bye bye',
  'goodbye',
  'okay',
  'ok',
  'mm',
  'mhm',
  'hmm',
  'uh',
  'um',
  'ah',
  'so',
  'the',
  'a',
  'i',
  'yeah',
  'yes',
  'no',
  'oh',
  'you know',
  'thank',
  'silence',
  'blank audio',
  'music',
  'music playing'
])

const ASSISTANT_HALLUCINATION_PATTERNS = [
  /\bi'?m here\b.*\b(listening|if you need|what do you need)\b/,
  /\bwhat do you need\b/,
  /\bif you need anything\b/,
  /\bgoing to go ahead and do this\b/,
  /\bi'?ll go ahead\b/,
  /\bright\b.*\bi'?m here\b/,
  /\bready when you\b.*\b(call|need)\b/
]

/**
 * Lowercase, replace punctuation with spaces, collapse whitespace — in ANY script.
 *
 * This used to keep only `[a-z0-9' ]`. Every Devanagari character was replaced by
 * a space, so a Hindi transcript normalised to the empty string and
 * {@link isNoiseTranscript} rejected it as silence — meaning that once a
 * multilingual STT model is selected, nothing the user says in Hindi could reach
 * the agent at all.
 *
 * `\p{M}` is kept alongside `\p{L}\p{N}` so combining matras/virama survive the
 * strip; without them Devanagari words collapse onto their consonant skeletons
 * (काम ≡ कम), which breaks every downstream exact/noise check in Hindi.
 *
 * The noise list and hallucination patterns below stay English by nature and
 * simply won't match other scripts. That is correct: they exist to drop known
 * English filler, not to decide which languages are allowed through.
 */
export function normalizeTranscript(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}' ]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function isNoiseTranscript(text: string): boolean {
  const norm = normalizeTranscript(text)
  if (!norm) return true
  if (STT_NOISE.has(norm)) return true
  // Counted in CODE POINTS: a short Devanagari word carries combining marks that
  // inflate `.length`, so a UTF-16 count would misjudge which words are blips.
  if ([...norm].length <= 2) return true
  return ASSISTANT_HALLUCINATION_PATTERNS.some((pattern) => pattern.test(norm))
}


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

export function normalizeTranscript(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9' ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function isNoiseTranscript(text: string): boolean {
  const norm = normalizeTranscript(text)
  if (!norm) return true
  if (STT_NOISE.has(norm)) return true
  if (norm.length <= 2) return true
  return ASSISTANT_HALLUCINATION_PATTERNS.some((pattern) => pattern.test(norm))
}

export function shouldQueueIslandTranscript(
  text: string,
  opts: { continuousListen: boolean; hasWakeWord: boolean }
): boolean {
  if (opts.hasWakeWord) return false
  if (!opts.continuousListen) return false
  return !isNoiseTranscript(text)
}

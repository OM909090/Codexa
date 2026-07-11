/**
 * Text hygiene for speech. The agent is prompted to reply in plain prose for
 * voice, but this is the safety net against stray markdown/emoji that TTS would
 * otherwise read out character-by-character.
 */
export function sanitizeForSpeech(text: string): string {
  let s = text
  s = s.replace(/```[\s\S]*?```/g, ' code snippet ') // fenced code
  s = s.replace(/`([^`]+)`/g, '$1') // inline code
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ') // images
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // links → link text
  s = s.replace(/[*_#>~|]+/g, ' ') // md punctuation
  s = s.replace(/^\s*[-•]\s+/gm, '') // bullet markers
  // Drop most emoji / pictographs (surrogate pairs) that TTS mispronounces.
  s = s.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}]/gu, ' ')
  s = s.replace(/\s+/g, ' ').trim()
  return s
}

/** True when the text has at least one pronounceable character. Uses the full
 *  Unicode letter/number classes so non-Latin scripts (你好, Привет, مرحبا, こんにちは)
 *  are spoken rather than silently discarded. */
export function isPronounceable(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text)
}

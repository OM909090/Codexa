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
  // Markdown punctuation — stripped surgically so we don't mangle ordinary
  // prose/identifiers. The old blanket `[*_#>~|]+` turned `snake_case` into
  // `snake case`, `a|b` into `a b`, and any mid-sentence `#`/`>` into spaces.
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, '') // ATX headings (line-leading only)
  s = s.replace(/^\s{0,3}>+\s?/gm, '') // blockquote markers (line-leading only)
  s = s.replace(/(\*\*|\*|~~)/g, '') // bold / italic / strikethrough
  s = s.replace(/\b_([^_\n]+)_\b/g, '$1') // _emphasis_ → emphasis (leaves my_var intact)
  s = s.replace(/^\s*[-•]\s+/gm, '') // bullet markers
  // Drop most emoji / pictographs (surrogate pairs) that TTS mispronounces,
  // INCLUDING their zero-width joiners, variation selectors, keycap combiners,
  // and regional-indicator/skin-tone modifiers — otherwise a stripped ZWJ emoji
  // sequence (👨‍👩‍👧) leaves behind ZWJ/VS remnants the synth still stumbles on.
  s = s.replace(
    /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u200D\uFE0E\uFE0F\u20E3]/gu,
    ' '
  )
  s = s.replace(/\s+/g, ' ').trim()
  return s
}

/** True when the text has at least one pronounceable character. Uses the full
 *  Unicode letter/number classes so non-Latin scripts (你好, Привет, مرحبا, こんにちは)
 *  are spoken rather than silently discarded. */
export function isPronounceable(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text)
}

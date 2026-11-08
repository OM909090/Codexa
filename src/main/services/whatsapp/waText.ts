/**
 * Small WhatsApp text helpers that need no dependencies.
 *
 * Surrogate-pair-safe chunking is kept here alongside outbound delivery tests;
 * moving it out of the bridge makes the outbound path independently verifiable.
 */

/** Split into ≤max UTF-16 code-unit chunks without splitting a surrogate pair. */
export function chunkByCodepoints(text: string, max: number): string[] {
  if (text.length <= max) return text ? [text] : []
  const chunks: string[] = []
  let current = ''
  for (const ch of text) {
    if (current.length + ch.length > max) {
      chunks.push(current)
      current = ''
    }
    current += ch
  }
  if (current) chunks.push(current)
  return chunks
}

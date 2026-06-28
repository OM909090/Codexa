/**
 * Token-efficiency utilities for text-first LLM interaction.
 *
 * All tool outputs are truncated before being sent to the LLM. The strategy:
 * 1. If the text is short enough, pass it through
 * 2. If too long, keep the structure (JSON keys, table headers) but trim values
 * 3. Always append a truncation notice so the LLM knows data was cut
 */

const APPROX_CHARS_PER_TOKEN = 4
const DEFAULT_MAX_CHARS = 4000

/**
 * Truncate a tool result string to fit within the model's context budget.
 * Preserves structure (keeps the beginning and end, cuts from the middle).
 */
export function truncateToolResult(text: string, maxContextTokens: number): string {
  const maxChars = Math.min(
    DEFAULT_MAX_CHARS,
    Math.floor(maxContextTokens * APPROX_CHARS_PER_TOKEN * 0.1)
  )

  if (text.length <= maxChars) return text

  const headLen = Math.floor(maxChars * 0.6)
  const tailLen = Math.floor(maxChars * 0.3)
  const head = text.slice(0, headLen)
  const tail = text.slice(text.length - tailLen)
  const omitted = text.length - headLen - tailLen
  return `${head}\n\n... [${omitted} chars omitted] ...\n\n${tail}`
}

/**
 * Format a file size as a human-readable string.
 */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)}GB`
}

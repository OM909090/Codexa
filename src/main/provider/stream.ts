import type { RawStreamEvent } from './types'

/**
 * Consumes a fetch Response body (SSE / text/event-stream) and yields parsed
 * Anthropic stream events. Frames look like:
 *   event: content_block_delta
 *   data: {"type":"content_block_delta","index":0,"delta":{...}}
 *   (blank line terminates the frame)
 */
const MAX_SSE_BUFFER = 10 * 1024 * 1024 // 10MB

export async function* parseSSE(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<RawStreamEvent> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  try {
    while (true) {
      let done: boolean
      let value: Uint8Array | undefined
      try {
        ({ done, value } = await reader.read())
      } catch (err) {
        // Stream read failure (connection drop, abort, etc.)
        console.error('[provider] SSE stream read error:', err)
        break
      }
      if (done) break
      try {
        buffer += decoder.decode(value, { stream: true })
      } catch (err) {
        console.error('[provider] SSE decode error:', err)
        break
      }
      if (buffer.length > MAX_SSE_BUFFER) throw new Error('SSE buffer overflow')

      let sep: number
      while ((sep = indexOfSeparator(buffer)) !== -1) {
        const frame = buffer.slice(0, sep.valueOf())
        buffer = buffer.slice(sep + separatorLength(buffer, sep))
        const event = parseFrame(frame)
        if (event) yield event
      }
    }
  } finally {
    reader.releaseLock()
  }
}

function indexOfSeparator(buf: string): number {
  const a = buf.indexOf('\n\n')
  const b = buf.indexOf('\r\n\r\n')
  if (a === -1) return b
  if (b === -1) return a
  return Math.min(a, b)
}
function separatorLength(buf: string, at: number): number {
  return buf.startsWith('\r\n\r\n', at) ? 4 : 2
}

function parseFrame(frame: string): RawStreamEvent | null {
  let data: string | null = null
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      const chunk = line.slice(5).trimStart()
      data = data === null ? chunk : data + chunk
    }
  }
  if (!data || data === '[DONE]') return null
  try {
    return JSON.parse(data) as RawStreamEvent
  } catch {
    return null
  }
}

/**
 * SSE (Server-Sent Events) parsing for OpenAI-compatible streaming responses.
 *
 * Decodes a byte stream into parsed JSON objects, one per `data: {...}` line,
 * stopping cleanly on the `data: [DONE]` sentinel. Handles arbitrary chunk
 * boundaries by buffering partial lines across reads.
 */
import { createLogger } from '@shared/logger'

const log = createLogger('provider:sse')

/** Cap on a single un-terminated SSE line before we treat the stream as broken.
 *  Measured in UTF-16 code units (`String.length`), not raw bytes — for a
 *  multibyte body the true byte size is up to ~3× larger, so this is a
 *  conservative over-approximation of the intended 8 MiB ceiling, which is
 *  exactly what we want for a "runaway line" guard (it will still trip on any
 *  genuinely unbounded stream). */
const MAX_SSE_BUFFER_CHARS = 8 * 1024 * 1024

/** Rate limit for malformed-JSON warnings so a persistently broken/hostile
 *  stream can't flood the log — at most one line per this interval. */
const MALFORMED_LOG_INTERVAL_MS = 2_000
let lastMalformedLogAt = 0
let malformedSinceLastLog = 0

function noteMalformed(data: string): void {
  malformedSinceLastLog++
  const now = Date.now()
  if (now - lastMalformedLogAt < MALFORMED_LOG_INTERVAL_MS) return
  const suppressed = malformedSinceLastLog - 1
  const preview = data.length > 120 ? `${data.slice(0, 120)}…` : data
  log.warn(
    `skipping malformed SSE JSON fragment${suppressed > 0 ? ` (+${suppressed} more suppressed)` : ''}: ${preview}`
  )
  lastMalformedLogAt = now
  malformedSinceLastLog = 0
}

/** Pull successive Uint8Array chunks from either a web ReadableStream or a Node Readable. */
async function* readChunks(
  body: ReadableStream<Uint8Array> | NodeJS.ReadableStream
): AsyncGenerator<Uint8Array> {
  // Web ReadableStream (global fetch on Node 18+/Electron returns this).
  if (typeof (body as ReadableStream<Uint8Array>).getReader === 'function') {
    const reader = (body as ReadableStream<Uint8Array>).getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) yield value
      }
    } finally {
      // Cancel (not just release) so an early break — the consumer stopping
      // iteration, e.g. on abort — actually tears down the underlying socket
      // instead of leaving it half-read and the connection lingering.
      try {
        await reader.cancel()
      } catch (err) {
        // Already closed / errored. Absorbed so it can never mask the real
        // stream error the caller is about to surface.
        void err
      }
      reader.releaseLock()
    }
    return
  }

  // Node.js Readable stream (async-iterable of Buffer/Uint8Array/string).
  for await (const chunk of body as NodeJS.ReadableStream) {
    if (typeof chunk === 'string') {
      yield new TextEncoder().encode(chunk)
    } else {
      yield chunk as Uint8Array
    }
  }
}

/**
 * Decode an SSE byte stream into parsed JSON objects from each `data:` line.
 * Stops on `data: [DONE]`. Non-JSON or non-data lines are skipped.
 */
export async function* parseSSE(
  body: ReadableStream<Uint8Array> | NodeJS.ReadableStream
): AsyncGenerator<unknown> {
  const decoder = new TextDecoder()
  let buffer = ''

  for await (const chunk of readChunks(body)) {
    buffer += decoder.decode(chunk, { stream: true })

    // Guard against a stream that never emits a newline (malformed/hostile
    // endpoint): the line buffer would otherwise grow without bound. If it
    // exceeds the cap with no line break, abandon the stream.
    if (buffer.length > MAX_SSE_BUFFER_CHARS && buffer.indexOf('\n') === -1) {
      throw new Error(`SSE line exceeded ${MAX_SSE_BUFFER_CHARS} chars without a newline`)
    }

    // Process complete lines; keep the trailing partial line in the buffer.
    let newlineIndex: number
    while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
      const rawLine = buffer.slice(0, newlineIndex)
      buffer = buffer.slice(newlineIndex + 1)

      const line = rawLine.replace(/\r$/, '').trim()
      if (line === '' || !line.startsWith('data:')) continue

      const data = line.slice('data:'.length).trim()
      if (data === '[DONE]') return
      if (data === '') continue

      try {
        yield JSON.parse(data)
      } catch (err) {
        // Keep consuming the stream, but surface the fact that a fragment was
        // dropped (rate-limited) — silent skips hide real provider/proxy bugs.
        void err
        noteMalformed(data)
      }
    }
  }

  // Flush any bytes held back by the streaming decoder (a multi-byte char split
  // across the final chunk boundary), then process any trailing buffered line.
  buffer += decoder.decode()
  const tail = buffer.replace(/\r$/, '').trim()
  if (tail.startsWith('data:')) {
    const data = tail.slice('data:'.length).trim()
    if (data !== '' && data !== '[DONE]') {
      try {
        yield JSON.parse(data)
      } catch (err) {
        void err
        noteMalformed(data)
      }
    }
  }
}

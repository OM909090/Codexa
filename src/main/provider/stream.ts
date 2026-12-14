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
  log.warn(
    `skipping malformed SSE JSON fragment (${data.length} characters)${suppressed > 0 ? ` (+${suppressed} more suppressed)` : ''}`
  )
  lastMalformedLogAt = now
  malformedSinceLastLog = 0
}

/**
 * How long the stream may go with NO bytes arriving before it is treated as dead.
 *
 * Deliberately an IDLE deadline, not a total one. `ProviderGateway.fetchChat`
 * bounds only header acquisition (time-to-first-byte) on purpose, so that a
 * legitimately long generation is never truncated — but that left the BODY
 * unbounded, so a provider or proxy that sent headers and then stalled forever
 * produced a turn that hung indefinitely: no text, no error, and one of the
 * global provider-concurrency permits held for the whole time
 * (`ProviderSemaphore` only releases on completion or abort). An idle timer keeps
 * the long-generation guarantee — every delta resets it — while still bounding a
 * stream that has genuinely stopped producing.
 *
 * 90s is far above any normal inter-token gap, including a slow reasoning model's
 * pause before its first visible token, which the header timeout does not cover.
 */
const STREAM_IDLE_TIMEOUT_MS = 90_000

/**
 * Longest a stream may keep delivering bytes WITHOUT a single `data:` event.
 *
 * SSE comment lines (`: keep-alive`, `: OPENROUTER PROCESSING`) arrive as bytes
 * and reset the idle deadline above. A relay whose upstream had died but whose
 * keep-alive loop kept running therefore held the turn, and its concurrency
 * slot, forever. This bounds that case. It is generous on purpose: some
 * reasoning models think for minutes before their first token while a relay
 * keeps the connection warm.
 */
export const STREAM_NO_DATA_TIMEOUT_MS = 10 * 60_000

/**
 * A provider stream stopped producing. Typed so the adapters can report it as a
 * NETWORK failure (a resumable transport problem) instead of an unclassified
 * error string.
 */
export class ProviderStreamStallError extends Error {
  readonly code = 'STREAM_STALLED'
  constructor(message: string) {
    super(message)
    this.name = 'ProviderStreamStallError'
  }
}

/** Reject if `p` does not settle within `ms`; the timer is always cleared. */
function withIdleDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new ProviderStreamStallError(`provider stream stalled — no data for ${Math.round(ms / 1000)}s`)),
      ms
    )
  })
  return Promise.race([p, deadline]).finally(() => {
    if (timer) clearTimeout(timer)
  })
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
        // Each individual read is bounded, so the clock resets on every chunk:
        // a stream that keeps producing is never interrupted, one that stops is.
        // A throw here propagates to the caller's catch, which turns it into a
        // visible `{type:'error'}` — and the `finally` below cancels the reader,
        // tearing down the socket and releasing the concurrency permit.
        const { done, value } = await withIdleDeadline(reader.read(), STREAM_IDLE_TIMEOUT_MS)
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
      yield chunk
    }
  }
}

/**
 * Decode an SSE byte stream into parsed JSON objects from each `data:` line.
 * Stops on `data: [DONE]`. Non-JSON or non-data lines are skipped.
 */
export async function* parseSSE(
  body: ReadableStream<Uint8Array> | NodeJS.ReadableStream,
  integrity?: { done: boolean; malformed: boolean }
): AsyncGenerator<unknown> {
  const decoder = new TextDecoder()
  let buffer = ''
  // Last time a `data:` line arrived. Comments and blank lines do not count.
  let lastDataAt = Date.now()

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
      lastDataAt = Date.now()

      const data = line.slice('data:'.length).trim()
      if (data === '[DONE]') {
        if (integrity) integrity.done = true
        return
      }
      if (data === '') continue

      try {
        yield JSON.parse(data)
      } catch (err) {
        // Keep consuming the stream, but surface the fact that a fragment was
        // dropped (rate-limited) — silent skips hide real provider/proxy bugs.
        void err
        if (integrity) integrity.malformed = true
        noteMalformed(data)
      }
    }

    // Bytes are still arriving (so the idle deadline keeps resetting), but only
    // keep-alive comments: the upstream behind the relay may be gone.
    if (Date.now() - lastDataAt > STREAM_NO_DATA_TIMEOUT_MS) {
      throw new ProviderStreamStallError(
        `provider stream stalled — only keep-alives, no data for ${Math.round(STREAM_NO_DATA_TIMEOUT_MS / 60_000)} min`
      )
    }
  }

  // Flush any bytes held back by the streaming decoder (a multi-byte char split
  // across the final chunk boundary), then process any trailing buffered line.
  buffer += decoder.decode()
  const tail = buffer.replace(/\r$/, '').trim()
  if (tail.startsWith('data:')) {
    const data = tail.slice('data:'.length).trim()
    if (data === '[DONE]' && integrity) integrity.done = true
    if (data !== '' && data !== '[DONE]') {
      try {
        yield JSON.parse(data)
      } catch (err) {
        void err
        if (integrity) integrity.malformed = true
        noteMalformed(data)
      }
    }
  }
}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseSSE } from '../main/provider/stream'
import { parseOpenAIStream } from '../main/provider/openai'
import type { ProviderStreamEvent } from '../main/contracts'

/**
 * STREAM IDLE DEADLINE
 * ────────────────────
 * `ProviderGateway.fetchChat` bounds only header acquisition (time-to-first-byte)
 * — deliberately, so a legitimately long generation is never truncated. But that
 * left the BODY completely unbounded: a provider or proxy that sent headers and
 * then stalled forever produced a turn that hung indefinitely with no text and no
 * error, while holding one of the global provider-concurrency permits for the
 * whole time (`ProviderSemaphore` releases only on completion or abort). With the
 * default of 6 permits, six such stalls freeze every future request.
 *
 * The fix is an IDLE deadline in the byte reader, not a total one: every chunk
 * resets the clock, so a slow-but-alive stream is untouched and only a genuinely
 * dead one is cut. These tests use fake timers, so they assert the real behaviour
 * without waiting 90 seconds.
 */

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

/** A stream that emits `chunks`, then never produces again and never closes. */
function stallAfter(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  let i = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) {
        controller.enqueue(enc.encode(chunks[i] as string))
        i++
        return
      }
      // Never resolve: models a provider that holds the socket open silently.
      return new Promise<void>(() => undefined)
    }
  })
}

/** A stream that keeps producing on a fixed interval, forever-ish. */
function drip(chunks: string[], gapMs: number): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  let i = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (i >= chunks.length) {
        controller.close()
        return
      }
      await vi.advanceTimersByTimeAsync(gapMs)
      controller.enqueue(enc.encode(chunks[i] as string))
      i++
    }
  })
}

const textFrame = (t: string): string => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n`

describe('parseSSE — a stalled body is cut, not held forever', () => {
  it('throws once the idle deadline passes with no data', async () => {
    const it2 = parseSSE(stallAfter(['data: {"n":1}\n']))
    // First frame arrives normally.
    await expect(it2.next()).resolves.toMatchObject({ value: { n: 1 } })
    // Then nothing. Before the deadline, the read is still pending.
    const pending = it2.next()
    let settled = false
    void pending.then(
      () => (settled = true),
      () => (settled = true)
    )
    await vi.advanceTimersByTimeAsync(89_000)
    expect(settled).toBe(false)
    // Past the deadline it rejects with an explanatory message.
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(pending).rejects.toThrow(/stalled/i)
  })

  it('does NOT cut a slow-but-alive stream (the clock resets per chunk)', async () => {
    // 60s between chunks is under the 90s idle budget, and the TOTAL elapsed time
    // (180s) is far over it — which is exactly the case a total deadline would
    // have broken and an idle deadline must not.
    const out: unknown[] = []
    for await (const v of parseSSE(drip(['data: {"n":1}\n', 'data: {"n":2}\n', 'data: {"n":3}\n'], 60_000))) {
      out.push(v)
    }
    expect(out).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }])
  })
})

describe('parseOpenAIStream — a stall surfaces as an ERROR event, not a silent hang', () => {
  it('emits {type:error} rather than stopping cleanly', async () => {
    const events: ProviderStreamEvent[] = []
    const consume = (async () => {
      for await (const ev of parseOpenAIStream(stallAfter([textFrame('partial answer')]))) events.push(ev)
    })()
    await vi.advanceTimersByTimeAsync(95_000)
    await consume

    // The partial text that really was produced is still delivered …
    expect(events.filter((e) => e.type === 'text').map((e) => e.text)).toEqual(['partial answer'])
    // … and the turn ends in an error the user can see, NOT a clean `stop` that
    // would present a truncated answer as complete.
    const last = events.at(-1)
    expect(last?.type).toBe('error')
    expect(last?.message).toMatch(/stalled/i)
    expect(events.some((e) => e.type === 'stop')).toBe(false)
  })
})

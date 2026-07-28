import { describe, expect, it } from 'vitest'
import { parseSSE } from '../main/provider/stream'
import { parseOpenAIStream } from '../main/provider/openai'
import type { ProviderStreamEvent } from '../main/contracts'

// ── Provider stream resilience (failure injection) ───────────────────────────
//
// The SSE parser and OpenAI-compatible consumer sit directly on untrusted
// provider/proxy output. These tests inject the fault shapes a hostile or buggy
// endpoint can produce — malformed JSON, a mid-stream transport error, an abort,
// and an unbounded newline-less body — and assert the stream degrades safely
// (skip / structured error / clean stop / bounded) instead of crashing the turn.

/** Build a web ReadableStream that emits the given string chunks as UTF-8 bytes. */
function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  let i = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) {
        controller.enqueue(enc.encode(chunks[i]!))
        i++
      } else {
        controller.close()
      }
    }
  })
}

/** A ReadableStream that emits some chunks, then errors mid-flight. */
function streamThatErrors(chunks: string[], message: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  let i = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) {
        controller.enqueue(enc.encode(chunks[i]!))
        i++
      } else {
        controller.error(new Error(message))
      }
    }
  })
}

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const v of it) out.push(v)
  return out
}

describe('parseSSE fault handling', () => {
  it('skips a malformed JSON fragment but keeps parsing the rest of the stream', async () => {
    const parsed = await collect(
      parseSSE(
        streamOf([
          'data: {"n":1}\n',
          'data: {not valid json}\n',
          'data: {"n":2}\n',
          'data: [DONE]\n'
        ])
      )
    )
    // The bad fragment is dropped; the two valid objects still come through.
    expect(parsed).toEqual([{ n: 1 }, { n: 2 }])
  })

  it('stops cleanly at the [DONE] sentinel and ignores anything after it', async () => {
    const parsed = await collect(
      parseSSE(streamOf(['data: {"n":1}\n', 'data: [DONE]\n', 'data: {"n":99}\n']))
    )
    expect(parsed).toEqual([{ n: 1 }])
  })

  it('reassembles a JSON object split across chunk boundaries', async () => {
    const parsed = await collect(parseSSE(streamOf(['data: {"hel', 'lo":', ' "world"}\n', 'data: [DONE]\n'])))
    expect(parsed).toEqual([{ hello: 'world' }])
  })

  it('ignores non-data SSE lines (comments, event: lines, blank lines)', async () => {
    const parsed = await collect(
      parseSSE(streamOf([': keep-alive\n', 'event: ping\n', '\n', 'data: {"ok":true}\n', 'data: [DONE]\n']))
    )
    expect(parsed).toEqual([{ ok: true }])
  })

  it('throws on an unbounded newline-less body (runaway-line guard)', async () => {
    // A single "data:" line that never terminates: > 8 MiB of chars, no newline.
    const huge = 'data: ' + 'x'.repeat(9 * 1024 * 1024)
    await expect(collect(parseSSE(streamOf([huge])))).rejects.toThrow(/without a newline/)
  })
})

describe('parseOpenAIStream fault handling', () => {
  it('surfaces a mid-stream transport error as a structured error event (no throw)', async () => {
    const events = await collect(
      parseOpenAIStream(
        streamThatErrors(['data: {"choices":[{"delta":{"content":"hi"}}]}\n'], 'socket hangup')
      )
    )
    // The partial text arrives, then the failure is reported as an error event —
    // the async generator must NOT throw out to the orchestrator.
    expect(events).toContainEqual({ type: 'text', text: 'hi' })
    // ProviderStreamEvent is a flat interface (not a discriminated union), so
    // `message` is a plain optional field — no Extract narrowing needed.
    const err = events.find((e) => e.type === 'error') as ProviderStreamEvent | undefined
    expect(err).toBeDefined()
    expect(err?.message).toMatch(/socket hangup/)
  })

  it('treats an abort as a clean stop, not an error', async () => {
    const ctrl = new AbortController()
    ctrl.abort()
    const events = await collect(
      parseOpenAIStream(streamThatErrors([], 'aborted-by-signal'), ctrl.signal)
    )
    // Aborted turns end with a stop and no error event.
    expect(events.some((e) => e.type === 'error')).toBe(false)
    expect(events.at(-1)).toEqual({ type: 'stop' })
  })

  it('parses text, tool-call and usage chunks into the correct internal events', async () => {
    const events = await collect(
      parseOpenAIStream(
        streamOf([
          'data: {"choices":[{"delta":{"content":"Hello"}}]}\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"search"}}]}}]}\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"q\\":1}"}}]}}]}\n',
          'data: {"usage":{"prompt_tokens":10,"completion_tokens":5}}\n',
          'data: [DONE]\n'
        ])
      )
    )
    expect(events).toContainEqual({ type: 'text', text: 'Hello' })
    expect(events).toContainEqual({ type: 'tool_use', toolId: 'call_1', toolName: 'search' })
    // The id is carried on the ARGUMENT deltas too (Wave 3.2), so a consumer never
    // has to infer which parallel call a fragment belongs to.
    expect(events).toContainEqual({ type: 'tool_input', toolId: 'call_1', inputJson: '{"q":1}' })
    expect(events).toContainEqual({
      type: 'usage',
      usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, reasoningTokens: 0 }
    })
    expect(events.at(-1)).toEqual({ type: 'stop' })
  })

  it('tolerates chunks with missing/empty choices without crashing', async () => {
    const events = await collect(
      parseOpenAIStream(
        streamOf([
          'data: {}\n',
          'data: {"choices":[]}\n',
          'data: {"choices":[{"delta":{}}]}\n',
          'data: {"choices":[{"delta":{"content":"ok"}}]}\n',
          'data: [DONE]\n'
        ])
      )
    )
    // Only the one real text delta is emitted; the empty shapes are skipped.
    expect(events.filter((e) => e.type === 'text')).toEqual([{ type: 'text', text: 'ok' }])
    expect(events.at(-1)).toEqual({ type: 'stop' })
  })
})

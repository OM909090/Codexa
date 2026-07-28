import { describe, it, expect } from 'vitest'
import { parseOpenAIStream } from '../main/provider/openai'
import type { ProviderStreamEvent } from '../main/contracts'

/**
 * Wave 3.2 — parallel tool-call arguments must not cross-contaminate.
 *
 * OpenAI-compatible providers stream argument fragments for SEVERAL parallel
 * calls in one response, identified only by `tool_calls[].index`, and they freely
 * alternate between indices mid-stream. The parser used to emit `tool_input` with
 * NO id, and both consumers appended each fragment to the most recently started
 * call — so with two calls in flight, tool 0's arguments were written onto tool 1.
 *
 * The failure mode is what makes this the worst kind of bug: nothing errors. The
 * agent executes a real tool with someone else's arguments, confidently. A
 * `delete_file` that receives another call's path does exactly what it is told.
 */

/** Feed pre-split SSE lines as a byte stream. */
function streamOf(lines: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const l of lines) controller.enqueue(enc.encode(l))
      controller.close()
    }
  })
}

async function collect(it: AsyncIterable<ProviderStreamEvent>): Promise<ProviderStreamEvent[]> {
  const out: ProviderStreamEvent[] = []
  for await (const e of it) out.push(e)
  return out
}

/** Reassemble arguments the way the orchestrator does: route by id, falling back
 *  to the newest call when the provider gave none. Mirrors Orchestrator's
 *  `case 'tool_input'` and SubAgentService's equivalent. */
function reassemble(events: ProviderStreamEvent[]): Array<{ id: string; name: string; inputJson: string }> {
  const pending: Array<{ id: string; name: string; inputJson: string }> = []
  for (const ev of events) {
    if (ev.type === 'tool_use') {
      pending.push({ id: ev.toolId ?? `tool_${pending.length}`, name: ev.toolName ?? '', inputJson: '' })
    } else if (ev.type === 'tool_input' && ev.inputJson) {
      const target = ev.toolId
        ? (pending.find((p) => p.id === ev.toolId) ?? pending[pending.length - 1])
        : pending[pending.length - 1]
      if (target) target.inputJson += ev.inputJson
    }
  }
  return pending
}

describe('parallel tool-call argument routing', () => {
  it('keeps INTERLEAVED argument deltas with their own call', async () => {
    // Two calls announced, then their argument fragments alternate — the shape
    // that silently swapped arguments before every `tool_input` carried an id.
    const events = await collect(
      parseOpenAIStream(
        streamOf([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"read_file"}}]}}]}\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_b","function":{"name":"delete_file"}}]}}]}\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"path\\":\\"/keep"}}]}}]}\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":"{\\"path\\":\\"/tmp"}}]}}]}\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":".md\\"}"}}]}}]}\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":"/scratch\\"}"}}]}}]}\n',
          'data: [DONE]\n'
        ])
      )
    )

    // Every argument delta names its call.
    const inputs = events.filter((e) => e.type === 'tool_input')
    expect(inputs.length).toBeGreaterThan(0)
    for (const i of inputs) expect(i.toolId).toBeTruthy()

    const calls = reassemble(events)
    expect(calls.map((c) => [c.name, c.inputJson])).toEqual([
      ['read_file', '{"path":"/keep.md"}'],
      ['delete_file', '{"path":"/tmp/scratch"}']
    ])
  })

  it('reassembles correctly even when the deltas arrive strictly out of order', async () => {
    const events = await collect(
      parseOpenAIStream(
        streamOf([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c0","function":{"name":"t0"}}]}}]}\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"c1","function":{"name":"t1"}}]}}]}\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":2,"id":"c2","function":{"name":"t2"}}]}}]}\n',
          // Reverse order, one character at a time.
          'data: {"choices":[{"delta":{"tool_calls":[{"index":2,"function":{"arguments":"C"}}]}}]}\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"A"}}]}}]}\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":"B"}}]}}]}\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":"B"}}]}}]}\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"A"}}]}}]}\n',
          'data: [DONE]\n'
        ])
      )
    )
    const calls = reassemble(events)
    expect(calls.map((c) => [c.id, c.inputJson])).toEqual([
      ['c0', 'AA'],
      ['c1', 'BB'],
      ['c2', 'C']
    ])
  })

  it('buffers arguments that arrive BEFORE the name and still attributes them', async () => {
    // A provider may send arguments before it sends the function name; those are
    // buffered and flushed with the tool_use, so they must carry the same id.
    const events = await collect(
      parseOpenAIStream(
        streamOf([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_x","function":{"arguments":"{\\"a\\":1}"}}]}}]}\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"probe"}}]}}]}\n',
          'data: [DONE]\n'
        ])
      )
    )
    const calls = reassemble(events)
    expect(calls).toEqual([{ id: 'call_x', name: 'probe', inputJson: '{"a":1}' }])
    for (const i of events.filter((e) => e.type === 'tool_input')) expect(i.toolId).toBe('call_x')
  })

  it('still works when a provider supplies no id at all (graceful degradation)', async () => {
    // Single call, no id: the fallback to "newest pending" must keep working, so
    // an adapter that cannot supply an id loses attribution but never arguments.
    const events = await collect(
      parseOpenAIStream(
        streamOf([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"solo"}}]}}]}\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"ok\\":true}"}}]}}]}\n',
          'data: [DONE]\n'
        ])
      )
    )
    const calls = reassemble(events)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.name).toBe('solo')
    expect(calls[0]?.inputJson).toBe('{"ok":true}')
  })
})

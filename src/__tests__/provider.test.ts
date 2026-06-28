import { describe, it, expect, vi, afterEach } from 'vitest'
import { ProviderClient } from '../main/provider/ProviderClient'
import type { ProviderStreamEvent } from '../main/provider/types'

const cfg = {
  baseURL: 'https://openrouter.ai/api/v1',
  messagesPath: '/messages',
  apiKey: 'test-key',
  model: 'anthropic/claude-sonnet-4',
  maxTokens: 1024,
  temperature: 0
}

function sseFrames(...objs: object[]): string {
  return objs.map((o) => `event: ${(o as { type: string }).type}\ndata: ${JSON.stringify(o)}\n\n`).join('')
}

/** A ReadableStream that emits the SSE text in arbitrary byte chunks (to
    exercise the parser's cross-chunk buffering). */
function streamFrom(text: string, chunkSize = 7): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text)
  let i = 0
  return new ReadableStream({
    pull(controller) {
      if (i >= bytes.length) return controller.close()
      controller.enqueue(bytes.slice(i, i + chunkSize))
      i += chunkSize
    }
  })
}

function mockFetch(sse: string, ok = true, status = 200) {
  global.fetch = vi.fn(async () =>
    ok
      ? ({ ok: true, status, body: streamFrom(sse) } as unknown as Response)
      : ({ ok: false, status, body: null, text: async () => sse } as unknown as Response)
  ) as typeof fetch
}

afterEach(() => vi.restoreAllMocks())

describe('ProviderClient.streamMessage', () => {
  it('assembles streamed text and final message', async () => {
    const sse = sseFrames(
      { type: 'message_start', message: { id: 'msg_1', model: 'anthropic/claude-sonnet-4', usage: { input_tokens: 10, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ', world' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: 'message_stop' }
    )
    mockFetch(sse)

    const client = new ProviderClient(cfg)
    const events: ProviderStreamEvent[] = []
    for await (const ev of client.streamMessage({ messages: [{ role: 'user', content: 'hi' }] })) {
      events.push(ev)
    }

    const text = events.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text).join('')
    expect(text).toBe('Hello, world')

    const stop = events.find((e) => e.type === 'message_stop') as Extract<ProviderStreamEvent, { type: 'message_stop' }>
    expect(stop).toBeDefined()
    expect(stop.message.stop_reason).toBe('end_turn')
    expect(stop.message.content[0]).toEqual({ type: 'text', text: 'Hello, world' })
    expect(stop.message.usage.output_tokens).toBe(5)
  })

  it('surfaces HTTP errors as an error event', async () => {
    mockFetch('{"error":{"message":"bad model"}}', false, 400)
    const client = new ProviderClient(cfg)
    const events: ProviderStreamEvent[] = []
    for await (const ev of client.streamMessage({ messages: [{ role: 'user', content: 'hi' }] })) {
      events.push(ev)
    }
    expect(events.some((e) => e.type === 'error')).toBe(true)
  })

  it('translates an OpenAI-style stream into the same events (non-Anthropic model)', async () => {
    // OpenAI Chat Completions SSE: text then a tool call, finishing with tool_calls.
    const sse = [
      { id: 'chatcmpl-1', model: 'openai/gpt-4o', choices: [{ delta: { role: 'assistant', content: 'Let me check' }, finish_reason: null }] },
      { id: 'chatcmpl-1', model: 'openai/gpt-4o', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'get_weather', arguments: '{"city":' } }] }, finish_reason: null }] },
      { id: 'chatcmpl-1', model: 'openai/gpt-4o', choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] }, finish_reason: null }] },
      { id: 'chatcmpl-1', model: 'openai/gpt-4o', choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 12, completion_tokens: 7 } }
    ]
      .map((o) => `data: ${JSON.stringify(o)}\n\n`)
      .join('') + 'data: [DONE]\n\n'

    mockFetch(sse)
    const client = new ProviderClient({ ...cfg, model: 'openai/gpt-4o' })
    const events: ProviderStreamEvent[] = []
    for await (const ev of client.streamMessage({ model: 'openai/gpt-4o', messages: [{ role: 'user', content: 'weather?' }] })) {
      events.push(ev)
    }

    const text = events.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text).join('')
    expect(text).toBe('Let me check')

    const stop = events.find((e) => e.type === 'message_stop') as Extract<ProviderStreamEvent, { type: 'message_stop' }>
    expect(stop).toBeDefined()
    expect(stop.message.stop_reason).toBe('tool_use')
    const toolUse = stop.message.content.find((b) => b.type === 'tool_use') as { type: 'tool_use'; name: string; input: Record<string, unknown> }
    expect(toolUse).toBeDefined()
    expect(toolUse.name).toBe('get_weather')
    expect(toolUse.input).toEqual({ city: 'Paris' })
    expect(stop.message.usage.input_tokens).toBe(12)
    expect(stop.message.usage.output_tokens).toBe(7)
  })

  it('emits a synthetic message_stop if the stream ends early', async () => {
    const sse = sseFrames(
      { type: 'message_start', message: { id: 'msg_2', model: 'm', usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } }
    )
    mockFetch(sse)
    const client = new ProviderClient(cfg)
    const events: ProviderStreamEvent[] = []
    for await (const ev of client.streamMessage({ messages: [{ role: 'user', content: 'hi' }] })) {
      events.push(ev)
    }
    const stop = events.find((e) => e.type === 'message_stop') as Extract<ProviderStreamEvent, { type: 'message_stop' }>
    expect(stop).toBeDefined()
    expect((stop.message.content[0] as { text: string }).text).toBe('partial')
  })

  // L-4: when the stream ends mid-tool-use (no explicit message_stop, but
  // the last content_block is a tool_use), the synthesised message_stop
  // must keep stop_reason='tool_use' so the orchestrator enters the
  // tool-execution phase.
  it('synthetic message_stop preserves tool_use when stream ends mid-tool-call', async () => {
    const sse = sseFrames(
      { type: 'message_start', message: { id: 'msg_3', model: 'm', usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call_x', name: 'read_file', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"/tmp"}' } }
    )
    mockFetch(sse)
    const client = new ProviderClient(cfg)
    const events: ProviderStreamEvent[] = []
    for await (const ev of client.streamMessage({ messages: [{ role: 'user', content: 'read' }] })) {
      events.push(ev)
    }
    const stop = events.find((e) => e.type === 'message_stop') as Extract<ProviderStreamEvent, { type: 'message_stop' }>
    expect(stop).toBeDefined()
    expect(stop.message.stop_reason).toBe('tool_use')
  })
})

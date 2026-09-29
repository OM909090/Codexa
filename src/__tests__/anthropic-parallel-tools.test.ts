import { describe, expect, it } from 'vitest'
import { parseAnthropicStream } from '../main/provider/anthropic'
import type { ProviderStreamEvent } from '../main/contracts'

/**
 * PARALLEL / BATCHED TOOL CALLS ON THE ANTHROPIC WIRE MUST KEEP THEIR ARGS
 * ───────────────────────────────────────────────────────────────────────
 * Canonical Anthropic streams a tool_use block as `content_block_start` with
 * `input: {}` followed by `input_json_delta` chunks carrying the real arguments.
 * But some Anthropic-COMPATIBLE gateways (a Claude-over-proxy `/messages`
 * endpoint — e.g. the local `kr/…` proxy) deliver a tool's COMPLETE arguments
 * INLINE on the block-start `input` object and send NO delta — most visibly for
 * PARALLEL tool calls emitted in one turn.
 *
 * The parser built arguments ONLY from `input_json_delta`, so those inline-input
 * blocks arrived with EMPTY arguments (run_command → "Provide `command`",
 * read_file → "Provide `path`") or, when a stray delta also arrived, as invalid
 * concatenated JSON — while a single (delta-streamed) call worked. The fix reads
 * the inline `input` and ignores that block's redundant deltas.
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

/**
 * Reconstruct each tool call's argument JSON from the emitted events EXACTLY as
 * the orchestrator's `streamTurn` does: a `tool_use` opens a call (by id) and
 * every `tool_input` is appended to the call named by its `toolId` (falling back
 * to the newest open call). Returns the parsed input per call, in order.
 */
function callsFrom(events: ProviderStreamEvent[]): Array<{ id: string; name: string; input: unknown }> {
  const order: string[] = []
  const name = new Map<string, string>()
  const raw = new Map<string, string>()
  for (const e of events) {
    if (e.type === 'tool_use') {
      const id = e.toolId ?? `tool_${order.length}`
      order.push(id)
      name.set(id, e.toolName ?? '')
      raw.set(id, '')
    } else if (e.type === 'tool_input') {
      const id = e.toolId ?? order[order.length - 1]
      if (id !== undefined) raw.set(id, (raw.get(id) ?? '') + (e.inputJson ?? ''))
    }
  }
  return order.map((id) => {
    const json = raw.get(id) ?? ''
    let input: unknown
    // Mirror the orchestrator's parseInput: empty ⇒ {}, else JSON.parse (throws
    // here on invalid — a thrown parse is exactly the "arguments were not valid
    // JSON" failure the bug produced).
    if (!json.trim()) input = {}
    else input = JSON.parse(json)
    return { id, name: name.get(id) ?? '', input }
  })
}

describe('Anthropic wire — batched tool calls with INLINE block-start input', () => {
  // Three parallel tool calls, each carrying its COMPLETE arguments inline on
  // content_block_start.input and NO input_json_delta — the proxy shape that
  // produced the "batched calls lose their arguments" bug.
  const INLINE_BATCH = [
    'data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Running the checks in parallel."}}\n',
    'data: {"type":"content_block_stop","index":0}\n',
    'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"run_command","input":{"command":"ls -la"}}}\n',
    'data: {"type":"content_block_stop","index":1}\n',
    'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_2","name":"search_files","input":{"query":"TODO","path":"src"}}}\n',
    'data: {"type":"content_block_stop","index":2}\n',
    'data: {"type":"content_block_start","index":3,"content_block":{"type":"tool_use","id":"toolu_3","name":"read_file","input":{"path":"src/a.ts"}}}\n',
    'data: {"type":"content_block_stop","index":3}\n',
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n',
    'data: {"type":"message_stop"}\n'
  ]

  it('gives every batched call its OWN complete arguments', async () => {
    const calls = callsFrom(await collect(parseAnthropicStream(streamOf(INLINE_BATCH))))
    expect(calls.map((c) => c.name)).toEqual(['run_command', 'search_files', 'read_file'])
    expect(calls[0]!.input).toEqual({ command: 'ls -la' })
    expect(calls[1]!.input).toEqual({ query: 'TODO', path: 'src' })
    expect(calls[2]!.input).toEqual({ path: 'src/a.ts' })
  })

  it('no call is left with empty arguments', async () => {
    const calls = callsFrom(await collect(parseAnthropicStream(streamOf(INLINE_BATCH))))
    for (const c of calls) expect(Object.keys(c.input as object).length).toBeGreaterThan(0)
  })

  it('a redundant delta after an inline-complete block does not corrupt the JSON', async () => {
    // Some proxies send BOTH the complete inline input AND a (duplicate) delta.
    // The delta must be ignored, not concatenated into invalid JSON.
    const withDupDelta = [
      'data: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_a","name":"run_command","input":{"command":"pwd"}}}\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"command\\":\\"pwd\\"}"}}\n',
      'data: {"type":"content_block_stop","index":0}\n',
      'data: {"type":"message_stop"}\n'
    ]
    const calls = callsFrom(await collect(parseAnthropicStream(streamOf(withDupDelta))))
    expect(calls).toHaveLength(1)
    expect(calls[0]!.input).toEqual({ command: 'pwd' }) // not '{"command":"pwd"}{"command":"pwd"}'
  })
})

describe('Anthropic wire — canonical streamed-delta path is unchanged', () => {
  it('a single call streamed as input_json_delta still reconstructs', async () => {
    const streamed = [
      'data: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_x","name":"read_file","input":{}}}\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\\"b.ts\\"}"}}\n',
      'data: {"type":"content_block_stop","index":0}\n',
      'data: {"type":"message_stop"}\n'
    ]
    const calls = callsFrom(await collect(parseAnthropicStream(streamOf(streamed))))
    expect(calls).toHaveLength(1)
    expect(calls[0]!.input).toEqual({ path: 'b.ts' })
  })

  it('multiple calls streamed as deltas each keep their own args', async () => {
    const streamed = [
      'data: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file","input":{}}}\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.ts\\"}"}}\n',
      'data: {"type":"content_block_stop","index":0}\n',
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_2","name":"read_file","input":{}}}\n',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"b.ts\\"}"}}\n',
      'data: {"type":"content_block_stop","index":1}\n',
      'data: {"type":"message_stop"}\n'
    ]
    const calls = callsFrom(await collect(parseAnthropicStream(streamOf(streamed))))
    expect(calls.map((c) => c.input)).toEqual([{ path: 'a.ts' }, { path: 'b.ts' }])
  })
})

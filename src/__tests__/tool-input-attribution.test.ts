import { describe, expect, it } from 'vitest'
import { parseAnthropicStream } from '../main/provider/anthropic'
import type { ProviderStreamEvent } from '../main/contracts'

/**
 * TOOL-ARGUMENT ATTRIBUTION on the Anthropic wire.
 *
 * THE BUG: the parser tracked the streaming tool block with ONE mutable
 * `blockToolId` + `blockInputComplete` pair, assuming a single content block is
 * ever open. A translating proxy (an OpenAI→Anthropic bridge, which is what a
 * `wireFormat: 'anthropic'` custom endpoint usually is) does NOT honour that: it
 * interleaves parallel blocks and re-opens them. So
 *   block A start (inline args) → block B start → late input_json_delta for A
 * stamped A's tail with B's id, and a repeated block-start doubled a payload into
 * `{...}{...}`. Both produce unparseable argument JSON, which the orchestrator
 * turns into `{__parseError: true}` → "arguments were not valid JSON" → the model
 * retries → the same malformed stream → an unbounded loop.
 *
 * THE FIX: attribute by the wire's own `ev.index`, and close blocks on
 * `content_block_stop`.
 */

/** Feed a scripted SSE body through the parser and collect its events. */
async function run(frames: unknown[]): Promise<ProviderStreamEvent[]> {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder()
      for (const f of frames) {
        controller.enqueue(enc.encode(`event: x\ndata: ${JSON.stringify(f)}\n\n`))
      }
      controller.close()
    }
  })
  const out: ProviderStreamEvent[] = []
  for await (const ev of parseAnthropicStream(body)) out.push(ev)
  return out
}

/** Reassemble each tool call's arguments exactly as the orchestrator does. */
function assembled(events: ProviderStreamEvent[]): Record<string, string> {
  const byId: Record<string, string> = {}
  for (const e of events) {
    if (e.type === 'tool_use' && e.toolId) byId[e.toolId] ??= ''
    else if (e.type === 'tool_input' && e.toolId) byId[e.toolId] = (byId[e.toolId] ?? '') + (e.inputJson ?? '')
  }
  return byId
}

describe('anthropic tool-input attribution', () => {
  it('routes a late delta to its OWN block when another block opened in between', async () => {
    const events = await run([
      { type: 'message_start', message: { usage: { input_tokens: 10 } } },
      // Block 0 opens and streams its arguments in pieces.
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call_A', name: 'read_file' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
      // Block 1 opens BEFORE block 0 finished streaming (the proxy interleave).
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'call_B', name: 'list_dir' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"src"}' } },
      // …and block 0's tail arrives late. It must land on call_A, not call_B.
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"a.ts"}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_stop' }
    ])

    const args = assembled(events)
    // BOTH calls parse — previously A's tail was appended to B, corrupting both.
    expect(JSON.parse(args.call_A!)).toEqual({ path: 'a.ts' })
    expect(JSON.parse(args.call_B!)).toEqual({ path: 'src' })
  })

  it('ignores redundant deltas for a block that carried COMPLETE inline arguments', async () => {
    const events = await run([
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'call_A', name: 'read_file', input: { path: 'x.ts' } }
      },
      // A proxy that ALSO streams the same arguments would otherwise concatenate a
      // second copy into invalid JSON.
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"x.ts"}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_stop' }
    ])

    const args = assembled(events)
    expect(JSON.parse(args.call_A!)).toEqual({ path: 'x.ts' })
  })

  it('drops a stray delta that arrives AFTER its block closed', async () => {
    const events = await run([
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call_A', name: 'read_file' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"a.ts"}' } },
      { type: 'content_block_stop', index: 0 },
      // Stray tail after close — must NOT be appended (it would invalidate the JSON).
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: 'GARBAGE' } },
      { type: 'message_stop' }
    ])

    const args = assembled(events)
    expect(JSON.parse(args.call_A!)).toEqual({ path: 'a.ts' })
  })

  it('does not attribute tool arguments to a text block', async () => {
    const events = await run([
      { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"nope"}' } },
      { type: 'message_stop' }
    ])
    expect(events.some((e) => e.type === 'tool_input')).toBe(false)
  })

  it('still handles the canonical sequential single-tool stream', async () => {
    const events = await run([
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call_A', name: 'read_file' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"pa' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: 'th":"a.ts"}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_stop' }
    ])
    expect(JSON.parse(assembled(events).call_A!)).toEqual({ path: 'a.ts' })
  })
})

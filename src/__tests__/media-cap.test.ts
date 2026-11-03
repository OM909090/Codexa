/**
 * The per-message media cap.
 *
 * A model that posts a picture on every step would fill the transcript — and
 * the persisted meta column — with a gallery nobody asked for. The cap is
 * enforced where the media is accepted (the orchestrator), and the overflow is
 * REPORTED to the model rather than silently dropped, so it can choose the few
 * that matter.
 */
import { describe, expect, it } from 'vitest'
import { Orchestrator } from '../main/agent/Orchestrator'
import { EventBus } from '../main/core/EventBus'

import type { IProviderService, IToolRegistry, ProviderStreamEvent } from '../main/contracts'
import type { AgentEvent, ChatMediaItem } from '@shared/types'

function item(n: number): ChatMediaItem {
  return {
    id: `m_${n}`,
    kind: 'image',
    path: `/tmp/media-${n}.png`,
    mime: 'image/png',
    name: `media-${n}.png`,
    size: 100,
    source: 'local'
  }
}

/** A provider that asks for `calls` tool calls, then answers. */
function provider(calls: number): IProviderService {
  let turn = 0
  return {
    listModels: async () => [],
    modelVision: () => 'yes' as const,
    contextWindowFor: () => 128_000,
    stream: async function* () {
      turn += 1
      const events: ProviderStreamEvent[] =
        turn <= calls
          ? [
              { type: 'tool_use', toolId: `call_${turn}`, toolName: 'post_media' },
              // A DIFFERENT source each turn: the loop guard blocks a repeated
              // identical call, which is not what this test is about.
              { type: 'tool_input', toolId: `call_${turn}`, inputJson: `{"source":"x-${turn}.png"}` },
              { type: 'stop' }
            ]
          : [
              { type: 'text', text: 'Done.' },
              { type: 'stop' }
            ]
      for (const e of events) yield e
    }
  } as IProviderService
}

async function runTask(calls: number, maxMediaPerMessage?: number): Promise<AgentEvent[]> {
  const bus = new EventBus()
  const events: AgentEvent[] = []
  bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))
  let n = 0
  const tools: IToolRegistry = {
    listFor: () => [
      {
        type: 'function',
        function: { name: 'post_media', description: 'post media', parameters: { type: 'object', properties: {} } }
      }
    ],
    has: () => true,
    execute: async () => {
      n += 1
      return { text: 'Posted.', media: [item(n)] }
    }
  } as unknown as IToolRegistry
  const orch = new Orchestrator(
    provider(calls),
    tools,
    bus,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    maxMediaPerMessage
  )
  await orch.run({ taskId: 't1', workspace: 'assistant', prompt: 'show me', signal: new AbortController().signal })
  return events
}

describe('the per-message media guard', () => {
  it('posts as many as the answer needs — the cap is a runaway guard, not a design limit', async () => {
    const events = await runTask(8)
    expect(events.filter((e) => e.type === 'media')).toHaveLength(8)
  })

  it('never loses media silently: past the guard the model is told', async () => {
    // The guard is injected here so the test does not have to post 200 items.
    const events = await runTask(4, 2)
    const media = events.filter((e) => e.type === 'media')
    expect(media).toHaveLength(2)
    const results = events.filter((e) => e.type === 'tool_result') as Array<Extract<AgentEvent, { type: 'tool_result' }>>
    const told = results.filter((r) => r.result.includes('media items can be posted'))
    expect(told.length).toBe(2)
  })
})

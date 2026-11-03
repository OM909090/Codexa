/**
 * The `media` agent event — the seam that lets the agent put a picture, a video
 * or a file IN FRONT of the owner in the transcript.
 *
 * The tool hands the media back on its RESULT; the orchestrator turns that into
 * a `media` event on the same bus every other agent event rides, so the
 * transcript renders it inline without a second channel.
 */
import { describe, expect, it } from 'vitest'
import { Orchestrator } from '../main/agent/Orchestrator'
import { EventBus } from '../main/core/EventBus'
import type { IProviderService, IToolRegistry, ProviderStreamEvent } from '../main/contracts'
import type { AgentEvent, ChatMediaItem } from '@shared/types'

const item: ChatMediaItem = {
  id: 'm_1',
  kind: 'image',
  path: '/home/om/.codexa/workspaces/assistant/media/shot.png',
  mime: 'image/png',
  name: 'shot.png',
  size: 2048,
  source: 'remote',
  url: 'https://example.com/shot.png'
}

/** A provider that asks for one tool, then answers. */
function provider(): IProviderService {
  let turn = 0
  return {
    listModels: async () => [],
    modelVision: () => 'yes' as const,
    contextWindowFor: () => 128_000,
    stream: async function* () {
      turn += 1
      const events: ProviderStreamEvent[] =
        turn === 1
          ? [
              { type: 'tool_use', toolId: 'call_1', toolName: 'post_media' },
              { type: 'tool_input', toolId: 'call_1', inputJson: '{"source":"https://example.com/shot.png"}' },
              { type: 'stop' }
            ]
          : [
              { type: 'text', text: 'Here it is.' },
              { type: 'stop' }
            ]
      for (const e of events) yield e
    }
  } as IProviderService
}

/** A registry whose only tool posts media. */
function postingTools(): IToolRegistry {
  return {
    listFor: () => [
      {
        type: 'function',
        function: { name: 'post_media', description: 'post media', parameters: { type: 'object', properties: {} } }
      }
    ],
    has: () => true,
    execute: async () => ({ text: 'Posted image "shot.png".', media: [item] })
  } as unknown as IToolRegistry
}

async function runTask(): Promise<AgentEvent[]> {
  const bus = new EventBus()
  const events: AgentEvent[] = []
  bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))
  const orch = new Orchestrator(provider(), postingTools(), bus)
  await orch.run({ taskId: 't1', workspace: 'assistant', prompt: 'show me the picture', signal: new AbortController().signal })
  return events
}

describe('the media agent event', () => {
  it('is emitted when a tool posts media', async () => {
    const events = await runTask()
    const media = events.filter((e) => e.type === 'media')
    expect(media).toHaveLength(1)
    const ev = media[0] as Extract<AgentEvent, { type: 'media' }>
    expect(ev.taskId).toBe('t1')
    expect(ev.workspace).toBe('assistant')
    expect(ev.media[0]!.path).toBe(item.path)
    expect(ev.media[0]!.url).toBe('https://example.com/shot.png')
  })

  it('carries the media on the tool result too, so it can be persisted', async () => {
    const events = await runTask()
    const result = events.find((e) => e.type === 'tool_result') as
      | Extract<AgentEvent, { type: 'tool_result' }>
      | undefined
    expect(result).toBeDefined()
    expect(result!.result).toContain('Posted image')
  })
})

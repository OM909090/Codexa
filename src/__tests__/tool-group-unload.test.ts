import { describe, it, expect, beforeEach } from 'vitest'
import { Orchestrator } from '../main/agent/Orchestrator'
import type { IEventBus, IProviderService, IToolRegistry } from '../main/contracts'
import type { AgentEvent } from '@shared/types'

/**
 * LAZY TOOL LOADING NEEDS UNLOADING
 * ─────────────────────────────────
 * Tool-group activation used to be PERMANENT for the life of a conversation.
 * That is harmless for a short chat but wrong for a long-lived one: telegram and
 * whatsapp each run a SINGLE continuing conversation, so one
 * `load_tools(['browser'])` to do some research meant every later message in that
 * channel — forever — re-sent browser schemas it never touched again. Groups
 * accumulated until the "lean" catalog was effectively the full one (the observed
 * ~13k tool overhead on telegram), defeating the whole point of lazy loading.
 *
 * Groups now age out after TOOL_GROUP_IDLE_RUNS (3) consecutive runs without
 * being used, while any group the agent is actively calling stays warm.
 *
 * These tests drive the REAL Orchestrator.run loop with a provider double that
 * streams one text token and stops, asserting on the `context_breakdown` event's
 * reported tool set (the same number the UI meter shows).
 */

/** Tool names by group, mirroring toolGroupOf's prefixes. */
const TOOLS = [
  { name: 'read_file', group: null },
  { name: 'load_tools', group: null },
  { name: 'browser_open', group: 'browser' },
  { name: 'desktop_click', group: 'desktop' }
]

function makeRegistry(): IToolRegistry {
  return {
    has: (n: string) => TOOLS.some((t) => t.name === n),
    listFor: (_ws: unknown, activeGroups?: ReadonlySet<string>) =>
      TOOLS.filter((t) => activeGroups === undefined || t.group === null || activeGroups.has(t.group)).map((t) => ({
        type: 'function',
        function: { name: t.name, description: `${t.name} tool`, parameters: { type: 'object', properties: {} } }
      })),
    execute: async () => ({ text: 'ok' }),
    isDestructive: () => false,
    isParallelSafe: () => true
  } as unknown as IToolRegistry
}

/** Provider double: streams one text token, then stops (no tool calls). */
function makeProvider(): IProviderService {
  return {
    modelVision: () => 'unknown',
    contextWindowFor: () => 200_000,
    warmModel: async () => undefined,
    listModels: async () => [],
    stream: async function* () {
      yield { type: 'text', text: 'ok' }
      yield { type: 'stop' }
    }
  } as unknown as IProviderService
}

function makeBus(sink: AgentEvent[]): IEventBus {
  return {
    emit: (channel: string, payload: unknown) => {
      if (channel === 'agent:event') sink.push(payload as AgentEvent)
    },
    on: () => () => undefined,
    listenerCount: () => 1
  } as unknown as IEventBus
}

/** Names of the tools reported in the LAST context_breakdown of a run. */
function toolNamesOf(events: AgentEvent[]): number {
  const breakdowns = events.filter((e): e is Extract<AgentEvent, { type: 'context_breakdown' }> => e.type === 'context_breakdown')
  return breakdowns[breakdowns.length - 1]?.tools ?? 0
}

describe('tool group idle expiry', () => {
  let events: AgentEvent[]
  let orch: Orchestrator

  beforeEach(() => {
    events = []
    orch = new Orchestrator(makeProvider(), makeRegistry(), makeBus(events))
  })

  const run = async (prompt: string): Promise<void> => {
    await orch.run({
      taskId: `t-${Math.random()}`,
      workspace: 'telegram',
      prompt,
      signal: new AbortController().signal,
      memoryKey: 'telegram'
    })
  }

  it('a group activated by load_tools raises the reported tool cost', async () => {
    await run('baseline')
    const baseline = toolNamesOf(events)

    // Activate 'browser' the way the agent does — through the meta-tool.
    const loader = orch as unknown as {
      handleLoadTools: (
        taskId: string,
        ws: string,
        call: { id: string; name: string; input: Record<string, unknown> },
        memKey: string
      ) => unknown
    }
    loader.handleLoadTools('t', 'telegram', { id: 'c1', name: 'load_tools', input: { groups: ['browser'] } }, 'telegram')

    events.length = 0
    await run('after loading browser')
    expect(toolNamesOf(events)).toBeGreaterThan(baseline)
  })

  it('KEEPS the group active across runs until compaction or reset (persistent tool group lifetime)', async () => {
    await run('baseline')
    const baseline = toolNamesOf(events)

    const loader = orch as unknown as {
      handleLoadTools: (
        taskId: string,
        ws: string,
        call: { id: string; name: string; input: Record<string, unknown> },
        memKey: string
      ) => unknown
      forgetScope: (memKey: string) => void
    }
    loader.handleLoadTools('t', 'telegram', { id: 'c1', name: 'load_tools', input: { groups: ['browser'] } }, 'telegram')

    // Stays warm for TOOL_GROUP_IDLE_RUNS (3) consecutive idle runs so follow-ups do not reload.
    for (let i = 0; i < 3; i++) {
      events.length = 0
      await run(`unrelated message ${i}`)
      expect(toolNamesOf(events)).toBeGreaterThan(baseline)
    }

    // After TOOL_GROUP_IDLE_RUNS idle runs without use, the group ages out to keep context lean.
    events.length = 0
    await run('unrelated message after idle window')
    expect(toolNamesOf(events)).toBe(baseline)

    // Re-loading and calling forgetScope (reset/compaction) releases it immediately.
    loader.handleLoadTools('t2', 'telegram', { id: 'c2', name: 'load_tools', input: { groups: ['browser'] } }, 'telegram')
    loader.forgetScope('telegram')
    events.length = 0
    await run('after reset')
    expect(toolNamesOf(events)).toBe(baseline)
  })

  it('keeps a group warm across a couple of follow-ups (no premature unload)', async () => {
    await run('baseline')
    const baseline = toolNamesOf(events)

    const loader = orch as unknown as {
      handleLoadTools: (
        taskId: string,
        ws: string,
        call: { id: string; name: string; input: Record<string, unknown> },
        memKey: string
      ) => unknown
    }
    loader.handleLoadTools('t', 'telegram', { id: 'c1', name: 'load_tools', input: { groups: ['browser'] } }, 'telegram')

    // The very next run (a natural follow-up) must still have the group.
    events.length = 0
    await run('follow-up')
    expect(toolNamesOf(events)).toBeGreaterThan(baseline)
  })

  it('isolates groups per conversation (one channel cannot widen another)', async () => {
    await run('baseline')
    const baseline = toolNamesOf(events)

    const loader = orch as unknown as {
      handleLoadTools: (
        taskId: string,
        ws: string,
        call: { id: string; name: string; input: Record<string, unknown> },
        memKey: string
      ) => unknown
    }
    // Activate for a DIFFERENT conversation key.
    loader.handleLoadTools('t', 'telegram', { id: 'c1', name: 'load_tools', input: { groups: ['browser'] } }, 'telegram#other')

    events.length = 0
    await run('unaffected')
    expect(toolNamesOf(events)).toBe(baseline)
  })
})

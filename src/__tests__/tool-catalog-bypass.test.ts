import { describe, expect, it } from 'vitest'
import { Orchestrator } from '../main/agent/Orchestrator'
import { EventBus } from '../main/core/EventBus'
import { ToolRegistry } from '../main/agent/tools/ToolRegistry'
import { createToolLoaderTools, LOAD_TOOLS_NAME } from '../main/agent/tools/toolGroups'
import { mainMayUse } from '../main/live/policy'
import type { ILiveRunHooks, IProviderService, ITeamRunHooks } from '../main/contracts'
import type { Tool, ToolDefinition } from '../main/agent/types'
import type { AgentEvent } from '@shared/types'

/**
 * Full-catalog bypass fix — regression pins.
 *
 * The discrepancy, resolved by reading the launch paths:
 *  • a team member run NEVER received `undefined` (full catalog). `startMember`
 *    calls `orchestrator.run` with no `live` flag and a child-session memKey
 *    (`<workspace>#<sessionId>`), so `activeGroupsFor` always took the
 *    per-memKey path and started CORE-only. The stale comments claiming
 *    otherwise were wrong, not the code.
 *  • the live MAIN assistant WAS the one production caller that received
 *    `undefined`: `activeGroupsFor` returned it for `live.role === 'main'`,
 *    and only the role gate (`mainMayUse`) narrowed the catalog afterwards.
 *
 * These tests pin the fix behaviourally, through the catalog the scripted
 * provider is actually offered (the same seam `live-runtime.test.ts` and
 * `tool-lazy-loading.test.ts` use), plus the `context_breakdown` event that
 * now carries the offered tool count for every run kind:
 *
 *  (a) live-main — explicit set (CORE + `extras`, for `schedule_wake`), never
 *      the full catalog; `load_tools` stays refused for the main (the gate
 *      refuses it: every tool outside `MAIN_DIRECT_TOOLS` is refused at
 *      execution, so a load could only re-add `schedule_wake` while telling
 *      the model it had gained tools it cannot call — its expansion path is
 *      `delegate_task`);
 *  (b) team member — CORE-only at start, widened through `load_tools` on its
 *      own memKey exactly like a typed turn (`TeamService.allows` permits
 *      `load_tools` for members; it is in no block list);
 *  (c) typed turn — unchanged: CORE-only first, widened by `load_tools`.
 *
 * NOT run here (no `node_modules` in this copy): `vitest run
 * src/__tests__/tool-catalog-bypass.test.ts` once dependencies are installed.
 */

const tool = (name: string): Tool => ({
  name,
  description: `desc for ${name}`,
  inputSchema: { type: 'object', properties: {} },
  workspaces: 'all',
  destructive: false,
  run: async () => ({ text: 'ok' })
})

/** Registry holding one tool per lazy group plus the live role tools. */
function makeRegistry(): ToolRegistry {
  const registry = new ToolRegistry()
  registry.registerAll([
    tool('read_file'),
    tool('write_file'),
    tool('run_command'),
    tool('parallel_web_search'),
    tool('web_extract'),
    tool('browser_navigate'),
    tool('computer_use_start'),
    tool('remotion_start'),
    tool('create_pdf'),
    tool('schedule_wake'),
    tool('mcp__github__create_issue'),
    tool('delegate_task'),
    tool('check_tasks'),
    tool('answer_subagent'),
    tool('steer_task'),
    tool('cancel_task'),
    tool('open_app'),
    tool('report_progress'),
    tool('ask_parent'),
    ...createToolLoaderTools()
  ])
  return registry
}

/** Provider that records the tool names offered on each stream call. */
function recordingProvider(
  offered: string[][],
  route: (call: number) => Array<{ type: string; [k: string]: unknown }>
): IProviderService {
  let call = 0
  return {
    listModels: async () => [],
    modelVision: () => 'unknown' as const,
    contextWindowFor: () => 128_000,
    stream: async function* (_messages: unknown, tools: unknown) {
      offered.push((tools as ToolDefinition[]).map((d) => d.function.name))
      call++
      for (const e of route(call)) yield e as never
    }
  } as unknown as IProviderService
}

const sayDone = (): Array<{ type: string; [k: string]: unknown }> => [
  { type: 'text', text: 'done' },
  { type: 'stop' }
]

function loadToolsCall(groups: string[]): Array<{ type: string; [k: string]: unknown }> {
  return [
    { type: 'tool_use', toolId: 'c1', toolName: LOAD_TOOLS_NAME },
    { type: 'tool_input', toolId: 'c1', inputJson: JSON.stringify({ groups }) },
    { type: 'stop' }
  ]
}

/** Minimal live hooks: the main's gate is exactly `mainMayUse`. */
const liveHooks: ILiveRunHooks = {
  promptFor: () => ({ base: '<live_conversation>test</live_conversation>', volatile: '' }),
  allows: (_run, name) => mainMayUse(name),
  takeGuidance: () => [],
  holderLabel: () => 'test',
  noteResourceWait: () => {},
  noteResourceAcquired: () => {}
}

/**
 * Minimal team hooks for one member task. `allows` permits `load_tools` —
 * mirroring production `TeamService.allows`, which block-lists spawns,
 * relays and audio tools for members but never `load_tools` — and refuses
 * nested team launches, as the real gate does.
 */
function memberTeamHooks(memberTaskId: string): ITeamRunHooks {
  return {
    promptBlockFor: ({ taskId }) => (taskId === memberTaskId ? 'TEAM MEMBER BLOCK' : ''),
    allows: (_taskId, name) => name !== 'spawn_subagents' && name !== 'launch_collaborative_team',
    vetCall: () => null,
    takeInbox: () => [],
    dirsFor: () => null
  }
}

function breakdowns(events: AgentEvent[]): Array<Extract<AgentEvent, { type: 'context_breakdown' }>> {
  return events.filter((e): e is Extract<AgentEvent, { type: 'context_breakdown' }> => e.type === 'context_breakdown')
}

describe('live main assistant — explicit tool set, never the full catalog', () => {
  it('offers only its allowlist (CORE + extras for schedule_wake), and reports the count', async () => {
    const offered: string[][] = []
    const events: AgentEvent[] = []
    const bus = new EventBus()
    bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))
    const orch = new Orchestrator(recordingProvider(offered, () => sayDone()), makeRegistry(), bus)
    orch.attachLive({ hooks: liveHooks })

    await orch.run({
      taskId: 'live-main-1',
      workspace: 'assistant',
      prompt: 'what did we discuss about the trip?',
      signal: new AbortController().signal,
      memoryKey: 'assistant#voice',
      voice: true,
      live: { role: 'main' }
    })

    expect(offered.length).toBeGreaterThanOrEqual(1)
    const step0 = offered[0]!
    // Its direct tools: task controls, quick lookups, open_app, schedule_wake.
    for (const n of ['delegate_task', 'check_tasks', 'answer_subagent', 'steer_task', 'cancel_task', 'open_app', 'read_file', 'parallel_web_search', 'web_extract', 'schedule_wake']) {
      expect(step0, n).toContain(n)
    }
    // Nothing outside MAIN_DIRECT_TOOLS — no matter that the old code passed
    // undefined (full catalog) and relied on the gate alone to narrow it.
    for (const n of ['write_file', 'run_command', 'browser_navigate', 'computer_use_start', 'remotion_start', 'create_pdf', 'mcp__github__create_issue', 'report_progress', 'ask_parent', LOAD_TOOLS_NAME]) {
      expect(step0, n).not.toContain(n)
    }
    // The breakdown names the explicit set and counts the offered tools.
    const bd = breakdowns(events)
    expect(bd.length).toBeGreaterThanOrEqual(1)
    expect(bd[0]!.activeGroups).toEqual(['extras'])
    expect(bd[0]!.toolCount).toBe(step0.length)
  })
})

describe('team member — CORE-only at start, widened by load_tools', () => {
  it('starts CORE-only on its own memKey and reports the count', async () => {
    const offered: string[][] = []
    const events: AgentEvent[] = []
    const bus = new EventBus()
    bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))
    const orch = new Orchestrator(recordingProvider(offered, () => sayDone()), makeRegistry(), bus)
    orch.attachTeam(memberTeamHooks('member-task-1'))

    await orch.run({
      taskId: 'member-task-1',
      workspace: 'code',
      prompt: 'implement the helper in src/lib/util.ts',
      signal: new AbortController().signal,
      memoryKey: 'code#ws:code-member-session',
      sessionId: 'ws:code-member-session'
    })

    expect(offered.length).toBeGreaterThanOrEqual(1)
    const step0 = offered[0]!
    expect(step0).toContain('read_file')
    expect(step0).toContain('write_file')
    expect(step0).toContain('run_command')
    expect(step0).toContain(LOAD_TOOLS_NAME)
    // No lazy group is pre-loaded for a member — not browser, video,
    // documents, computer, or any MCP server.
    for (const n of ['browser_navigate', 'computer_use_start', 'remotion_start', 'create_pdf', 'mcp__github__create_issue']) {
      expect(step0, n).not.toContain(n)
    }
    const bd = breakdowns(events)
    expect(bd.length).toBeGreaterThanOrEqual(1)
    expect(bd[0]!.activeGroups).toEqual([])
    expect(bd[0]!.toolCount).toBe(step0.length)
  })

  it('can widen its own catalog with load_tools, like a typed turn', async () => {
    const offered: string[][] = []
    const bus = new EventBus()
    const orch = new Orchestrator(
      recordingProvider(offered, (call) => (call === 1 ? loadToolsCall(['browser']) : sayDone())),
      makeRegistry(),
      bus
    )
    orch.attachTeam(memberTeamHooks('member-task-2'))

    await orch.run({
      taskId: 'member-task-2',
      workspace: 'code',
      prompt: 'check the docs page in the browser',
      signal: new AbortController().signal,
      memoryKey: 'code#ws:code-member-session-2',
      sessionId: 'ws:code-member-session-2'
    })

    expect(offered.length).toBeGreaterThanOrEqual(2)
    expect(offered[0]).not.toContain('browser_navigate')
    // Step 1 — after load_tools(["browser"]) the group is live for THIS member.
    expect(offered[1]).toContain('browser_navigate')
    expect(offered[1]).toContain('read_file')
    expect(offered[1]).not.toContain('remotion_start')
  })
})

describe('typed turn — unchanged behaviour', () => {
  it('starts CORE-only and reports the count', async () => {
    const offered: string[][] = []
    const events: AgentEvent[] = []
    const bus = new EventBus()
    bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))
    const orch = new Orchestrator(recordingProvider(offered, () => sayDone()), makeRegistry(), bus)

    await orch.run({
      taskId: 'typed-1',
      workspace: 'code',
      prompt: 'open example.com in the browser',
      signal: new AbortController().signal
    })

    expect(offered.length).toBeGreaterThanOrEqual(1)
    const step0 = offered[0]!
    expect(step0).toContain('read_file')
    expect(step0).toContain(LOAD_TOOLS_NAME)
    expect(step0).not.toContain('browser_navigate')
    expect(step0).not.toContain('remotion_start')
    const bd = breakdowns(events)
    expect(bd.length).toBeGreaterThanOrEqual(1)
    expect(bd[0]!.activeGroups).toEqual([])
    expect(bd[0]!.toolCount).toBe(step0.length)
  })
})

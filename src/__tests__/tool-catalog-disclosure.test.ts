import { describe, it, expect } from 'vitest'
import {
  LAZY_GROUPS,
  LOAD_TOOLS_NAME,
  createToolLoaderTools,
  groupsPresent,
  isCoreTool,
  loadToolsDefinitionFor,
  toolGroupOf
} from '../main/agent/tools/toolGroups'
import { ToolRegistry } from '../main/agent/tools/ToolRegistry'
import { Orchestrator } from '../main/agent/Orchestrator'
import { EventBus } from '../main/core/EventBus'
import { estimateToolTokens } from '../main/provider/TokenService'
import { COMPACT_CAPABILITY_POINTER, composeSystemPrompt } from '../main/agent/context/systemPrompt'
import { createKnowledgeTools } from '../main/agent/tools/builtin/KnowledgeTools'
import { createRecallTools } from '../main/agent/tools/builtin/RecallTools'
import type { IKnowledgeGateway, IKnowledgeService, IProviderService, RecallItem } from '../main/contracts'
import type { Tool, ToolDefinition } from '../main/agent/types'
import type { KgNode } from '@shared/ipc'
import type { WorkspaceId } from '@shared/types'

/**
 * How the agent LEARNS what it can load — the disclosure half of lazy tool groups.
 *
 * A lazy group costs nothing per step only if the agent can still find it. These
 * pin the three places that disclosure happens, each of which had drifted:
 *
 *   • the `load_tools` definition — it listed every group to every workspace, so a
 *     workspace paid menu lines on every step for groups that load nothing there;
 *   • the system prompt — its hand-written group list named five of the eight
 *     groups, and the compact tier named a `desktop` group that does not exist;
 *   • tool results — `verify_knowledge` and `report_issue` moved out of the core
 *     catalog (~700 tokens per step), so the moment they matter has to name them.
 *
 * And the measurement half: the reserve the compaction trigger holds for tool
 * schemas must be the schemas actually sent, or the gauge's tick and the moment
 * compaction fires disagree.
 */

const tool = (name: string, workspaces: Tool['workspaces'] = 'all'): Tool => ({
  name,
  description: `desc for ${name}`,
  inputSchema: { type: 'object', properties: {} },
  workspaces,
  destructive: false,
  run: async () => ({ text: 'ok' })
})

const defName = (d: unknown): string => (d as ToolDefinition).function?.name ?? ''

/** A provider double that records the FULL tool definitions offered per call. */
function recordingProvider(offered: unknown[][], opts: { vision?: 'yes' | 'no' | 'unknown' } = {}): IProviderService {
  return {
    listModels: async () => [],
    modelVision: () => opts.vision ?? 'unknown',
    contextWindowFor: () => 200_000,
    stream: async function* (_m: unknown, tools: unknown) {
      offered.push(tools as unknown[])
      yield { type: 'text', text: 'done' }
      yield { type: 'stop' }
    }
  } as unknown as IProviderService
}

/** A bus double that keeps every emitted payload. */
function recordingBus(): { bus: EventBus; payloads: Array<Record<string, unknown>> } {
  const payloads: Array<Record<string, unknown>> = []
  const bus = {
    emit: (_event: string, payload: unknown) => {
      payloads.push(payload as Record<string, unknown>)
    },
    on: () => () => {},
    removeAllListeners: () => {}
  }
  return { bus: bus as unknown as EventBus, payloads }
}

async function runTurn(orch: Orchestrator, workspace: WorkspaceId, taskId: string): Promise<void> {
  await orch.run({
    taskId,
    workspace,
    // Substantive, so the trivial-greeting CORE narrowing does not apply.
    prompt: 'refactor the parser module and run its tests',
    signal: new AbortController().signal
  })
}

function loaderOf(defs: unknown[]): ToolDefinition | undefined {
  return defs.find((d) => defName(d) === LOAD_TOOLS_NAME) as ToolDefinition | undefined
}

function enumOf(def: ToolDefinition): string[] {
  const params = def.function.parameters as {
    properties: { groups: { items: { enum: string[] } } }
  }
  return params.properties.groups.items.enum
}

describe('rarely-used tools are lazy (extras), not core', () => {
  it('verify_knowledge and report_issue sit in the extras group', () => {
    for (const name of ['verify_knowledge', 'report_issue']) {
      expect(toolGroupOf(name), name).toBe('extras')
      expect(isCoreTool(name), name).toBe(false)
    }
  })

  it('every lazy group carries a label for the prompt and a SHORT menu line', () => {
    for (const g of LAZY_GROUPS) {
      expect(g.label.trim().length, g.id).toBeGreaterThan(0)
      expect(g.summary.trim().length, g.id).toBeGreaterThan(0)
      // The menu ships inside the core catalog on EVERY step; a group's own tools
      // carry the detail once it is loaded.
      expect(g.summary.length, `${g.id} menu line`).toBeLessThanOrEqual(120)
    }
  })
})

describe('groupsPresent / loadToolsDefinitionFor', () => {
  it('reports only groups that hold a tool, in menu order', () => {
    expect(groupsPresent(['read_file', 'remotion_start', 'browser_engine_start', 'create_pdf'])).toEqual([
      'browser',
      'video',
      'documents'
    ])
    expect(groupsPresent(['read_file', 'run_command'])).toEqual([])
  })

  it('builds a loader whose enum and menu name exactly the given groups', () => {
    const def = loadToolsDefinitionFor(['browser', 'extras'])
    expect(def.function.name).toBe(LOAD_TOOLS_NAME)
    expect(enumOf(def)).toEqual(['browser', 'extras'])
    expect(def.function.description).toContain('• browser —')
    expect(def.function.description).toContain('• extras —')
    expect(def.function.description).not.toContain('• video')
    expect(def.function.description).not.toContain('• mcp')
  })

  it('the registered (static) loader still lists every group — the fallback for subagents', () => {
    const [loader] = createToolLoaderTools()
    const params = loader!.inputSchema as { properties: { groups: { items: { enum: string[] } } } }
    expect(params.properties.groups.items.enum).toEqual(LAZY_GROUPS.map((g) => g.id))
  })
})

describe('Orchestrator — the offered load_tools menu is per workspace', () => {
  it('lists only the groups this workspace actually has', async () => {
    const reg = new ToolRegistry()
    reg.registerAll([tool('read_file'), tool('browser_engine_start'), tool('remotion_start'), ...createToolLoaderTools()])
    const offered: unknown[][] = []
    await runTurn(new Orchestrator(recordingProvider(offered), reg, new EventBus()), 'code', 'menu-1')

    const loader = loaderOf(offered[0]!)
    expect(loader).toBeDefined()
    expect(enumOf(loader!)).toEqual(['browser', 'video'])
    expect(loader!.function.description).not.toContain('• swarm')
    expect(loader!.function.description).not.toContain('• mcp')
  })

  it('judges presence by WORKSPACE visibility, not mere registration', async () => {
    const reg = new ToolRegistry()
    reg.registerAll([
      tool('read_file'),
      tool('browser_engine_start'),
      // Registered, but only for `code` — so `swarm` loads nothing in `assistant`.
      tool('swarm_map', ['code']),
      ...createToolLoaderTools()
    ])
    const offered: unknown[][] = []
    await runTurn(new Orchestrator(recordingProvider(offered), reg, new EventBus()), 'assistant', 'menu-2')
    expect(enumOf(loaderOf(offered[0]!)!)).toEqual(['browser'])

    const offeredCode: unknown[][] = []
    await runTurn(new Orchestrator(recordingProvider(offeredCode), reg, new EventBus()), 'code', 'menu-3')
    expect(enumOf(loaderOf(offeredCode[0]!)!)).toEqual(['browser', 'swarm'])
  })

  it('drops the loader when the workspace has no lazy group at all', async () => {
    const reg = new ToolRegistry()
    reg.registerAll([tool('read_file'), tool('run_command'), ...createToolLoaderTools()])
    const offered: unknown[][] = []
    await runTurn(new Orchestrator(recordingProvider(offered), reg, new EventBus()), 'code', 'menu-4')
    expect(offered[0]!.map(defName)).toEqual(['read_file', 'run_command'])
  })
})

describe('Orchestrator — the tool reserve is exactly what is sent', () => {
  it('context_breakdown.tools equals the schemas of the first request', async () => {
    const reg = new ToolRegistry()
    reg.registerAll([
      tool('read_file'),
      tool('delegate_task'), // live-voice-only: registered, never offered to a typed turn
      tool('desktop_screenshot'), // core by name; hidden from a text-only model
      tool('browser_engine_start'),
      tool('remotion_start'),
      ...createToolLoaderTools()
    ])
    const offered: unknown[][] = []
    const { bus, payloads } = recordingBus()
    await runTurn(new Orchestrator(recordingProvider(offered, { vision: 'no' }), reg, bus), 'code', 'reserve-1')

    const sent = offered[0]!
    const names = sent.map(defName)
    expect(names).not.toContain('delegate_task')
    expect(names).not.toContain('desktop_screenshot')
    const breakdown = payloads.find((p) => p.type === 'context_breakdown')
    expect(breakdown).toBeDefined()
    // Before, the reserve counted tools that were never sent, the screenshot tools and the all-groups
    // loader menu — none of which were sent — so the trigger reserved more than
    // the request carried.
    expect(breakdown!.tools).toBe(estimateToolTokens(sent))
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// The system prompt names the groups from the same source load_tools uses
// ─────────────────────────────────────────────────────────────────────────────

function stable(workspace: WorkspaceId, opts: { compact?: boolean; voice?: boolean; island?: boolean } = {}): string {
  return composeSystemPrompt({
    workspace,
    voice: opts.voice ?? false,
    island: opts.island ?? false,
    cwd: '/project',
    vision: 'yes',
    compact: opts.compact ?? false,
    agentPrivateDir: '/agent/private',
    agentSharedDir: '/agent/shared'
  }).stable
}

const TYPED: WorkspaceId[] = ['assistant', 'code', 'telegram', 'whatsapp']
const OWNER: WorkspaceId[] = ['assistant', 'code', 'telegram']

describe('system prompt — lazy-group disclosure', () => {
  it('names every lazy group, with its label, on every typed surface', () => {
    for (const ws of TYPED) {
      const s = stable(ws)
      for (const g of LAZY_GROUPS) expect(s, `${ws} → ${g.id}`).toContain(`${g.id} (${g.label})`)
    }
  })

  it('the compact pointer names exactly the real group ids (no phantom `desktop` group)', () => {
    const list = /need \(([^)]+)\)/.exec(COMPACT_CAPABILITY_POINTER)?.[1] ?? ''
    expect(list.split(',').map((s) => s.trim())).toEqual(LAZY_GROUPS.map((g) => g.id))
  })

  it('routes "a site behind a login" to a tool that exists', () => {
    const s = stable('assistant')
    expect(s).toMatch(/load_tools\(groups:\["browser"\]\), then browser_engine_start/)
    expect(s).not.toContain('browser_navigate')
  })
})

describe('system prompt — P3 corrections stay corrected', () => {
  it('describes message_agent as fire-and-forget: the reply arrives LATER', () => {
    for (const ws of OWNER) {
      const s = stable(ws)
      expect(s, ws).toMatch(/reply reaches you LATER as a separate\s+message/)
      expect(s, ws).not.toMatch(/reply (returns|comes back) as the tool result/i)
    }
  })

  it('says schedule_wake lives in extras and how to load it', () => {
    for (const ws of OWNER) {
      expect(stable(ws), ws).toMatch(/lives in the `extras` group: call load_tools\(groups:\["extras"\]\)/)
    }
  })

  it('never teaches the retired agent-home scratch directory', () => {
    for (const ws of [...TYPED, 'voice', 'island'] as WorkspaceId[]) {
      expect(stable(ws), ws).not.toContain('agent-home')
    }
  })

  it('discloses report_issue on the owner surfaces only', () => {
    for (const ws of OWNER) expect(stable(ws), ws).toMatch(/<issue_reporting>[\s\S]*report_issue/)
    expect(stable('whatsapp')).not.toContain('<issue_reporting>')
    expect(stable('assistant', { voice: true })).not.toContain('<issue_reporting>')
    expect(stable('assistant', { compact: true })).not.toContain('<issue_reporting>')
  })

  it('does not hand the chat surfaces a narration rule their role forbids', () => {
    for (const ws of ['telegram', 'whatsapp'] as WorkspaceId[]) {
      const s = stable(ws)
      expect(s, ws).not.toMatch(/Narrate briefly, then act/)
      expect(s, ws).not.toMatch(/OVERRIDES the/)
      expect(s, ws).toMatch(/did not see your tool calls/) // the shared core still applies
      expect(s, ws).toMatch(/write NOTHING\s+between tool calls/)
    }
    for (const ws of ['assistant', 'code'] as WorkspaceId[]) {
      expect(stable(ws), ws).toMatch(/Narrate briefly, then act/)
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Tool results disclose the lazy follow-up tools at the moment they matter
// ─────────────────────────────────────────────────────────────────────────────

const DAY = 86_400_000

function kgNode(over: Partial<KgNode> & Pick<KgNode, 'id' | 'name'>): KgNode {
  return {
    type: 'fact',
    summary: '',
    scope: 'global',
    ownerPrivate: false,
    confidence: 1,
    mentionCount: 1,
    createdAt: 0,
    updatedAt: Date.now(),
    ...over
  }
}

function knowledgeWith(nodes: KgNode[]): IKnowledgeService {
  return {
    searchSemantic: async () => nodes,
    search: () => nodes
  } as unknown as IKnowledgeService
}

const signal = new AbortController().signal

describe('search_knowledge result — lazy follow-up tools', () => {
  const stale = kgNode({ id: 'f1', type: 'file', name: 'parser config', updatedAt: Date.now() - 400 * DAY })
  const fresh = kgNode({ id: 'f2', type: 'fact', name: 'parser owner' })
  const search = (nodes: KgNode[]): Tool => createKnowledgeTools(knowledgeWith(nodes)).find((t) => t.name === 'search_knowledge')!

  it('names knowledge_neighbors with the group that holds it', async () => {
    const r = await search([fresh]).run({ query: 'parser', __workspace: 'assistant' }, signal)
    expect(r.text).toContain('knowledge_neighbors(id)')
    expect(r.text).toContain('load_tools(groups:["extras"])')
    expect(r.text).not.toContain('verify_knowledge') // nothing is stale
  })

  it('names verify_knowledge on a STALE result, on an owner surface', async () => {
    const r = await search([stale]).run({ query: 'parser', __workspace: 'code' }, signal)
    expect(r.text).toMatch(/stale/)
    expect(r.text).toContain('verify_knowledge(id, outcome:"confirmed"|"refuted")')
  })

  it('never points the contact-facing surface at verify_knowledge', async () => {
    const r = await search([stale]).run({ query: 'parser', __workspace: 'whatsapp' }, signal)
    expect(r.text).toMatch(/stale/)
    expect(r.text).not.toContain('verify_knowledge')
  })
})

describe('recall result — verify_knowledge only for a stale GRAPH item', () => {
  const item = (over: Partial<RecallItem>): RecallItem => ({
    store: 'knowledge',
    ref: 'n1',
    name: 'browseros endpoint',
    score: 0.9,
    evidence: '(id: n1 · stale 40d)',
    followable: true,
    ...over
  })
  const recallWith = (items: RecallItem[]): Tool => {
    const gateway: IKnowledgeGateway = {
      recall: async (query) => ({ query, items, emptyStores: [], unavailableStores: [] })
    }
    return createRecallTools(gateway)[0]!
  }

  it('names verify_knowledge for a stale knowledge-graph item on an owner surface', async () => {
    const r = await recallWith([item({})]).run({ query: 'browseros', __workspace: 'telegram' }, signal)
    expect(r.text).toContain('verify_knowledge')
    expect(r.text).toContain('load_tools(groups:["extras"])')
  })

  it('does not for a stale NON-graph item (verify_knowledge takes a graph id)', async () => {
    const r = await recallWith([item({ store: 'experience', followable: false })]).run(
      { query: 'browseros', __workspace: 'assistant' },
      signal
    )
    expect(r.text).toMatch(/stale/)
    expect(r.text).not.toContain('verify_knowledge')
  })

  it('does not on the contact-facing surface', async () => {
    const r = await recallWith([item({})]).run({ query: 'browseros', __workspace: 'whatsapp' }, signal)
    expect(r.text).not.toContain('verify_knowledge')
  })
})

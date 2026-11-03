import { describe, it, expect } from 'vitest'
import { WORKSPACE_IDS, type WorkspaceId } from '@shared/types'
import type { Tool } from '../main/agent/types'

// Every builtin factory, invoked with permissive stubs. We only read metadata
// (name / workspaces / description / inputSchema), never run anything.
import { createFileTools } from '../main/agent/tools/builtin/FileTools'
import { createShellTools } from '../main/agent/tools/builtin/ShellTools'
import { createSearchTools } from '../main/agent/tools/builtin/SearchTools'
import { createWebSearchTools } from '../main/agent/tools/builtin/WebSearchTools'
import { createDocumentTools } from '../main/agent/tools/builtin/DocumentTools'
import { createRenderDocumentTools } from '../main/agent/tools/builtin/RenderDocumentTools'
import { createArtifactTools } from '../main/agent/tools/builtin/ArtifactTools'
import { createTodoTools } from '../main/agent/tools/builtin/TodoTools'
import { createSwarmTools } from '../main/agent/tools/builtin/SwarmTools'
import { createSkillTools } from '../main/agent/tools/builtin/SkillTools'
import { createSkillDiscoveryTools } from '../main/agent/tools/builtin/SkillDiscoveryTools'
import { createSkillMarketplaceTools } from '../main/agent/tools/builtin/SkillMarketplaceTools'
import { createRemotionTools } from '../main/agent/tools/builtin/RemotionTools'
import { createWhiteboardTools } from '../main/agent/tools/builtin/WhiteboardTools'
import { createAgentCommTools } from '../main/agent/tools/builtin/AgentCommTools'
import { createControlRoomTools } from '../main/agent/tools/builtin/ControlRoomTools'
import { createSpeechTools } from '../main/agent/tools/builtin/SpeechTools'
import { createMessagingTools } from '../main/agent/tools/builtin/MessagingTools'
import { createAskTools } from '../main/agent/tools/builtin/AskTools'
import { createMcpDiscoveryTools } from '../main/agent/tools/builtin/McpDiscoveryTools'
import { createScheduleTools } from '../main/agent/tools/builtin/ScheduleTools'
import { createBrowserEngineTools } from '../main/agent/tools/builtin/BrowserEngineTools'
import { createComputerUseTools } from '../main/agent/tools/builtin/ComputerUseTools'
import { createTransferTools } from '../main/agent/tools/builtin/TransferTools'
import {
  LOAD_TOOLS_NAME,
  createToolLoaderTools,
  groupsPresent,
  isCoreTool,
  loadToolsDefinitionFor
} from '../main/agent/tools/toolGroups'

/**
 * A stub that satisfies any dependency shape. The factories only need to be
 * CONSTRUCTIBLE here — this test reads tool metadata (name / workspaces /
 * description / inputSchema) and never invokes `run`. Explicitly typed `any` to
 * break the self-referential inference cycle.
 */
const any$: any = new Proxy(function () {} as any, {
  get: () => any$,
  apply: () => any$,
  construct: () => any$
})

/**
 * Every builtin tool factory the composition root registers (createBackend.ts),
 * so the budgets below measure the catalog the app actually ships.
 *
 * This list once omitted nine factories (knowledge fabric, recall, ask, notes, MCP
 * discovery, schedule, browser engine, computer use, transfer) — ~3k tokens of
 * CORE schema, including three of the ten heaviest core tools. The lean budget
 * kept passing while the real core set crept up, because the test never saw it.
 */
function groups(): Array<{ group: string; tools: Tool[]; error?: string }> {
  const g = (group: string, fn: () => Tool[]): { group: string; tools: Tool[]; error?: string } => {
    try {
      return { group, tools: fn() ?? [] }
    } catch (err) {
      // Recorded rather than swallowed: an empty group silently under-measures
      // every budget in this file (asserted below).
      return { group, tools: [], error: (err as Error).message }
    }
  }
  return [
    g('File', () => createFileTools(() => '/tmp', any$, () => false)),
    g('Shell', () => createShellTools(() => '/tmp', () => any$, () => false)),
    g('Search', () => createSearchTools(() => '/tmp', any$, () => false)),
    g('WebSearch', () => createWebSearchTools(() => any$)),
    g('Document', () => createDocumentTools(any$, any$)),
    g('RenderDocument', () => createRenderDocumentTools({ persist: any$ })),
    g('Artifact', () => createArtifactTools(any$)),
    g('Todo', () => createTodoTools(any$, any$)),
    g('Swarm', () => createSwarmTools(any$)),
    g('Skill', () => createSkillTools(any$)),
    g('SkillDiscovery', () => createSkillDiscoveryTools(any$)),
    g('SkillMarketplace', () => createSkillMarketplaceTools(any$)),
    g('Remotion', () => createRemotionTools(any$)),
    g('Whiteboard', () => createWhiteboardTools(any$)),
    g('AgentComm', () => createAgentCommTools(any$)),
    g('ControlRoom', () => createControlRoomTools(any$)),
    g('Speech', () => createSpeechTools({ getRoot: () => any$, paths: any$, voice: () => any$ })),
    g('Messaging', () => createMessagingTools(any$, any$, any$, any$, any$)),
    g('Ask', () => createAskTools(any$)),
    g('McpDiscovery', () => createMcpDiscoveryTools(any$)),
    g('Schedule', () => createScheduleTools(any$)),
    g('BrowserEngine', () => createBrowserEngineTools(any$)),
    g('ComputerUse', () => createComputerUseTools(any$)),
    g('Transfer', () => createTransferTools(any$)),
    g('ToolLoader', () => createToolLoaderTools())
  ]
}

describe('tool routing — the measured catalog is the real one', () => {
  it('every builtin factory constructs and yields tools (an empty group under-measures every budget)', () => {
    const broken = groups()
      .filter(({ tools, error }) => error !== undefined || tools.length === 0)
      .map(({ group, error }) => `${group}: ${error ?? 'no tools'}`)
    expect(broken).toEqual([])
  })
})

/** Rough token estimate for the wire shape ToolRegistry.listFor emits. */
function toks(t: Tool): number {
  const wire = JSON.stringify({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.inputSchema }
  })
  return Math.ceil(wire.length / 4)
}

// Mirrors ToolRegistry.visibleIn exactly, including the 'all' sentinel and the
// whatsapp→assistant inheritance (OWNER OPT-IN: the WhatsApp agent sees every
// tool the assistant sees, plus its own whatsapp-only messaging tools).
const visible = (t: Tool, ws: WorkspaceId): boolean => {
  const list = (t as unknown as { workspaces?: 'all' | readonly WorkspaceId[] }).workspaces
  if (list === 'all') return true
  if (!list) return true
  if (ws === 'whatsapp') return list.includes('whatsapp') || list.includes('assistant')
  return list.includes(ws)
}

/**
 * Per-step CORE ceilings (tokens, this file's chars/4 estimator), ~5% over the
 * measured cost: assistant 7140, code 7140, telegram 7094, whatsapp 8239 — after
 * verify_knowledge + report_issue moved to `extras` (~590 of schema) and the
 * loader menu became per workspace. See the lazy-baseline suite.
 *
 * Re-baselined for the deliberate `edit_many` batched-edit CORE addition
 * (+~200: assistant 7708, code 7708, telegram 7745, whatsapp 9362). A batched
 * multi-file edit primitive is a per-step schema cost on every surface that
 * edits files — the probe-6 gap it closes (12 sequential edit_file calls per
 * review) outweighs the tokens, and the ceiling still catches unplanned growth.
 */
const LEAN_BUDGET_TOKENS: Record<WorkspaceId, number> = {
  assistant: 8_100,
  code: 8_100,
  // Re-baselined for the slightly longer `browser_engine_start` description,
  // which now names the snapshot -> act -> run loop so the agent is pointed at
  // the right method the moment it opens the browser.
  telegram: 8_150,
  // Re-baselined for TWO deliberate core additions:
  //   • `read_memory_book` (+~450) — owner memory checkout on every step, which
  //     is the whole point of the memory book being always available.
  //   • the longer `browser_engine_start` description (+~67).
  // NOTE: whatsapp core-only was ALREADY over its old ceiling before either
  // change (8815 vs 8650), so these numbers track real growth, not drift.
  // Re-baselined again for `edit_many` (+~200, measured 9362).
  whatsapp: 9_850
}

/**
 * Tool ROUTING invariants.
 *
 * Every tool's `workspaces` field is the only thing standing between a surface and
 * a capability, and it is edited by hand in 23 separate files — so drift is silent
 * and expensive in two different ways:
 *
 *   • SECURITY. `whatsapp` is the external-contact surface. It once listed all 13
 *     `browser_*` tools, which drive the OWNER'S AUTHENTICATED browser session —
 *     so any sender (worse: any sender at all, since `whatsapp.allowAll` bypasses
 *     the allowlist entirely) could navigate the owner's logged-in browser and
 *     read pages out of it. `ToolRegistry.visibleIn`'s own doc and the whatsapp
 *     system prompt both said whatsapp had no browser; the arrays were the lone
 *     outlier, so nothing caught it.
 *
 *   • COST. Tool schemas are re-sent on EVERY provider call in a ReAct loop. A
 *     capability routed to a surface that never uses it is not a one-off — it is
 *     billed per step, for the life of the session.
 *
 * These tests pin the routing rules and the per-workspace schema budget so both
 * classes of drift fail loudly.
 */
describe('tool routing — device control never reaches the external-contact surface', () => {
  it('grants whatsapp every tool the assistant has (owner opt-in — inherits the assistant toolset)', () => {
    // OWNER OPT-IN: WhatsApp mirrors the assistant. Every assistant-visible tool
    // — including run_command, write_file, desktop_*/browser_*, and subagents —
    // must be visible to whatsapp too. (whatsapp may ALSO see whatsapp-only
    // messaging tools the assistant lacks; that asymmetry is expected.)
    const missing: string[] = []
    for (const { tools } of groups()) {
      for (const tool of tools) {
        if (visible(tool, 'assistant') && !visible(tool, 'whatsapp')) missing.push(tool.name)
      }
    }
    expect(missing).toEqual([])
  })

  it('ships no built-in Content Studio video suite any more', () => {
    // The ffmpeg studio (46 video_* tools, ~8K tokens) and its publishing gateway
    // were retired in favour of MCP-based video editing.
    for (const { tools } of groups()) {
      for (const tool of tools) {
        expect(tool.name, 'retired studio tool').not.toMatch(/^(video_|content_gateway_)/)
      }
    }
  })

  it('offers the Remotion render lifecycle on the desktop workspaces, behind the lazy video group', () => {
    const remotion = groups().flatMap(({ tools }) => tools).filter((t) => t.name.startsWith('remotion_'))
    // Guards against the factory throwing (groups() swallows that) or a rename.
    expect(remotion.map((t) => t.name).sort()).toEqual(['remotion_start', 'remotion_status', 'remotion_stop'])
    for (const tool of remotion) {
      expect(isCoreTool(tool.name), `${tool.name} must stay lazy`).toBe(false)
      expect(visible(tool, 'assistant'), tool.name).toBe(true)
      expect(visible(tool, 'code'), tool.name).toBe(true)
      expect(visible(tool, 'telegram'), tool.name).toBe(false)
    }
  })

  /**
   * SUBAGENTS vs the SWARM WORKING STYLE — two different capabilities that used
   * to be gated as one.
   *
   * Launching subagents is how ANY master agent protects its own context: hand off
   * focused investigation, receive only the findings. That is as useful in
   * assistant/studio/telegram as in code, and gating it to `code` meant every other
   * workspace either tried an empty tool group or relayed a message asking the code
   * workspace to swarm on its behalf.
   *
   * Only `swarm_map` is inherently about a codebase (it ranks directory clusters by
   * fan-in), so it stays code-only. The coordination tools — dispatch, note,
   * read_doc, handoff — are workspace-agnostic and available everywhere; with no
   * project open the run is rooted in that workspace's own agent data area.
   */
  it('keeps the codebase-specific swarm MAP confined to the code workspace', () => {
    for (const { tools } of groups()) {
      for (const tool of tools) {
        if (tool.name !== 'swarm_map') continue
        for (const ws of WORKSPACE_IDS) {
          if (ws === 'code') continue
          expect(visible(tool, ws), `${tool.name} must not be visible in ${ws}`).toBe(false)
        }
      }
    }
  })

  it('exposes SUBAGENT dispatch + coordination on every OWNER surface', () => {
    const subagentTools = ['swarm_dispatch', 'swarm_note', 'swarm_read_doc', 'swarm_handoff']
    const owner: WorkspaceId[] = ['assistant', 'code', 'telegram']
    const seen = new Set<string>()
    for (const { tools } of groups()) {
      for (const tool of tools) {
        if (!subagentTools.includes(tool.name)) continue
        seen.add(tool.name)
        for (const ws of owner) {
          expect(visible(tool, ws), `${tool.name} must be visible in ${ws}`).toBe(true)
        }
      }
    }
    // Guard against the tools being renamed out from under this assertion.
    expect([...seen].sort()).toEqual([...subagentTools].sort())
  })

  it('gives whatsapp the same subagent dispatch as the assistant (owner opt-in)', () => {
    // whatsapp inherits the assistant's subagent tools (dispatch/note/read_doc/
    // handoff). swarm_map stays code-only, so it is NOT visible in whatsapp — the
    // per-tool routing still holds; whatsapp just mirrors the assistant.
    for (const { tools } of groups()) {
      for (const tool of tools) {
        if (!tool.name.startsWith('swarm_')) continue
        expect(visible(tool, 'whatsapp'), `${tool.name}`).toBe(visible(tool, 'assistant'))
      }
    }
  })
})

describe('tool routing — per-workspace schema budget', () => {
  // Ceilings a little above the measured cost, so a genuine new tool passes but a
  // whole misrouted GROUP (the failure mode that actually happens) trips it.
  // Measured after the token-reduction pass (schema descriptions trimmed): assistant
  // 12388, code 13429, studio 17361, telegram 11844, whatsapp 6370.
  // Raised for assistant/studio/telegram when SUBAGENT dispatch + coordination
  // (swarm_dispatch/note/read_doc/handoff, ~1k of schema) became available on every
  // OWNER surface rather than code alone. That is a real new capability on those
  // surfaces, which is exactly the "genuine new tool" case this guard is meant to
  // allow; it still trips on a whole misrouted group. NOTE these are FULL-catalog
  // ceilings — the tools sit in the lazy `swarm` group, so the per-turn core-only
  // cost (asserted separately below) is unchanged. `whatsapp` is deliberately NOT
  // raised: it is the external-contact surface and does not get subagents.
  // Raised again by ~130-290 for the OWNER surfaces when `report_issue` (the
  // Control Room self-report tool, ControlRoom group, ~288 tok) became available
  // on assistant/code/studio/telegram — another genuine new capability. `report_issue`
  // is deliberately excluded from the external-contact surface.
  // WHATSAPP raised 6800 → 8800: the owner granted FULL BROWSER access to the
  // WhatsApp agent (explicit opt-in for autonomous work), so the whole Browser
  // group (~1.6k of schema) is now visible there. This is a genuine, owner-chosen
  // new capability on that surface — still hard-bounded, and whatsapp stays by far
  // the leanest surface (asserted below) since it still has no desktop/video/swarm.
  // Raised once more (+~360, whatsapp already fit under 8800) for the built-in
  // LOCAL speech tools `transcribe_audio` + `synthesize_speech` (Speech group),
  // offered to EVERY workspace so any agent can read a voice note or reply by
  // voice — another genuine cross-surface capability.
  // OWNER OPT-IN: whatsapp raised 8_800 → 22_000 — it now inherits the assistant's
  // full toolset (see ToolRegistry.visibleIn) plus its own messaging tools, so it
  // is no longer the lean external surface. Still hard-bounded to catch a whole
  // misrouted group.
  // The `studio` row was dropped when the Content Studio was retired; the three
  // Remotion lifecycle tools (~450 tok, lazy) now count toward assistant/code.
  // RE-BASELINED when groups() gained the nine factories it was missing: every
  // number above had been set against a catalog ~3k short. Measured with the full
  // set: assistant 14778, code 14714, telegram 12567, whatsapp 16081 — ceilings
  // are ~5% over (whatsapp's 22_000 had been slack by ~6k, which hid nothing but
  // would have hidden a whole misrouted group).
  // Re-baselined for the deliberate `edit_many` addition (measured: telegram
  // 13239, whatsapp 17114 — a CORE file tool, so it bills every surface that
  // edits files). Assistant/code stay under their existing ceilings.
  const BUDGET: Record<WorkspaceId, number> = {
    assistant: 15_500,
    code: 15_500,
    telegram: 13_900,
    // Re-baselined for the longer `browser_engine_start` description (it names
    // the snapshot -> act -> run loop). It is a CORE browser tool, so it is
    // billed every step on a surface that has browser access.
    // Re-baselined again for `edit_many` (measured 17114).
    whatsapp: 18_000
  }

  for (const ws of WORKSPACE_IDS) {
    it(`${ws} tool schemas stay under ${BUDGET[ws]} tokens`, () => {
      let sum = 0
      for (const { tools } of groups()) for (const tool of tools) if (visible(tool, ws)) sum += toks(tool)
      expect(sum, `${ws} tool-schema overhead`).toBeLessThan(BUDGET[ws])
    })
  }

  it('whatsapp is at least as broad as the assistant (owner opt-in — inherits its toolset)', () => {
    // Formerly "whatsapp stays the leanest surface". Under the owner opt-in the
    // WhatsApp agent inherits the assistant's tools and adds its own messaging
    // tools, so it must be at LEAST as broad as the assistant.
    const cost = (ws: WorkspaceId): number => {
      let sum = 0
      for (const { tools } of groups()) for (const tool of tools) if (visible(tool, ws)) sum += toks(tool)
      return sum
    }
    expect(cost('whatsapp')).toBeGreaterThanOrEqual(cost('assistant'))
  })
})

describe('tool routing audit (diagnostic dump)', () => {
  it('dumps per-workspace tool cost and flags misroutings', () => {
    const all = groups()
    const flat: Array<{ group: string; tool: Tool }> = []
    for (const { group, tools } of all) for (const tool of tools) flat.push({ group, tool })

    console.log(`\n=== TOTAL BUILTIN TOOLS: ${flat.length} ===\n`)

    // Per-workspace totals
    console.log('WORKSPACE            tools   tokens')
    for (const ws of WORKSPACE_IDS) {
      const mine = flat.filter(({ tool }) => visible(tool, ws))
      const sum = mine.reduce((n, { tool }) => n + toks(tool), 0)
      console.log(`  ${ws.padEnd(18)} ${String(mine.length).padStart(4)}  ${String(sum).padStart(7)}`)
    }

    // Per-group breakdown by workspace
    console.log('\nGROUP                 ' + WORKSPACE_IDS.map((w) => w.slice(0, 4).padStart(6)).join('') + '   tokens')
    for (const { group, tools } of all) {
      if (tools.length === 0) continue
      const cells = WORKSPACE_IDS.map((ws) => String(tools.filter((t) => visible(t, ws)).length).padStart(6)).join('')
      const sum = tools.reduce((n, t) => n + toks(t), 0)
      console.log(`  ${group.padEnd(20)}${cells}   ${String(sum).padStart(6)}`)
    }

    // Tools declared `workspaces: 'all'` — visible on the external-contact
    // surface too, so worth eyeballing.
    const ungated = flat.filter(({ tool }) => {
      const w = (tool as unknown as { workspaces?: unknown }).workspaces
      return w === 'all' || !w
    })
    console.log(`\n=== workspaces:'all' (visible in EVERY workspace incl. whatsapp): ${ungated.length} ===`)
    for (const { group, tool } of ungated) console.log(`  ${group.padEnd(16)} ${tool.name.padEnd(28)} ${toks(tool)} tok`)

    // Device-control tools reaching the external-contact surface.
    const leak = flat.filter(
      ({ tool }) => /^(browser|desktop)_/.test(tool.name) && visible(tool, 'whatsapp')
    )
    console.log(`\n=== DEVICE-CONTROL TOOLS VISIBLE IN WHATSAPP: ${leak.length} ===`)
    let leakToks = 0
    for (const { tool } of leak) {
      leakToks += toks(tool)
      console.log(`  ${tool.name.padEnd(26)} ${toks(tool)} tok`)
    }
    console.log(`  → ${leakToks} tokens`)

    // The 20 fattest schemas
    console.log('\n=== 20 FATTEST SCHEMAS ===')
    for (const { group, tool } of [...flat].sort((a, b) => toks(b.tool) - toks(a.tool)).slice(0, 20)) {
      const ws = (tool as unknown as { workspaces?: readonly string[] }).workspaces
      console.log(`  ${String(toks(tool)).padStart(5)} tok  ${tool.name.padEnd(26)} [${group}] ws=${Array.isArray(ws) ? ws.join(",") : String(ws)}`)
    }

    expect(flat.length).toBeGreaterThan(50)
  })
})

/**
 * The per-step CORE cost of one workspace, measured the way the Orchestrator
 * builds the request (Orchestrator.offeredToolDefs): every visible core tool
 * except `say` (registered, never offered), plus the `load_tools` definition
 * rebuilt for the groups this workspace actually has.
 */
function coreCost(ws: WorkspaceId): number {
  const all = groups()
    .flatMap(({ tools }) => tools)
    .filter((t) => visible(t, ws))
  let sum = 0
  for (const t of all) {
    if (!isCoreTool(t.name) || t.name === LOAD_TOOLS_NAME) continue
    sum += toks(t)
  }
  const present = groupsPresent(all.map((t) => t.name))
  if (present.length > 0) sum += Math.ceil(JSON.stringify(loadToolsDefinitionFor(present)).length / 4)
  return sum
}

describe('tool routing — lazy baseline (CORE-only) is small on every workspace', () => {
  // The token lever: only CORE tools ship every step; the lazy groups (browser,
  // computer, video, swarm, documents, extras, skills, mcp) load on demand via
  // `load_tools`. This pins the per-step core cost, and fails loudly if a heavy
  // tool is ever mistagged as core (which would silently re-inflate every turn).
  //
  // Re-baselined when groups() gained the nine factories it had been missing:
  // the old 6_000 / 7_500 ceilings passed only because ~3k tokens of real core
  // schema were never measured. Measured then (this estimator) after moving
  // verify_knowledge + report_issue into `extras` and rebuilding the loader menu
  // per workspace — see LEAN_BUDGET_TOKENS for the numbers and headroom.
  // OWNER OPT-IN: whatsapp inherits the assistant's CORE tools AND adds its own
  // core messaging tools (ask_group / whatsapp_send_*), so its core baseline runs
  // higher than the owner surfaces.
  const LEAN_BUDGET: Record<WorkspaceId, number> = LEAN_BUDGET_TOKENS

  for (const ws of WORKSPACE_IDS) {
    it(`${ws} core-only tool cost stays under ${LEAN_BUDGET[ws]}`, () => {
      expect(coreCost(ws), `${ws} core-only overhead`).toBeLessThan(LEAN_BUDGET[ws])
    })
  }

  it('the lean baseline is a large cut on the heavy owner workspaces', () => {
    // whatsapp now has the (lazy) browser group but still no desktop/video/swarm,
    // so its CORE-only cost stays small — its lean is well below its full, and the
    // biggest cut still shows up on the tool-heavy owner surfaces.
    const cost = (ws: WorkspaceId, coreOnly: boolean): number => {
      let sum = 0
      for (const { tools } of groups()) {
        for (const t of tools) {
          if (!visible(t, ws)) continue
          if (coreOnly && !isCoreTool(t.name)) continue
          sum += toks(t)
        }
      }
      return sum
    }
    for (const ws of ['assistant', 'code'] as WorkspaceId[]) {
      expect(cost(ws, true), `${ws} lean vs full`).toBeLessThan(cost(ws, false) * 0.6)
    }
    // Telegram lost the lazy publishing gateway with the Content Studio, so its
    // FULL catalog shrank while its core set did not: the cut is smaller (~61%
    // lean/full) but still real. Its absolute core cost is pinned by LEAN_BUDGET.
    expect(cost('telegram', true), 'telegram lean vs full').toBeLessThan(cost('telegram', false) * 0.65)
  })

  it('load_tools itself is always core (never gated behind a group)', () => {
    const loader = createToolLoaderTools()[0]!
    expect(isCoreTool(loader.name)).toBe(true)
  })
})

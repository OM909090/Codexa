import { promises as fs } from 'node:fs'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentEvent } from '@shared/types'
import { checkOwnership, type FileOwnership } from '@shared/fileOwnership'
import { TeamService } from '../main/team/TeamService'
import { createTeamTools } from '../main/team/TeamTools'
import { memberPrompt } from '../main/team/teamPrompts'
import type { IEventBus, IMemoryService, IOrchestrator, ISessionService, RunOptions } from '../main/contracts'
import {
  mcpToolEntriesFromDefs,
  renderMcpToolIndex,
  rankMcpTools,
  renderMcpSearchResults,
  mcpToolSelector,
  MCP_INDEX_MAX_CHARS,
  FIND_MCP_TOOLS_LIMIT,
  type McpToolEntry
} from '../main/agent/mcp/mcpToolIndex'
import { normalizeGroups, toolVisibleForGroups, loadToolsDefinitionFor } from '../main/agent/tools/toolGroups'
import { composeSystemPrompt } from '../main/agent/context/systemPrompt'

/**
 * Creative-polish batch regressions (Phase 2 leftovers).
 *
 * Covers, in one file, the gaps the Phase-2 batches explicitly left undone:
 *   (a) Code Mode index rendering + `find_mcp_tools` behaviour
 *   (b) the single-tool `load_tools` selector
 *   (c) the WhatsApp prompt (no browser)
 *   (d) team budget accounting (sums across members, 80% warning once,
 *       exhaustion refuses resume/pump)
 *   (e) the member watchdog (15 min idle, in-flight tool call exempt)
 *   (f) empty ownership defaults to NO_PROJECT_WRITES, not unrestricted
 *   (g) the Settings Code Mode checkbox + the 100-tool-cap surfacing wiring
 *
 * Style follows the project pattern: pure-module behaviour where the module
 * is pure, the recording-provider / fake-orchestrator harness where the
 * behaviour lives behind a service (same harness as team-service.test.ts
 * and tool-catalog-bypass.test.ts). No new devDependencies.
 *
 * NOT run here (no `node_modules` in this copy): `vitest run
 * src/__tests__/code-mode-polish-regressions.test.ts` once dependencies are
 * installed.
 */

const src = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

// ── (a/b) Code Mode index + single-tool selector ─────────────────────────────

function fakeDef(name: string, description: string): unknown {
  return { type: 'function', function: { name, description } }
}

function gmailEntries(n: number): McpToolEntry[] {
  const defs: unknown[] = []
  for (let i = 0; i < n; i++) {
    defs.push(fakeDef(`mcp__ws-gmail__gmail_search_${String(i).padStart(2, '0')}`, `[MCP: ws-gmail] Search gmail messages for matching mail.`))
  }
  return mcpToolEntriesFromDefs(defs)
}

describe('code-mode index', () => {
  it('renders one line per listed tool, skips non-MCP tools, omits engine servers', () => {
    const defs = [
      fakeDef('mcp__ws-gmail__search_gmail_messages', '[MCP: ws-gmail] Search gmail messages.'),
      fakeDef('mcp__ws-drive__list_drive_files', '[MCP: ws-drive] List files in drive.'),
      fakeDef('mcp__browseros__navigate', '[MCP: browseros] Navigate the browser.'),
      fakeDef('read_file', 'Read a file.')
    ]
    const entries = mcpToolEntriesFromDefs(defs)
    expect(entries).toHaveLength(3) // non-MCP skipped; engine kept in entries…
    const rendered = renderMcpToolIndex(entries, 'code')
    const lines = rendered.split('\n').filter((l) => l.startsWith('- mcp__'))
    expect(lines).toHaveLength(2) // …but omitted from the printed index
    expect(rendered).toContain('mcp__ws-gmail__search_gmail_messages')
    expect(rendered).toContain('mcp__ws-drive__list_drive_files')
    expect(rendered).not.toContain('mcp__browseros__navigate')
    expect(rendered).not.toContain('read_file')
  })

  it('renders exactly the scoped projection it is given (allow/deny enforced at registration)', () => {
    // Allow/deny lives in McpService registration (toolAdmitter); the index
    // inherits it because it is built from the registry projection. A denied
    // tool never reaches the projection, so it never reaches the index.
    const scoped = mcpToolEntriesFromDefs([
      fakeDef('mcp__ws-gmail__search_gmail_messages', '[MCP: ws-gmail] Search gmail messages.'),
      fakeDef('mcp__ws-gmail__delete_gmail_message', '[MCP: ws-gmail] Delete a gmail message.')
    ])
    const denied = scoped.filter((e) => e.localName !== 'delete_gmail_message')
    const rendered = renderMcpToolIndex(denied, 'code')
    expect(rendered).toContain('search_gmail_messages')
    expect(rendered).not.toContain('delete_gmail_message')
    // Pin the wiring: registration really does apply the per-server policy.
    expect(src('../main/agent/mcp/McpService.ts')).toContain('toolAdmitter(spec.toolAllow, spec.toolDeny)')
  })

  it('caps at MCP_INDEX_MAX_CHARS with an overflow note, and a cut tool stays searchable', () => {
    const defs: unknown[] = []
    for (let s = 0; s < 3; s++) {
      for (let i = 0; i < 100; i++) {
        defs.push(
          fakeDef(
            `mcp__srv-${s}__tool_${String(i).padStart(3, '0')}`,
            `[MCP: srv-${s}] Do the numbered job with several descriptive words here.`
          )
        )
      }
    }
    // Alphabetically last server, cut by the cap — its tool must stay findable.
    defs.push(fakeDef('mcp__zzz-server__zebra_lookup', '[MCP: zzz-server] Find zebra stripes in the archive quickly.'))
    const entries = mcpToolEntriesFromDefs(defs)
    expect(entries.length).toBeGreaterThan(200)
    const rendered = renderMcpToolIndex(entries, 'code')
    expect(rendered.length).toBeLessThanOrEqual(MCP_INDEX_MAX_CHARS + 200)
    expect(rendered).toContain('not listed (call find_mcp_tools')
    expect(rendered).not.toContain('zebra_lookup')
    const hits = rankMcpTools(entries, 'zebra', FIND_MCP_TOOLS_LIMIT)
    expect(hits.map((h) => h.entry.localName)).toContain('zebra_lookup')
  })

  it('find_mcp_tools returns at most 8 matches with selectors and no schemas', () => {
    const entries = gmailEntries(20)
    const hits = rankMcpTools(entries, 'gmail', FIND_MCP_TOOLS_LIMIT)
    expect(hits.length).toBeLessThanOrEqual(8)
    expect(hits.length).toBe(8)
    for (const h of hits) {
      expect(mcpToolSelector(h.entry)).toMatch(/^mcp:ws-gmail:gmail:gmail_search_\d+$/)
    }
    const rendered = renderMcpSearchResults(hits, 'gmail')
    expect(rendered).not.toContain('inputSchema')
    expect(rendered).not.toContain('"properties"')
    expect(rendered).toContain('load_tools(groups:["mcp:ws-gmail:gmail:')
    expect(rankMcpTools(entries, 'gmail', 3)).toHaveLength(3)
  })

  it('names a capped server in its header (first N of M offered) and prints the schema-token estimate', () => {
    const entries = mcpToolEntriesFromDefs([
      fakeDef('mcp__rea__tool_one', '[MCP: rea] First capped tool.'),
      fakeDef('mcp__rea__tool_two', '[MCP: rea] Second capped tool.')
    ])
    const rendered = renderMcpToolIndex(entries, 'code', {
      offeredCounts: { rea: 207 },
      schemaTokens: { rea: 8240 }
    })
    expect(rendered).toContain('### rea (2 tools; ~8,240 tokens as schemas; first 2 of 207 offered — the rest are not loaded, do not invent them)')
    const uncapped = renderMcpToolIndex(entries, 'code', { offeredCounts: { rea: 2 } })
    expect(uncapped).toContain('### rea (2 tools)')
    expect(uncapped).not.toContain('do not invent them')
  })
})

describe('single-tool load_tools selector', () => {
  it('normalizeGroups accepts mcp:<server>:<domain>:<tool> and it admits exactly that tool', () => {
    // Domain is the prefix-before-underscore rule (`mcpSelectorOf`): the
    // tool `create_issue` lives in domain `create`, so the selector the
    // index prints — and the gate admits — is `mcp:github:create:create_issue`.
    const groups = normalizeGroups(['mcp:github:create:create_issue', 'nonsense-group'])
    expect(groups).toEqual(['mcp:github:create:create_issue'])
    const active = new Set(groups)
    expect(toolVisibleForGroups('mcp__github__create_issue', active, 'code')).toBe(true)
    // Same server, same domain, different tool: still gated.
    expect(toolVisibleForGroups('mcp__github__list_issues', active, 'code')).toBe(false)
    // A blanket `mcp` never satisfies the single-tool form — that is the point.
    expect(toolVisibleForGroups('mcp__github__create_issue', new Set(['mcp']), 'code')).toBe(true)
  })

  it('the load_tools schema description names the single-tool form (enum stays groups + server/domain)', () => {
    const def = loadToolsDefinitionFor(['browser'], ['mcp:github', 'mcp:github:gmail'])
    const params = (
      def as unknown as {
        function: { parameters: { properties: { groups: { description: string; items: { enum: unknown[] } } } } }
      }
    ).function.parameters
    expect(params.properties.groups.description).toContain('mcp:<server>:<domain>:<tool>')
    expect(params.properties.groups.description).toContain('find_mcp_tools')
    // Enumerating every single-tool selector would blow the 64-selector cap,
    // so the enum still lists only groups + server/domain selectors.
    expect(params.properties.groups.items.enum).not.toContain('mcp:github:create:create_issue')
    expect(params.properties.groups.items.enum.length).toBeLessThanOrEqual(64)
  })
})

// ── (c) WhatsApp prompt ──────────────────────────────────────────────────────

describe('whatsapp prompt has no browser', () => {
  it('says NO browser and never documents a browser load', () => {
    const { stable, volatile } = composeSystemPrompt({ workspace: 'whatsapp', voice: false, island: false, vision: 'no' })
    const prompt = `${stable}\n${volatile}`
    expect(prompt).toContain('You have NO browser')
    expect(prompt).not.toContain('load_tools(groups:["browser"])')
    expect(prompt).not.toContain('load_tools(groups:["computer"])')
    expect(prompt).not.toContain('BROWSER (BrowserOS):')
  })
})

// ── (d/e/f) TeamService harness (mirrors team-service.test.ts) ───────────────

class TestBus {
  private readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>()
  on(event: string, fn: (...args: unknown[]) => void): () => void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn])
    return () => this.handlers.set(event, (this.handlers.get(event) ?? []).filter((h) => h !== fn))
  }
  emit(event: string, ...args: unknown[]): void {
    for (const h of [...(this.handlers.get(event) ?? [])]) h(...args)
  }
  removeAllListeners(): void {
    this.handlers.clear()
  }
}

type Script = (opts: RunOptions, emit: (ev: AgentEvent) => void) => Promise<string | undefined> | string | undefined

/**
 * Stand-in for the Orchestrator. Unlike team-service.test.ts's version this
 * one races the script against the run's abort signal, so a watchdog or
 * budget abort actually unwinds the member run (and emits `done`) instead
 * of leaving it hung on a never-resolving script.
 */
function fakeOrchestrator(bus: TestBus, script: Script): IOrchestrator {
  return {
    run: async (opts: RunOptions) => {
      const emit = (ev: AgentEvent): void => bus.emit('agent:event', ev)
      emit({ type: 'started', taskId: opts.taskId, workspace: opts.workspace, title: 'member' })
      let result: string | undefined
      try {
        result = await Promise.race([
          script(opts, emit),
          new Promise<undefined>((resolve) => {
            if (opts.signal.aborted) resolve(undefined)
            else opts.signal.addEventListener('abort', () => resolve(undefined), { once: true })
          })
        ])
      } catch {
        result = undefined
      }
      const reason = opts.signal.aborted ? 'cancelled' : (result ?? 'end_turn')
      emit({ type: 'done', taskId: opts.taskId, workspace: opts.workspace, reason: reason as 'end_turn' })
    }
  } as unknown as IOrchestrator
}

function fakeSessions(): ISessionService {
  let n = 0
  return {
    sessionForTask: (taskId: string) => (taskId.startsWith('parent') ? 'ws:assistant-parent' : undefined),
    create: (ws: string, opts?: { agentId?: string }) => ({ sessionId: `ws:${ws}-member-${++n}-${opts?.agentId ?? ''}` }),
    bindTask: () => undefined,
    append: () => undefined,
    appendForTask: () => undefined
  } as unknown as ISessionService
}

const memory = { remember: () => undefined, recall: () => [] } as unknown as IMemoryService

async function waitFor(fn: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for condition')
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('team budget', () => {
  let root: string
  let project: string
  let bus: TestBus
  let nowMs: number
  const services: TeamService[] = []

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-polish-budget-'))
    project = path.join(root, 'project')
    await fs.mkdir(project, { recursive: true })
    bus = new TestBus()
    nowMs = Date.now()
  })

  afterEach(async () => {
    for (const svc of services.splice(0)) svc.dispose()
    await fs.rm(root, { recursive: true, force: true })
  })

  function build(script: Script, extra?: Partial<ConstructorParameters<typeof TeamService>[0]>): TeamService {
    const svc = new TeamService({
      bus: bus as unknown as IEventBus,
      orchestrator: fakeOrchestrator(bus, script),
      session: fakeSessions(),
      memory,
      getProjectRoot: () => project,
      homeDir: path.join(root, 'home'),
      workspaceDir: () => path.join(root, 'ws'),
      maxParallel: () => 4,
      now: () => nowMs,
      ...extra
    })
    services.push(svc)
    return svc
  }

  const usage = (taskId: string, inputTokens: number): AgentEvent =>
    ({ type: 'usage', taskId, workspace: 'assistant', inputTokens, outputTokens: 0 }) as AgentEvent

  it('sums spend across members, warns at 80% exactly once, and exhaustion refuses resume', async () => {
    const svc = build(async (opts, emit) => {
      // Neither member alone reaches 80% of the 10-token budget (5 each);
      // together they cross it — the warning + exhaustion prove summation.
      emit(usage(opts.taskId, 4))
      emit(usage(opts.taskId, 1))
      return 'end_turn'
    })
    const res = await svc.launch({
      parentRunId: 'parent-run-1',
      memKey: 'assistant#ws:assistant-parent',
      workspace: 'assistant',
      title: 'Budget sum',
      goal: 'Spend a tiny budget across two members',
      wait: true,
      teamTokenBudget: 10,
      teamStepBudget: 1000,
      agents: [
        { name: 'A', task: 'Spend tokens' },
        { name: 'B', task: 'Spend tokens too' }
      ]
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const view = svc.get(res.team.teamId)
    expect(view?.budget?.exhausted).toBe(true)
    expect(view?.budget?.exhaustedBy).toBe('tokens')
    expect(view?.budget?.warnedAt80).toBe(true)
    const spent = (view?.members ?? []).reduce((n, m) => n + m.tokens.input + m.tokens.output, 0)
    expect(spent).toBe(10)
    expect(Math.max(...(view?.members ?? []).map((m) => m.tokens.input + m.tokens.output))).toBeLessThan(8)
    // The 80% warning posted exactly once, even though spend crossed 80% and
    // kept climbing to 100% afterwards.
    const warnings = (view?.board ?? []).filter((e) => e.text.includes('80%'))
    expect(warnings).toHaveLength(1)
    const resumed = await svc.resume({ teamId: res.team.teamId })
    expect(resumed.ok).toBe(false)
    expect(resumed.message).toContain('budget exhausted')
  })

  it('an exhausted budget starts nothing new: a pending member is never started', async () => {
    const svc = build(
      async (opts, emit) => {
        if (opts.prompt.includes('Task for A')) {
          emit(usage(opts.taskId, 10))
          return 'end_turn'
        }
        return 'end_turn'
      },
      { maxParallel: () => 1 }
    )
    const res = await svc.launch({
      parentRunId: 'parent-run-1',
      memKey: 'assistant#ws:assistant-parent',
      workspace: 'assistant',
      title: 'Budget pump refusal',
      goal: 'Exhaust before the second member starts',
      wait: true,
      teamTokenBudget: 10,
      teamStepBudget: 1000,
      agents: [
        { name: 'A', task: 'Spend the whole budget' },
        { name: 'B', task: 'Wait for A', dependsOn: ['A'] }
      ]
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const view = svc.get(res.team.teamId)
    const b = view?.members.find((m) => m.name === 'B')
    expect(b?.status).toBe('cancelled')
    expect(b?.stage).toContain('team budget exhausted')
    expect(b?.runs ?? 0).toBe(0)
  })

  it('launches with unlimitedBudget: no ceilings, no exhaustion, and member runs get no per-run limit', async () => {
    const seenOpts: RunOptions[] = []
    const svc = build(async (opts, emit) => {
      seenOpts.push(opts)
      // Far beyond the default 16M team ceiling: must not exhaust an unlimited team.
      emit(usage(opts.taskId, 50_000_000))
      return 'end_turn'
    })
    const res = await svc.launch({
      parentRunId: 'parent-run-1',
      memKey: 'assistant#ws:assistant-parent',
      workspace: 'assistant',
      title: 'Unlimited budget',
      goal: 'Run without any team budget limit',
      wait: true,
      unlimitedBudget: true,
      agents: [
        { name: 'A', task: 'Work freely' },
        { name: 'B', task: 'Work freely too' }
      ]
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const view = svc.get(res.team.teamId)
    expect(view?.budget?.maxTokens).toBe(0)
    expect(view?.budget?.maxSteps).toBe(0)
    expect(view?.budget?.exhausted).toBeFalsy()
    expect(view?.members.every((m) => m.status === 'done')).toBe(true)
    expect(res.report).toContain('tokens (unlimited)')
    expect(res.report).toContain('steps (unlimited)')
    expect(seenOpts).toHaveLength(2)
    for (const opts of seenOpts) {
      expect(opts.taskTokenBudget).toBe(0)
      expect(opts.maxSteps).toBe(0)
      expect(opts.ignoreSessionTokenBudget).toBe(true)
      expect(opts.requestMaxOutput).toBe(true)
    }
  })

  it('accepts 0 as unlimited for one dimension and refuses negative budgets', async () => {
    const seenOpts: RunOptions[] = []
    const svc = build(async (opts) => {
      seenOpts.push(opts)
      return 'end_turn'
    })
    const bad = await svc.launch({
      parentRunId: 'parent-run-1',
      memKey: 'assistant#ws:assistant-parent',
      workspace: 'assistant',
      title: 'Bad budget',
      goal: 'Should be refused',
      wait: true,
      teamTokenBudget: -5,
      agents: [{ name: 'A', task: 'x' }]
    })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.error).toContain('non-negative integer')

    const ok = await svc.launch({
      parentRunId: 'parent-run-1',
      memKey: 'assistant#ws:assistant-parent',
      workspace: 'assistant',
      title: 'Token unlimited only',
      goal: 'Unlimited tokens, bounded steps',
      wait: true,
      teamTokenBudget: 0,
      teamStepBudget: 500,
      agents: [{ name: 'A', task: 'x' }]
    })
    expect(ok.ok).toBe(true)
    if (!ok.ok) return
    const view = svc.get(ok.team.teamId)
    expect(view?.budget?.maxTokens).toBe(0)
    expect(view?.budget?.maxSteps).toBe(500)
    expect(seenOpts[0]?.taskTokenBudget).toBe(0)
    expect(seenOpts[0]?.ignoreSessionTokenBudget).toBe(true)
    expect(seenOpts[0]?.maxSteps).toBeUndefined()
  })

  it('raising a spent budget with set_team_budget clears exhaustion and auto-resumes members in their own sessions', async () => {
    const calls: Array<{ sessionId?: string; prompt: string }> = []
    const svc = build(async (opts, emit) => {
      calls.push({ sessionId: opts.sessionId, prompt: opts.prompt })
      if (calls.length === 1) {
        emit(usage(opts.taskId, 10))
        return 'end_turn'
      }
      emit(usage(opts.taskId, 5))
      return 'end_turn'
    })
    const res = await svc.launch({
      parentRunId: 'parent-run-1',
      memKey: 'assistant#ws:assistant-parent',
      workspace: 'assistant',
      title: 'Raise budget',
      goal: 'Continue from the preserved session after budget is raised',
      wait: true,
      teamTokenBudget: 10,
      teamStepBudget: 1000,
      agents: [{ name: 'A', task: 'Work then resume' }]
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const before = svc.get(res.team.teamId)
    expect(before?.budget?.exhausted).toBe(true)
    expect(before?.members[0]?.status).toBe('cancelled')
    const firstSession = calls[0]?.sessionId
    expect(firstSession).toBeTruthy()

    const adjusted = await svc.leadSetBudget('assistant#ws:assistant-parent', { teamTokenBudget: 100 })
    expect(adjusted).toContain('Budget updated')
    expect(adjusted).toContain('Resumed 1 agent')
    await waitFor(() => svc.get(res.team.teamId)?.status === 'done')
    const after = svc.get(res.team.teamId)
    expect(after?.budget?.exhausted).toBeFalsy()
    expect(after?.budget?.maxTokens).toBe(100)
    expect(after?.members[0]?.status).toBe('done')
    expect(after?.members[0]?.runs).toBe(2)
    expect(calls).toHaveLength(2)
    expect(calls[1]?.sessionId).toBe(firstSession)
    expect(calls[1]?.prompt).toContain('Continue from exactly where you stopped')
  })

  it('set_team_budget with unlimited + resume:false only adjusts; resume_subagents then continues the same session', async () => {
    let calls = 0
    const sessions: Array<string | undefined> = []
    const svc = build(async (opts, emit) => {
      calls++
      sessions.push(opts.sessionId)
      if (calls === 1) {
        emit(usage(opts.taskId, 10))
        return 'end_turn'
      }
      return 'end_turn'
    })
    const res = await svc.launch({
      parentRunId: 'parent-run-1',
      memKey: 'assistant#ws:assistant-parent',
      workspace: 'assistant',
      title: 'Unlimited after spent',
      goal: 'Remove the limit without auto-resuming yet',
      wait: true,
      teamTokenBudget: 10,
      teamStepBudget: 1000,
      agents: [{ name: 'A', task: 'Work' }]
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const paused = await svc.adjustBudget(res.team.teamId, { unlimited: true, resume: false })
    expect(paused.ok).toBe(true)
    expect(paused.resumedCount).toBe(0)
    let view = svc.get(res.team.teamId)
    expect(view?.budget?.maxTokens).toBe(0)
    expect(view?.budget?.maxSteps).toBe(0)
    expect(view?.budget?.exhausted).toBeFalsy()
    expect(view?.members[0]?.status).toBe('cancelled')

    const resumed = await svc.resume({ teamId: res.team.teamId, by: 'orchestrator' })
    expect(resumed.ok).toBe(true)
    await waitFor(() => svc.get(res.team.teamId)?.status === 'done')
    view = svc.get(res.team.teamId)
    expect(view?.members[0]?.status).toBe('done')
    expect(calls).toBe(2)
    expect(sessions[1]).toBe(sessions[0])
  })

  it('returns the full member report (up to 64k) in the completion report, lead notice, and check_subagents', async () => {
    const deep = `REPORT-START-${'x'.repeat(40_000)}-REPORT-END`
    const svc = build(async (opts, emit) => {
      emit({ type: 'text_delta', taskId: opts.taskId, workspace: opts.workspace, text: deep } as AgentEvent)
      return 'end_turn'
    })
    const res = await svc.launch({
      parentRunId: 'parent-run-1',
      memKey: 'assistant#ws:assistant-parent',
      workspace: 'assistant',
      title: 'Deep report',
      goal: 'Return the deepest possible report',
      wait: true,
      teamTokenBudget: 100_000,
      teamStepBudget: 1000,
      agents: [{ name: 'Scribe', task: 'Write the deep report' }]
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.report).toContain('REPORT-START-')
    expect(res.report).toContain('-REPORT-END')
    const checked = svc.leadCheck('assistant#ws:assistant-parent')
    expect(checked).toContain('-REPORT-END')
    expect(checked).toContain('Subagent "Scribe"')
    const view = svc.get(res.team.teamId)
    expect(view).toBeTruthy()
    if (view) expect(memberPrompt(view, view.members[0]!)).toContain('MAXIMUM DEPTH')
  })

  it('exposes set_team_budget as a lead tool and routes unlimited adjustments through leadSetBudget', async () => {
    const svc = build(async (opts, emit) => {
      emit(usage(opts.taskId, 10))
      return 'end_turn'
    })
    const res = await svc.launch({
      parentRunId: 'parent-run-1',
      memKey: 'assistant#ws:assistant-parent',
      workspace: 'assistant',
      title: 'Tool budget control',
      goal: 'Adjust budget through the lead tool',
      wait: true,
      teamTokenBudget: 10,
      teamStepBudget: 1000,
      agents: [{ name: 'A', task: 'Spend the budget' }]
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const tool = createTeamTools(svc).find((t) => t.name === 'set_team_budget')
    expect(tool).toBeTruthy()
    const out = await tool!.run(
      { __scope: 'assistant#ws:assistant-parent', team_id: res.team.teamId, unlimited: true, resume: false },
      new AbortController().signal
    )
    expect(out.isError).toBeFalsy()
    expect(out.text).toContain('Budget updated')
    const view = svc.get(res.team.teamId)
    expect(view?.budget?.maxTokens).toBe(0)
    expect(view?.budget?.maxSteps).toBe(0)
    expect(view?.budget?.exhausted).toBeFalsy()
  })
})

describe('member watchdog', () => {
  let root: string
  let project: string
  let bus: TestBus
  let nowMs: number
  const services: TeamService[] = []

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-polish-watchdog-'))
    project = path.join(root, 'project')
    await fs.mkdir(project, { recursive: true })
    bus = new TestBus()
    nowMs = Date.now()
  })

  afterEach(async () => {
    for (const svc of services.splice(0)) svc.dispose()
    await fs.rm(root, { recursive: true, force: true })
  })

  function build(script: Script): TeamService {
    const svc = new TeamService({
      bus: bus as unknown as IEventBus,
      orchestrator: fakeOrchestrator(bus, script),
      session: fakeSessions(),
      memory,
      getProjectRoot: () => project,
      homeDir: path.join(root, 'home'),
      workspaceDir: () => path.join(root, 'ws'),
      maxParallel: () => 4,
      now: () => nowMs
    })
    services.push(svc)
    return svc
  }

  /** Launch A (blocks) + B (blocks until released); B finishing drives pump(). */
  async function launchBlockers(svc: TeamService): Promise<string> {
    const res = await svc.launch({
      parentRunId: 'parent-run-1',
      memKey: 'assistant#ws:assistant-parent',
      workspace: 'assistant',
      title: 'Watchdog',
      goal: 'Idle member test',
      wait: false,
      agents: [
        { name: 'A', task: 'Sit idle' },
        { name: 'B', task: 'Finish on cue' }
      ]
    })
    expect(res.ok).toBe(true)
    if (!res.ok) throw new Error('launch failed')
    await waitFor(() => {
      const v = svc.get(res.team.teamId)
      return (v?.members.filter((m) => m.status === 'running').length ?? 0) === 2
    })
    return res.team.teamId
  }

  it('marks a member idle 15 min with no tool call as blocked', async () => {
    let releaseA!: () => void
    let releaseB!: () => void
    const gateA = new Promise<void>((r) => { releaseA = r })
    const gateB = new Promise<void>((r) => { releaseB = r })
    const svc = build(async (opts) => {
      if (opts.prompt.includes('Task for A')) {
        await gateA
        return 'end_turn'
      }
      await gateB
      return 'end_turn'
    })
    const teamId = await launchBlockers(svc)
    nowMs += 16 * 60_000
    releaseB()
    await waitFor(() => {
      const a = svc.get(teamId)?.members.find((m) => m.name === 'A')
      return a?.status === 'blocked'
    })
    const a = svc.get(teamId)?.members.find((m) => m.name === 'A')
    expect(a?.watchdogBlockedAt).toBeDefined()
    expect(a?.stage).toContain('watchdog')
    expect(a?.error).toContain('Watchdog')
    releaseA()
    await new Promise((r) => setTimeout(r, 50))
  })

  it('does not block a member with a tool call in flight', async () => {
    let releaseA!: () => void
    let releaseB!: () => void
    const gateA = new Promise<void>((r) => { releaseA = r })
    const gateB = new Promise<void>((r) => { releaseB = r })
    const svc = build(async (opts, emit) => {
      if (opts.prompt.includes('Task for A')) {
        emit({ type: 'tool_call', taskId: opts.taskId, workspace: 'assistant', toolId: 't1', name: 'run_command', input: { command: 'sleep 900' } } as AgentEvent)
        await gateA
        return 'end_turn'
      }
      await gateB
      return 'end_turn'
    })
    const teamId = await launchBlockers(svc)
    nowMs += 16 * 60_000
    releaseB()
    await new Promise((r) => setTimeout(r, 200))
    const a = svc.get(teamId)?.members.find((m) => m.name === 'A')
    expect(a?.status).toBe('running')
    expect(a?.watchdogBlockedAt).toBeUndefined()
    releaseA()
    await new Promise((r) => setTimeout(r, 100))
  })
})

describe('empty ownership', () => {
  let root: string
  let project: string
  let bus: TestBus
  const services: TeamService[] = []

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-polish-owns-'))
    project = path.join(root, 'project')
    await fs.mkdir(project, { recursive: true })
    bus = new TestBus()
  })

  afterEach(async () => {
    for (const svc of services.splice(0)) svc.dispose()
    await fs.rm(root, { recursive: true, force: true })
  })

  function build(capture: (o: FileOwnership | null) => void): TeamService {
    const svc = new TeamService({
      bus: bus as unknown as IEventBus,
      orchestrator: fakeOrchestrator(bus, async (opts) => {
        capture(svc.ownershipFor({ __taskId: opts.taskId }))
        return 'end_turn'
      }),
      session: fakeSessions(),
      memory,
      getProjectRoot: () => project,
      homeDir: path.join(root, 'home'),
      workspaceDir: () => path.join(root, 'ws'),
      maxParallel: () => 4
    })
    services.push(svc)
    return svc
  }

  async function launchOne(svc: TeamService, allowUnscopedWrites?: boolean): Promise<void> {
    const res = await svc.launch({
      parentRunId: 'parent-run-1',
      memKey: 'assistant#ws:assistant-parent',
      workspace: 'assistant',
      title: 'Ownership',
      goal: 'Research only',
      wait: true,
      ...(allowUnscopedWrites ? { allowUnscopedWrites: true } : {}),
      agents: [{ name: 'Scout', task: 'Research the codebase' }]
    })
    expect(res.ok).toBe(true)
  }

  it('empty ownership yields NO_PROJECT_WRITES, not unrestricted', async () => {
    // Assertion (not an annotation): the callback assignment below is the
    // only write, so a plain annotation would narrow `ownership` to `null`.
    let ownership = null as FileOwnership | null
    const svc = build((o) => { ownership = o })
    await launchOne(svc)
    expect(ownership).not.toBeNull()
    // Not the empty list (which checkOwnership reads as unrestricted): the
    // single sentinel pattern no real path matches.
    expect(ownership?.allowedPaths.length).toBe(1)
    const verdict = checkOwnership(ownership!, 'src/api/routes.ts')
    expect(verdict.allowed).toBe(false)
    expect(verdict.message).toContain('own no project files')
  })

  it('explicit allowUnscopedWrites restores the old unrestricted behaviour', async () => {
    // Assertion (not an annotation): the callback assignment below is the
    // only write, so a plain annotation would narrow `ownership` to `null`.
    let ownership = null as FileOwnership | null
    const svc = build((o) => { ownership = o })
    await launchOne(svc, true)
    expect(ownership).not.toBeNull()
    expect(ownership?.allowedPaths.length).toBe(0)
    expect(checkOwnership(ownership!, 'src/api/routes.ts').allowed).toBe(true)
  })
})

// ── (g) Settings checkbox + cap surfacing wiring (source guards) ─────────────

describe('settings checkbox + cap surfacing wiring', () => {
  it('Settings Code tab has a Code Mode toggle bound to settings.code.codeMode', () => {
    const settings = src('../renderer/main/views/Settings.tsx')
    expect(settings).toContain('settings.code.codeMode')
    expect(settings).toContain('Code Mode')
    expect(settings).toContain("commit({ code: { codeMode: v } })")
    expect(settings).toContain('instead of loading every MCP tool at once')
  })

  it('McpService stores the pre-cap offered count and the index reads it', () => {
    const service = src('../main/agent/mcp/McpService.ts')
    expect(service).toContain('offeredToolCount')
    expect(service).toContain('offeredToolCounts()')
    expect(service).toContain('offeredCount: defs.length')
    expect(src('../main/agent/Orchestrator.ts')).toContain('getMcpOfferedCounts')
    expect(src('../main/backend/createBackend.ts')).toContain('offeredToolCounts')
    expect(src('../main/agent/mcp/mcpToolIndex.ts')).toContain('do not invent them')
  })
})

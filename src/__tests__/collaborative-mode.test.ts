import { promises as fs } from 'node:fs'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentEvent } from '@shared/types'
import { TeamService } from '../main/team/TeamService'
import { partitionRepositoryForCollab } from '../main/team/collabPartitioner'
import { composeSystemPrompt } from '../main/agent/context/systemPrompt'
import type { IEventBus, IMemoryService, IOrchestrator, ISessionService, RunOptions } from '../main/contracts'

const src = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

class TestBus {
  private readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>()
  on(event: string, fn: (...args: unknown[]) => void): () => void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn])
    return () => this.handlers.set(event, (this.handlers.get(event) ?? []).filter((h) => h !== fn))
  }
  emit(event: string, ...args: unknown[]): void {
    for (const h of [...(this.handlers.get(event) ?? [])]) h(...args)
  }
}

type Script = (opts: RunOptions, emit: (ev: AgentEvent) => void) => Promise<string | undefined> | string | undefined

function fakeOrchestrator(bus: TestBus, script: Script): IOrchestrator {
  return {
    run: async (opts: RunOptions) => {
      const emit = (ev: AgentEvent): void => bus.emit('agent:event', ev)
      emit({ type: 'started', taskId: opts.taskId, workspace: opts.workspace, title: 'member' })
      const result = await script(opts, emit)
      const reason = opts.signal.aborted ? 'cancelled' : (result ?? 'end_turn')
      emit({ type: 'done', taskId: opts.taskId, workspace: opts.workspace, reason: reason as 'end_turn' })
    }
  } as unknown as IOrchestrator
}

function fakeSessions(): ISessionService {
  let n = 0
  return {
    sessionForTask: (taskId: string) => (taskId.startsWith('parent') ? 'ws:code-parent' : undefined),
    create: (ws: string, opts?: { agentId?: string }) => ({ sessionId: `ws:${ws}-member-${++n}-${opts?.agentId ?? ''}` }),
    bindTask: () => undefined,
    append: () => undefined,
    appendForTask: () => undefined
  } as unknown as ISessionService
}

const memory = { remember: () => undefined, recall: () => [] } as unknown as IMemoryService

describe('Collaborative Mode (Code Workspace Only)', () => {
  let root: string
  let project: string
  let bus: TestBus

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-collab-'))
    project = path.join(root, 'project')
    await fs.mkdir(path.join(project, 'src', 'api'), { recursive: true })
    await fs.mkdir(path.join(project, 'src', 'ui'), { recursive: true })
    await fs.writeFile(path.join(project, 'src', 'api', 'routes.ts'), 'export const routes = []\n')
    await fs.writeFile(path.join(project, 'src', 'ui', 'App.tsx'), 'export const App = () => null\n')
    await fs.writeFile(path.join(project, 'package.json'), '{"name":"demo"}\n')
    bus = new TestBus()
  })

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  it('partitions a repository into disjoint areas and groups at most 5 workers per planner', () => {
    const requested = Array.from({ length: 7 }, (_, i) => ({
      name: `area-${i + 1}`,
      owns: [`src/mod${i + 1}/**`]
    }))
    const res = partitionRepositoryForCollab({
      projectRoot: project,
      goal: 'Refactor modules 1..7',
      requestedAreas: requested
    })
    expect(res.areas).toHaveLength(7)
    // 7 workers => 2 squads (5 workers under planner-chair, 2 workers under planner-2)
    expect(res.squads).toHaveLength(2)
    expect(res.squads[0]!.isChair).toBe(true)
    expect(res.squads[0]!.workerIds).toHaveLength(5)
    expect(res.squads[1]!.isChair).toBe(false)
    expect(res.squads[1]!.workerIds).toHaveLength(2)
    expect(res.hotFiles).toContain('package.json')
  })

  it('refuses Collaborative Mode outside the Code workspace', async () => {
    const svc = new TeamService({
      bus: bus as unknown as IEventBus,
      orchestrator: fakeOrchestrator(bus, async () => 'end_turn'),
      session: fakeSessions(),
      memory,
      getProjectRoot: () => project,
      homeDir: path.join(root, 'home'),
      workspaceDir: () => path.join(root, 'ws')
    })
    const res = await svc.launchCollaborative({
      parentRunId: 'parent-1',
      memKey: 'assistant#ws:assistant-1',
      workspace: 'assistant',
      title: 'Invalid ws',
      goal: 'Should fail'
    })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/Code workspace/i)
  })

  it('requires 100% worker ACK via iterative review->refine->review loop before mobilizing execution, and falls back gracefully when worktree creation fails', async () => {
    let reviewCalls = 0
    let refineCalls = 0
    let mobilizeCalls = 0
    const svc: TeamService = new TeamService({
      bus: bus as unknown as IEventBus,
      orchestrator: fakeOrchestrator(bus, async (opts, emit) => {
        if (/^Task for [^\n]+:\n\nAudit (?:API|UI)$/m.test(opts.prompt)) {
          const veto = svc.vetCall(opts.taskId, 'write_file', { path: 'src/api/routes.ts' })
          expect(veto).toMatch(/read-only/i)
          svc.collabSubmitDossier(opts.taskId, {
            summary: 'Audited key module exports and invariants.',
            keyFiles: ['src/api/routes.ts'],
            symbols: ['routes'],
            testCommand: 'npm test'
          })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: COUNCIL')) {
          svc.collabSubmitPlan(opts.taskId, {
            summary: 'Update API routes and connect UI consumer.',
            items: [
              {
                id: 'PLAN-1',
                title: 'Update API routes',
                areaOwnerId: 'worker-api',
                files: ['src/api/routes.ts', 'src/api/auth.ts'],
                interfaceContract: 'export interface RouteSpec { path: string }',
                acceptanceCheck: 'vitest run'
              },
              {
                id: 'PLAN-2',
                title: 'Update UI consumer',
                areaOwnerId: 'worker-ui',
                files: ['src/ui/App.tsx'],
                interfaceContract: 'consume RouteSpec',
                acceptanceCheck: 'vitest run'
              }
            ]
          })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: REVIEW')) {
          reviewCalls++
          // In Round 1, worker-ui raises a GAP; execution MUST NOT start until Round 2 ACK!
          if (opts.prompt.includes('Draft Plan v1') && opts.prompt.includes('worker-ui')) {
            svc.collabReviewPlan(opts.taskId, {
              vote: 'GAP',
              summary: 'Missing method field in RouteSpec contract.',
              filesChecked: ['src/ui/App.tsx']
            })
          } else {
            svc.collabReviewPlan(opts.taskId, {
              vote: 'ACK',
              summary: 'Refined plan covers all files and contracts.',
              filesChecked: ['src/api/routes.ts']
            })
          }
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: REFINE')) {
          refineCalls++
          svc.collabSubmitPlan(opts.taskId, {
            summary: 'Added method field to RouteSpec contract.',
            items: [
              {
                id: 'PLAN-1',
                title: 'Update API routes',
                areaOwnerId: 'worker-api',
                files: ['src/api/routes.ts', 'src/api/auth.ts'],
                interfaceContract: 'export interface RouteSpec { path: string; method: string }',
                acceptanceCheck: 'vitest run'
              },
              {
                id: 'PLAN-2',
                title: 'Update UI consumer',
                areaOwnerId: 'worker-ui',
                files: ['src/ui/App.tsx'],
                interfaceContract: 'consume RouteSpec',
                acceptanceCheck: 'vitest run'
              }
            ]
          })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: MOBILIZE')) {
          mobilizeCalls++
          svc.collabJoinRequest(opts.taskId, {
            invitedWorkers: ['worker-api', 'worker-ui'],
            sharedFiles: ['src/api/routes.ts'],
            note: 'Joining API and UI workers for contract-driven execution.'
          })
          svc.collabPublishContracts(opts.taskId, {
            interfacePack: 'export interface RouteSpec { path: string; method: string }',
            workOrders: [
              { worker: 'worker-api', instructions: 'Implement RouteSpec in src/api/routes.ts' },
              { worker: 'worker-ui', instructions: 'Render RouteSpec in src/ui/App.tsx' }
            ]
          })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: EXECUTE')) {
          emit({
            type: 'diff',
            taskId: opts.taskId,
            workspace: 'code',
            toolId: 'edit-1',
            path: opts.prompt.includes('worker-api') ? 'src/api/routes.ts' : 'src/ui/App.tsx',
            added: 12,
            removed: 2
          })
          svc.collabWorkOrderReady(opts.taskId, {
            summary: 'Implemented contract.',
            verificationOutput: 'All local checks passed'
          })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: VERIFY')) {
          svc.collabSubmitVerdict(opts.taskId, {
            passed: true,
            summary: 'Verified PLAN-1 and PLAN-2 diffs and interface contracts.'
          })
          return 'end_turn'
        }
        return 'end_turn'
      }),
      session: fakeSessions(),
      memory,
      getProjectRoot: () => project,
      homeDir: path.join(root, 'home'),
      workspaceDir: () => path.join(root, 'ws'),
      maxParallel: () => 4,
      // Simulate non-git / greenfield folder where worktree creation fails: must fall back to shared instead of stalling!
      createWorktree: async () => ({ ok: false, message: 'fatal: not a git repository' })
    })

    const res = await svc.launchCollaborative({
      parentRunId: 'parent-run-collab',
      memKey: 'code#ws:code-parent',
      workspace: 'code',
      title: 'Auth & UI Overhaul',
      goal: 'Add typed RouteSpec across API and UI',
      wait: true,
      agents: [
        { name: 'api', role: 'Backend API', task: 'Audit API', owns: ['src/api/**'] },
        { name: 'ui', role: 'Frontend UI', task: 'Audit UI', owns: ['src/ui/**'] }
      ]
    })

    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.team.mode).toBe('collaborative')
    expect(res.team.collabPhase).toBe('complete')
    expect(res.team.status).toBe('done')
    // Must have run 2 review rounds (Round 1 GAP -> Refine -> Round 2 ACK) before Mobilize!
    expect(res.team.reviewRound).toBe(2)
    expect(refineCalls).toBe(1)
    expect(reviewCalls).toBe(4) // 2 workers x 2 rounds
    expect(mobilizeCalls).toBe(1)
    expect(res.team.isolation).toBe('shared') // Graceful fallback when git worktree failed
    expect(res.team.leadAgentId).toBe('worker-api')
    expect(res.team.verifierVerdict?.passed).toBe(true)
    expect(res.team.planItems?.length).toBeGreaterThan(0)
    expect(res.team.planItems?.some(item => item.status === 'verified')).toBe(false)
    expect(svc.doc(res.team.teamId, 'plan')).toContain('PLAN-1')
    expect(svc.doc(res.team.teamId, 'contracts')).toContain('RouteSpec')
    expect(svc.doc(res.team.teamId, 'dossiers')).toContain('Audited key module exports')
  })

  it('routes parent message_subagents strictly to Planners in Collaborative Mode (never directly to Workers)', async () => {
    const workerReceived: string[] = []
    const plannerReceived: string[] = []
    const svc: TeamService = new TeamService({
      bus: bus as unknown as IEventBus,
      orchestrator: fakeOrchestrator(bus, async (opts) => {
        if (/^Task for [^\n]+:\n\nAudit (?:API|UI)$/m.test(opts.prompt)) {
          svc.collabSubmitDossier(opts.taskId, { summary: 'Audit done', keyFiles: ['src/api/routes.ts'] })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: COUNCIL')) {
          // Wait briefly so parent can send message_subagents
          await new Promise((r) => setTimeout(r, 30))
          plannerReceived.push(...svc.takeInbox(opts.taskId))
          svc.collabSubmitPlan(opts.taskId, {
            items: [{ id: 'P1', title: 'API', areaOwnerId: 'worker-api', files: ['src/api/routes.ts'] }]
          })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: REVIEW')) {
          workerReceived.push(...svc.takeInbox(opts.taskId))
          svc.collabReviewPlan(opts.taskId, { vote: 'ACK', summary: 'ACK' })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: MOBILIZE')) {
          svc.collabPublishContracts(opts.taskId, { interfacePack: 'export type X = 1' })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: EXECUTE')) {
          svc.collabWorkOrderReady(opts.taskId, { summary: 'Done' })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: VERIFY')) {
          svc.collabSubmitVerdict(opts.taskId, { passed: true, summary: 'Verified' })
          return 'end_turn'
        }
        return 'end_turn'
      }),
      session: fakeSessions(),
      memory,
      getProjectRoot: () => project,
      homeDir: path.join(root, 'home'),
      workspaceDir: () => path.join(root, 'ws')
    })

    const pending = svc.launchCollaborative({
      parentRunId: 'parent-msg-route',
      memKey: 'code#ws:code-parent',
      workspace: 'code',
      title: 'Parent Routing',
      goal: 'Test parent routing',
      wait: true,
      agents: [{ name: 'api', role: 'API', task: 'Audit API', owns: ['src/api/**'] }]
    })

    // Wait until Phase 3 Council starts, then send a parent message targeting "all"
    await new Promise((r) => setTimeout(r, 25))
    const msgRes = svc.leadMessage('code#ws:code-parent', 'all', 'Add rate limiting to API routes.')
    expect(msgRes).toMatch(/Planners/i)

    await pending
    // Planner received the parent update; Worker NEVER received the raw parent message directly!
    expect(plannerReceived.some((m) => m.includes('Add rate limiting to API routes.'))).toBe(true)
    expect(workerReceived.some((m) => m.includes('Add rate limiting to API routes.'))).toBe(false)
  })

  it('injects the thin-orchestrator <parallel_work> collaborative block only when collabMode is enabled on code', () => {
    const normalCode = composeSystemPrompt({
      workspace: 'code',
      voice: false,
      island: false,
      vision: 'yes'
    }).stable
    const collabCode = composeSystemPrompt({
      workspace: 'code',
      voice: false,
      island: false,
      vision: 'yes',
      collabMode: true
    }).stable
    expect(normalCode).not.toContain('COLLABORATIVE MODE ACTIVE')
    expect(collabCode).toContain('COLLABORATIVE MODE ACTIVE (CODE WORKSPACE ONLY)')
    expect(collabCode).toContain('launch_collaborative_team')
  })

  it('wires the unified Mode + Bypass Permission picker, TeamLaunchCard for LAUNCH_COLLAB_TOOL, and scrollable AgentTerritory with goal dropdown', () => {
    const composer = src('../renderer/main/components/Composer.tsx')
    expect(composer).toContain('cdx-composer__access--unified')
    expect(composer).toContain('Collaborative Mode')
    expect(composer).toContain("workspace === 'code'")

    const msgList = src('../renderer/main/components/MessageList.tsx')
    expect(msgList).toContain('LAUNCH_COLLAB_TOOL')

    const territory = src('../renderer/main/views/team/AgentTerritory.tsx')
    expect(territory).toContain('cdx-terr__stepper')
    expect(territory).toContain('CollabBoardView')
    expect(territory).toContain('LEAD WORKER')
    expect(territory).toContain('cdx-terr__goal-toggle')
    expect(territory).toContain('Show full prompt')

    const teamCss = src('../renderer/main/views/team/team.css')
    expect(teamCss).toContain('overflow-y: auto')
    expect(teamCss).toContain('cdx-terr__goal--clamped')
  })

  it('deduplicates overlapping ownership patterns and rejects wildcards across multi-area collaborative partitions', () => {
    const res = partitionRepositoryForCollab({
      projectRoot: project,
      goal: 'Overlapping area request',
      requestedAreas: [
        { name: 'api', owns: ['src/api/**', 'src/shared/**'] },
        { name: 'ui', owns: ['src/shared/**', 'src/ui/**', '**'] }
      ]
    })
    expect(res.areas).toHaveLength(2)
    expect(res.areas[0]!.owns).toContain('src/shared/**')
    expect(res.areas[1]!.owns).not.toContain('src/shared/**')
    expect(res.areas[1]!.owns).not.toContain('**')
    expect(res.areas[1]!.owns).toContain('src/ui/**')
  })

  it('blocks collab_* tools outside collaborative teams and vetoes mobilize edits, hot-file edits, and read-only shell mutations', async () => {
    const svc = new TeamService({
      bus: bus as unknown as IEventBus,
      orchestrator: fakeOrchestrator(bus, async (opts) => {
        if (/^Task for [^\n]+:\n\nAudit (?:API|UI)$/m.test(opts.prompt)) {
          expect(svc.vetCall(opts.taskId, 'run_command', { command: 'rm -rf src/api/routes.ts' })).toMatch(/read-only/i)
          expect(svc.vetCall(opts.taskId, 'apply_patch', { path: 'src/api/routes.ts' })).toMatch(/read-only/i)
          svc.collabSubmitDossier(opts.taskId, { summary: 'Audit done', keyFiles: ['src/api/routes.ts'] })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: COUNCIL')) {
          svc.collabSubmitPlan(opts.taskId, {
            items: [
              { id: 'P1', title: 'API', areaOwnerId: 'worker-api', files: ['src/api/routes.ts'] },
              { id: 'P2', title: 'UI', areaOwnerId: 'worker-ui', files: ['src/ui/App.tsx'] }
            ]
          })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: REVIEW')) {
          svc.collabReviewPlan(opts.taskId, { vote: 'ACK', summary: 'ACK' })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: MOBILIZE')) {
          // Edits must be vetoed during mobilize (only execute allows file writes)
          expect(svc.vetCall(opts.taskId, 'write_file', { path: 'src/api/routes.ts' })).toMatch(/Phase 7 Execute/i)
          svc.collabPublishContracts(opts.taskId, { interfacePack: 'export type OK = true' })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: EXECUTE')) {
          if (opts.prompt.includes('worker-ui')) {
            // Non-lead worker must be vetoed from editing hot file package.json without explicit declaration
            expect(svc.vetCall(opts.taskId, 'edit_file', { path: 'package.json' })).toMatch(/hot\/shared file/i)
          }
          svc.collabWorkOrderReady(opts.taskId, { summary: 'Done' })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: VERIFY')) {
          svc.collabSubmitVerdict(opts.taskId, { passed: true, summary: 'Verified' })
          return 'end_turn'
        }
        return 'end_turn'
      }),
      session: fakeSessions(),
      memory,
      getProjectRoot: () => project,
      homeDir: path.join(root, 'home'),
      workspaceDir: () => path.join(root, 'ws'),
      createWorktree: async () => ({ ok: false, message: 'no git' })
    })

    // Non-team parent runs must never be allowed to call collab_* worker/planner tools
    expect(svc.allows('parent-unknown-run', 'collab_submit_plan')).toBe(false)
    expect(svc.allows('parent-unknown-run', 'collab_submit_verdict')).toBe(false)

    const res = await svc.launchCollaborative({
      parentRunId: 'parent-vet-check',
      memKey: 'code#ws:code-parent',
      workspace: 'code',
      title: 'Guard Check',
      goal: 'Verify read-only and hot-file vetoes',
      wait: true,
      agents: [
        { name: 'api', role: 'API', task: 'Audit API', owns: ['src/api/**'] },
        { name: 'ui', role: 'UI', task: 'Audit UI', owns: ['src/ui/**'] }
      ]
    })
    expect(res.ok).toBe(true)
  })

  it('fails the collaborative run cleanly (never vacuously VERIFIED) if every worker fails during Audit', async () => {
    const svc = new TeamService({
      bus: bus as unknown as IEventBus,
      orchestrator: fakeOrchestrator(bus, async () => 'error'),
      session: fakeSessions(),
      memory,
      getProjectRoot: () => project,
      homeDir: path.join(root, 'home'),
      workspaceDir: () => path.join(root, 'ws')
    })

    const res = await svc.launchCollaborative({
      parentRunId: 'parent-all-fail',
      memKey: 'code#ws:code-parent',
      workspace: 'code',
      title: 'All Fail Audit',
      goal: 'Fail all workers',
      wait: true,
      agents: [{ name: 'api', role: 'API', task: 'Audit API', owns: ['src/api/**'] }]
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.team.status).toBe('failed')
    expect(res.team.verifierVerdict?.passed).toBe(false)
  })

  it('routes collab_escalate during Execute to the Chair Planner and resumes Lead Worker with Chair guidance', async () => {
    let escalated = false
    let chairAnswered = false
    let leadReceivedGuidance = false
    const svc = new TeamService({
      bus: bus as unknown as IEventBus,
      orchestrator: fakeOrchestrator(bus, async (opts) => {
        if (/^Task for [^\n]+:\n\nAudit (?:API|UI)$/m.test(opts.prompt)) {
          svc.collabSubmitDossier(opts.taskId, { summary: 'Audit done', keyFiles: ['src/api/routes.ts'] })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: COUNCIL')) {
          svc.collabSubmitPlan(opts.taskId, {
            items: [{ id: 'P1', title: 'API', areaOwnerId: 'worker-api', files: ['src/api/routes.ts'] }]
          })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: REVIEW')) {
          svc.collabReviewPlan(opts.taskId, { vote: 'ACK', summary: 'ACK' })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: MOBILIZE')) {
          svc.collabPublishContracts(opts.taskId, { interfacePack: 'export type Spec = { ok: boolean }' })
          return 'end_turn'
        }
        if (opts.prompt.includes('Escalation from')) {
          chairAnswered = true
          svc.memberPost(opts.taskId, {
            to: 'worker-api',
            kind: 'decision',
            channel: 'workroom',
            text: 'Chair guidance: keep Spec backwards-compatible.'
          })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: EXECUTE')) {
          if (!escalated) {
            escalated = true
            svc.collabEscalate(opts.taskId, {
              reason: 'Need Chair decision on backwards-compatibility of Spec.',
              affectedFiles: ['src/api/routes.ts']
            })
            return 'end_turn'
          }
          if (opts.prompt.includes('backwards-compatible')) {
            leadReceivedGuidance = true
          }
          svc.collabWorkOrderReady(opts.taskId, { summary: 'Completed with Chair guidance.' })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: VERIFY')) {
          svc.collabSubmitVerdict(opts.taskId, { passed: true, summary: 'Verified after escalation.' })
          return 'end_turn'
        }
        return 'end_turn'
      }),
      session: fakeSessions(),
      memory,
      getProjectRoot: () => project,
      homeDir: path.join(root, 'home'),
      workspaceDir: () => path.join(root, 'ws'),
      createWorktree: async () => ({ ok: false, message: 'no git' })
    })

    const res = await svc.launchCollaborative({
      parentRunId: 'parent-escalate',
      memKey: 'code#ws:code-parent',
      workspace: 'code',
      title: 'Escalation Flow',
      goal: 'Verify Chair escalation during Execute',
      wait: true,
      agents: [{ name: 'api', role: 'API', task: 'Audit API', owns: ['src/api/**'] }]
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(chairAnswered).toBe(true)
    expect(leadReceivedGuidance).toBe(true)
    expect(res.team.status).toBe('done')
  })

  it('enforces multi-squad Council barrier so Squad Planners post briefs before Chair synthesizes Draft Plan v1', async () => {
    const councilOrder: string[] = []
    const svc = new TeamService({
      bus: bus as unknown as IEventBus,
      orchestrator: fakeOrchestrator(bus, async (opts) => {
        if (/^Task for [^\n]+:\n\nAudit (?:API|UI)$/m.test(opts.prompt)) {
          svc.collabSubmitDossier(opts.taskId, { summary: 'Audit done', keyFiles: ['src/api/routes.ts'] })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: COUNCIL')) {
          if (opts.prompt.includes('As Council Chair')) {
            councilOrder.push('chair')
            svc.collabSubmitPlan(opts.taskId, {
              items: [{ id: 'P1', title: 'Mod1', areaOwnerId: 'worker-m1', files: ['src/m1/a.ts'] }]
            })
          } else {
            councilOrder.push('squad-planner')
            svc.memberPost(opts.taskId, {
              to: 'planner-chair',
              kind: 'plan_draft',
              channel: 'council',
              text: 'Squad 2 brief ready.'
            })
          }
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: REVIEW')) {
          svc.collabReviewPlan(opts.taskId, { vote: 'ACK', summary: 'ACK' })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: MOBILIZE')) {
          svc.collabPublishContracts(opts.taskId, { interfacePack: 'export type MultiSquad = 1' })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: EXECUTE')) {
          svc.collabWorkOrderReady(opts.taskId, { summary: 'Done' })
          return 'end_turn'
        }
        if (opts.prompt.includes('Phase: VERIFY')) {
          svc.collabSubmitVerdict(opts.taskId, { passed: true, summary: 'Verified' })
          return 'end_turn'
        }
        return 'end_turn'
      }),
      session: fakeSessions(),
      memory,
      getProjectRoot: () => project,
      homeDir: path.join(root, 'home'),
      workspaceDir: () => path.join(root, 'ws'),
      maxParallel: () => 6,
      createWorktree: async () => ({ ok: false, message: 'no git' })
    })

    const agents = Array.from({ length: 6 }, (_, i) => ({
      name: `m${i + 1}`,
      role: `Mod ${i + 1}`,
      task: `Audit m${i + 1}`,
      owns: [`src/m${i + 1}/**`]
    }))
    const res = await svc.launchCollaborative({
      parentRunId: 'parent-multi-squad',
      memKey: 'code#ws:code-parent',
      workspace: 'code',
      title: 'Multi Squad Council',
      goal: 'Test multi-squad barrier',
      wait: true,
      agents
    })
    expect(res.ok).toBe(true)
    expect(councilOrder).toEqual(['squad-planner', 'chair'])
  })

  it('launches collaborative teams with unlimitedBudget and refuses negative budgets', async () => {
    const svc = new TeamService({
      bus: bus as unknown as IEventBus,
      orchestrator: fakeOrchestrator(bus, async (opts) => {
        if (opts.signal.aborted) return undefined
        await new Promise<void>((resolve) => opts.signal.addEventListener('abort', () => resolve(), { once: true }))
        return undefined
      }),
      session: fakeSessions(),
      memory,
      getProjectRoot: () => project,
      homeDir: path.join(root, 'home'),
      workspaceDir: () => path.join(root, 'ws')
    })
    const bad = await svc.launchCollaborative({
      parentRunId: 'parent-1',
      memKey: 'code#ws:code-parent',
      workspace: 'code',
      title: 'Bad collab budget',
      goal: 'Should fail validation',
      teamTokenBudget: -1
    })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.error).toContain('non-negative integer')

    const res = await svc.launchCollaborative({
      parentRunId: 'parent-1',
      memKey: 'code#ws:code-parent',
      workspace: 'code',
      title: 'Unlimited collab',
      goal: 'No budget ceiling for collaborative mode',
      unlimitedBudget: true,
      wait: false
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.team.budget?.maxTokens).toBe(0)
    expect(res.team.budget?.maxSteps).toBe(0)
    expect(res.report).toContain('tokens (unlimited)')
    svc.cancel(res.team.teamId, undefined, 'test cleanup')
    svc.dispose()
  })

  it('restores collaborative holding members and resumes stopped workers after set_team_budget clears an exhausted budget', async () => {
    let firstRun = true
    const svc = new TeamService({
      bus: bus as unknown as IEventBus,
      orchestrator: fakeOrchestrator(bus, async (opts, emit) => {
        if (firstRun) {
          firstRun = false
          emit({ type: 'usage', taskId: opts.taskId, workspace: 'code', inputTokens: 10, outputTokens: 0 } as AgentEvent)
          return undefined
        }
        if (opts.signal.aborted) return undefined
        await new Promise<void>((resolve) => opts.signal.addEventListener('abort', () => resolve(), { once: true }))
        return undefined
      }),
      session: fakeSessions(),
      memory,
      getProjectRoot: () => project,
      homeDir: path.join(root, 'home'),
      workspaceDir: () => path.join(root, 'ws')
    })
    const res = await svc.launchCollaborative({
      parentRunId: 'parent-1',
      memKey: 'code#ws:code-parent',
      workspace: 'code',
      title: 'Budget revive collab',
      goal: 'Exhaust then raise budget and continue',
      teamTokenBudget: 10,
      teamStepBudget: 1000,
      wait: false
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const teamId = res.team.teamId
    const waitFor = async (fn: () => boolean, ms = 3000): Promise<void> => {
      const start = Date.now()
      while (!fn()) {
        if (Date.now() - start > ms) throw new Error('timed out waiting for condition')
        await new Promise((r) => setTimeout(r, 10))
      }
    }
    await waitFor(() => {
      const v = svc.get(teamId)
      return Boolean(v && v.status !== 'running' && v.budget?.exhausted)
    })
    const adjusted = await svc.leadSetBudget('code#ws:code-parent', { unlimited: true })
    expect(adjusted).toContain('Budget updated')
    const after = svc.get(teamId)
    expect(after?.budget?.maxTokens).toBe(0)
    expect(after?.budget?.maxSteps).toBe(0)
    expect(after?.budget?.exhausted).toBeFalsy()
    // Planners that were merely holding before the budget stop are restored to hold
    // instead of being woken mid-phase.
    const planners = (after?.members ?? []).filter((m) => m.collabRole === 'planner' || m.collabRole === 'chair')
    expect(planners.length).toBeGreaterThan(0)
    expect(planners.every((m) => m.status === 'holding')).toBe(true)
    // Workers are active again (running or queued behind the parallelism cap).
    const workers = (after?.members ?? []).filter((m) => m.collabRole === 'worker' || m.collabRole === 'lead')
    expect(workers.some((m) => m.status === 'running' || m.status === 'pending')).toBe(true)
    svc.cancel(teamId, undefined, 'test cleanup')
    svc.dispose()
  })

  it('includes full deep reports from lead, verifier, and every worker in the collab completion report', () => {
    const svc = new TeamService({
      bus: bus as unknown as IEventBus,
      orchestrator: fakeOrchestrator(bus, async () => 'end_turn'),
      session: fakeSessions(),
      memory,
      getProjectRoot: () => project,
      homeDir: path.join(root, 'home'),
      workspaceDir: () => path.join(root, 'ws')
    })
    const leadReport = `LEAD-DEEP-${'L'.repeat(20_000)}-LEAD-END`
    const workerReport = `WORKER-REPORT-${'W'.repeat(5_000)}-WORKER-END`
    const verdict = `VERDICT-DEEP-${'V'.repeat(6_000)}-VERDICT-END`
    const rec = {
      t: {
        teamId: 'collab-deep',
        title: 'Deep collab report',
        goal: 'Deep context',
        mode: 'collaborative',
        collabPhase: 'complete',
        members: [
          {
            agentId: 'lead-1',
            name: 'Lead',
            role: 'Lead Worker',
            collabRole: 'lead',
            status: 'done',
            owns: [],
            files: [],
            tokens: { input: 0, output: 0 },
            toolCalls: 0,
            report: leadReport,
            privateDir: ''
          },
          {
            agentId: 'worker-1',
            name: 'Worker',
            role: 'Area Worker',
            collabRole: 'worker',
            status: 'done',
            owns: ['src/**'],
            files: [],
            tokens: { input: 0, output: 0 },
            toolCalls: 0,
            report: workerReport,
            dossier: 'WORKER-DOSSIER-DEEP',
            privateDir: ''
          },
          {
            agentId: 'verifier-1',
            name: 'Verifier',
            role: 'Verifier',
            collabRole: 'verifier',
            status: 'done',
            owns: [],
            files: [],
            tokens: { input: 0, output: 0 },
            toolCalls: 0,
            report: 'VERIFIER-REPORT-DEEP',
            privateDir: ''
          }
        ],
        budget: { maxTokens: 100_000, maxSteps: 1_000 },
        integrationBranch: 'collab/deep-integration',
        verifierVerdict: { passed: true, summary: verdict, checkedAt: 0 }
      }
    } as unknown as never
    const report = (svc as unknown as { collabCompletionReport(r: never): string }).collabCompletionReport(rec)
    expect(report).toContain('LEAD-DEEP-')
    expect(report).toContain('-LEAD-END')
    expect(report).toContain('WORKER-REPORT-')
    expect(report).toContain('-WORKER-END')
    expect(report).toContain('WORKER-DOSSIER-DEEP')
    expect(report).toContain('VERDICT-DEEP-')
    expect(report).toContain('-VERDICT-END')
    expect(report).toContain('VERIFIER-REPORT-DEEP')
    svc.dispose()
  })

  it('wires empty-channel board state, inline confirmations (no window.confirm), integration promotion controls, holding drill-in status, and team:deleted IPC fanout', () => {
    const territory = src('../renderer/main/views/team/AgentTerritory.tsx')
    expect(territory).not.toContain('window.confirm')
    expect(territory).toContain('cdx-terr__board-empty')
    expect(territory).toContain('Preview Diff')
    expect(territory).toContain('Merge into Repo')
    expect(territory).toContain('Squash & Stage')
    expect(territory).toContain('1–2. Audit & Hold')
    expect(territory).toContain('10. Complete')

    const drillIn = src('../renderer/main/views/team/SubagentDrillIn.tsx')
    expect(drillIn).toContain("case 'holding':")

    const fanout = src('../main/core/RendererFanout.ts')
    expect(fanout).toContain("['team:deleted', IPC.teamDeleted]")

    const ipcShared = src('../shared/ipc.ts')
    expect(ipcShared).toContain("teamDeleted: 'team:deleted'")
    expect(ipcShared).toContain("teamIntegrationDiff: 'team:integration-diff'")
    expect(ipcShared).toContain("teamPromoteIntegration: 'team:promote-integration'")
  })
})

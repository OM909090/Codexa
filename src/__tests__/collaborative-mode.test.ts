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
        if (opts.prompt.includes('Audit your owned area')) {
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
        if (opts.prompt.includes('Audit your owned area')) {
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
})

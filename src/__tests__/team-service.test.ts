import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentEvent } from '@shared/types'
import { checkOwnership } from '@shared/fileOwnership'
import { TeamService } from '../main/team/TeamService'
import type { IEventBus, IMemoryService, IOrchestrator, ISessionService, RunOptions } from '../main/contracts'

/** The subset of the event bus the team runtime uses. */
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

/** A stand-in for the Orchestrator: it streams events the way a real run does. */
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

describe('subagent team runtime', () => {
  let root: string
  let project: string
  let bus: TestBus

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-team-'))
    project = path.join(root, 'project')
    await fs.mkdir(path.join(project, 'src', 'api'), { recursive: true })
    await fs.mkdir(path.join(project, 'src', 'ui'), { recursive: true })
    bus = new TestBus()
  })

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  function build(script: Script, extraDeps?: Partial<Parameters<typeof createService>[0]>): TeamService {
    return createService({
      bus: bus as unknown as IEventBus,
      orchestrator: fakeOrchestrator(bus, script),
      session: fakeSessions(),
      memory,
      getProjectRoot: () => project,
      homeDir: path.join(root, 'home'),
      workspaceDir: () => path.join(root, 'ws'),
      maxParallel: () => 4,
      ...extraDeps
    })
  }

  function createService(deps: ConstructorParameters<typeof TeamService>[0]): TeamService {
    return new TeamService(deps)
  }

  // Code workspace members must state acceptance criteria and a verification
  // command (F9 structured briefs — launch refuses members without them).
  const agents = [
    { name: 'API', role: 'Backend', task: 'Implement the routes', owns: ['src/api/**'], acceptance: 'Routes implemented and reachable', verifyCommand: 'true' },
    { name: 'UI', role: 'Frontend', task: 'Use the routes', owns: ['src/ui/**'], dependsOn: ['API'], acceptance: 'UI uses the routes', verifyCommand: 'true' }
  ]

  it.each(['absent', 'denied', 'approved'])('requires authority for a verification command: %s', async policy => {
    const svc = build(async () => 'end_turn', policy === 'absent' ? {} : {
      approveVerifyCommand: async (command, cwd, context) => {
        expect(command).toBe('true')
        expect(cwd).toBe(project)
        expect(context.workspace).toBe('code')
        return policy === 'approved'
      }
    })
    const res = await svc.launch({
      parentRunId: 'parent-verify', memKey: 'code#ws:code-parent', workspace: 'code',
      title: 'Check', goal: 'Check acceptance', wait: true, agents: [agents[0]!]
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const verification = res.team.defaultVerification?.members[0]
    expect(verification?.verifyResult?.ran).toBe(policy === 'approved')
    if (policy !== 'approved') expect(verification?.outcome).toBe('failed')
  })

  it('inherits the parent model by default and honors an explicit per-agent model', async () => {
    const received: Array<{ name: string; model?: string }> = []
    const svc = build(async (opts) => {
      received.push({ name: opts.prompt.includes('Task for API') ? 'API' : 'member', model: opts.model })
      return 'end_turn'
    }, {
      listModels: async () => [
        { id: 'parent-model', name: 'Parent' },
        { id: 'special-model', name: 'Specialist' }
      ]
    })
    svc.setParentModel('parent-run-model-policy', 'parent-model')
    const res = await svc.launch({
      parentRunId: 'parent-run-model-policy',
      memKey: 'code#ws:code-parent',
      workspace: 'code',
      title: 'Model policy',
      goal: 'Verify model inheritance',
      wait: true,
      agents: [{ ...agents[0]!, model: 'special-model' }]
    })
    expect(res.ok).toBe(true)
    expect(received).toHaveLength(1)
    expect(received[0]?.model).toBe('special-model')
    if (res.ok) expect(res.team.members[0]?.modelSource).toBe('explicit')

    const inherited = build(async (opts) => {
      received.push({ name: 'inherited', model: opts.model })
      return 'end_turn'
    }, {
      listModels: async () => [{ id: 'parent-model', name: 'Parent' }]
    })
    inherited.setParentModel('parent-run-inherited', 'parent-model')
    const inheritedRes = await inherited.launch({
      parentRunId: 'parent-run-inherited',
      memKey: 'code#ws:code-parent',
      workspace: 'code',
      title: 'Inherited model',
      goal: 'Verify parent model fallback',
      wait: true,
      agents: [agents[0]!]
    })
    expect(inheritedRes.ok).toBe(true)
    expect(received.at(-1)?.model).toBe('parent-model')
    if (inheritedRes.ok) expect(inheritedRes.team.members[0]?.modelSource).toBe('inherit')
  })

  it('applies a live model change at the next subagent generation boundary policy lookup', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const svc = build(async () => {
      await gate
      return 'end_turn'
    }, {
      listModels: async () => [
        { id: 'parent-model', name: 'Parent' },
        { id: 'worker-model', name: 'Worker' }
      ]
    })
    svc.setParentModel('parent-run-switch', 'parent-model')
    const res = await svc.launch({
      parentRunId: 'parent-run-switch',
      memKey: 'code#ws:code-parent',
      workspace: 'code',
      title: 'Live model switch',
      goal: 'Switch the model without restarting the worker',
      wait: false,
      agents: [agents[0]!]
    })
    expect(res.ok).toBe(true)
    if (!res.ok) { release(); return }

    let runId = ''
    for (let attempt = 0; attempt < 20 && !runId; attempt++) {
      runId = svc.get(res.team.teamId)?.members[0]?.runId ?? ''
      if (!runId) await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(runId).not.toBe('')
    expect(svc.modelFor(runId)?.model).toBe('parent-model')

    const changed = await svc.setMemberModelInTeam(res.team.teamId, 'api', 'worker-model')
    expect(changed.ok).toBe(true)
    expect(svc.modelFor(runId)?.model).toBe('worker-model')

    const restored = await svc.setMemberModelInTeam(res.team.teamId, 'api', 'inherit')
    expect(restored.ok).toBe(true)
    expect(svc.modelFor(runId)?.model).toBe('parent-model')
    release()
    await new Promise((resolve) => setTimeout(resolve, 30))
  })

  it('uses the configured delegated model only when no team or member override exists', async () => {
    let receivedModel: string | undefined
    const svc = build(async (opts) => {
      receivedModel = opts.model
      return 'end_turn'
    }, {
      getSubagentModel: () => 'special-model',
      listModels: async () => [
        { id: 'parent-model', name: 'Parent' },
        { id: 'special-model', name: 'Specialist' }
      ]
    })
    svc.setParentModel('parent-run-configured', 'parent-model')
    const res = await svc.launch({
      parentRunId: 'parent-run-configured',
      memKey: 'code#ws:code-parent',
      workspace: 'code',
      title: 'Configured delegated model',
      goal: 'Verify configured model preference',
      wait: true,
      agents: [agents[0]!]
    })
    expect(res.ok).toBe(true)
    expect(receivedModel).toBe('special-model')
    if (res.ok) expect(res.team.members[0]?.modelSource).toBe('configured')
  })

  it('runs members in dependency order and writes the shared documents', async () => {
    const order: string[] = []
    const svc = build(async (opts, emit) => {
      if (opts.prompt.startsWith('Task for API')) {
        order.push('API')
        emit({ type: 'diff', taskId: opts.taskId, workspace: 'code', toolId: 't1', path: 'src/api/routes.ts', added: 5, removed: 0 })
        const priv = svc.dirsFor(opts.taskId)!.privateDir
        await fs.mkdir(priv, { recursive: true })
        await fs.writeFile(path.join(priv, 'notes.md'), 'route list\n')
        return 'end_turn'
      }
      order.push('UI')
      // UI edits a file API owns, without declaring it first.
      emit({ type: 'diff', taskId: opts.taskId, workspace: 'code', toolId: 't2', path: 'src/api/routes.ts', added: 1, removed: 1 })
      return 'end_turn'
    })
    const res = await svc.launch({
      parentRunId: 'parent-run-1',
      memKey: 'code#ws:code-parent',
      workspace: 'code',
      title: 'Auth refactor',
      goal: 'Refactor auth',
      wait: true,
      agents
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(order).toEqual(['API', 'UI'])
    expect(res.team.members.map((m) => m.status)).toEqual(['done', 'done'])
    expect(res.report).toContain('Team "Auth refactor" done')
    expect(await fs.readFile(path.join(res.team.dir, 'TASKS.md'), 'utf8')).toContain('# TASKS — Auth refactor')
    expect(await fs.readFile(path.join(res.team.dir, 'FILE_OWNERSHIP.md'), 'utf8')).toContain('src/api/**')
    expect(await fs.readFile(path.join(res.team.dir, 'CHANGES.md'), 'utf8')).toContain('undeclared edit')
    expect(await fs.readFile(path.join(res.team.dir, 'BOARD.md'), 'utf8')).toContain('without declaring it')
    const files = svc.privateFiles(res.team.teamId, 'api')
    expect(files.map((f) => f.rel)).toContain('notes.md')
    expect(svc.readPrivate(res.team.teamId, 'api', 'notes.md')?.content).toBe('route list\n')
  })

  it('launches in background by default and queues lead notices', async () => {
    let apiDone = false
    const svc = build(async (opts, emit) => {
      emit({ type: 'text_delta', taskId: opts.taskId, workspace: 'code', text: 'Finished routes successfully.' })
      apiDone = true
      return 'end_turn'
    })
    const res = await svc.launch({
      parentRunId: 'parent-run-bg',
      memKey: 'code#ws:code-parent',
      workspace: 'code',
      title: 'Background Auth',
      goal: 'Parallel auth',
      wait: false,
      agents: [agents[0]!]
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.report).toContain('launched in the background')

    // Wait a brief moment for member run to complete
    await new Promise((r) => setTimeout(r, 40))
    expect(apiDone).toBe(true)

    // Drain lead notices
    const notices = svc.takeLeadInbox('parent-run-bg')
    expect(notices.length).toBeGreaterThan(0)
    expect(notices[0]!.content).toContain('API')
    expect(notices[0]!.content).toContain('Finished routes successfully')
  })

  it('does not cancel subagents when parent orchestrator aborts wait', async () => {
    const abortCtrl = new AbortController()
    let memberCompleted = false

    const svc = build(async (opts) => {
      // Simulate long subagent task
      await new Promise((r) => setTimeout(r, 60))
      if (!opts.signal.aborted) memberCompleted = true
      return 'end_turn'
    })

    const launchPromise = svc.launch(
      {
        parentRunId: 'parent-run-abort',
        memKey: 'code#ws:code-parent',
        workspace: 'code',
        title: 'Non-abortable Team',
        goal: 'Goal',
        wait: true,
        agents: [agents[0]!]
      },
      abortCtrl.signal
    )

    // Abort parent after 20ms
    setTimeout(() => abortCtrl.abort(), 20)

    const res = await launchPromise
    // Tool returns to orchestrator immediately without crashing
    expect(res.ok).toBe(true)

    // Subagent should keep working and finish!
    await new Promise((r) => setTimeout(r, 70))
    expect(memberCompleted).toBe(true)
    const team = svc.get(res.ok ? res.team.teamId : '')
    expect(team?.members[0]?.status).toBe('done')
  })

  it('resumes stopped or failed subagents in their same session without losing history', async () => {
    let attempts = 0
    const promptsSeen: string[] = []
    const sessionsSeen: string[] = []

    const svc = build(async (opts) => {
      attempts++
      promptsSeen.push(opts.prompt)
      sessionsSeen.push(opts.sessionId ?? '')
      if (attempts === 1) {
        // First run fails / is interrupted
        throw new Error('Connection reset')
      }
      return 'end_turn'
    })

    const res = await svc.launch({
      parentRunId: 'parent-run-resume',
      memKey: 'code#ws:code-parent',
      workspace: 'code',
      title: 'Resilient Team',
      goal: 'Never lose work',
      wait: true,
      agents: [agents[0]!]
    })

    expect(res.ok).toBe(true)
    if (!res.ok) return
    const teamId = res.team.teamId
    const m = res.team.members[0]!
    expect(m.status).toBe('failed')
    expect(m.resumable).toBe(true)

    // Resume the subagent with an instruction
    const resumeRes = await svc.resume({
      teamId,
      agentId: 'api',
      instruction: 'Check connection and continue from route step.',
      by: 'orchestrator'
    })

    expect(resumeRes.ok).toBe(true)
    expect(resumeRes.resumedCount).toBe(1)

    // Wait for the resumed run to finish
    await new Promise((r) => setTimeout(r, 40))

    expect(attempts).toBe(2)
    // SESSIONS MUST MATCH: Same session reused, preserving past context
    expect(sessionsSeen[0]).toBe(sessionsSeen[1])
    // Prompt must be a resume prompt, continuing from where it stopped
    expect(promptsSeen[1]).toContain('[Resume — the orchestrator continued you')
    expect(promptsSeen[1]).toContain('Check connection and continue from route step.')

    const updated = svc.get(teamId)
    expect(updated?.members[0]?.status).toBe('done')
  })

  it('protects paths owned by running subagents from orchestrator write collisions', async () => {
    const svc = build(async () => {
      await new Promise((r) => setTimeout(r, 60))
      return 'end_turn'
    })

    const res = await svc.launch({
      parentRunId: 'parent-lead-guard',
      memKey: 'code#ws:code-parent',
      workspace: 'code',
      title: 'Ownership Guard',
      goal: 'Guard paths',
      wait: false,
      agents
    })

    expect(res.ok).toBe(true)
    if (!res.ok) return

    // While subagents are running, orchestrator is restricted from modifying their owned paths
    const leadScope = svc.ownershipFor({ __scope: 'code#ws:code-parent' })
    expect(leadScope).not.toBeNull()
    const checkApi = checkOwnership(leadScope, 'src/api/routes.ts')
    expect(checkApi.allowed).toBe(false)
    expect(checkApi.message).toContain('reserved by active subagent')

    // But orchestrator can write other unowned paths
    const checkOther = checkOwnership(leadScope, 'README.md')
    expect(checkOther.allowed).toBe(true)

    // Wait for subagents to complete (60ms each, sequential) plus the
    // default verification step that runs before the team finishes.
    await new Promise((r) => setTimeout(r, 300))
    const leadScopeAfter = svc.ownershipFor({ __scope: 'code#ws:code-parent' })
    expect(leadScopeAfter).toBeNull()
  })

  it('rejects overlapping ownership, dependency cycles and unknown dependencies', async () => {
    const svc = build(() => 'end_turn')
    const base = { parentRunId: 'p2', memKey: 'code#ws:code-parent', workspace: 'code' as const, title: 'x', goal: 'y', wait: false }
    const overlap = await svc.launch({
      ...base,
      agents: [
        { name: 'A', task: 'a', owns: ['src/**'] },
        { name: 'B', task: 'b', owns: ['src/api/x.ts'] }
      ]
    })
    expect(overlap.ok).toBe(false)
    if (!overlap.ok) expect(overlap.error).toMatch(/both claim/)
    const cycle = await svc.launch({
      ...base,
      agents: [
        { name: 'A', task: 'a', dependsOn: ['B'] },
        { name: 'B', task: 'b', dependsOn: ['A'] }
      ]
    })
    expect(cycle.ok).toBe(false)
    if (!cycle.ok) expect(cycle.error).toMatch(/cycle/)
    const unknown = await svc.launch({ ...base, agents: [{ name: 'A', task: 'a', dependsOn: ['Nobody'] }] })
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.error).toMatch(/unknown agent/)
  })

  it('scopes each member’s writes to what it owns, and widens only by a declaration', async () => {
    let before: { allowedOwn: boolean; allowedOther: boolean } | undefined
    let after: boolean | undefined
    let privateExempt = false
    const svc: TeamService = build(async (opts) => {
      if (opts.prompt.startsWith('Task for API')) {
        const scope = svc.ownershipFor({ __taskId: opts.taskId })
        before = {
          allowedOwn: checkOwnership(scope, 'src/api/a.ts').allowed,
          allowedOther: checkOwnership(scope, 'src/ui/a.ts').allowed
        }
        privateExempt = (scope?.exemptRoots ?? []).some((r) => r.includes(`${path.sep}agents${path.sep}api`))
        svc.memberDeclare(opts.taskId, { path: 'src/ui/a.ts', lines: '1-3', reason: 'shared type' })
        after = checkOwnership(svc.ownershipFor({ __taskId: opts.taskId }), 'src/ui/a.ts').allowed
      }
      return 'end_turn'
    })
    await svc.launch({ parentRunId: 'p3', memKey: 'code#ws:code-parent', workspace: 'code', title: 'Scope', goal: 'g', wait: true, agents })
    expect(before).toEqual({ allowedOwn: true, allowedOther: false })
    expect(after).toBe(true)
    expect(privateExempt).toBe(true)
  })

  it('delivers board messages addressed to a member before its next step', async () => {
    const received: string[] = []
    const svc: TeamService = build(async (opts) => {
      if (opts.prompt.startsWith('Task for UI')) {
        svc.memberPost(opts.taskId, { kind: 'question', text: 'What is the route type?', to: 'API' })
        return 'end_turn'
      }
      received.push(...svc.takeInbox(opts.taskId))
      return 'end_turn'
    })
    // API depends on UI here, so UI posts before API takes its inbox.
    await svc.launch({
      parentRunId: 'p4',
      memKey: 'code#ws:code-parent',
      workspace: 'code',
      title: 'Inbox',
      goal: 'g',
      wait: true,
      agents: [
        { name: 'UI', task: 'Ask', owns: ['src/ui/**'], acceptance: 'Question posted to API', verifyCommand: 'true' },
        { name: 'API', task: 'Answer', owns: ['src/api/**'], dependsOn: ['UI'], acceptance: 'Route type answered', verifyCommand: 'true' }
      ]
    })
    expect(received).toHaveLength(1)
    expect(received[0]).toContain('What is the route type?')
  })

  it('refuses git state changes from members and keeps team tools away from ordinary runs', async () => {
    let verdict: string | null | undefined
    let readOnly: string | null | undefined
    let memberMayPost = false
    let memberMaySpawn = true
    const svc: TeamService = build(async (opts) => {
      verdict = svc.vetCall(opts.taskId, 'run_command', { command: 'git commit -m done' })
      readOnly = svc.vetCall(opts.taskId, 'run_command', { command: 'git status' })
      memberMayPost = svc.allows(opts.taskId, 'team_post')
      memberMaySpawn = svc.allows(opts.taskId, 'spawn_subagents')
      return 'end_turn'
    })
    await svc.launch({ parentRunId: 'p5', memKey: 'code#ws:code-parent', workspace: 'code', title: 'Gate', goal: 'g', wait: true, agents: [agents[0]!] })
    expect(verdict).toMatch(/never change git state/)
    expect(readOnly).toBeNull()
    expect(memberMayPost).toBe(true)
    expect(memberMaySpawn).toBe(false)
    expect(svc.allows('not-a-member', 'team_post')).toBe(false)
    expect(svc.allows('not-a-member', 'spawn_subagents')).toBe(true)
  })

  it('accepts XML-wrapped or object-shaped agents array ({ item: [...] }) without failing', async () => {
    let ran = false
    const svc = build((opts) => {
      if (opts.prompt.includes('it-services-r2')) ran = true
      return 'end_turn'
    })

    // This is the EXACT shape the model emitted that failed previously with "List at least one agent."
    const xmlLikeAgents = {
      item: [
        {
          name: 'it-services-r2',
          role: 'Close the MNC gap for Bhubaneswar',
          task: 'Read research file and verify companies.',
          owns: {
            item: 'src/api/**'
          },
          acceptance: 'MNC gap verified for Bhubaneswar',
          verifyCommand: 'true'
        }
      ]
    }

    const res = await svc.launch({
      parentRunId: 'parent-run-xml',
      memKey: 'code#ws:code-parent',
      workspace: 'code',
      title: 'XML Shape Team',
      goal: 'Handle XML wrapped arguments',
      wait: true,
      agents: xmlLikeAgents as unknown as any[]
    })

    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(ran).toBe(true)
    expect(res.team.members[0]!.name).toBe('it-services-r2')
    expect(res.team.members[0]!.owns).toEqual(['src/api/**'])
  })

  it('cancels a running member and ends the team as cancelled', async () => {
    const svc = build((opts) => new Promise<string>((resolve) => opts.signal.addEventListener('abort', () => resolve('cancelled'), { once: true })))
    const pending = svc.launch({ parentRunId: 'p6', memKey: 'code#ws:code-parent', workspace: 'code', title: 'Stop', goal: 'g', wait: true, agents: [agents[0]!] })
    await new Promise((r) => setTimeout(r, 30))
    const teamId = svc.list({ workspace: 'code' })[0]!.teamId
    expect(svc.cancel(teamId).ok).toBe(true)
    const res = await pending
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.team.status).toBe('cancelled')
  })
})

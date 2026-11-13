import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseSessionWorkspace, sessionIdForScopeKey, type AgentEvent, type ChatMessage, type WorkspaceId } from '@shared/types'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { matchesPattern, normalizeOwnershipPath, type FileOwnership } from '@shared/fileOwnership'
import {
  SPAWN_SUBAGENTS_TOOL,
  TEAM_MAX_MEMBERS,
  isResumableMemberStatus,
  isTeamLeadTool,
  isTeamMemberTool,
  isTerminalMemberStatus,
  parseObjectArray,
  parseStringArray,
  teamUpdateHeader,
  type TeamBoardEntry,
  type TeamBoardKind,
  type TeamDeclaration,
  type TeamDocName,
  type TeamFileChange,
  type TeamIsolation,
  type TeamMemberStatus,
  type TeamMemberView,
  type TeamPrivateFile,
  type TeamView
} from '@shared/team'
import { withCorrelation } from '../core/correlation'
import { safeSegment, sessionDataDir, workspaceDataDir } from '../agent/agentWorkspace'
import type { IEventBus, IMemoryService, IOrchestrator, ISessionService, ITeamRunHooks } from '../contracts'
import { memberBrief, memberPrompt, memberResumePrompt } from './teamPrompts'
import { renderBoard, renderChanges, renderOwnership, renderTasks, type TeamChangeLogEntry } from './teamDocs'

const log = createLogger('team')

/** Workspaces that can run teams (WhatsApp never: a contact must not drive the owner's agents). */
export const TEAM_WORKSPACES: readonly WorkspaceId[] = ['code', 'assistant', 'telegram']

const MAX_REPORT_CHARS = 12_000
const MAX_BOARD_ENTRIES = 600
const MAX_CHANGE_LOG = 2_000
const MAX_PRIVATE_READ = 256 * 1024
const MAX_DIFF_SIDE = 1_500_000
/** A pattern no real path matches — a member that owns nothing may not write the project. */
const NO_PROJECT_WRITES = '\u0000no-project-writes'

/**
 * Git a subagent must never run: anything that commits, moves history, touches a
 * remote, stages wholesale, or throws work away. The owner reviews and commits;
 * one agent must never be able to discard or commit another's (or the owner's) work.
 */
const FORBIDDEN_GIT =
  /\bgit\b[^|;&\n]*\b(commit|push|pull|fetch|reset|rebase|merge|cherry-pick|revert|stash|clean|restore|checkout|switch|add|rm|mv|tag|branch\s+-[dDmM]|worktree|am|apply|update-ref|filter-branch|gc|prune)\b/i

export interface TeamAgentSpec {
  name: string
  role?: string
  task: string
  owns?: string[]
  dependsOn?: string[]
}

export interface LaunchTeamInput {
  parentRunId: string
  parentToolId?: string
  /** The parent run's memory scope (`<ws>#<session>`). */
  memKey: string
  workspace: WorkspaceId
  title: string
  goal: string
  isolation?: TeamIsolation
  agents: TeamAgentSpec[]
  /**
   * When true, block until every member finishes and return the full report.
   * When false (default for parallel work), launch in the background and return
   * immediately so the orchestrator can keep working simultaneously.
   */
  wait?: boolean
}

export type LaunchTeamResult = { ok: true; team: TeamView; report: string } | { ok: false; error: string }

export interface ResumeMemberInput {
  teamId: string
  agentId?: string
  instruction?: string
  by?: 'owner' | 'orchestrator' | 'system'
}

export interface LeadNotice {
  teamId: string
  title: string
  content: string
}

export interface TeamServiceDeps {
  bus: IEventBus
  orchestrator: IOrchestrator
  session: ISessionService
  memory: IMemoryService
  /** The open project ('' or the home dir ⇒ none). */
  getProjectRoot: () => string
  homeDir: string
  /** A workspace's data folder (tests point it at a tmpdir). */
  workspaceDir?: (ws: WorkspaceId) => string
  /** Concurrent members per team. */
  maxParallel?: () => number
  /** Create an isolated worktree for a member (worktree isolation). */
  createWorktree?: (repoRoot: string, branch: string) => Promise<{ ok: boolean; path?: string; branch?: string; message: string }>
  /** Pre-image of a file a run wrote (GenerationSnapshotService), for the territory diff. */
  review?: (generationId: string, absPath: string) => { before: string | null; after: string | null } | null
  now?: () => number
  /**
   * Wake the orchestrator in its parent session when idle to deliver team reports.
   * Optional so tests / lightweight harnesses work without full chat wiring.
   */
  wakeLead?: (workspace: WorkspaceId, sessionId: string, text: string, meta: { teamId: string; title: string }) => Promise<{ ok: boolean; taskId?: string }>
  /** Check whether the parent session has a task running right now. */
  isParentActive?: (sessionId: string) => boolean
  /** Rebuild memory window for a child session on resume after restart. */
  rehydrateScope?: (key: string, sessionId: string) => void
}

interface MemberRec extends TeamMemberView {
  runIds: string[]
  /** Streamed since the last tool call — the report once the run ends. */
  lastText: string
  /** Board entries before this index were already delivered to the member. */
  inboxCursor: number
  tools: Map<string, string>
  /** Paths opened to this member by a declaration. */
  granted: string[]
  /** A resume prompt waiting for a free parallel slot (set by `resume()` when the
   *  team is at `maxParallel()`); `pump()` starts the member with it. */
  queuedPrompt?: string
}

type TeamState = Omit<TeamView, 'members'> & { members: MemberRec[] }

interface TeamRec {
  t: TeamState
  changes: TeamChangeLogEntry[]
  waiters: Array<() => void>
  persistTimer: ReturnType<typeof setTimeout> | null
  emitTimer: ReturnType<typeof setTimeout> | null
  wakeTimer: ReturnType<typeof setTimeout> | null
  leadInbox: LeadNotice[]
  /** Set once the team is torn down (its parent session was deleted): a run that
   *  settles afterwards must not persist — that would recreate the deleted folder. */
  deleted?: boolean
}

function slug(raw: string, max = 32): string {
  return (
    (raw ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, max)
      .replace(/-+$/g, '') || 'agent'
  )
}

/** Normalize an ownership pattern; null when it escapes the root. */
function cleanPattern(raw: string): string | null {
  const t = String(raw ?? '').trim().replace(/\\/g, '/')
  if (!t || t.startsWith('/') || /^[A-Za-z]:\//.test(t)) return null
  const n = normalizeOwnershipPath(t)
  if (!n || n.split('/').includes('..')) return null
  return t.endsWith('/**') || t.endsWith('/*') ? `${n.replace(/\/\*\*?$/, '')}/**` : n
}

/** The literal prefix of a pattern (`src/api/**` → `src/api`, `*` → ''). */
function patternPrefix(p: string): string {
  if (p === '*' || p === '**') return ''
  return p.replace(/\/\*\*?$/, '')
}

function patternsOverlap(a: string, b: string): boolean {
  const pa = patternPrefix(a)
  const pb = patternPrefix(b)
  if (pa === '' || pb === '') return true
  return pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`)
}

function describeCall(name: string, input: Record<string, unknown>): string {
  const target =
    (typeof input.path === 'string' && input.path) ||
    (typeof input.command === 'string' && input.command) ||
    (typeof input.query === 'string' && input.query) ||
    (typeof input.pattern === 'string' && input.pattern) ||
    ''
  const short = target.replace(/\s+/g, ' ').slice(0, 72)
  return short ? `${name.replace(/_/g, ' ')} · ${short}` : name.replace(/_/g, ' ')
}

function atomicWrite(file: string, body: string): void {
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, body, 'utf8')
  renameSync(tmp, file)
}

/**
 * The SUBAGENT TEAM runtime.
 *
 * An orchestrator run calls `spawn_subagents` with a plan. This service then:
 *   1. validates the plan (unique agents, NON-OVERLAPPING file ownership,
 *      acyclic dependencies);
 *   2. creates the team's folder inside the parent session's data area and
 *      writes TASKS.md / FILE_OWNERSHIP.md / BOARD.md / CHANGES.md;
 *   3. creates one CHILD session per member (navigated into from the parent's
 *      transcript, never listed beside it) and a private folder for each;
 *   4. runs members in parallel up to the configured limit, in dependency order,
 *      while letting the orchestrator KEEP WORKING simultaneously;
 *   5. delivers member reports back to the orchestrator (via live ReAct turn inbox
 *      or auto-waking when idle);
 *   6. preserves each member's full session history so stopped or interrupted
 *      agents can resume without starting from scratch or losing context;
 *   7. guards file ownership so lead and members never overwrite each other.
 */
export class TeamService implements ITeamRunHooks {
  private readonly teams = new Map<string, TeamRec>()
  /** runId → the member it belongs to. */
  private readonly runs = new Map<string, { teamId: string; agentId: string }>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly loadedWorkspaces = new Set<WorkspaceId>()
  private readonly unsubs: Array<() => void> = []
  private readonly now: () => number

  constructor(private readonly deps: TeamServiceDeps) {
    this.now = deps.now ?? Date.now
    this.unsubs.push(
      deps.bus.on('agent:event', (ev) => this.onAgentEvent(ev as AgentEvent)),
      deps.bus.on('session:deleted', (sessionId) => this.onSessionDeleted(sessionId))
    )
  }

  dispose(): void {
    for (const u of this.unsubs) u()
    for (const c of this.controllers.values()) c.abort()
    for (const rec of this.teams.values()) {
      if (rec.wakeTimer) clearTimeout(rec.wakeTimer)
      this.flush(rec)
    }
  }

  // ── folders ──────────────────────────────────────────────────────────────

  private workspaceDir(ws: WorkspaceId): string {
    return this.deps.workspaceDir ? this.deps.workspaceDir(ws) : workspaceDataDir(ws)
  }

  private sessionDir(ws: WorkspaceId, sessionId: string): string {
    return this.deps.workspaceDir
      ? path.join(this.deps.workspaceDir(ws), 'sessions', safeSegment(sessionId))
      : sessionDataDir(ws, sessionId)
  }

  private projectRoot(): string {
    const root = this.deps.getProjectRoot()
    return root && path.resolve(root) !== path.resolve(this.deps.homeDir) ? root : ''
  }

  // ── launch ───────────────────────────────────────────────────────────────

  async launch(input: LaunchTeamInput, signal?: AbortSignal): Promise<LaunchTeamResult> {
    if (!TEAM_WORKSPACES.includes(input.workspace)) return { ok: false, error: 'Subagent teams are not available in this workspace.' }
    if (this.runs.has(input.parentRunId)) return { ok: false, error: 'A subagent cannot launch its own team. Do the work yourself, or post the need on the board.' }
    const parentSessionId = this.deps.session.sessionForTask(input.parentRunId) ?? sessionIdForScopeKey(input.memKey)
    if (!parentSessionId) return { ok: false, error: 'This conversation has no session to attach a team to.' }
    const title = (input.title ?? '').trim().slice(0, 80) || 'Team'
    const goal = (input.goal ?? '').trim()
    if (!goal) return { ok: false, error: 'Give the team a goal: what the combined work must achieve.' }
    const rawSpecs = parseObjectArray(input.agents)
    if (rawSpecs.length === 0) return { ok: false, error: 'List at least one agent.' }
    if (rawSpecs.length > TEAM_MAX_MEMBERS) return { ok: false, error: `At most ${TEAM_MAX_MEMBERS} agents per team.` }

    const isolation: TeamIsolation = input.isolation === 'worktree' ? 'worktree' : 'shared'
    const project = input.workspace === 'code' ? this.projectRoot() : ''
    if (isolation === 'worktree' && (!project || !this.deps.createWorktree)) {
      return { ok: false, error: 'Worktree isolation needs an open git project in the code workspace. Use isolation "shared".' }
    }

    const sessionDir = this.sessionDir(input.workspace, parentSessionId)
    const teamId = `${slug(title, 24)}-${randomUUID().slice(0, 6)}`
    const teamDir = path.join(sessionDir, 'shared', 'teams', teamId)

    // Members: unique ids (unique within the session's agents/ folder too).
    const taken = new Set<string>()
    const members: MemberRec[] = []
    const errors: string[] = []
    for (const [i, s] of rawSpecs.entries()) {
      const name = String(s?.name ?? '').trim().slice(0, 48)
      const task = String(s?.task ?? '').trim()
      if (!name) errors.push(`agent ${i + 1} has no name`)
      if (!task) errors.push(`agent "${name || i + 1}" has no task`)
      const base = slug(name || `agent-${i + 1}`, 24)
      let agentId = base
      for (let k = 2; taken.has(agentId) || existsSync(path.join(sessionDir, 'agents', agentId)); k++) agentId = `${base}-${k}`
      taken.add(agentId)
      const owns: string[] = []
      for (const raw of parseStringArray(s?.owns)) {
        const p = cleanPattern(String(raw))
        if (!p) errors.push(`"${name}" owns an invalid path "${String(raw)}" (use project-relative paths)`)
        else if (!owns.includes(p)) owns.push(p)
      }
      members.push({
        agentId,
        name: name || agentId,
        role: String(s?.role ?? '').trim().slice(0, 80) || 'Subagent',
        brief: task,
        owns,
        dependsOn: parseStringArray(s?.dependsOn ?? s?.depends_on).map((d) => String(d).trim()).filter(Boolean),
        sessionId: '',
        status: 'pending',
        stage: 'queued',
        toolCalls: 0,
        privateDir: path.join(sessionDir, 'agents', agentId),
        files: [],
        tokens: { input: 0, output: 0 },
        runs: 0,
        runIds: [],
        lastText: '',
        inboxCursor: 0,
        tools: new Map(),
        granted: []
      })
    }
    // Ownership must not overlap — one owner per path is the whole contract.
    for (let a = 0; a < members.length; a++) {
      for (let b = a + 1; b < members.length; b++) {
        for (const pa of members[a]!.owns) {
          for (const pb of members[b]!.owns) {
            if (patternsOverlap(pa, pb)) errors.push(`"${members[a]!.name}" (${pa}) and "${members[b]!.name}" (${pb}) both claim the same files`)
          }
        }
      }
    }
    // Dependencies resolve by name or id, and must not form a cycle.
    const byRef = new Map<string, MemberRec>()
    for (const m of members) {
      byRef.set(m.agentId, m)
      byRef.set(m.name.toLowerCase(), m)
    }
    for (const m of members) {
      m.dependsOn = m.dependsOn.map((d) => {
        const hit = byRef.get(d) ?? byRef.get(d.toLowerCase()) ?? byRef.get(slug(d, 24))
        if (!hit) errors.push(`"${m.name}" depends on unknown agent "${d}"`)
        else if (hit === m) errors.push(`"${m.name}" depends on itself`)
        return hit?.agentId ?? d
      })
    }
    const cyc = findCycle(members)
    if (cyc) errors.push(`dependency cycle: ${cyc.join(' → ')}`)
    if (errors.length) return { ok: false, error: `The team plan has problems — fix them and call ${SPAWN_SUBAGENTS_TOOL} again:\n- ${errors.join('\n- ')}` }

    try {
      mkdirSync(teamDir, { recursive: true })
      for (const m of members) mkdirSync(m.privateDir, { recursive: true })
    } catch (err) {
      return { ok: false, error: `Could not create the team folders: ${(err as Error).message}` }
    }

    // One child session per member.
    for (const m of members) {
      try {
        m.sessionId = this.deps.session.create(input.workspace, {
          parentSessionId,
          agentId: m.agentId,
          agentRole: m.role,
          title: m.name
        }).sessionId
      } catch (err) {
        return { ok: false, error: `Could not create a session for "${m.name}": ${(err as Error).message}` }
      }
    }

    const isWait = input.wait === true
    const t: TeamState = {
      teamId,
      title,
      goal,
      workspace: input.workspace,
      parentSessionId,
      parentRunId: input.parentRunId,
      parentMemKey: input.memKey,
      background: !isWait,
      ...(input.parentToolId ? { parentToolId: input.parentToolId } : {}),
      createdAt: this.now(),
      status: 'running',
      isolation,
      ...(project ? { projectRoot: project } : {}),
      dir: teamDir,
      docs: {
        tasks: path.join(teamDir, 'TASKS.md'),
        ownership: path.join(teamDir, 'FILE_OWNERSHIP.md'),
        board: path.join(teamDir, 'BOARD.md'),
        changes: path.join(teamDir, 'CHANGES.md')
      },
      members,
      board: [],
      declarations: []
    }
    const rec: TeamRec = { t, changes: [], waiters: [], persistTimer: null, emitTimer: null, wakeTimer: null, leadInbox: [] }
    this.teams.set(teamId, rec)
    this.postSystem(rec, `Team launched with ${members.length} agent${members.length === 1 ? '' : 's'}: ${members.map((m) => m.name).join(', ')}.`)
    this.flush(rec)
    this.emitNow(rec)
    log.info(`team ${teamId} launched`, { workspace: input.workspace, members: members.length, isolation, background: !isWait })

    // Kick off member tasks
    this.pump(rec)

    if (isWait) {
      // Synchronous wait: if the parent tool call aborts, unblock the tool without killing subagents.
      let unblockWait!: () => void
      const waitPromise = new Promise<void>((resolve) => {
        unblockWait = resolve
        if (rec.t.status !== 'running') resolve()
        else rec.waiters.push(resolve)
      })
      const onAbortWait = (): void => {
        const idx = rec.waiters.indexOf(unblockWait)
        if (idx >= 0) rec.waiters.splice(idx, 1)
        unblockWait()
      }
      if (signal) {
        if (signal.aborted) onAbortWait()
        else signal.addEventListener('abort', onAbortWait, { once: true })
      }
      await waitPromise
      signal?.removeEventListener('abort', onAbortWait)
      return { ok: true, team: this.view(rec), report: this.reportFor(rec) }
    }

    // Default: background parallel execution. Return immediately to the orchestrator.
    const quickReport = [
      `Team "${t.title}" (${members.length} agents) launched in the background.`,
      `Team folder: ${t.dir}`,
      'The agents are running in parallel now. You and the agents can work simultaneously.',
      'You will receive progress reports as each agent finishes (or when they need your help).',
      'Use check_subagents to inspect their status, message_subagents to guide them, or resume_subagents if any stop.'
    ].join('\n')

    return { ok: true, team: this.view(rec), report: quickReport }
  }

  // ── scheduling ───────────────────────────────────────────────────────────

  private maxParallel(): number {
    const n = this.deps.maxParallel?.() ?? 4
    return Math.max(1, Math.min(16, Math.floor(n) || 4))
  }

  /**
   * True while the member's CURRENT run is still executing. `status` alone is not
   * enough: `team_update({ status: 'blocked' })` flips a member to `blocked`
   * while its `orchestrator.run()` keeps going, and every lifecycle guard that
   * keyed on `status === 'running'` then lost track of a live run (cancel could
   * not abort it, resume started a SECOND run on the same session, the parallel
   * cap and the file-ownership exclusion stopped counting it).
   */
  private isMemberRunActive(m: MemberRec): boolean {
    return Boolean(m.runId && this.runs.has(m.runId))
  }

  private isMemberBusy(m: MemberRec): boolean {
    return m.status === 'running' || this.isMemberRunActive(m)
  }

  private pump(rec: TeamRec): void {
    if (rec.t.status !== 'running') return
    const members = rec.t.members
    let running = members.filter((m) => this.isMemberBusy(m)).length
    for (const m of members) {
      if (m.status !== 'pending') continue
      if (m.queuedPrompt !== undefined) {
        // An explicitly resumed member waiting only for capacity: the owner /
        // orchestrator asked for it, so dependency gating does not apply again.
        if (running >= this.maxParallel()) {
          m.stage = 'queued'
          continue
        }
        running++
        const prompt = m.queuedPrompt
        m.queuedPrompt = undefined
        void this.startMember(rec, m, prompt)
        continue
      }
      const deps = m.dependsOn.map((id) => members.find((x) => x.agentId === id)).filter((d): d is MemberRec => Boolean(d))
      if (deps.some((d) => d.status === 'failed' || d.status === 'cancelled')) {
        m.status = 'cancelled'
        m.stage = 'skipped'
        m.error = `Skipped: ${deps.filter((d) => d.status !== 'done').map((d) => d.name).join(', ')} did not finish.`
        m.endedAt = this.now()
        continue
      }
      if (deps.some((d) => d.status !== 'done')) {
        m.stage = `waiting for ${deps.filter((d) => d.status !== 'done').map((d) => d.name).join(', ')}`
        continue
      }
      if (running >= this.maxParallel()) {
        m.stage = 'queued'
        continue
      }
      running++
      void this.startMember(rec, m)
    }
    this.touch(rec)
    this.checkFinished(rec)
  }

  private async startMember(rec: TeamRec, m: MemberRec, promptOverride?: string): Promise<void> {
    const t = rec.t
    // Claim the run identity BEFORE any await. The worktree is created
    // asynchronously, and with `runId`/`controllers` assigned only afterwards a
    // cancel() in that window found no run to abort — and the run launched anyway.
    const runId = randomUUID()
    const controller = new AbortController()
    m.runIds.push(runId)
    m.runId = runId
    this.runs.set(runId, { teamId: t.teamId, agentId: m.agentId })
    this.controllers.set(runId, controller)
    m.status = 'running'
    m.stage = 'starting'
    m.startedAt = m.startedAt ?? this.now()
    m.error = undefined
    m.runs = (m.runs ?? 0) + 1
    m.stopping = false
    if (t.isolation === 'worktree' && !m.worktree) {
      const branch = `agent/${t.teamId}-${m.agentId}`
      const res = await this.deps.createWorktree?.(t.projectRoot ?? '', branch).catch((err: unknown) => ({ ok: false, message: String(err) }))
      if (controller.signal.aborted || rec.deleted || m.runId !== runId) {
        // Cancelled (or superseded) while the worktree was being created.
        if (res?.ok && 'path' in res && res.path) m.worktree = { path: res.path, branch: res.branch ?? branch }
        if (m.runId === runId) this.endRun(rec, m, runId, 'cancelled')
        return
      }
      if (!res?.ok || !('path' in res) || !res.path) {
        this.runs.delete(runId)
        this.controllers.delete(runId)
        m.status = 'failed'
        m.error = `Could not create its worktree: ${res?.message ?? 'unknown error'}`
        m.endedAt = this.now()
        this.postSystem(rec, `${m.name} could not start: ${m.error}`)
        this.pump(rec)
        return
      }
      m.worktree = { path: res.path, branch: res.branch ?? branch }
    }
    m.lastText = ''
    m.tools.clear()
    const memKey = `${t.workspace}#${m.sessionId}`
    const prompt = promptOverride ?? memberBrief(t as unknown as TeamView, m)
    const userTurn: ChatMessage = { role: 'user', content: prompt }
    this.deps.session.bindTask(runId, m.sessionId)
    const ref = this.deps.session.append(m.sessionId, userTurn)
    this.deps.memory.remember(memKey, userTurn, ref || undefined)
    // The child transcript opens with its prompt as the user message.
    this.deps.bus.emit('agent:event', { type: 'user_message', taskId: runId, workspace: t.workspace, text: prompt, sessionId: m.sessionId })
    m.stage = 'working'
    this.touch(rec)
    const project = t.workspace === 'code' ? (t.projectRoot ?? '') : ''
    const settled = withCorrelation(
      {
        taskId: runId,
        workspace: t.workspace,
        subAgentId: m.agentId,
        ...(project ? { projectRoot: project } : {}),
        ...(m.worktree ? { worktreeRoot: m.worktree.path } : {})
      },
      () =>
        this.deps.orchestrator.run({
          taskId: runId,
          workspace: t.workspace,
          prompt,
          signal: controller.signal,
          memoryKey: memKey,
          sessionId: m.sessionId,
          displayPrompt: prompt
        })
    )
    void settled
      .catch((err: unknown) => {
        m.error = err instanceof Error ? err.message : String(err)
        log.warn(`team ${t.teamId}: ${m.agentId} run threw`, m.error)
      })
      .finally(() => {
        // Keyed on the run still being registered, not on `status === 'running'`:
        // a member that reported `blocked` and then threw/aborted must still be
        // torn down, or its runs/controllers entries leak and the team never ends.
        if (m.runId === runId && this.runs.has(runId)) this.endRun(rec, m, runId, controller.signal.aborted ? 'cancelled' : 'crashed')
      })
  }

  private endRun(rec: TeamRec, m: MemberRec, runId: string, reason: string): void {
    if (m.runId !== runId) return
    this.runs.delete(runId)
    this.controllers.delete(runId)
    m.endedAt = this.now()
    m.activity = undefined
    m.stopping = false
    m.tools.clear()
    const text = m.lastText.trim()
    if (text) m.report = text.length > MAX_REPORT_CHARS ? `${text.slice(0, MAX_REPORT_CHARS)}\n…(truncated)` : text
    if (reason === 'end_turn') {
      m.status = 'done'
      m.stage = 'done'
    } else if (reason === 'cancelled') {
      m.status = 'cancelled'
      m.stage = 'cancelled'
      m.error = m.error ?? 'Cancelled.'
    } else {
      m.status = 'failed'
      m.stage = 'failed'
      m.error = m.error ?? `Stopped: ${reason.replace(/_/g, ' ')}.`
    }
    this.postSystem(rec, `${m.name} ${m.status}${m.status === 'done' ? '' : ` — ${m.error ?? ''}`}.`, m.agentId)

    // Notify lead orchestrator of the report or failure
    const leadNotice = [
      `Subagent "${m.name}" (${m.role}) finished with status: ${m.status}.`,
      m.files.length > 0 ? `Files modified: ${m.files.map((f) => f.path).join(', ')}` : 'No files modified.',
      m.error ? `Error: ${m.error}` : '',
      m.report ? `Report:\n${m.report.slice(0, 3000)}` : ''
    ]
      .filter(Boolean)
      .join('\n')
    this.enqueueLeadNotice(rec, leadNotice)

    this.pump(rec)
  }

  private checkFinished(rec: TeamRec): void {
    const t = rec.t
    if (t.status !== 'running') return
    if (!t.members.every((m) => isTerminalMemberStatus(m.status))) return
    const failed = t.members.filter((m) => m.status === 'failed').length
    const cancelled = t.members.filter((m) => m.status === 'cancelled').length
    t.status = failed > 0 ? 'failed' : cancelled === t.members.length ? 'cancelled' : 'done'
    t.endedAt = this.now()
    this.postSystem(rec, `Team ${t.status}: ${t.members.filter((m) => m.status === 'done').length}/${t.members.length} agents done.`)
    this.flush(rec)
    this.emitNow(rec)
    for (const w of rec.waiters.splice(0)) w()
    log.info(`team ${t.teamId} ${t.status}`)
  }

  // ── lead notifications & wake ────────────────────────────────────────────

  private enqueueLeadNotice(rec: TeamRec, content: string): void {
    rec.leadInbox.push({ teamId: rec.t.teamId, title: rec.t.title, content })
    this.touch(rec)
    this.scheduleLeadWake(rec)
  }

  private scheduleLeadWake(rec: TeamRec): void {
    if (rec.wakeTimer || rec.deleted) return
    rec.wakeTimer = setTimeout(() => {
      rec.wakeTimer = null
      void this.attemptLeadWake(rec)
    }, 600)
  }

  private async attemptLeadWake(rec: TeamRec): Promise<void> {
    if (rec.leadInbox.length === 0) return
    const t = rec.t
    // If orchestrator is currently executing a turn in parent session, lead inbox will be
    // drained at its next ReAct step via takeLeadInbox. Do not double-wake.
    if (this.deps.isParentActive?.(t.parentSessionId)) return
    if (!this.deps.wakeLead) return

    const notices = rec.leadInbox.splice(0)
    const header = teamUpdateHeader(t.title)
    const body = notices.map((n) => n.content).join('\n\n---\n\n')
    const fullText = `${header}\n\n${body}`

    const res = await this.deps.wakeLead(t.workspace, t.parentSessionId, fullText, { teamId: t.teamId, title: t.title }).catch((err: unknown) => {
      swallow(err, 'team.lead_wake_failed', { teamId: t.teamId })
      return { ok: false }
    })
    if (!res.ok) {
      // Put back undelivered notices so they can be read via check_subagents or next wake
      rec.leadInbox.unshift(...notices)
    }
  }

  takeLeadInbox(taskId: string): LeadNotice[] {
    const parentSid = this.deps.session.sessionForTask(taskId)
    if (!parentSid) return []
    const out: LeadNotice[] = []
    for (const rec of this.teams.values()) {
      if (rec.t.parentSessionId === parentSid && rec.leadInbox.length > 0) {
        out.push(...rec.leadInbox.splice(0))
        this.touch(rec)
      }
    }
    return out
  }

  markLeadDelivered(_taskId: string, _teamIds: string[]): void {
    // notices are drained in takeLeadInbox
  }

  // ── resume & stop ────────────────────────────────────────────────────────

  /**
   * Resumes one or all stopped/failed subagents in their EXISTING sessions.
   * Preserves full previous history so no tokens or progress are wasted.
   */
  async resume(input: ResumeMemberInput): Promise<{ ok: boolean; message: string; resumedCount: number }> {
    const rec = this.teams.get(input.teamId)
    if (!rec) return { ok: false, message: 'No such team.', resumedCount: 0 }
    const t = rec.t
    const targetAgents = input.agentId && input.agentId !== 'all'
      ? t.members.filter((m) => m.agentId === input.agentId || m.name.toLowerCase() === input.agentId?.toLowerCase())
      : t.members.filter((m) => isResumableMemberStatus(m.status))

    if (targetAgents.length === 0) {
      return { ok: false, message: 'No stopped or failed agents to resume.', resumedCount: 0 }
    }

    let resumedCount = 0
    let busy = t.members.filter((x) => this.isMemberBusy(x)).length
    for (const m of targetAgents) {
      // A `blocked` member whose run is still executing is NOT stopped — starting
      // it again would put two concurrent runs on one session.
      if (this.isMemberBusy(m)) continue
      const oldStatus = m.status
      const oldError = m.error

      m.error = undefined
      m.stopping = false
      if (t.status !== 'running') {
        t.status = 'running'
        t.endedAt = undefined
      }

      // Rehydrate scope memory if needed
      const memKey = `${t.workspace}#${m.sessionId}`
      this.deps.rehydrateScope?.(memKey, m.sessionId)

      const resumePrompt = memberResumePrompt(this.view(rec), m, {
        // A member that never ran (cancelled while pending) has an EMPTY session:
        // "continue from where you stopped" would reach it with no task at all, so
        // it gets its full brief instead.
        mode: (m.runs ?? 0) === 0 ? 'fresh' : isResumableMemberStatus(oldStatus) ? 'continue' : 'followup',
        reason: oldError,
        instruction: input.instruction,
        by: input.by ?? 'owner'
      })

      resumedCount++
      // Honour the team's parallel cap: past it, the member waits as `pending`
      // with its prompt and `pump()` starts it when a slot frees up.
      if (busy >= this.maxParallel()) {
        m.status = 'pending'
        m.stage = 'queued'
        m.queuedPrompt = resumePrompt
        continue
      }
      busy++
      m.status = 'running'
      m.stage = 'resuming'
      void this.startMember(rec, m, resumePrompt)
    }

    this.touch(rec)
    const msg = `Resumed ${resumedCount} agent${resumedCount === 1 ? '' : 's'} in team "${t.title}".`
    log.info(msg, { teamId: t.teamId })
    return { ok: true, message: msg, resumedCount }
  }

  /** Stop a team (or one member). Pending members are cancelled, running ones aborted. */
  cancel(teamId: string, agentId?: string, why = 'cancelled by the owner'): { ok: boolean; message: string } {
    const rec = this.teams.get(teamId)
    if (!rec) return { ok: false, message: 'No such team.' }
    let n = 0
    for (const m of rec.t.members) {
      if (agentId && m.agentId !== agentId && m.name.toLowerCase() !== agentId.toLowerCase()) continue
      if (m.status === 'pending') {
        m.status = 'cancelled'
        m.stage = 'cancelled'
        m.error = `Cancelled: ${why}.`
        m.endedAt = this.now()
        m.queuedPrompt = undefined
        n++
      } else if (this.isMemberBusy(m) && m.runId) {
        m.stopping = true
        m.error = `Cancelled: ${why}.`
        this.controllers.get(m.runId)?.abort()
        n++
      }
    }
    this.touch(rec)
    this.checkFinished(rec)
    return { ok: true, message: n ? `Stopping ${n} agent${n === 1 ? '' : 's'}.` : 'Nothing was running.' }
  }

  private onSessionDeleted(sessionId: string): void {
    for (const [id, rec] of this.teams) {
      if (rec.t.parentSessionId === sessionId) {
        this.cancel(id, undefined, 'parent session deleted')
        // Torn down: no further persistence/emits. Without this the cancel above
        // (and every aborted run settling after it) re-armed the persist timer,
        // and `flush()` recreated the just-deleted team folder on disk.
        rec.deleted = true
        if (rec.persistTimer) clearTimeout(rec.persistTimer)
        if (rec.emitTimer) clearTimeout(rec.emitTimer)
        if (rec.wakeTimer) clearTimeout(rec.wakeTimer)
        rec.persistTimer = null
        rec.emitTimer = null
        rec.wakeTimer = null
        for (const w of rec.waiters.splice(0)) w()
        this.teams.delete(id)
      }
    }
  }

  // ── run events ───────────────────────────────────────────────────────────

  private memberOfRun(runId: string): { rec: TeamRec; m: MemberRec } | null {
    const ref = this.runs.get(runId)
    if (!ref) return null
    const rec = this.teams.get(ref.teamId)
    const m = rec?.t.members.find((x) => x.agentId === ref.agentId)
    return rec && m ? { rec, m } : null
  }

  private onAgentEvent(ev: AgentEvent): void {
    if (!('taskId' in ev)) return
    const hit = this.memberOfRun(ev.taskId)
    if (!hit) return
    const { rec, m } = hit
    switch (ev.type) {
      case 'text_delta':
        if (m.lastText.length < MAX_REPORT_CHARS * 2) m.lastText += ev.text
        return
      case 'tool_call':
        m.lastText = ''
        m.toolCalls++
        m.tools.set(ev.toolId, describeCall(ev.name, ev.input))
        m.activity = describeCall(ev.name, ev.input)
        this.touch(rec)
        return
      case 'tool_result':
        m.tools.delete(ev.toolId)
        m.activity = [...m.tools.values()].pop()
        this.touch(rec)
        return
      case 'diff':
        this.recordChange(rec, m, ev.path, ev.added, ev.removed)
        return
      case 'usage':
        if (ev.purpose) return
        m.tokens = { input: m.tokens.input + (ev.inputTokens || 0), output: m.tokens.output + (ev.outputTokens || 0) }
        this.touch(rec)
        return
      case 'done':
        this.endRun(rec, m, ev.taskId, ev.reason)
        return
      default:
        return
    }
  }

  /** The folder a member's relative paths resolve against. */
  private memberRoot(t: TeamState, m: MemberRec): string {
    return m.worktree?.path ?? t.projectRoot ?? this.workspaceDir(t.workspace)
  }

  private recordChange(rec: TeamRec, m: MemberRec, rawPath: string, added: number, removed: number): void {
    const t = rec.t
    const root = this.memberRoot(t, m)
    const abs = path.resolve(root, rawPath)
    // The member's own folder and the team folder are bookkeeping, not project work.
    const inside = (dir: string): boolean => {
      const r = path.relative(dir, abs)
      return r === '' || (!r.startsWith('..') && !path.isAbsolute(r))
    }
    if (inside(m.privateDir) || inside(t.dir)) return
    const relRaw = path.relative(root, abs)
    if (relRaw.startsWith('..') || path.isAbsolute(relRaw)) return
    const rel = normalizeOwnershipPath(relRaw)
    const owner = t.members.find((o) => o.agentId !== m.agentId && o.owns.some((p) => matchesPattern(p, rel)))
    const declared = m.granted.includes(rel)
    const cross = Boolean(owner)
    const at = this.now()
    const existing = m.files.find((f) => f.path === rel)
    if (existing) {
      existing.added += added
      existing.removed += removed
      existing.edits++
      existing.lastAt = at
      existing.declared = existing.declared || declared
    } else {
      const entry: TeamFileChange = { path: rel, added, removed, edits: 1, lastAt: at, cross, declared, ...(owner ? { owner: owner.agentId } : {}) }
      m.files.push(entry)
    }
    rec.changes.push({ at, agentId: m.agentId, path: rel, added, removed, cross, declared, ...(owner ? { owner: owner.agentId } : {}) })
    if (rec.changes.length > MAX_CHANGE_LOG) rec.changes.splice(0, rec.changes.length - MAX_CHANGE_LOG)
    if (cross && !declared) {
      this.post(rec, { from: 'system', to: owner?.agentId, kind: 'issue', text: `⚠ ${m.name} changed ${rel}, which ${owner?.name ?? 'another agent'} owns, without declaring it.`, path: rel })
    }
    this.touch(rec)
  }

  // ── ITeamRunHooks ────────────────────────────────────────────────────────

  promptBlockFor(ctx: { taskId: string; workspace: WorkspaceId }): string {
    const hit = this.memberOfRun(ctx.taskId)
    return hit ? memberPrompt(hit.rec.t as unknown as TeamView, hit.m) : ''
  }

  allows(taskId: string, toolName: string): boolean {
    const member = this.runs.has(taskId)
    if (member) {
      // Subagents cannot launch teams, call lead tools, or ask questions to the user
      return toolName !== SPAWN_SUBAGENTS_TOOL && !isTeamLeadTool(toolName) && toolName !== 'ask_questions'
    }
    // Lead runs (non-members) cannot call subagent-internal tools
    return !isTeamMemberTool(toolName)
  }

  vetCall(taskId: string, toolName: string, input: Record<string, unknown>): string | null {
    if (!this.runs.has(taskId)) return null
    if (toolName === 'run_command' && typeof input.command === 'string' && FORBIDDEN_GIT.test(input.command)) {
      return (
        'Refused: subagents never change git state (commit, push, pull, reset, rebase, stash, clean, restore, ' +
        'checkout, add…). The owner reviews and commits the team\'s work. Read-only git (status, diff, log, show) is fine.'
      )
    }
    return null
  }

  takeInbox(taskId: string): string[] {
    const hit = this.memberOfRun(taskId)
    if (!hit) return []
    const { rec, m } = hit
    const board = rec.t.board
    const out: string[] = []
    for (let i = m.inboxCursor; i < board.length; i++) {
      const e = board[i]!
      if (e.from === m.agentId) continue
      if (e.to && e.to !== m.agentId) continue
      if (e.kind === 'system' && !e.to) continue
      const from = e.from === 'system' ? 'the team runtime' : (rec.t.members.find((x) => x.agentId === e.from)?.name ?? e.from)
      out.push(`[team board — ${e.kind} from ${from}${e.path ? ` about ${e.path}${e.lines ? ` (${e.lines})` : ''}` : ''}] ${e.text}`)
    }
    m.inboxCursor = board.length
    return out
  }

  dirsFor(taskId: string): { privateDir: string; sharedDir: string } | null {
    const hit = this.memberOfRun(taskId)
    return hit ? { privateDir: hit.m.privateDir, sharedDir: hit.rec.t.dir } : null
  }

  /**
   * Ownership guard:
   *   1. If `taskId` is a MEMBER: allow only what it owns plus what it declared.
   *   2. If `taskId` is the LEAD / ORCHESTRATOR: restrict paths currently owned by
   *      RUNNING subagents so concurrent work does not clobber them.
   */
  ownershipFor(input: Record<string, unknown>): FileOwnership | null {
    const taskId = typeof input.__taskId === 'string' ? input.__taskId : ''
    const hit = taskId ? this.memberOfRun(taskId) : null
    if (hit) {
      const { rec, m } = hit
      const allowed = [...(m.owns.length ? m.owns : [NO_PROJECT_WRITES]), ...m.granted]
      return {
        taskId,
        agentId: m.agentId,
        allowedPaths: allowed,
        restrictedPaths: [],
        allowSharedInterfaceChanges: true,
        exemptRoots: [m.privateDir, rec.t.dir]
      }
    }

    // Lead orchestrator check:
    const sessionId = typeof input.__scope === 'string' ? sessionIdForScopeKey(input.__scope) : undefined
    if (sessionId) {
      const runningTeams = [...this.teams.values()].filter((r) => r.t.parentSessionId === sessionId && r.t.status === 'running')
      const activeMembers = runningTeams.flatMap((r) => r.t.members.filter((m) => this.isMemberBusy(m)))
      const restricted = activeMembers.flatMap((m) => m.owns).filter(Boolean)
      if (restricted.length > 0) {
        return {
          taskId,
          allowedPaths: [], // empty = unrestricted except for restrictedPaths
          restrictedPaths: restricted,
          allowSharedInterfaceChanges: true,
          note: `This file is currently reserved by active subagents (${activeMembers.map((m) => m.name).join(', ')}). Wait for them or coordinate with message_subagents.`
        }
      }
    }

    return null
  }

  labelForRun(runId: string): string | undefined {
    const hit = this.memberOfRun(runId)
    return hit ? `${hit.m.name} (subagent)` : undefined
  }

  // ── member tools ─────────────────────────────────────────────────────────

  memberUpdate(runId: string, patch: { status?: string; stage?: string; note?: string }): string {
    const hit = this.memberOfRun(runId)
    if (!hit) return 'team_update is only available to a subagent.'
    const { rec, m } = hit
    if (patch.stage?.trim()) m.stage = patch.stage.trim().slice(0, 60)
    if (patch.note?.trim()) m.progress = patch.note.trim().slice(0, 500)
    if (patch.status === 'blocked') {
      m.status = 'blocked'
      this.post(rec, { from: m.agentId, to: 'orchestrator', kind: 'issue', text: `Blocked: ${patch.note?.trim() || 'no reason given'}` })
      this.enqueueLeadNotice(rec, `Agent "${m.name}" is BLOCKED: ${patch.note?.trim() || 'no reason given'}`)
    } else if (patch.status === 'running' && m.status === 'blocked') {
      m.status = 'running'
    }
    this.touch(rec)
    return `Recorded: ${m.stage}${m.progress ? ` — ${m.progress}` : ''}.`
  }

  memberPost(runId: string, msg: { kind?: string; text: string; to?: string; path?: string }): string {
    const hit = this.memberOfRun(runId)
    if (!hit) return 'team_post is only available to a subagent.'
    const { rec, m } = hit
    const text = String(msg.text ?? '').trim()
    if (!text) return 'Write the message text.'
    const kinds: TeamBoardKind[] = ['note', 'issue', 'question', 'answer']
    const kind = (kinds as string[]).includes(String(msg.kind)) ? (msg.kind as TeamBoardKind) : 'note'
    const to = this.resolveRecipient(rec, msg.to)
    if (to === null) return `No teammate called "${msg.to}". team_read lists the roster.`
    this.post(rec, { from: m.agentId, ...(to ? { to } : {}), kind, text: text.slice(0, 4000), ...(msg.path ? { path: String(msg.path).slice(0, 300) } : {}) })

    if (to === 'orchestrator' || !to) {
      this.enqueueLeadNotice(rec, `Message from "${m.name}" (${kind}): ${text.slice(0, 1000)}`)
    }

    return `Posted to ${to ? (rec.t.members.find((x) => x.agentId === to)?.name ?? to) : 'the whole team'}.`
  }

  memberRead(runId: string): string {
    const hit = this.memberOfRun(runId)
    if (!hit) return 'team_read is only available to a subagent.'
    const { rec, m } = hit
    const t = rec.t
    const roster = t.members.map(
      (x) => `- ${x.name} (\`${x.agentId}\`) — ${x.role} — ${x.status}${x.stage ? `/${x.stage}` : ''}; owns ${x.owns.length ? x.owns.join(', ') : 'nothing'}`
    )
    const unread = this.takeInbox(runId)
    const decl = t.declarations.slice(-20).map((d) => `- ${t.members.find((x) => x.agentId === d.agentId)?.name ?? d.agentId}: ${d.path} (${d.lines}) — ${d.reason}`)
    return [
      `TEAM "${t.title}" — goal: ${t.goal}`,
      `Folder: ${t.dir} (TASKS.md, FILE_OWNERSHIP.md, BOARD.md, CHANGES.md)`,
      '',
      'ROSTER:',
      ...roster,
      '',
      decl.length ? 'DECLARED CROSS-FILE CHANGES:' : 'No cross-file declarations yet.',
      ...decl,
      '',
      unread.length ? 'UNREAD MESSAGES FOR YOU:' : 'No unread messages.',
      ...unread,
      '',
      `You are ${m.name}; you own ${m.owns.length ? m.owns.join(', ') : 'no project files'}${m.granted.length ? `, plus declared: ${m.granted.join(', ')}` : ''}.`
    ].join('\n')
  }

  memberDeclare(runId: string, d: { path: string; lines?: string; reason: string }): string {
    const hit = this.memberOfRun(runId)
    if (!hit) return 'team_declare is only available to a subagent.'
    const { rec, m } = hit
    const t = rec.t
    const p = cleanPattern(String(d.path ?? ''))
    if (!p || p.endsWith('/**')) return 'Declare ONE project-relative file path (no folders or globs).'
    const reason = String(d.reason ?? '').trim()
    if (!reason) return 'Say why you need to change it.'
    const owner = t.members.find((o) => o.agentId !== m.agentId && o.owns.some((pat) => matchesPattern(pat, p)))
    const decl: TeamDeclaration = {
      id: randomUUID().slice(0, 8),
      at: this.now(),
      agentId: m.agentId,
      path: p,
      lines: String(d.lines ?? '').trim().slice(0, 120) || 'unspecified',
      reason: reason.slice(0, 1000),
      ...(owner ? { owner: owner.agentId } : {})
    }
    t.declarations.push(decl)
    if (!m.granted.includes(p)) m.granted.push(p)
    this.post(rec, {
      from: m.agentId,
      ...(owner ? { to: owner.agentId } : { to: 'orchestrator' }),
      kind: 'declare',
      text: `I will change ${p} (${decl.lines}): ${decl.reason}`,
      path: p,
      lines: decl.lines
    })
    return `Declared. You may now edit ${p}; ${owner ? `${owner.name} has been told` : 'the orchestrator has been told'} and the edit is recorded under your name in FILE_OWNERSHIP.md.`
  }

  // ── lead tools ───────────────────────────────────────────────────────────

  leadCheck(memKey: string, teamIdFilter?: string, agentFilter?: string): string {
    const sessionId = sessionIdForScopeKey(memKey)
    const teams = [...this.teams.values()].filter((r) => (!sessionId || r.t.parentSessionId === sessionId) && (!teamIdFilter || r.t.teamId === teamIdFilter))
    if (teams.length === 0) return 'No subagent teams found for this conversation.'
    const out: string[] = []
    for (const rec of teams) {
      const t = rec.t
      out.push(`=== Team "${t.title}" (${t.teamId}) — Status: ${t.status} ===`)
      out.push(`Goal: ${t.goal}`)
      out.push(`Folder: ${t.dir}`)
      out.push(`Members (${t.members.length}):`)
      for (const m of t.members) {
        if (agentFilter && m.agentId !== agentFilter && m.name.toLowerCase() !== agentFilter.toLowerCase()) continue
        const resumable = isResumableMemberStatus(m.status) ? ' [resumable]' : ''
        out.push(`  • ${m.name} (${m.role}): ${m.status}${resumable} — stage: ${m.stage}`)
        if (m.owns.length > 0) out.push(`    Owns: ${m.owns.join(', ')}`)
        if (m.files.length > 0) out.push(`    Files changed (${m.files.length}): ${m.files.map((f) => f.path).join(', ')}`)
        if (m.error) out.push(`    Error: ${m.error}`)
        if (m.report) out.push(`    Report: ${m.report.slice(0, 1500)}`)
      }
      if (rec.leadInbox.length > 0) {
        out.push(`Pending unread notices for you (${rec.leadInbox.length}):`)
        for (const n of rec.leadInbox) out.push(`  - ${n.content}`)
      }
      out.push('')
    }
    return out.join('\n').trim()
  }

  leadMessage(memKey: string, agentTarget: string, text: string, teamIdFilter?: string): string {
    const sessionId = sessionIdForScopeKey(memKey)
    const teams = [...this.teams.values()].filter((r) => (!sessionId || r.t.parentSessionId === sessionId) && (!teamIdFilter || r.t.teamId === teamIdFilter))
    if (teams.length === 0) return 'No subagent teams found for this conversation.'
    const msg = String(text ?? '').trim()
    if (!msg) return 'Provide message text.'
    let delivered = 0
    for (const rec of teams) {
      const target = this.resolveRecipient(rec, agentTarget)
      this.post(rec, {
        from: 'orchestrator',
        ...(target ? { to: target } : {}),
        kind: 'note',
        text: `[Lead instruction from orchestrator] ${msg}`
      })
      delivered++
    }
    return `Message posted to ${agentTarget} in ${delivered} team${delivered === 1 ? '' : 's'}. Subagents will receive it on their next step.`
  }

  async leadResume(memKey: string, agentTarget: string, instruction?: string, teamIdFilter?: string): Promise<string> {
    const sessionId = sessionIdForScopeKey(memKey)
    const teams = [...this.teams.values()].filter((r) => (!sessionId || r.t.parentSessionId === sessionId) && (!teamIdFilter || r.t.teamId === teamIdFilter))
    if (teams.length === 0) return 'No subagent teams found for this conversation.'
    const results: string[] = []
    for (const rec of teams) {
      const agentId = agentTarget === 'all' ? undefined : (this.resolveRecipient(rec, agentTarget) ?? agentTarget)
      const res = await this.resume({
        teamId: rec.t.teamId,
        agentId,
        instruction,
        by: 'orchestrator'
      })
      results.push(res.message)
    }
    return results.join('\n')
  }

  leadStop(memKey: string, agentTarget?: string, reason?: string, teamIdFilter?: string): string {
    const sessionId = sessionIdForScopeKey(memKey)
    const teams = [...this.teams.values()].filter((r) => (!sessionId || r.t.parentSessionId === sessionId) && (!teamIdFilter || r.t.teamId === teamIdFilter))
    if (teams.length === 0) return 'No subagent teams found for this conversation.'
    const results: string[] = []
    for (const rec of teams) {
      const agentId = agentTarget && agentTarget !== 'all' ? (this.resolveRecipient(rec, agentTarget) ?? agentTarget) : undefined
      const res = this.cancel(rec.t.teamId, agentId, reason ?? 'stopped by orchestrator')
      results.push(`Team "${rec.t.title}": ${res.message}`)
    }
    return results.join('\n')
  }

  private resolveRecipient(rec: TeamRec, raw: string | undefined): string | undefined | null {
    const r = String(raw ?? '').trim()
    if (!r || r === 'all' || r === 'everyone' || r === 'team') return undefined
    if (r === 'orchestrator' || r === 'parent' || r === 'lead') return 'orchestrator'
    const m = rec.t.members.find((x) => x.agentId === r || x.name.toLowerCase() === r.toLowerCase() || x.agentId === slug(r, 24))
    return m ? m.agentId : null
  }

  // ── board ────────────────────────────────────────────────────────────────

  private post(rec: TeamRec, e: Omit<TeamBoardEntry, 'id' | 'at'>): void {
    rec.t.board.push({ id: randomUUID().slice(0, 8), at: this.now(), ...e })
    if (rec.t.board.length > MAX_BOARD_ENTRIES) {
      const drop = rec.t.board.length - MAX_BOARD_ENTRIES
      rec.t.board.splice(0, drop)
      for (const m of rec.t.members) m.inboxCursor = Math.max(0, m.inboxCursor - drop)
    }
    this.touch(rec)
  }

  private postSystem(rec: TeamRec, text: string, about?: string): void {
    this.post(rec, { from: 'system', kind: 'system', text, ...(about ? { to: 'orchestrator' } : {}) })
  }

  // ── persistence + push ───────────────────────────────────────────────────

  private view(rec: TeamRec): TeamView {
    const t = rec.t
    return {
      ...t,
      pendingUpdates: rec.leadInbox.length,
      board: t.board.slice(-300),
      members: t.members.map((m) => {
        const { runIds: _r, lastText: _l, inboxCursor: _i, tools: _t, granted: _g, queuedPrompt: _q, ...view } = m
        void _r
        void _l
        void _i
        void _t
        void _g
        void _q
        return {
          ...view,
          resumable: isResumableMemberStatus(m.status),
          files: [...view.files].sort((a, b) => b.lastAt - a.lastAt)
        }
      })
    }
  }

  private touch(rec: TeamRec): void {
    if (rec.deleted) return
    if (!rec.emitTimer) {
      rec.emitTimer = setTimeout(() => {
        rec.emitTimer = null
        this.emitNow(rec)
      }, 200)
    }
    if (!rec.persistTimer) {
      rec.persistTimer = setTimeout(() => {
        rec.persistTimer = null
        this.flush(rec)
      }, 500)
    }
  }

  private emitNow(rec: TeamRec): void {
    if (rec.deleted) return
    try {
      this.deps.bus.emit('team:changed', this.view(rec))
    } catch (err) {
      log.warn('team:changed emit failed', err)
    }
  }

  private flush(rec: TeamRec): void {
    if (rec.persistTimer) {
      clearTimeout(rec.persistTimer)
      rec.persistTimer = null
    }
    if (rec.deleted) return
    const t = rec.t
    try {
      mkdirSync(t.dir, { recursive: true })
      const view = this.view(rec)
      const persisted = {
        version: 2,
        team: { ...view, board: t.board },
        changes: rec.changes,
        members: t.members.map((m) => ({ agentId: m.agentId, runIds: m.runIds, granted: m.granted, runs: m.runs }))
      }
      atomicWrite(path.join(t.dir, 'team.json'), JSON.stringify(persisted, null, 2))
      atomicWrite(t.docs.tasks, renderTasks(view))
      atomicWrite(t.docs.ownership, renderOwnership(view))
      atomicWrite(t.docs.board, renderBoard({ ...view, board: t.board }))
      atomicWrite(t.docs.changes, renderChanges(view, rec.changes))
    } catch (err) {
      log.warn(`could not persist team ${t.teamId}`, (err as Error).message)
    }
  }

  /** Load the teams persisted under a workspace's sessions (once per process). */
  private loadWorkspace(ws: WorkspaceId): void {
    if (this.loadedWorkspaces.has(ws)) return
    this.loadedWorkspaces.add(ws)
    const sessionsDir = path.join(this.workspaceDir(ws), 'sessions')
    let sessions: string[] = []
    try {
      sessions = readdirSync(sessionsDir)
    } catch {
      return
    }
    for (const s of sessions) {
      const teamsDir = path.join(sessionsDir, s, 'shared', 'teams')
      let ids: string[] = []
      try {
        ids = readdirSync(teamsDir)
      } catch {
        continue
      }
      for (const id of ids) {
        if (this.teams.has(id)) continue
        const file = path.join(teamsDir, id, 'team.json')
        try {
          const raw = JSON.parse(readFileSync(file, 'utf8')) as {
            team: TeamView
            changes?: TeamChangeLogEntry[]
            members?: Array<{ agentId: string; runIds?: string[]; granted?: string[]; runs?: number }>
          }
          const extra = new Map((raw.members ?? []).map((x) => [x.agentId, x]))
          const t: TeamState = {
            ...raw.team,
            members: raw.team.members.map((m) => ({
              ...m,
              runs: extra.get(m.agentId)?.runs ?? m.runs ?? 1,
              runIds: extra.get(m.agentId)?.runIds ?? [],
              granted: extra.get(m.agentId)?.granted ?? [],
              lastText: '',
              inboxCursor: raw.team.board.length,
              tools: new Map()
            }))
          }
          const rec: TeamRec = { t, changes: raw.changes ?? [], waiters: [], persistTimer: null, emitTimer: null, wakeTimer: null, leadInbox: [] }
          // A team that was running when Codexa closed was interrupted — mark members as resumable!
          if (t.status === 'running') {
            for (const m of t.members) {
              if (!isTerminalMemberStatus(m.status)) {
                m.status = m.status === 'pending' ? 'cancelled' : 'failed'
                m.stage = 'interrupted'
                m.error = 'Interrupted: Codexa was closed while this agent was working.'
                m.activity = undefined
                m.endedAt = m.endedAt ?? this.now()
                m.resumable = true
              }
            }
            t.status = 'failed'
            t.endedAt = t.endedAt ?? this.now()
            this.teams.set(id, rec)
            this.flush(rec)
          } else {
            this.teams.set(id, rec)
          }
        } catch (err) {
          log.warn(`skipping unreadable team ${file}`, (err as Error).message)
        }
      }
    }
  }

  // ── queries (IPC) ────────────────────────────────────────────────────────

  list(filter: { parentSessionId?: string; workspace?: WorkspaceId } = {}): TeamView[] {
    const ws = filter.workspace ?? (filter.parentSessionId ? parseSessionWorkspace(filter.parentSessionId) : undefined)
    for (const w of ws ? [ws] : TEAM_WORKSPACES) if (TEAM_WORKSPACES.includes(w)) this.loadWorkspace(w)
    return [...this.teams.values()]
      .filter((r) => (!filter.parentSessionId || r.t.parentSessionId === filter.parentSessionId) && (!ws || r.t.workspace === ws))
      .sort((a, b) => b.t.createdAt - a.t.createdAt)
      .map((r) => this.view(r))
  }

  get(teamId: string): TeamView | null {
    let rec = this.teams.get(teamId)
    if (!rec) {
      for (const w of TEAM_WORKSPACES) this.loadWorkspace(w)
      rec = this.teams.get(teamId)
    }
    return rec ? this.view(rec) : null
  }

  doc(teamId: string, name: TeamDocName): string {
    const rec = this.teams.get(teamId) ?? (this.get(teamId) ? this.teams.get(teamId) : undefined)
    if (!rec) return ''
    const view = this.view(rec)
    switch (name) {
      case 'tasks':
        return renderTasks(view)
      case 'ownership':
        return renderOwnership(view)
      case 'board':
        return renderBoard({ ...view, board: rec.t.board })
      case 'changes':
        return renderChanges(view, rec.changes)
      default:
        return ''
    }
  }

  private memberById(teamId: string, agentId: string): { rec: TeamRec; m: MemberRec } | null {
    if (!this.teams.has(teamId)) this.get(teamId)
    const rec = this.teams.get(teamId)
    const m = rec?.t.members.find((x) => x.agentId === agentId)
    return rec && m ? { rec, m } : null
  }

  privateFiles(teamId: string, agentId: string): TeamPrivateFile[] {
    const hit = this.memberById(teamId, agentId)
    if (!hit) return []
    const root = hit.m.privateDir
    const out: TeamPrivateFile[] = []
    const walk = (dir: string, depth: number): void => {
      if (out.length >= 500 || depth > 5) return
      let names: string[] = []
      try {
        names = readdirSync(dir)
      } catch {
        return
      }
      for (const n of names.sort()) {
        if (out.length >= 500) return
        const abs = path.join(dir, n)
        try {
          const s = statSync(abs)
          const rel = path.relative(root, abs)
          out.push({ rel, size: s.isDirectory() ? 0 : s.size, mtime: s.mtimeMs, dir: s.isDirectory() })
          if (s.isDirectory() && !['node_modules', '.venv', '.git'].includes(n)) walk(abs, depth + 1)
        } catch {
          /* vanished */
        }
      }
    }
    walk(root, 0)
    return out
  }

  readPrivate(teamId: string, agentId: string, rel: string): { content: string; truncated: boolean } | null {
    const hit = this.memberById(teamId, agentId)
    if (!hit) return null
    const root = hit.m.privateDir
    const abs = path.resolve(root, String(rel ?? ''))
    const r = path.relative(root, abs)
    if (!r || r.startsWith('..') || path.isAbsolute(r)) return null
    try {
      const s = statSync(abs)
      if (!s.isFile()) return null
      const buf = readFileSync(abs)
      const slice = buf.subarray(0, MAX_PRIVATE_READ)
      if (slice.includes(0)) return { content: '(binary file — not shown)', truncated: false }
      return { content: slice.toString('utf8'), truncated: buf.length > MAX_PRIVATE_READ }
    } catch {
      return null
    }
  }

  /** Before (the first pre-image any of the member's runs captured) vs the file now. */
  fileDiff(teamId: string, agentId: string, rel: string): { path: string; before: string; after: string } | null {
    const hit = this.memberById(teamId, agentId)
    if (!hit) return null
    const { rec, m } = hit
    const clean = normalizeOwnershipPath(String(rel ?? ''))
    if (!clean || clean.split('/').includes('..')) return null
    const abs = path.resolve(this.memberRoot(rec.t, m), clean)
    let before: string | null = null
    let lastAfter: string | null = null
    for (const runId of m.runIds) {
      const r = this.deps.review?.(runId, abs)
      if (!r) continue
      if (before === null && r.before !== null) before = r.before
      if (r.after !== null) lastAfter = r.after
    }
    let after = lastAfter ?? ''
    try {
      const s = statSync(abs)
      if (s.isFile() && s.size <= MAX_DIFF_SIDE) after = readFileSync(abs, 'utf8')
    } catch {
      after = ''
    }
    return { path: clean, before: before ?? '', after }
  }

  // ── the orchestrator's answer ────────────────────────────────────────────

  private reportFor(rec: TeamRec): string {
    const t = rec.t
    const done = t.members.filter((m) => m.status === 'done').length
    const lines = [
      `Team "${t.title}" ${t.status}: ${done}/${t.members.length} agents done.`,
      `Team folder: ${t.dir}`,
      `Docs: TASKS.md, FILE_OWNERSHIP.md, BOARD.md, CHANGES.md (in that folder).`,
      ''
    ]
    for (const m of t.members) {
      const files = m.files.map((f) => `${f.path} (+${f.added} −${f.removed}${f.cross ? (f.declared ? ', declared cross-file' : ', UNDECLARED cross-file') : ''})`)
      lines.push(`## ${m.name} — ${m.role} — ${m.status}`)
      if (m.worktree) lines.push(`Worktree: ${m.worktree.path} (branch ${m.worktree.branch})`)
      lines.push(files.length ? `Changed: ${files.join(', ')}` : 'Changed no project files.')
      if (m.error && m.status !== 'done') lines.push(`Error: ${m.error}`)
      lines.push(m.report ? `Report:\n${m.report.slice(0, 4000)}` : 'No report.')
      lines.push('')
    }
    const issues = t.board.filter((e) => (e.kind === 'issue' || e.kind === 'question') && !e.resolved).slice(-10)
    if (issues.length) {
      lines.push('Open issues / questions on the board:')
      for (const e of issues) lines.push(`- ${t.members.find((x) => x.agentId === e.from)?.name ?? e.from}: ${e.text}`)
    }
    return lines.join('\n')
  }
}

/** A dependency cycle among members, as agent ids, or null. */
function findCycle(members: readonly { agentId: string; dependsOn: string[] }[]): string[] | null {
  const byId = new Map(members.map((m) => [m.agentId, m]))
  const state = new Map<string, 0 | 1 | 2>()
  const stack: string[] = []
  const visit = (id: string): string[] | null => {
    const s = state.get(id) ?? 0
    if (s === 2) return null
    if (s === 1) return [...stack.slice(stack.indexOf(id)), id]
    state.set(id, 1)
    stack.push(id)
    for (const d of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(d)) continue
      const c = visit(d)
      if (c) return c
    }
    stack.pop()
    state.set(id, 2)
    return null
  }
  for (const m of members) {
    const c = visit(m.agentId)
    if (c) return c
  }
  return null
}

export type { TeamMemberStatus }

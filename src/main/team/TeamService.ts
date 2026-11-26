import { execFile } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseSessionWorkspace, sessionIdForScopeKey, type AgentEvent, type ChatMessage, type WorkspaceId } from '@shared/types'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { matchesPattern, normalizeOwnershipPath, type FileOwnership } from '@shared/fileOwnership'
import {
  COLLAB_MAX_MEMBERS,
  LAUNCH_COLLAB_TOOL,
  SPAWN_SUBAGENTS_TOOL,
  TEAM_MAX_MEMBERS,
  isResumableMemberStatus,
  isTeamLeadTool,
  isTeamMemberTool,
  isTerminalMemberStatus,
  parseObjectArray,
  parseStringArray,
  teamUpdateHeader,
  type CodeExecMode,
  type CollabPhase,
  type CollabPlanItem,
  type CollabReviewVote,
  type TeamBoardChannel,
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
import { isWithin, safeSegment, sessionDataDir, workspaceDataDir } from '../agent/agentWorkspace'
import type { IEventBus, IMemoryService, IOrchestrator, ISessionService, ITeamRunHooks } from '../contracts'
import { collabPhaseWakePrompt, memberBrief, memberPrompt, memberResumePrompt } from './teamPrompts'
import {
  renderBoard,
  renderChanges,
  renderContracts,
  renderDossiers,
  renderOwnership,
  renderPlan,
  renderTasks,
  type TeamChangeLogEntry
} from './teamDocs'
import { partitionRepositoryForCollab, scanRepoTree } from './collabPartitioner'

const log = createLogger('team')

/** Workspaces that can run teams (WhatsApp never: a contact must not drive the owner's agents). */
export const TEAM_WORKSPACES: readonly WorkspaceId[] = ['code', 'assistant', 'telegram']

const MAX_REPORT_CHARS = 12_000
const MAX_BOARD_ENTRIES = 600
const MAX_CHANGE_LOG = 2_000
const MAX_PRIVATE_READ = 256 * 1024
const MAX_DIFF_SIDE = 1_500_000
const MAX_REVIEW_ROUNDS = 4
/** A pattern no real path matches — a member that owns nothing may not write the project. */
const NO_PROJECT_WRITES = '\u0000no-project-writes'

/**
 * Git a subagent must never run: anything that commits, moves history, touches a
 * remote, stages wholesale, or throws work away. The owner reviews and commits;
 * one agent must never be able to discard or commit another's (or the owner's) work.
 */
const FORBIDDEN_GIT =
  /\bgit\b[^|;&\n]*\b(commit|push|pull|fetch|reset|rebase|merge|cherry-pick|revert|stash|clean|restore|checkout|switch|add|rm|mv|tag|branch\s+-[dDmM]|worktree|am|apply|update-ref|filter-branch|gc|prune)\b/i

/** Collaborative-mode-only member tools (must never leak to default teams or parent runs). */
const COLLAB_ONLY_TOOLS = new Set<string>([
  'collab_submit_dossier',
  'collab_query_worker',
  'collab_submit_plan',
  'collab_review_plan',
  'collab_join_request',
  'collab_join_team',
  'collab_publish_contracts',
  'collab_work_order_ready',
  'collab_escalate',
  'collab_submit_verdict'
])

/** Mutating filesystem tools blocked for read-only roles/phases in Collaborative Mode. */
const MUTATING_FILE_TOOLS = new Set<string>([
  'write_file',
  'edit_file',
  'edit_many',
  'delete_file',
  'rename_file',
  'move_file',
  'copy_file',
  'create_directory',
  'write_binary',
  'apply_patch'
])

/** Shell patterns that mutate files/dependencies — blocked during read-only Collaborative phases. */
const READ_ONLY_SHELL_MUTATION =
  /(^|[|;&\n]\s*)(rm|mv|cp|mkdir|rmdir|touch|chmod|chown|truncate|dd|tee|patch)\b|\bsed\s+-i\b|\bperl\s+-[^\n]*i|\b(npm|pnpm|yarn|bun)\s+(install|i|add|remove|uninstall|update)\b|\bpip3?\s+install\b|(?<![0-9&])>>?(?!\s*&|\s*\/dev\/null)/i

/** Top-level gitignored dependency folders to symlink into fresh git worktrees. */
const WORKTREE_DEP_DIRS = ['node_modules', '.venv', 'venv'] as const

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
  mode?: CodeExecMode
  agents?: TeamAgentSpec[]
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
  wakeLead?: (
    workspace: WorkspaceId,
    sessionId: string,
    text: string,
    meta: { teamId: string; title: string; mode?: CodeExecMode }
  ) => Promise<{ ok: boolean; taskId?: string }>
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
  /** A resume/phase-wake prompt waiting for a free parallel slot; `pump()` starts the member with it. */
  queuedPrompt?: string
  /** Set when a running worker is paused into holding so Planners can process a parent update. */
  holdOnAbort?: boolean
  /** Set during Phase 6 Mobilize when Lead invites this worker to join & confirm contracts. */
  invitedToMobilize?: boolean
  /** Set when a holding worker is woken solely to answer a Planner drill-down query. */
  answeringPlannerQuery?: { plannerId: string; question: string }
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
  /** Verification retry count in Collaborative Mode (capped at 1 retry loop). */
  verifyRetries?: number
  /** Monotonic epoch bumped whenever parent interrupts or re-opens refine; prevents stale async Merge Train from clobbering state. */
  collabEpoch?: number
  /** Two-stage Council synchronization barrier when multiple squads exist ('squads' -> 'chair'). */
  councilStage?: 'squads' | 'chair'
  /** Two-stage Mobilize handshake ('lead_invite' -> 'workers_join' -> 'lead_contracts'). */
  mobilizeStage?: 'lead_invite' | 'workers_join' | 'lead_contracts'
  /** Active Lead -> Chair escalation during Phase 7 execution. */
  activeEscalation?: { fromAgentId: string; reason: string; at: number } | null
  /** Whether the integration branch has already been promoted to the user's project repo. */
  integrationPromoted?: boolean
  /** Re-entrancy guard for watchdog phase checks. */
  advancing?: boolean
  /** Set once the team is torn down (its parent session was deleted). */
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
  if (t === '*' || t === '**') return '**'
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

function runGit(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, maxBuffer: 4 * 1024 * 1024, timeout: 60_000 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? '') || (err ? err.message : '')
      })
    })
  })
}

/**
 * The SUBAGENT TEAM & COLLABORATIVE MODE runtime.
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

  // ── launch (Default & Collaborative) ─────────────────────────────────────

  async launch(input: LaunchTeamInput, signal?: AbortSignal): Promise<LaunchTeamResult> {
    if (input.mode === 'collaborative') {
      return this.launchCollaborative(input, signal)
    }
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
      mode: 'default',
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

    const quickReport = [
      `Team "${t.title}" (${members.length} agents) launched in the background.`,
      `Team folder: ${t.dir}`,
      'The agents are running in parallel now. You and the agents can work simultaneously.',
      'You will receive progress reports as each agent finishes (or when they need your help).',
      'Use check_subagents to inspect their status, message_subagents to guide them, or resume_subagents if any stop.'
    ].join('\n')

    return { ok: true, team: this.view(rec), report: quickReport }
  }

  /**
   * Launch a COLLABORATIVE MODE team (Code workspace only).
   *
   * 1. Runs Phase 0 deterministic partitioning (or validates caller-supplied areas)
   *    and sizes squads (<= 5 workers per Planner, Planner 1 = Chair).
   * 2. Places Planners and Verifier into initial HOLD (`status: 'holding'`).
   * 3. Starts all Workers immediately in parallel to audit their areas and build
   *    their Area Dossiers (`DOSSIER.md`), then hold for Council → Iterative Review → Lead Mobilization.
   */
  async launchCollaborative(input: LaunchTeamInput, signal?: AbortSignal): Promise<LaunchTeamResult> {
    if (input.workspace !== 'code') {
      return { ok: false, error: 'Collaborative Mode is only available in the Code workspace.' }
    }
    if (this.runs.has(input.parentRunId)) {
      return { ok: false, error: 'A subagent cannot launch its own collaborative team.' }
    }
    const parentSessionId = this.deps.session.sessionForTask(input.parentRunId) ?? sessionIdForScopeKey(input.memKey)
    if (!parentSessionId) return { ok: false, error: 'This conversation has no session to attach a team to.' }
    const title = (input.title ?? '').trim().slice(0, 80) || 'Collaborative Team'
    const goal = (input.goal ?? '').trim()
    if (!goal) return { ok: false, error: 'Give the collaborative team a clear goal.' }

    const project = this.projectRoot()
    const rawAreas = parseObjectArray(input.agents).map((a) => ({
      name: String(a.name ?? '').trim(),
      role: String(a.role ?? '').trim(),
      owns: parseStringArray(a.owns),
      task: String(a.task ?? '').trim()
    }))

    const partition = partitionRepositoryForCollab({
      projectRoot: project,
      goal,
      ...(rawAreas.length > 0 ? { requestedAreas: rawAreas } : {})
    })

    if (partition.areas.length + partition.squads.length + 1 > COLLAB_MAX_MEMBERS) {
      return { ok: false, error: `Collaborative team exceeds maximum size (${COLLAB_MAX_MEMBERS} members).` }
    }

    const sessionDir = this.sessionDir(input.workspace, parentSessionId)
    const teamId = `collab-${slug(title, 20)}-${randomUUID().slice(0, 6)}`
    const teamDir = path.join(sessionDir, 'shared', 'teams', teamId)

    const taken = new Set<string>()
    const allocId = (baseRaw: string): string => {
      const base = slug(baseRaw, 24)
      let id = base
      for (let k = 2; taken.has(id) || existsSync(path.join(sessionDir, 'agents', id)); k++) id = `${base}-${k}`
      taken.add(id)
      return id
    }

    const members: MemberRec[] = []
    const squadPlannerIdMap = new Map<string, string>()

    // 1. Create Squad Planners (initially in HOLD while workers audit!)
    for (const sq of partition.squads) {
      const agentId = allocId(sq.plannerId)
      squadPlannerIdMap.set(sq.squadId, agentId)
      members.push({
        agentId,
        name: sq.plannerName,
        role: sq.plannerRole,
        brief: `Supervise ${sq.squadId} workers (${sq.areaNames.join(', ')}). Hold while your workers complete their Phase 1–2 Area Dossiers, then debate and synthesize the cross-area plan on #council.`,
        owns: [],
        dependsOn: [],
        sessionId: '',
        status: 'holding',
        stage: 'holding · waiting for squad audit',
        holdState: 'holding_silent',
        collabRole: sq.isChair ? 'chair' : 'planner',
        squadId: sq.squadId,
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

    // 2. Create Squad Workers (launch immediately in parallel for Phase 1 Audit)
    for (const [idx, area] of partition.areas.entries()) {
      const squadIdx = Math.floor(idx / 5)
      const sq = partition.squads[squadIdx] ?? partition.squads[0]!
      const plannerId = squadPlannerIdMap.get(sq.squadId) ?? members[0]!.agentId
      const agentId = allocId(area.areaId)
      const cleanedOwns = area.owns.map((p) => cleanPattern(p)).filter((p): p is string => Boolean(p))
      const fallbackOwns =
        cleanedOwns.length > 0
          ? cleanedOwns
          : partition.areas.length === 1
            ? ['**']
            : [`${slug(area.name, 18)}/**`]
      members.push({
        agentId,
        name: area.name,
        role: area.role,
        brief: area.auditTask,
        owns: fallbackOwns,
        dependsOn: [],
        sessionId: '',
        status: 'pending',
        stage: 'queued for area audit',
        holdState: 'active',
        collabRole: 'worker',
        squadId: sq.squadId,
        plannerId,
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

    // 3. Create Independent Verifier (holds until Phase 9 Verification)
    const verifierId = allocId('verifier')
    members.push({
      agentId: verifierId,
      name: 'verifier',
      role: 'Independent Verifier (Phase 9 Completeness Audit)',
      brief: `Hold until the Lead Worker and mobilized Workers complete execution and the Merge Train integrates their worktrees. Then independently verify all acceptance checks and file coverage against PLAN.md and CONTRACTS.md.`,
      owns: [],
      dependsOn: [],
      sessionId: '',
      status: 'holding',
      stage: 'holding · waiting for integration',
      holdState: 'holding_silent',
      collabRole: 'verifier',
      toolCalls: 0,
      privateDir: path.join(sessionDir, 'agents', verifierId),
      files: [],
      tokens: { input: 0, output: 0 },
      runs: 0,
      runIds: [],
      lastText: '',
      inboxCursor: 0,
      tools: new Map(),
      granted: []
    })

    try {
      mkdirSync(teamDir, { recursive: true })
      for (const m of members) mkdirSync(m.privateDir, { recursive: true })
    } catch (err) {
      return { ok: false, error: `Could not create collaborative team folders: ${(err as Error).message}` }
    }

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

    const canWorktree = Boolean(project && this.deps.createWorktree)
    const isolation: TeamIsolation = canWorktree && input.isolation !== 'shared' ? 'worktree' : 'shared'
    const chairId = members.find((m) => m.collabRole === 'chair')?.agentId ?? members[0]!.agentId
    const isWait = input.wait === true

    const t: TeamState = {
      teamId,
      title,
      goal,
      workspace: 'code',
      parentSessionId,
      parentRunId: input.parentRunId,
      parentMemKey: input.memKey,
      background: !isWait,
      ...(input.parentToolId ? { parentToolId: input.parentToolId } : {}),
      createdAt: this.now(),
      status: 'running',
      isolation,
      mode: 'collaborative',
      collabPhase: 'audit',
      reviewRound: 1,
      boardOwner: 'runtime',
      chairAgentId: chairId,
      verifierAgentId: verifierId,
      integrationBranch: `collab/${teamId}-integration`,
      hotFiles: partition.hotFiles,
      planItems: [],
      ...(project ? { projectRoot: project } : {}),
      dir: teamDir,
      docs: {
        tasks: path.join(teamDir, 'TASKS.md'),
        ownership: path.join(teamDir, 'FILE_OWNERSHIP.md'),
        board: path.join(teamDir, 'BOARD.md'),
        changes: path.join(teamDir, 'CHANGES.md'),
        plan: path.join(teamDir, 'PLAN.md'),
        contracts: path.join(teamDir, 'CONTRACTS.md'),
        dossiers: path.join(teamDir, 'DOSSIERS.md')
      },
      members,
      board: [],
      declarations: []
    }

    const rec: TeamRec = {
      t,
      changes: [],
      waiters: [],
      persistTimer: null,
      emitTimer: null,
      wakeTimer: null,
      leadInbox: [],
      verifyRetries: 0
    }
    this.teams.set(teamId, rec)

    this.post(rec, {
      from: 'system',
      kind: 'system',
      channel: 'system',
      text: `Collaborative Mode launched: ${partition.squads.length} Planner(s) (in Hold) and ${partition.areas.length} Squad Worker(s) (auditing ${partition.totalFiles} files in parallel) + 1 Independent Verifier.`
    })
    this.flush(rec)
    this.emitNow(rec)
    log.info(`collaborative team ${teamId} launched`, {
      squads: partition.squads.length,
      workers: partition.areas.length,
      isolation
    })

    // Start Phase 1 Worker Audits
    this.pump(rec)

    if (isWait) {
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
      return { ok: true, team: this.view(rec), report: this.collabCompletionReport(rec) }
    }

    // Thin Orchestrator response — zero codebase bloat in Orchestrator context!
    const thinLaunchReport = [
      `[Collaborative Mode · Team "${t.title}" (${t.teamId}) launched]`,
      `• Topology: ${partition.squads.length} Squad Planner(s) (<= 5 workers/planner, Chair: ${chairId}) + ${partition.areas.length} Area Worker(s) + 1 Verifier.`,
      `• Phase 1–2 (Audit & Hold): Workers are auditing their disjoint areas in parallel while Planners hold.`,
      `• Context Economy: You will receive ONLY brief phase status transitions and the final verified completion summary.`
    ].join('\n')

    return { ok: true, team: this.view(rec), report: thinLaunchReport }
  }

  // ── scheduling ───────────────────────────────────────────────────────────

  private maxParallel(): number {
    const n = this.deps.maxParallel?.() ?? 4
    return Math.max(1, Math.min(16, Math.floor(n) || 4))
  }

  private isMemberRunActive(m: MemberRec): boolean {
    return Boolean(m.runId && this.runs.has(m.runId))
  }

  private isMemberBusy(m: MemberRec): boolean {
    return m.status === 'running' || this.isMemberRunActive(m)
  }

  private pump(rec: TeamRec): void {
    if (rec.t.status !== 'running') return
    const members = rec.t.members

    // Watchdog: in Collaborative Mode, if no member is currently running or pending,
    // check whether the active phase is ready to advance so the team never deadlocks in holding.
    if (
      rec.t.mode === 'collaborative' &&
      !rec.advancing &&
      !members.some((m) => m.status === 'pending' || this.isMemberBusy(m) || m.status === 'blocked') &&
      members.some((m) => m.status === 'holding')
    ) {
      rec.advancing = true
      try {
        this.advanceCollabIfReady(rec)
      } finally {
        rec.advancing = false
      }
    }

    let running = members.filter((m) => this.isMemberBusy(m)).length
    for (const m of members) {
      if (m.status !== 'pending') continue
      if (m.queuedPrompt !== undefined) {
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

  /** Queue a holding/pending member to run with a phase-specific wakeup prompt. */
  private enqueueMemberWake(_rec: TeamRec, m: MemberRec, stage: string, prompt: string): void {
    if (this.isMemberBusy(m)) return
    m.status = 'pending'
    m.stage = stage
    m.holdState = 'active'
    m.endedAt = undefined
    m.error = undefined
    m.queuedPrompt = prompt
  }

  private async startMember(rec: TeamRec, m: MemberRec, promptOverride?: string): Promise<void> {
    const t = rec.t
    const runId = randomUUID()
    const controller = new AbortController()
    m.runIds.push(runId)
    m.runId = runId
    this.runs.set(runId, { teamId: t.teamId, agentId: m.agentId })
    this.controllers.set(runId, controller)
    m.status = 'running'
    m.stage = m.stage && m.stage !== 'queued' ? m.stage : 'starting'
    m.startedAt = m.startedAt ?? this.now()
    m.error = undefined
    m.runs = (m.runs ?? 0) + 1
    m.stopping = false

    // In Collaborative Mode, allocate a git worktree only when a Worker enters execution (Phase 6/7)
    // so read-only Audit/Review phases and Planners/Verifiers don't pay unnecessary worktree overhead.
    const needsWorktreeNow =
      t.isolation === 'worktree' &&
      !m.worktree &&
      (t.mode !== 'collaborative' ||
        ((t.collabPhase === 'mobilize' || t.collabPhase === 'execute') &&
          m.collabRole !== 'planner' &&
          m.collabRole !== 'chair' &&
          m.collabRole !== 'verifier'))

    if (needsWorktreeNow) {
      const branch = `agent/${t.teamId}-${m.agentId}`
      const res = await this.deps.createWorktree?.(t.projectRoot ?? '', branch).catch((err: unknown) => ({ ok: false, message: String(err) }))
      if (controller.signal.aborted || rec.deleted || m.runId !== runId) {
        if (res?.ok && 'path' in res && res.path) m.worktree = { path: res.path, branch: res.branch ?? branch }
        if (m.runId === runId) this.endRun(rec, m, runId, 'cancelled')
        return
      }
      if (!res?.ok || !('path' in res) || !res.path) {
        if (t.mode === 'collaborative') {
          // Graceful fallback on greenfield / non-git / uncommitted folders so Collaborative Mode never stalls!
          t.isolation = 'shared'
          m.worktree = undefined
          this.post(rec, {
            from: 'system',
            kind: 'system',
            channel: 'workroom',
            text: `Git worktree unavailable for ${m.name} (${res?.message ?? 'no initial git commit'}) — falling back to shared project directory with file ownership enforcement.`
          })
        } else {
          this.runs.delete(runId)
          this.controllers.delete(runId)
          m.runId = undefined
          m.status = 'failed'
          m.error = `Could not create its worktree: ${res?.message ?? 'unknown error'}`
          m.endedAt = this.now()
          this.postSystem(rec, `${m.name} could not start: ${m.error}`)
          this.pump(rec)
          return
        }
      } else {
        m.worktree = { path: res.path, branch: res.branch ?? branch }
        if (t.projectRoot) {
          await this.linkIgnoredDependencies(t.projectRoot, res.path)
        }
      }
    }
    m.lastText = ''
    m.tools.clear()
    const memKey = `${t.workspace}#${m.sessionId}`
    const prompt = promptOverride ?? memberBrief(t as unknown as TeamView, m)
    const userTurn: ChatMessage = { role: 'user', content: prompt }
    this.deps.session.bindTask(runId, m.sessionId)
    const ref = this.deps.session.append(m.sessionId, userTurn)
    this.deps.memory.remember(memKey, userTurn, ref || undefined)
    this.deps.bus.emit('agent:event', { type: 'user_message', taskId: runId, workspace: t.workspace, text: prompt, sessionId: m.sessionId })
    if (m.stage === 'starting') m.stage = 'working'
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
        if (m.runId === runId && this.runs.has(runId)) this.endRun(rec, m, runId, controller.signal.aborted ? 'cancelled' : 'crashed')
      })
  }

  private endRun(rec: TeamRec, m: MemberRec, runId: string, reason: string): void {
    if (m.runId !== runId) return
    this.runs.delete(runId)
    this.controllers.delete(runId)
    // Clear m.runId BEFORE any phase transition so self-wakes (e.g. Chair or Lead Worker
    // transitioning to the next phase) never see isMemberBusy(m) === true!
    m.runId = undefined
    m.endedAt = this.now()
    m.activity = undefined
    m.stopping = false
    m.tools.clear()
    const text = m.lastText.trim()
    if (text) m.report = text.length > MAX_REPORT_CHARS ? `${text.slice(0, MAX_REPORT_CHARS)}\n…(truncated)` : text

    // If a worker was paused into Hold because the parent Orchestrator sent an update to Planners
    if (m.holdOnAbort) {
      m.holdOnAbort = false
      m.status = 'holding'
      m.holdState = 'watching_council'
      m.stage = 'holding · planners updating plan'
      m.error = undefined
      this.pump(rec)
      return
    }

    // Collaborative Mode state-machine transitions on clean turn completion
    if (rec.t.mode === 'collaborative' && reason === 'end_turn') {
      // Transition status out of 'running' before onCollabTurnEnd so enqueueMemberWake can wake `m` itself!
      m.status = 'holding'
      this.onCollabTurnEnd(rec, m, text)
      this.pump(rec)
      return
    }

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

    // In Collaborative Mode, never flood the Orchestrator with raw worker reports
    if (rec.t.mode === 'collaborative') {
      this.enqueueLeadNotice(
        rec,
        `[Collab status · Phase: ${rec.t.collabPhase ?? 'audit'}] Agent "${m.name}" (${m.collabRole ?? m.role}) stopped with status: ${m.status}${m.error ? ` (${m.error})` : ''}.`
      )
      this.advanceCollabIfReady(rec)
      this.pump(rec)
      return
    }

    // Default Mode: notify lead orchestrator of the report or failure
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

  // ── Collaborative Mode Lifecycle State Machine (Phases 1–10) ─────────────

  private isCollabWorker(m: MemberRec): boolean {
    return (
      m.collabRole === 'worker' ||
      m.collabRole === 'lead' ||
      m.collabRole === 'deputy' ||
      m.collabRole === 'sublead'
    )
  }

  private isCollabPlanner(m: MemberRec): boolean {
    return m.collabRole === 'chair' || m.collabRole === 'planner'
  }

  /** Handle a subagent finishing a phase turn in Collaborative Mode. */
  private onCollabTurnEnd(rec: TeamRec, m: MemberRec, finalOutput: string): void {
    const t = rec.t
    const phase = t.collabPhase ?? 'audit'

    // Worker woken solely to answer a Planner drill-down query: post answer and return to hold without disrupting phase.
    if (m.answeringPlannerQuery) {
      const q = m.answeringPlannerQuery
      m.answeringPlannerQuery = undefined
      if (finalOutput) {
        this.post(rec, {
          from: m.agentId,
          to: q.plannerId,
          kind: 'answer',
          channel: 'council',
          text: `[Drill-Down Answer from ${m.name}] ${finalOutput.slice(0, 3000)}`
        })
      }
      m.status = 'holding'
      m.holdState = 'watching_council'
      m.stage = 'holding · answered planner query'
      this.touch(rec)
      return
    }

    // Chair Planner finishing an escalation turn during Phase 7 execution: deliver guidance to Lead Worker and return to silent hold.
    if (phase === 'execute' && this.isCollabPlanner(m) && rec.activeEscalation) {
      const esc = rec.activeEscalation
      rec.activeEscalation = null
      const chairBoardGuidance = [...t.board]
        .reverse()
        .find((b) => b.from === m.agentId && b.at >= esc.at && b.text.trim().length > 0)
        ?.text.trim()
      const guidance = finalOutput.trim() || chairBoardGuidance || 'Escalation reviewed; proceed with updated guidance.'
      this.post(rec, {
        from: m.agentId,
        to: esc.fromAgentId,
        kind: 'answer',
        channel: 'workroom',
        text: `[Chair Escalation Guidance] ${guidance.slice(0, 3000)}`
      })
      m.status = 'holding'
      m.holdState = 'holding_silent'
      m.stage = 'holding · escalation resolved'
      const lead = t.members.find((x) => x.agentId === esc.fromAgentId)
      if (lead && !this.isMemberBusy(lead)) {
        lead.workOrderReady = false
        const resumePrompt = collabPhaseWakePrompt(
          this.view(rec),
          lead,
          'execute',
          [
            `Chair Planner (**${m.name}**) responded to your escalation ("${esc.reason.slice(0, 200)}"):`,
            '',
            guidance.slice(0, 3000),
            '',
            'Continue executing your work order (and coordinate any affected workers on `#workroom`), then call `collab_work_order_ready` when done.'
          ].join('\n')
        )
        this.enqueueMemberWake(rec, lead, 'resuming after chair guidance', resumePrompt)
      }
      this.touch(rec)
      return
    }

    if ((phase === 'audit' || phase === 'report') && this.isCollabWorker(m)) {
      if (!m.dossierReady) {
        const dossierBody = finalOutput || m.report || `Area audit completed for ${m.owns.join(', ')}.`
        this.recordWorkerDossier(rec, m, dossierBody)
      }
      m.status = 'holding'
      m.holdState = 'holding_dossier'
      m.stage = 'holding · dossier ready'
      this.advanceCollabIfReady(rec)
      return
    }

    if (phase === 'council' && this.isCollabPlanner(m)) {
      if (finalOutput) {
        this.post(rec, {
          from: m.agentId,
          to: 'planners',
          kind: 'council',
          channel: 'council',
          text: finalOutput.slice(0, 3500)
        })
      }
      m.status = 'holding'
      m.holdState = 'holding_silent'
      m.stage = 'holding · council round complete'
      this.advanceCollabIfReady(rec)
      return
    }

    if (phase === 'review' && this.isCollabWorker(m)) {
      if (!m.reviewVote) {
        const inferredVote: CollabReviewVote =
          /\bOBJECT\b/i.test(finalOutput)
            ? 'OBJECT'
            : /\bGAP\b/i.test(finalOutput)
              ? 'GAP'
              : /\bRISK\b/i.test(finalOutput)
                ? 'RISK'
                : 'ACK'
        this.recordWorkerReview(rec, m, inferredVote, finalOutput || `Reviewed Plan v${t.reviewRound ?? 1} — ACK.`)
      }
      m.status = 'holding'
      m.holdState = 'waiting_for_lead'
      m.stage = `holding · voted ${m.reviewVote}`
      this.advanceCollabIfReady(rec)
      return
    }

    if ((phase === 'refine' || phase === 'freeze') && this.isCollabPlanner(m)) {
      if (finalOutput) {
        this.post(rec, {
          from: m.agentId,
          to: 'planners',
          kind: 'council',
          channel: 'council',
          text: `[Plan Refinement · Round ${t.reviewRound ?? 1}] ${finalOutput.slice(0, 3500)}`
        })
      }
      m.status = 'holding'
      m.holdState = 'holding_silent'
      m.stage = phase === 'refine' ? 'holding · refined plan ready for worker review' : 'holding · silent (workers lead)'
      this.advanceCollabIfReady(rec)
      return
    }

    if (phase === 'mobilize' && m.agentId === t.leadAgentId) {
      // If Lead issued a join request and waited for workers to join before publishing contracts, hold until workers respond.
      if (rec.mobilizeStage === 'workers_join' && !t.interfacePack) {
        m.status = 'holding'
        m.holdState = 'mobilized'
        m.stage = 'holding · waiting for workers to join'
        this.advanceCollabIfReady(rec)
        return
      }
      // Otherwise (Lead published contracts or finished without calling collab_publish_contracts), advance to execute cleanly.
      if (!t.interfacePack && finalOutput) {
        t.interfacePack = finalOutput.slice(0, 6000)
      }
      this.transitionToExecute(rec)
      return
    }

    if (phase === 'mobilize' && this.isCollabWorker(m) && m.agentId !== t.leadAgentId) {
      m.joinedExecution = true
      m.invitedToMobilize = false
      m.status = 'holding'
      m.holdState = 'mobilized'
      m.stage = 'holding · joined execution team'
      if (finalOutput) {
        this.post(rec, {
          from: m.agentId,
          to: t.leadAgentId ?? 'workers',
          kind: 'join_accept',
          channel: 'mobilize',
          text: `[Mobilize Notes · ${m.name}] ${finalOutput.slice(0, 1500)}`
        })
      }
      this.advanceCollabIfReady(rec)
      return
    }

    if (phase === 'execute' && this.isCollabWorker(m)) {
      if (rec.activeEscalation && rec.activeEscalation.fromAgentId === m.agentId) {
        m.status = 'holding'
        m.holdState = 'waiting_for_lead'
        m.stage = 'holding · awaiting chair escalation guidance'
        this.touch(rec)
        return
      }
      m.workOrderReady = true
      m.status = 'holding'
      m.holdState = 'mobilized'
      m.stage = 'worktree ready · waiting for merge train'
      this.post(rec, {
        from: m.agentId,
        to: t.leadAgentId ?? 'workers',
        kind: 'status',
        channel: 'workroom',
        text: `Worktree ready (${m.files.length} file(s) changed: ${m.files.map((f) => f.path).join(', ') || 'none'}). ${finalOutput.slice(0, 1200)}`
      })
      this.advanceCollabIfReady(rec)
      return
    }

    if (phase === 'verify' && m.collabRole === 'verifier') {
      if (!t.verifierVerdict) {
        const failed = /\b(GAPS_FOUND|FAILED|MISSING)\b/i.test(finalOutput) && !/\bVERIFIED\b/i.test(finalOutput)
        t.verifierVerdict = {
          passed: !failed,
          summary: finalOutput.slice(0, 3000) || 'All planned items and acceptance checks verified.',
          checkedAt: this.now()
        }
      }
      this.finishCollabVerification(rec)
      return
    }

    // Fallback: place in holding
    m.status = 'holding'
    m.stage = 'holding'
    this.advanceCollabIfReady(rec)
  }

  private recordWorkerDossier(rec: TeamRec, m: MemberRec, dossierText: string): void {
    const clean = dossierText.trim().slice(0, MAX_REPORT_CHARS)
    m.report = clean
    m.dossierReady = true
    try {
      mkdirSync(m.privateDir, { recursive: true })
      atomicWrite(path.join(m.privateDir, 'DOSSIER.md'), `# Area Dossier — ${m.name} (${m.agentId})\n\nOwns: ${m.owns.join(', ')}\n\n${clean}\n`)
    } catch {
      // ignore disk write error
    }
    this.post(rec, {
      from: m.agentId,
      to: m.plannerId ?? rec.t.chairAgentId,
      kind: 'dossier',
      channel: 'council',
      text: `[Area Dossier · ${m.name} · owns ${m.owns.join(', ')}]\n${clean.slice(0, 2500)}`
    })
  }

  private recordWorkerReview(rec: TeamRec, m: MemberRec, vote: CollabReviewVote, note: string): void {
    const cleanNote = note.trim().slice(0, 2000)
    m.reviewVote = vote
    m.reviewNote = cleanNote.slice(0, 400)
    const kindMap: Record<CollabReviewVote, TeamBoardKind> = {
      ACK: 'review_ack',
      GAP: 'review_gap',
      RISK: 'review_risk',
      OBJECT: 'review_object'
    }
    this.post(rec, {
      from: m.agentId,
      to: 'planners',
      kind: kindMap[vote],
      channel: 'review',
      text: `[Worker Review Round ${rec.t.reviewRound ?? 1} · ${vote}] ${cleanNote}`
    })
  }

  /** Fail a Collaborative Mode team cleanly when no viable workers remain. */
  private failCollabTeam(rec: TeamRec, reason: string): void {
    const t = rec.t
    t.collabPhase = 'complete'
    t.boardOwner = 'runtime'
    t.verifierVerdict = {
      passed: false,
      summary: reason,
      checkedAt: this.now()
    }
    for (const m of t.members) {
      if (m.status === 'holding' || m.status === 'pending') {
        m.status = 'cancelled'
        m.holdState = 'active'
        m.stage = 'stopped'
        m.error = reason
        m.endedAt = m.endedAt ?? this.now()
      }
    }
    t.status = 'failed'
    t.endedAt = this.now()
    this.post(rec, {
      from: 'system',
      kind: 'issue',
      channel: 'system',
      text: `Collaborative run failed: ${reason}`
    })
    this.enqueueLeadNotice(rec, `[Collaborative Run Failed · "${t.title}" (${t.teamId})]\n• Reason: ${reason}`, true)
    this.flush(rec)
    this.emitNow(rec)
    for (const w of rec.waiters.splice(0)) w()
    log.warn(`collaborative team ${t.teamId} failed: ${reason}`)
  }

  /** Symlink gitignored top-level dependency directories (node_modules, .venv, venv) into a worktree. */
  private async linkIgnoredDependencies(repoRoot: string, worktreePath: string): Promise<void> {
    if (!repoRoot || !worktreePath || repoRoot === worktreePath) return
    for (const dirName of WORKTREE_DEP_DIRS) {
      const src = path.join(repoRoot, dirName)
      const dst = path.join(worktreePath, dirName)
      if (!existsSync(src)) continue
      try {
        lstatSync(dst)
        continue // already exists (file, dir, or symlink)
      } catch {
        // absent — safe to check gitignore and link
      }
      const ignored = await runGit(repoRoot, ['check-ignore', '-q', dirName])
      if (!ignored.ok) continue // only link gitignored dependency dirs so git status/add stays clean
      try {
        symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir')
      } catch (err) {
        log.warn(`could not link ${dirName} into worktree ${worktreePath}`, (err as Error).message)
      }
    }
  }

  /** Build a Planner's council wake prompt with its squad's dossiers (and advance inboxCursor past duplicate dossiers). */
  private wakePlannerForCouncil(rec: TeamRec, p: MemberRec, workers: MemberRec[], extraSection?: string): void {
    const squadWorkers = workers.filter((w) => w.plannerId === p.agentId)
    const dossiersBlock = squadWorkers
      .map((w) => `### Worker ${w.name} (\`${w.agentId}\` · owns ${w.owns.join(', ')})\n${(w.report ?? 'No dossier reported.').slice(0, 2200)}`)
      .join('\n\n')
    // Advance inboxCursor past already-embedded dossier board entries so step-1 takeInbox() does not duplicate them.
    p.inboxCursor = rec.t.board.length
    const isChair = p.collabRole === 'chair'
    const wakePrompt = collabPhaseWakePrompt(
      this.view(rec),
      p,
      'council',
      [
        `Your squad workers (${squadWorkers.length}) have completed their Area Dossiers and entered HOLD:`,
        '',
        dossiersBlock,
        ...(extraSection ? ['', extraSection] : []),
        '',
        isChair
          ? 'As Council Chair, synthesize all squad dossiers and briefs, discuss cross-area dependencies on `#council` (`team_post`) if needed, then call `collab_submit_plan` with the structured plan items (each grounded in real repo files and worker dossiers: areaOwnerId, files, interfaceContract, acceptanceCheck) to publish Draft Plan v1 and open Worker Review.'
          : 'Post your squad’s plan items, interface requirements, and risks to `#council` (`team_post`) so the Chair can synthesize Draft Plan v1.'
      ].join('\n')
    )
    this.enqueueMemberWake(rec, p, isChair ? 'chair · synthesizing plan' : 'squad planner · posting brief', wakePrompt)
  }

  /** Check exit criteria of the active Collaborative Phase and advance deterministically. */
  private advanceCollabIfReady(rec: TeamRec): void {
    const t = rec.t
    if (t.mode !== 'collaborative' || t.status !== 'running') return
    const phase = t.collabPhase ?? 'audit'
    const workers = t.members.filter((m) => this.isCollabWorker(m))
    const activeWorkers = workers.filter((w) => w.status !== 'failed' && w.status !== 'cancelled')
    const planners = t.members.filter((m) => this.isCollabPlanner(m))

    // 1. Audit/Report → Council: all workers have finished their dossiers (or stopped)
    if (phase === 'audit' || phase === 'report') {
      const anyWorkerActive = workers.some((w) => w.status === 'pending' || this.isMemberBusy(w))
      if (anyWorkerActive) return
      if (activeWorkers.length === 0) {
        this.failCollabTeam(rec, 'All Area Workers failed or were cancelled during Phase 1–2 Audit.')
        return
      }
      t.collabPhase = 'council'
      t.boardOwner = 'planners'
      for (const w of workers) {
        if (w.status === 'holding') {
          w.holdState = 'watching_council'
          w.stage = 'watching council (read-only)'
        }
      }
      this.post(rec, {
        from: 'system',
        kind: 'system',
        channel: 'council',
        text: `Phase 1–2 Audit complete (${workers.filter((w) => w.dossierReady).length}/${workers.length} dossiers ready). Workers are now in HOLD watching the board. Phase 3 Planner Council is open (only Planners may post).`
      })
      // Passive status record only — keep parent orchestrator thin without waking an extra LLM turn mid-pipeline.
      this.enqueueLeadNotice(
        rec,
        `[Collab status · "${t.title}"] Phase 1–2 Audit complete (${workers.length} area dossiers saved). Workers are holding; Planners are now debating the plan on #council.`,
        false
      )
      const chair = planners.find((p) => p.collabRole === 'chair') ?? planners[0]
      const squadPlanners = planners.filter((p) => p.agentId !== chair?.agentId)
      if (squadPlanners.length > 0) {
        // Multi-squad synchronization barrier: Squad Planners post briefs first, then Chair synthesizes Draft Plan v1.
        rec.councilStage = 'squads'
        for (const p of squadPlanners) {
          this.wakePlannerForCouncil(rec, p, workers)
        }
      } else if (chair) {
        rec.councilStage = 'chair'
        this.wakePlannerForCouncil(rec, chair, workers)
      }
      this.touch(rec)
      return
    }

    // 2. Council → Chair Synthesis (if multi-squad) → Worker Review Round 1
    if (phase === 'council') {
      const anyPlannerActive = planners.some((p) => p.status === 'pending' || this.isMemberBusy(p))
      if (anyPlannerActive) return
      const chair = planners.find((p) => p.collabRole === 'chair') ?? planners[0]
      if (rec.councilStage === 'squads' && chair) {
        rec.councilStage = 'chair'
        const squadIds = new Set(planners.filter((p) => p.agentId !== chair.agentId).map((p) => p.agentId))
        const squadBriefs = t.board
          .filter((e) => e.channel === 'council' && squadIds.has(e.from))
          .slice(-12)
          .map((e) => {
            const name = t.members.find((x) => x.agentId === e.from)?.name ?? e.from
            return `### Brief from ${name}\n${e.text.slice(0, 2200)}`
          })
          .join('\n\n')
        this.wakePlannerForCouncil(
          rec,
          chair,
          workers,
          squadBriefs ? `## Squad Planner Briefs (from #council)\n${squadBriefs}` : undefined
        )
        this.touch(rec)
        return
      }
      if (!t.planItems || t.planItems.length === 0) {
        t.planItems = this.deriveGroundedPlanItems(rec)
      }
      t.reviewRound = 1
      this.openWorkerReviewRound(rec, 1)
      return
    }

    // 3. Worker Review → Check 100% Worker Agreement (`ACK`):
    //    - If ANY active worker voted GAP / RISK / OBJECT (and reviewRound < MAX_REVIEW_ROUNDS),
    //      transition to `refine` so Planners refine the plan, then re-open `review`!
    //    - Work ONLY starts when ALL active workers agree (`ACK`) (or with explicit risk record at MAX_REVIEW_ROUNDS).
    if (phase === 'review') {
      const anyWorkerActive = workers.some((w) => w.status === 'pending' || this.isMemberBusy(w))
      if (anyWorkerActive) return
      if (activeWorkers.length === 0) {
        this.failCollabTeam(rec, 'All Area Workers failed or were cancelled during Phase 4 Worker Review.')
        return
      }
      const round = t.reviewRound ?? 1
      const disagreeing = activeWorkers.filter(
        (w) => !w.reviewVote || w.reviewVote === 'GAP' || w.reviewVote === 'RISK' || w.reviewVote === 'OBJECT'
      )
      const allWorkersAgreed = disagreeing.length === 0

      // Lock workers while Planners either refine or freeze
      t.boardOwner = 'planners'
      for (const w of workers) {
        if (w.status === 'holding') {
          w.holdState = 'waiting_for_lead'
          w.stage = `holding · review round ${round} (${w.reviewVote ?? 'ACK'})`
        }
      }

      const feedbackSummary = activeWorkers
        .map((w) => `- **${w.name}** (\`${w.agentId}\`, owns ${w.owns.join(', ')}): **${w.reviewVote ?? 'ACK'}** — ${w.reviewNote ?? 'No issues raised.'}`)
        .join('\n')

      this.post(rec, {
        from: 'system',
        kind: 'system',
        channel: 'council',
        text: `Phase 4 Worker Review (Round ${round}) complete: ${activeWorkers.filter((w) => w.reviewVote === 'ACK').length}/${activeWorkers.length} Workers voted ACK${disagreeing.length > 0 ? ` (${disagreeing.length} raised GAP/RISK/OBJECT: ${disagreeing.map((w) => `${w.name}:${w.reviewVote}`).join(', ')})` : ' — 100% Worker Agreement reached!'}.`
      })

      if (!allWorkersAgreed && round < MAX_REVIEW_ROUNDS) {
        t.collabPhase = 'refine'
        const chair = planners.find((p) => p.collabRole === 'chair') ?? planners[0]
        const affectedPlannerIds = new Set(disagreeing.map((w) => w.plannerId).filter(Boolean))
        const plannersToWake = planners.filter(
          (p) => p.agentId === chair?.agentId || affectedPlannerIds.has(p.agentId)
        )
        for (const p of plannersToWake.length > 0 ? plannersToWake : planners) {
          const isChair = p.agentId === chair?.agentId
          const wakePrompt = collabPhaseWakePrompt(
            this.view(rec),
            p,
            'refine',
            [
              `Workers completed Review Round ${round}, and ${disagreeing.length} Worker(s) raised issues (execution CANNOT start until 100% of Workers vote ACK):`,
              '',
              feedbackSummary,
              '',
              isChair
                ? `Refine \`PLAN.md\` to resolve every GAP, RISK, and OBJECT raised above, then call \`collab_submit_plan\` with the updated plan items. Once you finish this refinement turn, the runtime will automatically re-open Phase 4 Worker Review (Round ${round + 1}) so all Workers can verify your fixes and vote ACK.`
                : `Post your squad's refined adjustments on \`#council\` (\`team_post\`) so the Chair can update \`PLAN.md\` for Worker Review Round ${round + 1}.`
            ].join('\n')
          )
          this.enqueueMemberWake(rec, p, `refining plan (round ${round})`, wakePrompt)
        }
        this.touch(rec)
        return
      }

      const unresolvedNotes = disagreeing.map(
        (w) => `${w.name} (${w.reviewVote ?? 'UNVOTED'}): ${w.reviewNote ?? 'No note recorded.'}`
      )
      this.freezePlanAndMobilizeLead(rec, unresolvedNotes)
      this.touch(rec)
      return
    }

    // 4a. Refine → Re-open Worker Review (Round N+1) so Workers confirm agreement on the refined plan!
    if (phase === 'refine') {
      const anyPlannerActive = planners.some((p) => p.status === 'pending' || this.isMemberBusy(p))
      if (anyPlannerActive) return
      const nextRound = (t.reviewRound ?? 1) + 1
      t.reviewRound = nextRound
      this.openWorkerReviewRound(rec, nextRound)
      return
    }

    // 4b. Freeze → Mobilize Lead Worker
    if (phase === 'freeze') {
      const anyPlannerActive = planners.some((p) => p.status === 'pending' || this.isMemberBusy(p))
      if (anyPlannerActive) return
      this.freezePlanAndMobilizeLead(rec)
      return
    }

    // 4c. Mobilize → Worker Join Handshake → Lead Contracts → Execute
    if (phase === 'mobilize') {
      const lead = t.members.find((m) => m.agentId === t.leadAgentId)
      if (rec.mobilizeStage === 'workers_join') {
        const invited = workers.filter((w) => w.invitedToMobilize && w.agentId !== t.leadAgentId)
        const anyInvitedBusy = invited.some((w) => w.status === 'pending' || this.isMemberBusy(w))
        if (anyInvitedBusy) return
        // All invited workers completed their join handshake — wake Lead to publish CONTRACTS.md!
        rec.mobilizeStage = 'lead_contracts'
        const joinSummary = workers
          .filter((w) => w.joinedExecution && w.agentId !== t.leadAgentId)
          .map((w) => `- **${w.name}** (\`${w.agentId}\`, owns ${w.owns.join(', ')}) — joined`)
          .join('\n')
        if (lead && !this.isMemberBusy(lead)) {
          const contractsPrompt = collabPhaseWakePrompt(
            this.view(rec),
            lead,
            'mobilize',
            [
              'Invited Workers have joined the execution team on `#mobilize` / `#workroom`:',
              '',
              joinSummary || '- All mobilized workers ready.',
              '',
              'Now call `collab_publish_contracts` with the shared Interface Pack (`CONTRACTS.md`) and per-worker work orders to launch Phase 7 execution.'
            ].join('\n')
          )
          this.enqueueMemberWake(rec, lead, 'lead · publishing contracts', contractsPrompt)
          this.touch(rec)
          return
        }
      }
      if (lead && (lead.status === 'pending' || this.isMemberBusy(lead))) return
      if (lead && (lead.status === 'failed' || lead.status === 'cancelled')) {
        const fallbackLead = activeWorkers.find((w) => w.agentId === t.deputyAgentId) ?? activeWorkers[0]
        if (fallbackLead) {
          t.leadAgentId = fallbackLead.agentId
          fallbackLead.collabRole = 'lead'
          fallbackLead.joinedExecution = true
        } else {
          this.failCollabTeam(rec, 'Lead Worker failed and no fallback Worker was available during Mobilize.')
          return
        }
      }
      this.transitionToExecute(rec)
      return
    }

    // 5. Execute → Integrate (Merge Train) → Verify
    if (phase === 'execute') {
      if (rec.activeEscalation) return // Wait for Chair to resolve escalation and wake Lead
      const mobilized = workers.filter((w) => w.joinedExecution || w.agentId === t.leadAgentId)
      const anyMobilizedActive = mobilized.some((w) => w.status === 'pending' || this.isMemberBusy(w))
      if (anyMobilizedActive) return
      if (mobilized.every((w) => w.status === 'failed' || w.status === 'cancelled')) {
        this.failCollabTeam(rec, 'All mobilized Workers failed or were cancelled during Phase 7 Execution.')
        return
      }
      void this.runMergeTrainAndStartVerifier(rec)
      return
    }

    // 6. Verify → Complete/Retry: if Verifier finished or failed without triggering completion, advance cleanly
    if (phase === 'verify') {
      const verifier = t.members.find((m) => m.collabRole === 'verifier')
      if (verifier && (verifier.status === 'pending' || this.isMemberBusy(verifier))) return
      if (!t.verifierVerdict) {
        t.verifierVerdict = {
          passed: verifier?.status !== 'failed' && verifier?.status !== 'cancelled',
          summary:
            verifier?.status === 'failed'
              ? `Verifier failed: ${verifier.error ?? 'unknown error'}`
              : verifier?.report?.trim() || 'Verifier completed without an explicit verdict.',
          checkedAt: this.now()
        }
      }
      this.finishCollabVerification(rec)
    }
  }

  /** Open (or re-open after Planner Refinement) Phase 4 Worker Review for all active Workers. */
  private openWorkerReviewRound(rec: TeamRec, round: number): void {
    const t = rec.t
    const workers = t.members.filter((m) => this.isCollabWorker(m))
    const planners = t.members.filter((m) => this.isCollabPlanner(m))
    t.collabPhase = 'review'
    t.boardOwner = 'workers'
    for (const p of planners) {
      p.status = 'holding'
      p.holdState = 'holding_silent'
      p.stage = `holding · waiting for worker review (round ${round})`
    }
    const digest = this.buildCouncilDigest(rec)
    this.post(rec, {
      from: 'system',
      kind: 'system',
      channel: 'review',
      text:
        round === 1
          ? `Draft Plan v1 published (${(t.planItems ?? []).length} work items). Phase 4 Worker Review (Round 1) is now open: every Worker must review the plan and vote ACK / GAP / RISK / OBJECT. Execution starts only after all Workers vote ACK.`
          : `Refined Plan v${round} published (${(t.planItems ?? []).length} work items). Phase 4 Worker Review (Round ${round}) is now open: every Worker must re-verify the refined plan and vote ACK (or flag remaining GAP / RISK / OBJECT).`
    })
    this.enqueueLeadNotice(
      rec,
      `[Collab status · "${t.title}"] Plan v${round} published (${(t.planItems ?? []).length} items). Phase 4 Worker Review (Round ${round}) is running to confirm 100% worker agreement.`,
      false
    )
    for (const w of workers) {
      if (w.status === 'failed' || w.status === 'cancelled') continue
      w.reviewVote = undefined
      w.reviewNote = undefined
      const wakePrompt = collabPhaseWakePrompt(
        this.view(rec),
        w,
        'review',
        [
          round === 1
            ? 'Planners have finished debating on `#council` and published Draft Plan v1 (`PLAN.md`).'
            : `Planners have refined the plan into **Plan v${round}** (\`PLAN.md\`) to address the issues raised in Review Round ${round - 1}.`,
          '',
          `## Council Digest & Plan v${round}`,
          digest,
          '',
          `Review Plan v${round} against your owned area (${w.owns.join(', ')}). Work only starts after ALL Workers agree (\`ACK\`). Call \`collab_review_plan\` with \`vote: "ACK" | "GAP" | "RISK" | "OBJECT"\` and your concrete file/symbol evidence, then end your turn to return to HOLD.`
        ].join('\n')
      )
      this.enqueueMemberWake(rec, w, `reviewing plan v${round}`, wakePrompt)
    }
    this.touch(rec)
  }

  /** Score affected files per worker, elect the Lead Worker (+ Deputy), put Planners into silent Hold, and wake the Lead. */
  private freezePlanAndMobilizeLead(rec: TeamRec, unresolvedNotes: string[] = []): void {
    const t = rec.t
    const allWorkers = t.members.filter((m) => this.isCollabWorker(m))
    const workers = allWorkers.filter((m) => m.status !== 'failed' && m.status !== 'cancelled')
    const planners = t.members.filter((m) => this.isCollabPlanner(m))
    if (!t.planItems || t.planItems.length === 0) {
      t.planItems = this.deriveGroundedPlanItems(rec)
    }

    // Planners enter silent Cold Hold — board now belongs 100% to Workers!
    for (const p of planners) {
      p.status = 'holding'
      p.holdState = 'holding_silent'
      p.stage = 'holding · silent (workers own board)'
    }

    // Reset previous Lead/Deputy election and mobilization flags before re-electing (prevents duplicate leads after refine)
    for (const w of allWorkers) {
      w.collabRole = 'worker'
      w.joinedExecution = false
      w.invitedToMobilize = false
      w.workOrderReady = false
    }
    t.leadAgentId = undefined
    t.deputyAgentId = undefined
    t.interfacePack = undefined
    rec.mobilizeStage = 'lead_invite'
    rec.activeEscalation = null

    // Score workers by how many planned items / files fall under their ownership
    const scores = new Map<string, number>()
    for (const w of workers) scores.set(w.agentId, 0)
    for (const item of t.planItems) {
      const owner = workers.find((w) => w.agentId === item.areaOwnerId || w.name.toLowerCase() === item.areaOwnerId.toLowerCase())
      if (owner) {
        scores.set(owner.agentId, (scores.get(owner.agentId) ?? 0) + Math.max(1, item.files.length) * 2)
      }
      for (const f of item.files) {
        const hit = workers.find((w) => w.owns.some((pat) => matchesPattern(pat, normalizeOwnershipPath(f))))
        if (hit) scores.set(hit.agentId, (scores.get(hit.agentId) ?? 0) + 1)
      }
    }
    const ranked = [...workers].sort((a, b) => (scores.get(b.agentId) ?? 0) - (scores.get(a.agentId) ?? 0))
    const lead = ranked[0] ?? workers[0]
    const deputy = ranked[1]

    if (!lead) {
      this.failCollabTeam(rec, 'No active workers remained to elect as Lead Worker after Plan Freeze.')
      return
    }

    t.leadAgentId = lead.agentId
    lead.collabRole = 'lead'
    lead.joinedExecution = true
    if (deputy && deputy.agentId !== lead.agentId) {
      t.deputyAgentId = deputy.agentId
      deputy.collabRole = 'deputy'
    }

    t.collabPhase = 'mobilize'
    t.boardOwner = 'workers'

    const hasUnresolved = unresolvedNotes.length > 0
    this.post(rec, {
      from: 'system',
      kind: hasUnresolved ? 'issue' : 'system',
      channel: 'mobilize',
      text: hasUnresolved
        ? `Max review rounds (${MAX_REVIEW_ROUNDS}) reached with ${unresolvedNotes.length} unresolved worker objection(s) — Plan FROZEN WITH RECORDED RISKS (${unresolvedNotes.join(' | ')}). Planners are in silent HOLD. Lead Worker elected: ${lead.name} (\`${lead.agentId}\`)${deputy ? `, Deputy: ${deputy.name} (\`${deputy.agentId}\`)` : ''}. Lead must address these recorded risks in CONTRACTS.md.`
        : `All Workers agreed (ACK) — Plan FROZEN. Planners are now in silent HOLD. Lead Worker elected: ${lead.name} (\`${lead.agentId}\`)${deputy ? `, Deputy: ${deputy.name} (\`${deputy.agentId}\`)` : ''}. The shared board is now controlled by Workers.`
    })
    this.enqueueLeadNotice(
      rec,
      hasUnresolved
        ? `[Collab status · "${t.title}"] Max review rounds reached; Plan frozen with ${unresolvedNotes.length} recorded risk(s). Lead Worker "${lead.name}" is mobilizing execution.`
        : `[Collab status · "${t.title}"] 100% Worker agreement reached and Plan frozen. Planners entered hold; Lead Worker "${lead.name}" is now mobilizing dependent workers and publishing interface contracts.`,
      false
    )

    const wakePrompt = collabPhaseWakePrompt(
      this.view(rec),
      lead,
      'mobilize',
      [
        `You have been elected **Lead Worker** (\`${lead.agentId}\`) because your area covers the primary files in the Frozen Plan.`,
        hasUnresolved
          ? `Note: Max review rounds (${MAX_REVIEW_ROUNDS}) were reached with unresolved worker objections that you MUST address in \`CONTRACTS.md\`:\n${unresolvedNotes.map((n) => `- ${n}`).join('\n')}`
          : 'All Workers have agreed (`ACK`) to the plan, Planners are now in silent HOLD, and the shared board is under your control.',
        '',
        '## Frozen Plan',
        renderPlan(this.view(rec)),
        '',
        '## Your Immediate Lead Actions:',
        '1. Call `collab_join_request` to invite all Workers whose areas have planned items or shared file dependencies to join the execution team (if you end your turn after `collab_join_request`, invited Workers will confirm via `collab_join_team` before you publish contracts; or you may publish contracts directly if interfaces are already clear).',
        '2. Call `collab_publish_contracts` with the exact shared TypeScript/interface signatures (`interfacePack`) and per-worker work orders so every mobilized Worker codes against identical contracts.'
      ].join('\n')
    )
    this.enqueueMemberWake(rec, lead, 'lead · mobilizing & publishing contracts', wakePrompt)
    this.touch(rec)
  }

  /** Transition from Phase 6 (Mobilize) to Phase 7 (Execute in isolated Git worktrees or shared tree). */
  private transitionToExecute(rec: TeamRec): void {
    const t = rec.t
    if (t.collabPhase === 'execute') return
    t.collabPhase = 'execute'
    t.boardOwner = 'workers'
    rec.mobilizeStage = 'lead_contracts'
    const workers = t.members.filter((m) => this.isCollabWorker(m) && m.status !== 'failed' && m.status !== 'cancelled')

    // Ensure every worker that owns a planned item (or was invited) joins execution
    for (const w of workers) {
      w.invitedToMobilize = false
      const hasPlannedWork = (t.planItems ?? []).some(
        (it) =>
          it.areaOwnerId === w.agentId ||
          it.areaOwnerId.toLowerCase() === w.name.toLowerCase() ||
          it.files.some((f) => w.owns.some((pat) => matchesPattern(pat, normalizeOwnershipPath(f))))
      )
      if (hasPlannedWork || w.agentId === t.leadAgentId || w.joinedExecution) {
        w.joinedExecution = true
      }
    }
    if (!workers.some((w) => w.joinedExecution) && workers[0]) {
      workers[0].joinedExecution = true
    }

    const mobilized = workers.filter((w) => w.joinedExecution)
    this.post(rec, {
      from: t.leadAgentId ?? 'system',
      to: 'workers',
      kind: 'work_order',
      channel: 'contracts',
      text: `Phase 7 Execution started across ${mobilized.length} mobilized worker(s): ${mobilized.map((w) => w.name).join(', ')}. Each worker is executing against CONTRACTS.md.`
    })
    this.enqueueLeadNotice(
      rec,
      `[Collab status · "${t.title}"] Phase 7 Execution active: ${mobilized.length} worker(s) (${mobilized.map((w) => w.name).join(', ')}) are implementing their work orders.`,
      false
    )

    for (const w of mobilized) {
      w.workOrderReady = false
      const myItems = (t.planItems ?? []).filter(
        (it) =>
          it.areaOwnerId === w.agentId ||
          it.areaOwnerId.toLowerCase() === w.name.toLowerCase() ||
          it.files.some((f) => w.owns.some((pat) => matchesPattern(pat, normalizeOwnershipPath(f))))
      )
      for (const it of myItems) it.status = 'in_progress'
      const orderText =
        w.workOrder ??
        (myItems.length > 0
          ? myItems.map((it) => `- **${it.title}**: files \`${it.files.join(', ')}\` · contract: ${it.interfaceContract} · check: ${it.acceptanceCheck}`).join('\n')
          : `Implement the required changes for "${t.goal}" within your owned files (${w.owns.join(', ')}).`)
      w.workOrder = orderText

      const execPrompt = collabPhaseWakePrompt(
        this.view(rec),
        w,
        'execute',
        [
          `Phase 7 Execution. Follow the Lead Worker's published Interface Pack and your Work Order below.`,
          '',
          '## Published Interface Pack (`CONTRACTS.md`)',
          t.interfacePack || renderPlan(this.view(rec)),
          '',
          '## Your Assigned Work Order',
          orderText,
          '',
          `Modify ONLY your owned paths (${w.owns.join(', ')}) or declared cross-file paths (\`team_declare\`). Verify your changes, then call \`collab_work_order_ready\` (or finish your turn with a summary of changed files and verification results).`
        ].join('\n')
      )
      this.enqueueMemberWake(rec, w, 'executing work order', execPrompt)
    }

    // Unaffected workers stay cleanly in holding
    for (const w of workers.filter((x) => !x.joinedExecution)) {
      w.status = 'holding'
      w.holdState = 'holding_silent'
      w.stage = 'holding · not needed for this change'
    }
    this.touch(rec)
  }

  /** Phase 8 Merge Train + Phase 9 Independent Verifier wakeup. */
  private async runMergeTrainAndStartVerifier(rec: TeamRec): Promise<void> {
    const t = rec.t
    if (t.collabPhase === 'integrate') return
    const epoch = rec.collabEpoch ?? 0
    const isStale = (): boolean =>
      Boolean(rec.deleted) || t.status !== 'running' || t.collabPhase !== 'integrate' || (rec.collabEpoch ?? 0) !== epoch

    t.collabPhase = 'integrate'
    t.boardOwner = 'runtime'
    const mobilized = t.members.filter((m) => this.isCollabWorker(m) && m.joinedExecution)

    // Real git Merge Train when running in worktree isolation on a git repository
    const worktreeWorkers = mobilized.filter((m) => Boolean(m.worktree?.path && m.worktree?.branch))
    let integrationDir: string | undefined
    if (t.isolation === 'worktree' && t.projectRoot && t.integrationBranch && worktreeWorkers.length > 0 && existsSync(path.join(t.projectRoot, '.git'))) {
      // 1. Commit any uncommitted edits inside each mobilized worker's worktree branch
      for (const w of worktreeWorkers) {
        if (isStale()) return
        const wtPath = w.worktree!.path
        if (!existsSync(wtPath)) continue
        const st = await runGit(wtPath, ['status', '--porcelain'])
        if (isStale()) return
        if (st.ok && st.stdout.trim()) {
          await runGit(wtPath, ['add', '-A'])
          await runGit(wtPath, [
            '-c', 'user.name=Codexa',
            '-c', 'user.email=codexa@local',
            'commit', '-m', `collab(${w.agentId}): work order changes`
          ])
        }
      }
      if (isStale()) return

      // 2. Create/refresh a dedicated integration worktree on `t.integrationBranch`
      integrationDir = path.join(t.dir, 'integration-worktree')
      if (existsSync(integrationDir)) {
        await runGit(t.projectRoot, ['worktree', 'remove', '--force', integrationDir])
      }
      if (isStale()) return
      const addRes = await runGit(t.projectRoot, ['worktree', 'add', '-B', t.integrationBranch, integrationDir, 'HEAD'])
      if (isStale()) return
      if (!addRes.ok) {
        const lead = t.members.find((m) => m.agentId === t.leadAgentId) ?? mobilized[0]
        const errDetail = `Failed to create integration branch \`${t.integrationBranch}\`: ${addRes.stderr.trim() || addRes.stdout.trim()}`
        this.post(rec, {
          from: 'system',
          to: lead?.agentId ?? 'workers',
          kind: 'issue',
          channel: 'workroom',
          text: `Phase 8 Merge Train failed: ${errDetail}`
        })
        t.collabPhase = 'execute'
        t.boardOwner = 'workers'
        if (lead) {
          lead.workOrderReady = false
          const conflictPrompt = collabPhaseWakePrompt(
            this.view(rec),
            lead,
            'execute',
            `Phase 8 Merge Train failed before merging worker branches:\n\n${errDetail}\n\nResolve the issue and call \`collab_work_order_ready\`.`
          )
          this.enqueueMemberWake(rec, lead, 'resolving merge train error', conflictPrompt)
        }
        this.touch(rec)
        this.pump(rec)
        return
      }

      // Link gitignored dependencies (e.g. node_modules) so the Verifier can run tsc/vitest inside integration-worktree
      await this.linkIgnoredDependencies(t.projectRoot, integrationDir)
      if (isStale()) return

      // 3. Merge each mobilized worker branch into `t.integrationBranch`
      const conflicts: string[] = []
      for (const w of worktreeWorkers) {
        if (isStale()) return
        const branch = w.worktree!.branch
        const mergeRes = await runGit(integrationDir, [
          '-c', 'user.name=Codexa',
          '-c', 'user.email=codexa@local',
          'merge', '--no-ff', '--no-edit', branch
        ])
        if (isStale()) return
        if (!mergeRes.ok) {
          await runGit(integrationDir, ['merge', '--abort'])
          conflicts.push(`- Branch \`${branch}\` (${w.name}): ${(mergeRes.stderr || mergeRes.stdout).trim().slice(0, 600)}`)
        }
      }

      if (conflicts.length > 0) {
        const lead = t.members.find((m) => m.agentId === t.leadAgentId) ?? mobilized[0]
        const conflictSummary = conflicts.join('\n')
        this.post(rec, {
          from: 'system',
          to: lead?.agentId ?? 'workers',
          kind: 'issue',
          channel: 'workroom',
          text: `Phase 8 Merge Train hit merge conflicts integrating into \`${t.integrationBranch}\`:\n${conflictSummary}`
        })
        t.collabPhase = 'execute'
        t.boardOwner = 'workers'
        if (lead) {
          lead.workOrderReady = false
          const conflictPrompt = collabPhaseWakePrompt(
            this.view(rec),
            lead,
            'execute',
            `Phase 8 Merge Train detected merge conflicts while integrating worker branches into \`${t.integrationBranch}\`:\n\n${conflictSummary}\n\nCoordinate with affected workers or reconcile the conflicting changes, then call \`collab_work_order_ready\`.`
          )
          this.enqueueMemberWake(rec, lead, 'resolving merge conflicts', conflictPrompt)
        }
        this.touch(rec)
        this.pump(rec)
        return
      }
    }

    if (isStale()) return

    for (const it of t.planItems ?? []) {
      if (it.status === 'in_progress' || it.status === 'planned') it.status = 'merged'
    }

    const branches = mobilized.map((m) => m.worktree?.branch ?? `shared:${m.agentId}`)
    this.post(rec, {
      from: 'system',
      kind: 'system',
      channel: 'workroom',
      text: `Phase 8 Merge Train complete: integrated ${mobilized.length} worker branch(es) (${branches.join(' → ')}) into candidate target \`${t.integrationBranch}\`. Starting Phase 9 Independent Verifier.`
    })

    t.collabPhase = 'verify'
    const verifier = t.members.find((m) => m.collabRole === 'verifier')
    if (!verifier) {
      t.verifierVerdict = {
        passed: true,
        summary: 'All mobilized work orders completed and integrated cleanly.',
        checkedAt: this.now()
      }
      this.finishCollabVerification(rec)
      return
    }
    if (integrationDir && t.integrationBranch) {
      verifier.worktree = { path: integrationDir, branch: t.integrationBranch }
    }

    const changedSummary = mobilized
      .map((m) => `- **${m.name}** (\`${m.agentId}\`): ${m.files.length ? m.files.map((f) => `${f.path} (+${f.added}/-${f.removed})`).join(', ') : 'no file diffs recorded'} — ${(m.report ?? '').slice(0, 600)}`)
      .join('\n')

    const verifyPrompt = collabPhaseWakePrompt(
      this.view(rec),
      verifier,
      'verify',
      [
        'You are the fresh **Independent Verifier** for Phase 9.',
        'Audit the team’s integrated changes against the Frozen Plan (`PLAN.md`) and `CONTRACTS.md`:',
        '',
        '## Frozen Plan',
        renderPlan(this.view(rec)),
        '',
        '## Worker Execution Summary',
        changedSummary,
        '',
        'Inspect the modified files and run any fast verification checks if applicable, then call `collab_submit_verdict` with `passed: true` (if complete) or `passed: false` (naming exact missing items).'
      ].join('\n')
    )
    this.enqueueMemberWake(rec, verifier, 'auditing completeness', verifyPrompt)
    this.touch(rec)
    this.pump(rec)
  }

  /** Complete Phase 9–10 or loop back once to Execute (waking affected owning workers + Lead) if the Verifier found gaps. */
  private finishCollabVerification(rec: TeamRec): void {
    const t = rec.t
    const verdict = t.verifierVerdict ?? {
      passed: true,
      summary: 'Verified all planned work orders.',
      checkedAt: this.now()
    }
    t.verifierVerdict = verdict

    if (!verdict.passed && (rec.verifyRetries ?? 0) < 1) {
      const verdictSummary = verdict.summary
      rec.verifyRetries = (rec.verifyRetries ?? 0) + 1
      t.verifierVerdict = undefined
      t.collabPhase = 'execute'
      t.boardOwner = 'workers'
      const mobilized = t.members.filter(
        (m) => this.isCollabWorker(m) && (m.joinedExecution || m.agentId === t.leadAgentId) && m.status !== 'failed' && m.status !== 'cancelled'
      )
      const lead = t.members.find((m) => m.agentId === t.leadAgentId) ?? mobilized[0]
      // Identify which mobilized workers' owned files or names are mentioned in the Verifier's gaps
      const lowerSummary = verdictSummary.toLowerCase()
      const mentionedPaths = [...verdictSummary.matchAll(/([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})/g)].map((m) =>
        normalizeOwnershipPath(m[1] ?? '')
      )
      const affected = mobilized.filter((w) => {
        if (w.agentId === lead?.agentId) return true
        if (lowerSummary.includes(w.name.toLowerCase()) || lowerSummary.includes(w.agentId.toLowerCase())) return true
        if (mentionedPaths.some((p) => w.owns.some((pat) => matchesPattern(pat, p)))) return true
        if (w.files.some((f) => lowerSummary.includes(f.path.toLowerCase()))) return true
        return false
      })
      // If gaps didn't reference specific files/workers, wake all mobilized workers so each fixes its own area cleanly
      const targets = affected.length > 1 || mentionedPaths.length > 0 ? affected : mobilized.length > 0 ? mobilized : lead ? [lead] : []

      if (targets.length > 0) {
        this.post(rec, {
          from: t.verifierAgentId ?? 'system',
          to: 'workers',
          kind: 'verdict',
          channel: 'workroom',
          text: `Verifier found gaps (retry 1/1 — waking ${targets.map((w) => w.name).join(', ')}): ${verdictSummary}`
        })
        for (const w of targets) {
          w.workOrderReady = false
          const retryPrompt = collabPhaseWakePrompt(
            this.view(rec),
            w,
            'execute',
            `The Independent Verifier reported gaps:\n\n${verdictSummary}\n\nFix any gap inside YOUR owned area (${w.owns.join(', ')}) so worktrees merge cleanly without cross-file conflicts, then call \`collab_work_order_ready\`.`
          )
          this.enqueueMemberWake(rec, w, 'resolving verifier gaps', retryPrompt)
        }
        this.touch(rec)
        return
      }
    }

    t.collabPhase = 'complete'
    t.boardOwner = 'runtime'
    for (const it of t.planItems ?? []) it.status = 'verified'
    for (const m of t.members) {
      if (m.status === 'holding' || m.status === 'pending') {
        m.status = 'done'
        m.holdState = 'active'
        m.stage = 'done'
        m.endedAt = m.endedAt ?? this.now()
      }
    }

    this.post(rec, {
      from: 'system',
      kind: 'verdict',
      channel: 'system',
      text: `Phase 10 Complete — Verifier verdict: ${verdict.passed ? 'VERIFIED' : 'COMPLETED WITH NOTES'}. ${verdict.summary}`
    })

    // Deliver the single concise, evidence-backed summary to the thin Orchestrator (and wake parent now that the run is complete)
    this.enqueueLeadNotice(rec, this.collabCompletionReport(rec), true)
    this.checkFinished(rec)
  }

  /**
   * Derive grounded plan items directly from actual discovered repository files,
   * worker ownership patterns, and each worker's submitted dossier (symbols, key files,
   * and verification commands) — never hardcoded placeholder strings.
   */
  private deriveGroundedPlanItems(rec: TeamRec): CollabPlanItem[] {
    const t = rec.t
    const workers = t.members.filter((m) => this.isCollabWorker(m))
    const repoScan = scanRepoTree(t.projectRoot ?? '', 1500)

    return workers.map((w, idx) => {
      const report = w.report ?? ''
      const dossierFiles: string[] = []
      const pathRe = /`([A-Za-z0-9_./-]+\.[A-Za-z0-9]+)`/g
      let match: RegExpExecArray | null
      while ((match = pathRe.exec(report)) !== null) {
        const candidate = normalizeOwnershipPath(match[1] ?? '')
        if (candidate && !candidate.includes(' ') && !dossierFiles.includes(candidate)) {
          dossierFiles.push(candidate)
        }
      }
      const diskFiles = repoScan.files.filter((f) => w.owns.some((pat) => matchesPattern(pat, f))).slice(0, 10)
      const groundedFiles =
        dossierFiles.length > 0
          ? dossierFiles.slice(0, 10)
          : diskFiles.length > 0
            ? diskFiles
            : w.owns

      const symSection = /### Exported Symbols & Signatures\s+([\s\S]*?)(?:\n###|$)/.exec(report)?.[1]?.trim()
      const depSection = /### Cross-Area Dependencies\s+([\s\S]*?)(?:\n###|$)/.exec(report)?.[1]?.trim()
      const cmdMatch = /### Verification Command\s+`([^`]+)`/.exec(report)?.[1]?.trim()

      const groundedContract = symSection
        ? `Maintain/implement area symbols (${symSection.replace(/\s+/g, ' ').slice(0, 180)})${depSection ? ` and align cross-area dependencies (${depSection.replace(/\s+/g, ' ').slice(0, 140)})` : ''}.`
        : `Implement "${t.goal.slice(0, 80)}" within owned scope (${groundedFiles.slice(0, 4).join(', ')}).`

      const groundedCheck = cmdMatch
        ? `Run \`${cmdMatch}\` and verify ${groundedFiles.slice(0, 3).join(', ')}.`
        : `Verify ${groundedFiles.slice(0, 3).join(', ')} against "${t.goal.slice(0, 60)}".`

      return {
        id: `PLAN-${idx + 1}`,
        title: `${w.name} (${w.role}): ${t.goal.slice(0, 60)}`,
        areaOwnerId: w.agentId,
        files: groundedFiles,
        interfaceContract: groundedContract,
        acceptanceCheck: groundedCheck,
        status: 'planned'
      }
    })
  }

  private buildCouncilDigest(rec: TeamRec): string {
    const t = rec.t
    const councilPosts = t.board.filter((e) => e.channel === 'council' && e.kind === 'council').slice(-8)
    const notes = councilPosts.map((e) => `- **${e.from}**: ${e.text.slice(0, 500)}`).join('\n')
    return [
      notes ? `### Planner Council Key Decisions\n${notes}\n` : '',
      renderPlan(this.view(rec))
    ]
      .filter(Boolean)
      .join('\n')
  }

  private collabCompletionReport(rec: TeamRec): string {
    const t = rec.t
    const workers = t.members.filter((m) => this.isCollabWorker(m))
    const mobilized = workers.filter((m) => m.joinedExecution)
    const allFiles = workers.flatMap((m) => m.files.map((f) => `${f.path} (+${f.added}/-${f.removed} by ${m.name})`))
    const lead = t.members.find((m) => m.agentId === t.leadAgentId)
    return [
      `[Collaborative Run Complete · "${t.title}" (${t.teamId})]`,
      `• Goal: ${t.goal}`,
      `• Lifecycle: Triage → Audit (${workers.length} dossiers) → Council → Worker Review (${t.reviewRound ?? 1} round(s) to 100% ACK) → Freeze → Mobilize (Lead: ${lead?.name ?? 'n/a'}) → Execution (${mobilized.length} joined) → Merge Train (\`${t.integrationBranch}\`) → Independent Verifier.`,
      `• Files Modified (${allFiles.length}): ${allFiles.length > 0 ? allFiles.join(', ') : 'none'}`,
      `• Lead Worker Summary: ${(lead?.report ?? 'All assigned work orders completed.').slice(0, 1200)}`,
      `• Independent Verifier Verdict: ${t.verifierVerdict?.passed !== false ? 'VERIFIED' : 'GAPS NOTED'} — ${t.verifierVerdict?.summary ?? 'All checks passed.'}`
    ].join('\n')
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

  private enqueueLeadNotice(rec: TeamRec, content: string, wake = true): void {
    rec.leadInbox.push({ teamId: rec.t.teamId, title: rec.t.title, content })
    this.touch(rec)
    if (wake) {
      this.scheduleLeadWake(rec)
    }
  }

  private scheduleLeadWake(rec: TeamRec, delayMs = 600): void {
    if (rec.wakeTimer || rec.deleted) return
    rec.wakeTimer = setTimeout(() => {
      rec.wakeTimer = null
      void this.attemptLeadWake(rec)
    }, delayMs)
  }

  private async attemptLeadWake(rec: TeamRec): Promise<void> {
    if (rec.leadInbox.length === 0 || rec.deleted) return
    const t = rec.t
    if (this.deps.isParentActive?.(t.parentSessionId)) {
      this.scheduleLeadWake(rec, 1200)
      return
    }
    if (!this.deps.wakeLead) return

    const notices = rec.leadInbox.splice(0)
    const header = teamUpdateHeader(t.title)
    const body = notices.map((n) => n.content).join('\n\n---\n\n')
    const fullText = `${header}\n\n${body}`

    const res = await this.deps
      .wakeLead(t.workspace, t.parentSessionId, fullText, {
        teamId: t.teamId,
        title: t.title,
        ...(t.mode ? { mode: t.mode } : {})
      })
      .catch((err: unknown) => {
        swallow(err, 'team.lead_wake_failed', { teamId: t.teamId })
        return { ok: false }
      })
    if (!res.ok) {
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

  private collabPhaseTargetsForResume(rec: TeamRec): MemberRec[] {
    const t = rec.t
    const phase = t.collabPhase ?? 'audit'
    const workers = t.members.filter((m) => this.isCollabWorker(m))
    const planners = t.members.filter((m) => this.isCollabPlanner(m))

    const failedOrCancelled = t.members.filter((m) => isResumableMemberStatus(m.status))
    if (failedOrCancelled.length > 0) {
      return failedOrCancelled
    }

    if (phase === 'audit' || phase === 'report') {
      return workers.filter((w) => !w.dossierReady && w.status !== 'done')
    }
    if (phase === 'council' || phase === 'refine' || phase === 'freeze') {
      return planners
    }
    if (phase === 'review') {
      return workers.filter((w) => !w.reviewVote)
    }
    if (phase === 'mobilize') {
      const lead = t.members.find((m) => m.agentId === t.leadAgentId) ?? workers[0]
      return lead ? [lead] : []
    }
    if (phase === 'execute') {
      const mobilized = workers.filter((w) => w.joinedExecution || w.agentId === t.leadAgentId)
      return mobilized.filter((w) => !w.workOrderReady)
    }
    if (phase === 'verify') {
      const verifier = t.members.find((m) => m.collabRole === 'verifier')
      return verifier ? [verifier] : []
    }
    return []
  }

  async resume(input: ResumeMemberInput): Promise<{ ok: boolean; message: string; resumedCount: number }> {
    const rec = this.teams.get(input.teamId)
    if (!rec) return { ok: false, message: 'No such team.', resumedCount: 0 }
    const t = rec.t

    let targetAgents: MemberRec[]
    if (input.agentId && input.agentId !== 'all') {
      targetAgents = t.members.filter((m) => m.agentId === input.agentId || m.name.toLowerCase() === input.agentId?.toLowerCase())
    } else if (t.mode === 'collaborative') {
      if (t.status !== 'running') {
        t.status = 'running'
        t.endedAt = undefined
      }
      if (input.instruction?.trim()) {
        this.leadMessage(t.parentMemKey ?? `${t.workspace}#${t.parentSessionId}`, 'planners', input.instruction.trim(), t.teamId)
        return {
          ok: true,
          message: `Routed update to Planners in "${t.title}" and resumed collaborative flow.`,
          resumedCount: t.members.filter((m) => this.isCollabPlanner(m)).length
        }
      }
      targetAgents = this.collabPhaseTargetsForResume(rec)
      if (targetAgents.length === 0) {
        this.advanceCollabIfReady(rec)
        this.pump(rec)
        const newlyActive = t.members.filter((m) => m.status === 'running' || m.status === 'pending').length
        return {
          ok: true,
          message: `Resumed Collaborative Mode flow for "${t.title}" at phase "${t.collabPhase ?? 'audit'}" (${newlyActive} agent(s) active).`,
          resumedCount: Math.max(1, newlyActive)
        }
      }
    } else {
      targetAgents = t.members.filter((m) => isResumableMemberStatus(m.status) || m.status === 'holding')
    }

    if (targetAgents.length === 0) {
      return { ok: false, message: 'No stopped or failed agents to resume.', resumedCount: 0 }
    }

    let resumedCount = 0
    let busy = t.members.filter((x) => this.isMemberBusy(x)).length
    for (const m of targetAgents) {
      if (this.isMemberBusy(m)) continue
      const oldStatus = m.status
      const oldError = m.error

      m.error = undefined
      m.stopping = false
      m.resumable = false
      if (t.status !== 'running') {
        t.status = 'running'
        t.endedAt = undefined
      }

      const memKey = `${t.workspace}#${m.sessionId}`
      this.deps.rehydrateScope?.(memKey, m.sessionId)

      const resumePrompt =
        t.mode === 'collaborative'
          ? collabPhaseWakePrompt(
              this.view(rec),
              m,
              t.collabPhase ?? 'audit',
              [
                `Resuming your Collaborative Mode session in phase **${(t.collabPhase ?? 'audit').toUpperCase()}** (triggered by ${input.by ?? 'owner'}).`,
                oldError ? `Previous interruption/error: ${oldError}` : '',
                input.instruction?.trim() ? `Additional instruction: ${input.instruction.trim()}` : '',
                t.planItems && t.planItems.length > 0 ? `## Current Plan\n${renderPlan(this.view(rec))}` : '',
                t.interfacePack ? `## Published Contracts\n${t.interfacePack.slice(0, 4000)}` : '',
                'Continue cleanly from where you left off and call the appropriate phase completion tool for your role.'
              ]
                .filter(Boolean)
                .join('\n\n')
            )
          : memberResumePrompt(this.view(rec), m, {
              mode: (m.runs ?? 0) === 0 ? 'fresh' : isResumableMemberStatus(oldStatus) ? 'continue' : 'followup',
              reason: oldError,
              instruction: input.instruction,
              by: input.by ?? 'owner'
            })

      resumedCount++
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

  /** Stop a team (or one member). Pending/holding members are cancelled, running ones aborted. */
  cancel(teamId: string, agentId?: string, why = 'cancelled by the owner'): { ok: boolean; message: string } {
    const rec = this.teams.get(teamId)
    if (!rec) return { ok: false, message: 'No such team.' }
    let n = 0
    for (const m of rec.t.members) {
      if (agentId && m.agentId !== agentId && m.name.toLowerCase() !== agentId.toLowerCase()) continue
      if (m.status === 'pending' || m.status === 'holding') {
        m.status = 'cancelled'
        m.stage = 'cancelled'
        m.holdState = 'active'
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

  /** Best-effort removal of all git worktrees and temporary branches created by a team. */
  private async cleanupTeamWorktrees(rec: TeamRec, deleteIntegrationBranch = false): Promise<void> {
    const t = rec.t
    const repoRoot = t.projectRoot
    if (!repoRoot || !existsSync(path.join(repoRoot, '.git'))) return
    const wtPaths = new Set<string>()
    const branches = new Set<string>()
    for (const m of t.members) {
      if (m.worktree?.path) wtPaths.add(m.worktree.path)
      if (m.worktree?.branch && m.worktree.branch.startsWith(`agent/${t.teamId}-`)) {
        branches.add(m.worktree.branch)
      }
    }
    if (t.dir) {
      const integDir = path.join(t.dir, 'integration-worktree')
      if (existsSync(integDir)) wtPaths.add(integDir)
    }
    for (const wt of wtPaths) {
      await runGit(repoRoot, ['worktree', 'remove', '--force', wt])
    }
    await runGit(repoRoot, ['worktree', 'prune'])
    for (const br of branches) {
      await runGit(repoRoot, ['branch', '-D', br])
    }
    if (deleteIntegrationBranch && t.integrationBranch && t.integrationBranch.startsWith(`collab/${t.teamId}`)) {
      await runGit(repoRoot, ['branch', '-D', t.integrationBranch])
    }
  }

  /** Permanently delete a team: cancel any running members, remove git worktrees/branches, remove from memory and disk, and emit `team:deleted`. */
  async deleteTeam(teamId: string): Promise<{ ok: boolean; message: string }> {
    let rec = this.teams.get(teamId)
    if (!rec) {
      for (const w of TEAM_WORKSPACES) this.loadWorkspace(w)
      rec = this.teams.get(teamId)
    }
    if (!rec) return { ok: false, message: 'No such team.' }
    const title = rec.t.title
    if (rec.t.status === 'running' || rec.t.members.some((m) => this.isMemberBusy(m) || m.status === 'pending' || m.status === 'holding')) {
      this.cancel(teamId, undefined, 'team deleted')
    }
    rec.deleted = true
    if (rec.persistTimer) clearTimeout(rec.persistTimer)
    if (rec.emitTimer) clearTimeout(rec.emitTimer)
    if (rec.wakeTimer) clearTimeout(rec.wakeTimer)
    rec.persistTimer = null
    rec.emitTimer = null
    rec.wakeTimer = null
    for (const w of rec.waiters.splice(0)) w()
    for (const [runId, ref] of [...this.runs.entries()]) {
      if (ref.teamId === teamId) {
        this.controllers.get(runId)?.abort()
        this.controllers.delete(runId)
        this.runs.delete(runId)
      }
    }
    this.teams.delete(teamId)
    // Clean up git worktrees & temporary branches BEFORE deleting the team folder so git metadata does not leak.
    await this.cleanupTeamWorktrees(rec, true)
    if (rec.t.dir && existsSync(rec.t.dir)) {
      try {
        rmSync(rec.t.dir, { recursive: true, force: true })
      } catch (err) {
        log.warn(`could not remove team folder ${rec.t.dir}`, (err as Error).message)
      }
    }
    try {
      ;(this.deps.bus as unknown as { emit: (event: string, payload: unknown) => void }).emit('team:deleted', { teamId })
    } catch (err) {
      log.warn('team:deleted emit failed', err)
    }
    log.info(`team ${teamId} deleted`)
    return { ok: true, message: `Deleted team "${title}".` }
  }

  /** Delete all non-running teams (optionally filtered to a single workspace). */
  async clearFinishedTeams(workspace?: WorkspaceId): Promise<{ ok: boolean; deleted: number; message: string }> {
    for (const w of workspace ? [workspace] : TEAM_WORKSPACES) {
      if (TEAM_WORKSPACES.includes(w)) this.loadWorkspace(w)
    }
    const targets = [...this.teams.entries()]
      .filter(([, rec]) => rec.t.status !== 'running' && (!workspace || rec.t.workspace === workspace))
      .map(([id]) => id)
    let deleted = 0
    for (const id of targets) {
      const res = await this.deleteTeam(id)
      if (res.ok) deleted++
    }
    return {
      ok: true,
      deleted,
      message: deleted > 0 ? `Cleared ${deleted} finished team${deleted === 1 ? '' : 's'}.` : 'No finished teams to clear.'
    }
  }

  private onSessionDeleted(sessionId: string): void {
    for (const [id, rec] of this.teams) {
      if (rec.t.parentSessionId === sessionId) {
        this.cancel(id, undefined, 'parent session deleted')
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
    if (!hit) {
      if (ev.type === 'done') {
        const sid = this.deps.session.sessionForTask(ev.taskId)
        for (const rec of this.teams.values()) {
          if (rec.leadInbox.length > 0 && (!sid || rec.t.parentSessionId === sid || rec.t.parentRunId === ev.taskId)) {
            this.scheduleLeadWake(rec, 250)
          }
        }
      }
      return
    }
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

  private memberRoot(t: TeamState, m: MemberRec): string {
    return m.worktree?.path ?? t.projectRoot ?? this.workspaceDir(t.workspace)
  }

  private recordChange(rec: TeamRec, m: MemberRec, rawPath: string, added: number, removed: number): void {
    const t = rec.t
    const root = this.memberRoot(t, m)
    const abs = path.resolve(root, rawPath)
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
    const hit = this.memberOfRun(taskId)
    if (hit) {
      if (
        toolName === SPAWN_SUBAGENTS_TOOL ||
        toolName === LAUNCH_COLLAB_TOOL ||
        isTeamLeadTool(toolName) ||
        toolName === 'ask_questions' ||
        // Subagents report through team tools / their final summary — never
        // post directly into owner chat streams, relay across workspaces, ring
        // the owner, or run audio/shared-memory-publishing tools.
        toolName === 'post_media' ||
        toolName === 'message_agent' ||
        toolName === 'request_human_voice_call' ||
        toolName === 'publish_shared_note' ||
        toolName === 'transcribe_audio' ||
        toolName === 'synthesize_speech'
      ) {
        return false
      }
      if (hit.rec.t.mode === 'collaborative') {
        const role = hit.m.collabRole ?? 'worker'
        if (toolName === 'collab_submit_plan' || toolName === 'collab_query_worker') {
          return role === 'chair' || role === 'planner'
        }
        if (toolName === 'collab_submit_dossier' || toolName === 'collab_review_plan' || toolName === 'collab_join_team' || toolName === 'collab_work_order_ready') {
          return this.isCollabWorker(hit.m)
        }
        if (toolName === 'collab_join_request' || toolName === 'collab_publish_contracts' || toolName === 'collab_escalate') {
          return role === 'lead' || role === 'deputy' || role === 'sublead' || hit.m.agentId === hit.rec.t.leadAgentId
        }
        if (toolName === 'collab_submit_verdict') {
          return role === 'verifier'
        }
        return true
      }
      // Default-mode subagents must never see Collaborative Mode tools.
      if (COLLAB_ONLY_TOOLS.has(toolName)) return false
      return true
    }
    // Parent / non-team runs must never see team-member or collaborative-member tools.
    return !isTeamMemberTool(toolName) && !COLLAB_ONLY_TOOLS.has(toolName)
  }

  vetCall(taskId: string, toolName: string, input: Record<string, unknown>): string | null {
    const hit = this.memberOfRun(taskId)
    if (!hit) return null
    if (toolName === 'run_command' && typeof input.command === 'string') {
      if (FORBIDDEN_GIT.test(input.command)) {
        return (
          'Refused: subagents never change git state (commit, push, pull, reset, rebase, stash, clean, restore, ' +
          "checkout, add…). The owner reviews and commits the team's work. Read-only git (status, diff, log, show) is fine."
        )
      }
      if (hit.rec.t.mode === 'collaborative') {
        const phase = hit.rec.t.collabPhase ?? 'audit'
        const role = hit.m.collabRole ?? 'worker'
        const isReadOnlyRoleOrPhase =
          role === 'planner' ||
          role === 'chair' ||
          role === 'verifier' ||
          (this.isCollabWorker(hit.m) && phase !== 'execute')
        if (isReadOnlyRoleOrPhase && READ_ONLY_SHELL_MUTATION.test(input.command)) {
          return `Refused: ${role} agents in phase "${phase}" are strictly read-only and may not mutate files or dependencies via run_command.`
        }
      }
    }
    if (hit.rec.t.mode === 'collaborative' && MUTATING_FILE_TOOLS.has(toolName)) {
      const phase = hit.rec.t.collabPhase ?? 'audit'
      const role = hit.m.collabRole ?? 'worker'
      const root = this.memberRoot(hit.rec.t, hit.m)
      const targetPaths: string[] =
        toolName === 'edit_many'
          ? (Array.isArray(input.edits)
              ? input.edits
                  .map((e) => (e && typeof e === 'object' && typeof (e as Record<string, unknown>).path === 'string' ? ((e as Record<string, unknown>).path as string) : ''))
                  .filter(Boolean)
              : [])
          : [
              typeof input.path === 'string' ? input.path : '',
              typeof input.to === 'string' ? input.to : '',
              typeof input.destination === 'string' ? input.destination : '',
              typeof input.from === 'string' ? input.from : ''
            ].filter(Boolean)
      for (const targetPath of targetPaths) {
        const abs = path.resolve(root, targetPath)
        const inPrivateOrTeam = isWithin(hit.m.privateDir, abs) || isWithin(hit.rec.t.dir, abs)
        if (!inPrivateOrTeam) {
          if (role === 'planner' || role === 'chair' || role === 'verifier') {
            return `Refused: ${role} agents never modify repository files. Write notes only in your private folder (${hit.m.privateDir}).`
          }
          if (phase !== 'execute') {
            return `Refused: Collaborative Mode is currently in phase "${phase}" (read-only). Project file edits are only permitted during Phase 7 ("execute") after all Workers agree (ACK) and the Lead Worker publishes CONTRACTS.md.`
          }
          // Hot-file protection: shared high-conflict files (e.g. package.json, src/shared/ipc.ts) require Lead role or explicit team_declare/exact ownership.
          const rel = normalizeOwnershipPath(path.relative(root, abs))
          const hotFiles = hit.rec.t.hotFiles ?? []
          if (rel && hotFiles.includes(rel)) {
            const isLead = hit.m.agentId === hit.rec.t.leadAgentId || role === 'lead'
            const explicitlyOwnedOrDeclared =
              hit.m.owns.includes(rel) || hit.m.granted.some((g) => matchesPattern(g, rel))
            if (!isLead && !explicitlyOwnedOrDeclared) {
              return `Refused: "${rel}" is a shared hot file (${hotFiles.join(', ')}). Only the Lead Worker or a worker with an explicit team_declare reservation may edit hot files to prevent merge conflicts.`
            }
          }
        }
      }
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
      if (rec.t.mode === 'collaborative') {
        if (e.to === 'planners' && !this.isCollabPlanner(m)) continue
        if (e.to === 'workers' && !this.isCollabWorker(m)) continue
        if (e.to && e.to !== 'planners' && e.to !== 'workers' && e.to !== m.agentId) continue
        if (e.from === 'orchestrator' && !this.isCollabPlanner(m)) continue
        if (e.channel === 'council' && !this.isCollabPlanner(m)) continue
      } else {
        if (e.to && e.to !== m.agentId) continue
      }
      if (e.kind === 'system' && !e.to) continue
      const from =
        e.from === 'system'
          ? 'the team runtime'
          : e.from === 'orchestrator'
            ? 'the parent orchestrator'
            : (rec.t.members.find((x) => x.agentId === e.from)?.name ?? e.from)
      const chan = e.channel ? ` #${e.channel}` : ''
      out.push(`[team board${chan} — ${e.kind} from ${from}${e.path ? ` about ${e.path}${e.lines ? ` (${e.lines})` : ''}` : ''}] ${e.text}`)
    }
    m.inboxCursor = board.length
    return out
  }

  dirsFor(taskId: string): { privateDir: string; sharedDir: string } | null {
    const hit = this.memberOfRun(taskId)
    return hit ? { privateDir: hit.m.privateDir, sharedDir: hit.rec.t.dir } : null
  }

  ownershipFor(input: Record<string, unknown>): FileOwnership | null {
    const taskId = typeof input.__taskId === 'string' ? input.__taskId : ''
    const hit = taskId ? this.memberOfRun(taskId) : null
    if (hit) {
      const { rec, m } = hit
      const sessionSharedDir = path.dirname(path.dirname(rec.t.dir))
      const peerRestricted = rec.t.members
        .filter((mem) => mem.agentId !== m.agentId)
        .flatMap((mem) => mem.owns)
        .filter(Boolean)
      // Never let a plan item override another worker's exclusive ownership unless explicitly declared (`m.granted`).
      const plannedForMember =
        rec.t.mode === 'collaborative'
          ? (rec.t.planItems ?? [])
              .filter((it) => it.areaOwnerId === m.agentId || it.areaOwnerId.toLowerCase() === m.name.toLowerCase())
              .flatMap((it) => it.files)
              .filter((f) => {
                const norm = normalizeOwnershipPath(f)
                const ownedBySelf = m.owns.some((pat) => matchesPattern(pat, norm))
                if (ownedBySelf) return true
                const ownedByPeer = peerRestricted.some((pat) => pat !== '**' && matchesPattern(pat, norm))
                return !ownedByPeer
              })
          : []
      // If NO member in the team declared file ownership globs (e.g. research/audit subagents),
      // only restrict peers' explicit owns if any exist; always exempt privateDir, team dir, and session sharedDir.
      const anyTeamOwns = rec.t.members.some((mem) => mem.owns.length > 0) || (rec.t.planItems?.length ?? 0) > 0
      const allowed = anyTeamOwns
        ? [...(m.owns.length ? m.owns : [NO_PROJECT_WRITES]), ...plannedForMember, ...m.granted]
        : []
      return {
        taskId,
        agentId: m.agentId,
        allowedPaths: allowed,
        restrictedPaths: anyTeamOwns ? [] : peerRestricted,
        allowSharedInterfaceChanges: true,
        exemptRoots: [m.privateDir, rec.t.dir, sessionSharedDir]
      }
    }

    const sessionId = typeof input.__scope === 'string' ? sessionIdForScopeKey(input.__scope) : undefined
    if (sessionId) {
      const runningTeams = [...this.teams.values()].filter((r) => r.t.parentSessionId === sessionId && r.t.status === 'running')
      const activeMembers = runningTeams.flatMap((r) => r.t.members.filter((m) => this.isMemberBusy(m)))
      const restricted = activeMembers.flatMap((m) => m.owns).filter(Boolean)
      if (restricted.length > 0) {
        return {
          taskId,
          allowedPaths: [],
          restrictedPaths: restricted,
          allowSharedInterfaceChanges: true,
          exemptRoots: runningTeams.map((r) => path.dirname(path.dirname(r.t.dir))),
          note: `This file is currently reserved by active subagents (${activeMembers.map((m) => m.name).join(', ')}). Wait for them or coordinate with message_subagents.`
        }
      }
    }

    return null
  }

  labelForRun(runId: string): string | undefined {
    const hit = this.memberOfRun(runId)
    return hit ? `${hit.m.name} (${hit.m.collabRole ?? 'subagent'})` : undefined
  }

  // ── member tools (Default & Collaborative) ───────────────────────────────

  memberUpdate(runId: string, patch: { status?: string; stage?: string; note?: string }): string {
    const hit = this.memberOfRun(runId)
    if (!hit) return 'team_update is only available to a subagent.'
    const { rec, m } = hit
    if (patch.stage?.trim()) m.stage = patch.stage.trim().slice(0, 60)
    if (patch.note?.trim()) m.progress = patch.note.trim().slice(0, 500)
    if (patch.status === 'blocked') {
      m.status = 'blocked'
      this.post(rec, { from: m.agentId, to: 'orchestrator', kind: 'issue', text: `Blocked: ${patch.note?.trim() || 'no reason given'}` })
      this.enqueueLeadNotice(rec, `Agent "${m.name}" is BLOCKED: ${patch.note?.trim() || 'no reason given'}`, true)
    } else if (patch.status === 'running' && m.status === 'blocked') {
      m.status = 'running'
    }
    this.touch(rec)
    return `Recorded: ${m.stage}${m.progress ? ` — ${m.progress}` : ''}.`
  }

  memberPost(runId: string, msg: { kind?: string; text: string; to?: string; path?: string; channel?: string }): string {
    const hit = this.memberOfRun(runId)
    if (!hit) return 'team_post is only available to a subagent.'
    const { rec, m } = hit
    const text = String(msg.text ?? '').trim()
    if (!text) return 'Write the message text.'

    const isChairHandlingEscalation =
      rec.t.mode === 'collaborative' &&
      rec.t.collabPhase === 'execute' &&
      m.collabRole === 'chair' &&
      Boolean(rec.activeEscalation)

    if (rec.t.mode === 'collaborative') {
      const phase = rec.t.collabPhase ?? 'audit'
      if (phase === 'council' && !this.isCollabPlanner(m)) {
        return 'Refused by board runtime: During Phase 3 (Planner Council), only Planners may post to the shared board. Workers are read-only observers until Phase 4 (Worker Review) opens.'
      }
      if ((phase === 'refine' || phase === 'freeze') && !this.isCollabPlanner(m)) {
        return 'Refused by board runtime: The Worker Review round has closed. Workers are locked from posting while Planners refine the plan.'
      }
      if ((phase === 'mobilize' || phase === 'execute') && this.isCollabPlanner(m) && !isChairHandlingEscalation) {
        return 'Refused by board runtime: Planners are in silent HOLD during execution. The shared board is now owned by the Lead Worker and joined Workers.'
      }
    }

    const kinds: TeamBoardKind[] = ['note', 'issue', 'question', 'answer']
    const kind = (kinds as string[]).includes(String(msg.kind)) ? (msg.kind as TeamBoardKind) : 'note'
    const to = this.resolveRecipient(rec, msg.to)
    if (to === null) return `No teammate called "${msg.to}". team_read lists the roster.`
    const defaultChannel: TeamBoardChannel | undefined =
      rec.t.mode === 'collaborative'
        ? isChairHandlingEscalation
          ? 'workroom'
          : this.isCollabPlanner(m)
            ? 'council'
            : rec.t.collabPhase === 'review'
              ? 'review'
              : 'workroom'
        : undefined
    const effectiveTo = isChairHandlingEscalation && !to ? rec.activeEscalation?.fromAgentId : to
    this.post(rec, {
      from: m.agentId,
      ...(effectiveTo ? { to: effectiveTo } : {}),
      kind,
      ...(defaultChannel ? { channel: defaultChannel } : {}),
      text: text.slice(0, 4000),
      ...(msg.path ? { path: String(msg.path).slice(0, 300) } : {})
    })

    if (rec.t.mode !== 'collaborative' && (to === 'orchestrator' || !to)) {
      this.enqueueLeadNotice(rec, `Message from "${m.name}" (${kind}): ${text.slice(0, 1000)}`, true)
    }

    return `Posted to ${effectiveTo ? (rec.t.members.find((x) => x.agentId === effectiveTo)?.name ?? effectiveTo) : 'the team board'}.`
  }

  memberRead(runId: string): string {
    const hit = this.memberOfRun(runId)
    if (!hit) return 'team_read is only available to a subagent.'
    const { rec, m } = hit
    const t = rec.t
    const roster = t.members.map(
      (x) =>
        `- ${x.name} (\`${x.agentId}\`) — ${x.collabRole ? `[${x.collabRole}] ` : ''}${x.role} — ${x.status}${x.stage ? `/${x.stage}` : ''}; owns ${x.owns.length ? x.owns.join(', ') : 'nothing'}`
    )
    const unread = this.takeInbox(runId)
    const decl = t.declarations.slice(-20).map((d) => `- ${t.members.find((x) => x.agentId === d.agentId)?.name ?? d.agentId}: ${d.path} (${d.lines}) — ${d.reason}`)
    return [
      `TEAM "${t.title}" — goal: ${t.goal}`,
      ...(t.mode === 'collaborative'
        ? [`Mode: COLLABORATIVE · Phase: ${t.collabPhase ?? 'audit'} · Review Round: ${t.reviewRound ?? 1} · Board Owner: ${t.boardOwner ?? 'runtime'}`]
        : []),
      `Folder: ${t.dir} (TASKS.md, FILE_OWNERSHIP.md, BOARD.md, CHANGES.md${t.mode === 'collaborative' ? ', PLAN.md, CONTRACTS.md, DOSSIERS.md' : ''})`,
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
      `Identity: ${m.name} (\`${m.agentId}\`); owns ${m.owns.length ? m.owns.join(', ') : 'no project files'}${m.granted.length ? `, plus declared: ${m.granted.join(', ')}` : ''}.`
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
      ...(owner ? { to: owner.agentId } : { to: t.leadAgentId ?? 'orchestrator' }),
      kind: 'declare',
      ...(t.mode === 'collaborative' ? { channel: 'workroom' as const } : {}),
      text: `I will change ${p} (${decl.lines}): ${decl.reason}`,
      path: p,
      lines: decl.lines
    })
    return `Declared. You may now edit ${p}; ${owner ? `${owner.name} has been told` : 'recorded'} in FILE_OWNERSHIP.md.`
  }

  // ── Collaborative Mode Specialized Tools ─────────────────────────────────

  collabSubmitDossier(
    runId: string,
    input: { summary: string; keyFiles?: string[]; symbols?: string[]; dependencies?: string[]; risks?: string[]; testCommand?: string }
  ): string {
    const hit = this.memberOfRun(runId)
    if (!hit || hit.rec.t.mode !== 'collaborative' || !this.isCollabWorker(hit.m)) {
      return 'Refused: collab_submit_dossier is only available to a collaborative Area Worker.'
    }
    const { rec, m } = hit
    const phase = rec.t.collabPhase ?? 'audit'
    if (phase !== 'audit' && phase !== 'report') {
      return `Refused: collab_submit_dossier is only valid during Phase 1–2 Audit (current phase: "${phase}").`
    }
    const body = [
      `### L0 Summary`,
      input.summary.trim() || 'Area audit complete.',
      '',
      input.keyFiles?.length ? `### Key Files\n${input.keyFiles.map((f) => `- \`${f}\``).join('\n')}` : '',
      input.symbols?.length ? `### Exported Symbols & Signatures\n${input.symbols.map((s) => `- \`${s}\``).join('\n')}` : '',
      input.dependencies?.length ? `### Cross-Area Dependencies\n${input.dependencies.map((d) => `- ${d}`).join('\n')}` : '',
      input.risks?.length ? `### Invariants & Risks\n${input.risks.map((r) => `- ${r}`).join('\n')}` : '',
      input.testCommand ? `### Verification Command\n\`${input.testCommand}\`` : ''
    ]
      .filter(Boolean)
      .join('\n\n')
    this.recordWorkerDossier(rec, m, body)
    this.touch(rec)
    return `Area Dossier saved to DOSSIER.md and delivered to your Squad Planner (${m.plannerId ?? 'planner-chair'}). End your turn now to enter HOLD.`
  }

  collabQueryWorker(runId: string, input: { worker: string; question: string }): string {
    const hit = this.memberOfRun(runId)
    if (!hit || hit.rec.t.mode !== 'collaborative' || !this.isCollabPlanner(hit.m)) {
      return 'Refused: collab_query_worker is only available to a collaborative Planner.'
    }
    const { rec, m } = hit
    const targetId = this.resolveRecipient(rec, input.worker)
    const worker = rec.t.members.find((w) => w.agentId === targetId && this.isCollabWorker(w))
    if (!worker) return `Unknown worker "${input.worker}".`
    const dossier = worker.report ?? 'No dossier submitted yet.'
    const question = input.question.trim()
    this.post(rec, {
      from: m.agentId,
      to: worker.agentId,
      kind: 'question',
      channel: 'council',
      text: `[Planner Drill-Down Query] ${question}`
    })
    let wokeNote = ''
    if (worker.status === 'holding' && !this.isMemberBusy(worker) && question) {
      worker.answeringPlannerQuery = { plannerId: m.agentId, question }
      const qPrompt = collabPhaseWakePrompt(
        this.view(rec),
        worker,
        rec.t.collabPhase ?? 'council',
        [
          `Planner **${m.name}** (\`${m.agentId}\`) sent you a read-only drill-down question about your owned area (${worker.owns.join(', ')}):`,
          '',
          `> ${question}`,
          '',
          'Inspect only what is needed (read-only) and reply concisely with file paths and exact symbols, then end your turn to return to HOLD.'
        ].join('\n')
      )
      this.enqueueMemberWake(rec, worker, 'answering planner query', qPrompt)
      this.pump(rec)
      wokeNote = `\n\n[Worker ${worker.name} was also woken for a live drill-down reply on #council.]`
    }
    return `Dossier for ${worker.name} (\`${worker.agentId}\`, owns ${worker.owns.join(', ')}):\n\n${dossier}${wokeNote}`
  }

  collabSubmitPlan(
    runId: string,
    input: {
      items: Array<{
        id?: string
        title: string
        areaOwnerId: string
        files?: string[]
        interfaceContract?: string
        acceptanceCheck?: string
      }>
      freeze?: boolean
      summary?: string
    }
  ): string {
    const hit = this.memberOfRun(runId)
    if (!hit || hit.rec.t.mode !== 'collaborative' || !this.isCollabPlanner(hit.m)) {
      return 'Refused: collab_submit_plan is only available to a collaborative Planner.'
    }
    const { rec, m } = hit
    const t = rec.t
    const phase = t.collabPhase ?? 'audit'
    const allowedPlanPhase =
      phase === 'council' || phase === 'refine' || phase === 'freeze' || (phase === 'execute' && Boolean(rec.activeEscalation))
    if (!allowedPlanPhase) {
      return `Refused: collab_submit_plan is not valid during phase "${phase}".`
    }
    const workers = t.members.filter((w) => this.isCollabWorker(w))
    const defaults = this.deriveGroundedPlanItems(rec)
    const parsedItems: CollabPlanItem[] = (input.items ?? []).map((it, idx) => {
      const matchedWorker =
        workers.find(
          (w) =>
            w.agentId === it.areaOwnerId ||
            w.name.toLowerCase() === String(it.areaOwnerId ?? '').toLowerCase()
        ) ?? workers[idx % Math.max(1, workers.length)]
      const resolvedOwner = matchedWorker?.agentId ?? it.areaOwnerId
      const fallbackItem = defaults.find((d) => d.areaOwnerId === resolvedOwner) ?? defaults[idx]
      const cleanedFiles = (it.files ?? []).map((f) => normalizeOwnershipPath(f)).filter(Boolean)
      return {
        id: it.id?.trim() || `PLAN-${idx + 1}`,
        title: String(it.title ?? fallbackItem?.title ?? `Task ${idx + 1}`).trim(),
        areaOwnerId: resolvedOwner,
        files: cleanedFiles.length > 0 ? cleanedFiles : (fallbackItem?.files ?? matchedWorker?.owns ?? ['**']),
        interfaceContract: String(it.interfaceContract ?? fallbackItem?.interfaceContract ?? '').trim(),
        acceptanceCheck: String(it.acceptanceCheck ?? fallbackItem?.acceptanceCheck ?? '').trim(),
        status: 'planned'
      }
    })
    if (parsedItems.length > 0) {
      t.planItems = parsedItems
    } else if (!t.planItems || t.planItems.length === 0) {
      t.planItems = defaults
    }

    const activeWorkers = workers.filter((w) => w.status !== 'failed' && w.status !== 'cancelled')
    const allWorkersAgreed = activeWorkers.length > 0 && activeWorkers.every((w) => w.reviewVote === 'ACK')
    const nextRev = (t.reviewRound ?? 1) + (t.collabPhase === 'refine' ? 1 : 0)

    if (input.summary?.trim()) {
      this.post(rec, {
        from: m.agentId,
        to: 'planners',
        kind: 'council',
        channel: 'council',
        text: `[${allWorkersAgreed && input.freeze ? 'Frozen Plan' : `Plan v${nextRev}`}] ${input.summary.trim().slice(0, 3000)}`
      })
    }
    this.touch(rec)
    if (t.collabPhase === 'refine' && !allWorkersAgreed) {
      return `Refined Plan v${nextRev} recorded (${t.planItems.length} items) in PLAN.md. End your turn now; the runtime will re-open Phase 4 Worker Review (Round ${nextRev}) so all Workers can verify your fixes and vote ACK before execution starts.`
    }
    return input.freeze && allWorkersAgreed
      ? `Plan frozen (${t.planItems.length} items) with 100% Worker agreement. End your turn now; the runtime will elect the Lead Worker and put Planners into silent HOLD.`
      : `Draft Plan v${t.reviewRound ?? 1} recorded (${t.planItems.length} items) in PLAN.md. End your turn now to open Phase 4 Worker Review.`
  }

  collabReviewPlan(
    runId: string,
    input: { vote: CollabReviewVote; summary: string; filesChecked?: string[] }
  ): string {
    const hit = this.memberOfRun(runId)
    if (!hit || hit.rec.t.mode !== 'collaborative' || !this.isCollabWorker(hit.m)) {
      return 'Refused: collab_review_plan is only available to a collaborative Area Worker.'
    }
    const { rec, m } = hit
    if (rec.t.collabPhase !== 'review') {
      return `Refused: collab_review_plan is only valid during Phase 4 Worker Review (current phase: "${rec.t.collabPhase ?? 'audit'}").`
    }
    const validVotes: CollabReviewVote[] = ['ACK', 'GAP', 'RISK', 'OBJECT']
    const vote: CollabReviewVote = validVotes.includes(input.vote) ? input.vote : 'ACK'
    const filesNote = input.filesChecked?.length ? ` (checked: ${input.filesChecked.join(', ')})` : ''
    this.recordWorkerReview(rec, m, vote, `${input.summary}${filesNote}`)
    this.touch(rec)
    return `Recorded your ${vote} review on #review (Round ${rec.t.reviewRound ?? 1}). End your turn now to return to HOLD.`
  }

  collabJoinRequest(
    runId: string,
    input: { invitedWorkers?: string[]; sharedFiles?: string[]; note: string }
  ): string {
    const hit = this.memberOfRun(runId)
    if (
      !hit ||
      hit.rec.t.mode !== 'collaborative' ||
      (hit.m.agentId !== hit.rec.t.leadAgentId && hit.m.collabRole !== 'lead' && hit.m.collabRole !== 'deputy')
    ) {
      return 'Refused: collab_join_request is only available to the Lead Worker.'
    }
    const { rec, m } = hit
    const t = rec.t
    if (t.collabPhase !== 'mobilize') {
      return `Refused: collab_join_request is only valid during Phase 6 Mobilize (current phase: "${t.collabPhase ?? 'audit'}").`
    }
    const workers = t.members.filter((w) => this.isCollabWorker(w) && w.status !== 'failed' && w.status !== 'cancelled')
    const invitedIds = new Set<string>()
    for (const raw of input.invitedWorkers ?? []) {
      const id = this.resolveRecipient(rec, raw)
      if (id && id !== 'orchestrator' && id !== 'planners' && id !== 'workers') invitedIds.add(id)
    }
    const invitedPeers: MemberRec[] = []
    for (const w of workers) {
      if (w.agentId === m.agentId) {
        w.joinedExecution = true
        continue
      }
      if (invitedIds.has(w.agentId) || invitedIds.size === 0) {
        w.invitedToMobilize = true
        w.joinedExecution = true
        invitedPeers.push(w)
      }
    }
    m.joinedExecution = true
    this.post(rec, {
      from: m.agentId,
      to: 'workers',
      kind: 'join_request',
      channel: 'mobilize',
      text: `[JOIN REQUEST from Lead Worker ${m.name}] ${input.note.trim()}${input.sharedFiles?.length ? `\nShared/dependent files: ${input.sharedFiles.join(', ')}` : ''}`
    })
    if (invitedPeers.length > 0 && !t.interfacePack) {
      rec.mobilizeStage = 'workers_join'
      for (const peer of invitedPeers) {
        if (this.isMemberBusy(peer)) continue
        const joinPrompt = collabPhaseWakePrompt(
          this.view(rec),
          peer,
          'mobilize',
          [
            `Lead Worker **${m.name}** (\`${m.agentId}\`) invited you to join the Phase 6–7 execution team:`,
            '',
            `> ${input.note.trim()}`,
            input.sharedFiles?.length ? `\nShared/dependent files: ${input.sharedFiles.join(', ')}` : '',
            '',
            'Call `collab_join_team` confirming your owned files and any exact interface signatures you need in `CONTRACTS.md`, then end your turn so Lead can publish `CONTRACTS.md`.'
          ]
            .filter(Boolean)
            .join('\n')
        )
        this.enqueueMemberWake(rec, peer, 'joining execution team', joinPrompt)
      }
    }
    this.touch(rec)
    return `Join request posted on #mobilize (${workers.filter((w) => w.joinedExecution).length} workers invited). End your turn to let them confirm via collab_join_team, or call collab_publish_contracts immediately to publish CONTRACTS.md and start execution.`
  }

  collabJoinTeam(runId: string, input: { reason: string }): string {
    const hit = this.memberOfRun(runId)
    if (!hit || hit.rec.t.mode !== 'collaborative' || !this.isCollabWorker(hit.m)) {
      return 'Refused: collab_join_team is only available to a collaborative Area Worker.'
    }
    const { rec, m } = hit
    if (rec.t.collabPhase !== 'mobilize' && rec.t.collabPhase !== 'execute') {
      return `Refused: collab_join_team is only valid during Mobilize/Execute (current phase: "${rec.t.collabPhase ?? 'audit'}").`
    }
    m.joinedExecution = true
    m.invitedToMobilize = false
    m.holdState = 'mobilized'
    this.post(rec, {
      from: m.agentId,
      to: rec.t.leadAgentId ?? 'workers',
      kind: 'join_accept',
      channel: 'mobilize',
      text: `[Joined Execution Team] ${input.reason.trim()}`
    })
    this.touch(rec)
    return `Joined the execution team for "${rec.t.title}".`
  }

  collabPublishContracts(
    runId: string,
    input: { interfacePack: string; workOrders?: Array<{ worker: string; instructions: string }> }
  ): string {
    const hit = this.memberOfRun(runId)
    if (
      !hit ||
      hit.rec.t.mode !== 'collaborative' ||
      (hit.m.agentId !== hit.rec.t.leadAgentId && hit.m.collabRole !== 'lead' && hit.m.collabRole !== 'deputy')
    ) {
      return 'Refused: collab_publish_contracts is only available to the Lead Worker.'
    }
    const { rec, m } = hit
    const t = rec.t
    if (t.collabPhase !== 'mobilize' && t.collabPhase !== 'execute') {
      return `Refused: collab_publish_contracts is only valid during Phase 6 Mobilize (current phase: "${t.collabPhase ?? 'audit'}").`
    }
    t.interfacePack = input.interfacePack.trim().slice(0, 10_000)
    rec.mobilizeStage = 'lead_contracts'
    for (const w of t.members) {
      if (this.isCollabWorker(w) && w.agentId !== m.agentId && w.invitedToMobilize) {
        w.invitedToMobilize = false
        w.joinedExecution = true
        if (w.status === 'pending' && !this.isMemberBusy(w)) {
          w.status = 'holding'
          w.queuedPrompt = undefined
        }
      }
    }
    for (const wo of input.workOrders ?? []) {
      const targetId = this.resolveRecipient(rec, wo.worker)
      const w = t.members.find((x) => x.agentId === targetId)
      if (w) {
        w.workOrder = wo.instructions.trim()
        w.joinedExecution = true
      }
    }
    this.post(rec, {
      from: m.agentId,
      to: 'workers',
      kind: 'contract',
      channel: 'contracts',
      text: `[Interface Pack Published in CONTRACTS.md]\n${t.interfacePack.slice(0, 2500)}`
    })
    this.touch(rec)
    return `Published Interface Pack (CONTRACTS.md) and ${input.workOrders?.length ?? 0} work order(s). End your mobilization turn now to launch Phase 7 execution.`
  }

  collabWorkOrderReady(runId: string, input: { summary: string; verificationOutput?: string }): string {
    const hit = this.memberOfRun(runId)
    if (!hit || hit.rec.t.mode !== 'collaborative' || !this.isCollabWorker(hit.m)) {
      return 'Refused: collab_work_order_ready is only available to a collaborative Area Worker.'
    }
    const { rec, m } = hit
    if (rec.t.collabPhase !== 'execute') {
      return `Refused: collab_work_order_ready is only valid during Phase 7 Execute (current phase: "${rec.t.collabPhase ?? 'audit'}").`
    }
    m.workOrderReady = true
    m.report = `${input.summary.trim()}${input.verificationOutput ? `\n\nVerification:\n${input.verificationOutput.trim()}` : ''}`
    this.post(rec, {
      from: m.agentId,
      to: rec.t.leadAgentId ?? 'workers',
      kind: 'status',
      channel: 'workroom',
      text: `[Work Order READY · ${m.name}] ${input.summary.trim()}`
    })
    this.touch(rec)
    return `Work order marked READY for the Phase 8 Merge Train. End your turn now.`
  }

  collabEscalate(runId: string, input: { reason: string; affectedFiles?: string[] }): string {
    const hit = this.memberOfRun(runId)
    if (
      !hit ||
      hit.rec.t.mode !== 'collaborative' ||
      (hit.m.agentId !== hit.rec.t.leadAgentId && hit.m.collabRole !== 'lead' && hit.m.collabRole !== 'deputy')
    ) {
      return 'Refused: collab_escalate is only available to the Lead Worker.'
    }
    const { rec, m } = hit
    const chair = rec.t.members.find((p) => p.collabRole === 'chair') ?? rec.t.members.find((p) => this.isCollabPlanner(p))
    const cleanReason = input.reason.trim()
    rec.activeEscalation = { fromAgentId: m.agentId, reason: cleanReason, at: this.now() }
    this.post(rec, {
      from: m.agentId,
      to: chair?.agentId ?? 'planners',
      kind: 'escalate',
      channel: 'council',
      text: `[ESCALATION from Lead Worker ${m.name}] ${cleanReason}${input.affectedFiles?.length ? ` (files: ${input.affectedFiles.join(', ')})` : ''}`
    })
    if (chair && !this.isMemberBusy(chair)) {
      const wakePrompt = collabPhaseWakePrompt(
        this.view(rec),
        chair,
        'refine',
        [
          `Escalation from Lead Worker **${m.name}** (\`${m.agentId}\`) during Phase 7 execution:`,
          '',
          cleanReason,
          input.affectedFiles?.length ? `\nAffected files: ${input.affectedFiles.join(', ')}` : '',
          '',
          'Review the escalation, adjust `PLAN.md` via `collab_submit_plan` if needed, and post concise guidance via `team_post` (your reply will be routed to `#workroom` for the Lead Worker, and Lead will automatically resume when your turn ends).'
        ]
          .filter(Boolean)
          .join('\n')
      )
      this.enqueueMemberWake(rec, chair, 'handling lead escalation', wakePrompt)
      if (!this.isMemberBusy(m)) this.pump(rec)
    }
    this.touch(rec)
    return `Escalation recorded and Chair Planner (${chair?.name ?? 'planner-chair'}) woken. End your turn to wait for Chair guidance on #workroom.`
  }

  collabSubmitVerdict(runId: string, input: { passed: boolean; summary: string }): string {
    const hit = this.memberOfRun(runId)
    if (!hit || hit.rec.t.mode !== 'collaborative' || hit.m.collabRole !== 'verifier') {
      return 'Refused: collab_submit_verdict is only available to the Independent Verifier.'
    }
    const { rec, m } = hit
    if (rec.t.collabPhase !== 'verify') {
      return `Refused: collab_submit_verdict is only valid during Phase 9 Verify (current phase: "${rec.t.collabPhase ?? 'audit'}").`
    }
    rec.t.verifierVerdict = {
      passed: Boolean(input.passed),
      summary: input.summary.trim().slice(0, 4000),
      checkedAt: this.now()
    }
    this.post(rec, {
      from: m.agentId,
      kind: 'verdict',
      channel: 'system',
      text: `[Verifier Verdict: ${input.passed ? 'VERIFIED' : 'GAPS_FOUND'}] ${input.summary.trim()}`
    })
    this.touch(rec)
    return `Verdict (${input.passed ? 'VERIFIED' : 'GAPS_FOUND'}) recorded. End your turn now to complete the run.`
  }

  // ── lead tools ───────────────────────────────────────────────────────────

  leadCheck(memKey: string, teamIdFilter?: string, agentFilter?: string): string {
    const sessionId = sessionIdForScopeKey(memKey)
    const teams = [...this.teams.values()].filter((r) => (!sessionId || r.t.parentSessionId === sessionId) && (!teamIdFilter || r.t.teamId === teamIdFilter))
    if (teams.length === 0) return 'No subagent teams found for this conversation.'
    const out: string[] = []
    for (const rec of teams) {
      const t = rec.t
      out.push(`=== Team "${t.title}" (${t.teamId}) — Status: ${t.status}${t.mode === 'collaborative' ? ` · Collaborative Phase: ${t.collabPhase ?? 'audit'} (Review Round ${t.reviewRound ?? 1})` : ''} ===`)
      out.push(`Goal: ${t.goal}`)
      out.push(`Folder: ${t.dir}`)
      if (t.mode === 'collaborative') {
        out.push(`Board Authority: ${t.boardOwner ?? 'runtime'} · Chair: ${t.chairAgentId ?? '—'} · Lead Worker: ${t.leadAgentId ?? 'pending'}`)
      }
      out.push(`Members (${t.members.length}):`)
      for (const m of t.members) {
        if (agentFilter && m.agentId !== agentFilter && m.name.toLowerCase() !== agentFilter.toLowerCase()) continue
        const resumable = isResumableMemberStatus(m.status) ? ' [resumable]' : ''
        out.push(`  • ${m.name} (${m.collabRole ? `${m.collabRole} · ` : ''}${m.role}): ${m.status}${resumable} — stage: ${m.stage}`)
        if (m.owns.length > 0) out.push(`    Owns: ${m.owns.join(', ')}`)
        if (m.files.length > 0) out.push(`    Files changed (${m.files.length}): ${m.files.map((f) => f.path).join(', ')}`)
        if (m.error) out.push(`    Error: ${m.error}`)
        if (m.report && (t.mode !== 'collaborative' || m.collabRole === 'lead' || m.collabRole === 'verifier')) {
          out.push(`    Report: ${m.report.slice(0, 1200)}`)
        }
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
    let routedToPlannersOnly = false

    for (const rec of teams) {
      const t = rec.t
      if (t.mode === 'collaborative') {
        routedToPlannersOnly = true
        this.post(rec, {
          from: 'orchestrator',
          to: 'planners',
          kind: 'council',
          channel: 'council',
          text: `[Parent Orchestrator Update → Planners Only] ${msg}`
        })

        const planners = t.members.filter((m) => this.isCollabPlanner(m))
        const nonPlanners = t.members.filter((m) => !this.isCollabPlanner(m))
        const phase = t.collabPhase ?? 'audit'

        if (phase === 'review' || phase === 'mobilize' || phase === 'execute' || phase === 'integrate' || phase === 'verify') {
          rec.collabEpoch = (rec.collabEpoch ?? 0) + 1
          rec.activeEscalation = null
          for (const np of nonPlanners) {
            if (np.status === 'pending') {
              np.status = 'holding'
              np.holdState = 'watching_council'
              np.stage = 'holding · planners updating plan'
              np.queuedPrompt = undefined
            } else if (this.isMemberBusy(np) && np.runId) {
              np.holdOnAbort = true
              this.controllers.get(np.runId)?.abort()
            } else if (np.status === 'holding') {
              np.holdState = 'watching_council'
              np.stage = 'holding · planners updating plan'
            }
          }
          t.collabPhase = 'refine'
          t.boardOwner = 'planners'
          if (t.status !== 'running') {
            t.status = 'running'
            t.endedAt = undefined
          }
          const chair = planners.find((p) => p.collabRole === 'chair') ?? planners[0]
          for (const p of planners) {
            if (this.isMemberBusy(p)) continue
            const isChair = p.agentId === chair?.agentId
            const wakePrompt = collabPhaseWakePrompt(
              this.view(rec),
              p,
              'refine',
              [
                'The parent Orchestrator sent a new instruction/update (routed strictly to Planners so Workers are not confused):',
                '',
                `> ${msg}`,
                '',
                isChair
                  ? 'Update `PLAN.md` via `collab_submit_plan` to incorporate this parent instruction. Once you finish, the runtime will re-open Phase 4 Worker Review so all Workers agree (`ACK`) to the updated plan before resuming execution.'
                  : 'Discuss how this parent update affects your squad on `#council` (`team_post`) so the Chair can update `PLAN.md`.'
              ].join('\n')
            )
            this.enqueueMemberWake(rec, p, 'updating plan from parent', wakePrompt)
          }
          this.pump(rec)
        } else if ((phase === 'council' || phase === 'refine') && !planners.some((p) => this.isMemberBusy(p) || p.status === 'pending')) {
          const chair = planners.find((p) => p.collabRole === 'chair') ?? planners[0]
          if (chair) {
            const wakePrompt = collabPhaseWakePrompt(
              this.view(rec),
              chair,
              phase,
              `The parent Orchestrator sent an update to Planners:\n\n> ${msg}\n\nIncorporate this into \`PLAN.md\` via \`collab_submit_plan\`.`
            )
            this.enqueueMemberWake(rec, chair, 'updating plan from parent', wakePrompt)
            this.pump(rec)
          }
        }
        delivered++
        continue
      }

      const target = this.resolveRecipient(rec, agentTarget)
      this.post(rec, {
        from: 'orchestrator',
        ...(target ? { to: target } : {}),
        kind: 'note',
        text: `[Lead instruction from orchestrator] ${msg}`
      })
      delivered++
    }

    if (routedToPlannersOnly) {
      return `Collaborative Mode: routed your update strictly to the Planners (#council) in ${delivered} team${delivered === 1 ? '' : 's'} (Workers are shielded from direct parent interrupts while Planners update PLAN.md and re-confirm Worker agreement).`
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
    if (r === 'planners' || r === 'council') return 'planners'
    if (r === 'workers') return 'workers'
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
        const {
          runIds: _r,
          lastText: _l,
          inboxCursor: _i,
          tools: _t,
          granted: _g,
          queuedPrompt: _q,
          holdOnAbort: _h,
          ...view
        } = m
        void _r
        void _l
        void _i
        void _t
        void _g
        void _q
        void _h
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
        members: t.members.map((m) => ({ agentId: m.agentId, runIds: m.runIds, granted: m.granted, runs: m.runs })),
        runtime: {
          verifyRetries: rec.verifyRetries ?? 0,
          leadInbox: rec.leadInbox,
          collabEpoch: rec.collabEpoch ?? 0,
          councilStage: rec.councilStage,
          mobilizeStage: rec.mobilizeStage,
          integrationPromoted: rec.integrationPromoted ?? false
        }
      }
      atomicWrite(path.join(t.dir, 'team.json'), JSON.stringify(persisted, null, 2))
      atomicWrite(t.docs.tasks, renderTasks(view))
      atomicWrite(t.docs.ownership, renderOwnership(view))
      atomicWrite(t.docs.board, renderBoard({ ...view, board: t.board }))
      atomicWrite(t.docs.changes, renderChanges(view, rec.changes))
      if (t.mode === 'collaborative') {
        if (t.docs.plan) atomicWrite(t.docs.plan, renderPlan(view))
        if (t.docs.contracts) atomicWrite(t.docs.contracts, renderContracts(view))
        if (t.docs.dossiers) atomicWrite(t.docs.dossiers, renderDossiers(view))
      }
    } catch (err) {
      log.warn(`could not persist team ${t.teamId}`, (err as Error).message)
    }
  }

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
            runtime?: {
              verifyRetries?: number
              leadInbox?: LeadNotice[]
              collabEpoch?: number
              councilStage?: 'squads' | 'chair'
              mobilizeStage?: 'lead_invite' | 'workers_join' | 'lead_contracts'
              integrationPromoted?: boolean
            }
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
          const rec: TeamRec = {
            t,
            changes: raw.changes ?? [],
            waiters: [],
            persistTimer: null,
            emitTimer: null,
            wakeTimer: null,
            leadInbox: Array.isArray(raw.runtime?.leadInbox) ? raw.runtime.leadInbox : [],
            verifyRetries: typeof raw.runtime?.verifyRetries === 'number' ? raw.runtime.verifyRetries : 0,
            collabEpoch: typeof raw.runtime?.collabEpoch === 'number' ? raw.runtime.collabEpoch : 0,
            councilStage: raw.runtime?.councilStage,
            mobilizeStage: raw.runtime?.mobilizeStage,
            integrationPromoted: Boolean(raw.runtime?.integrationPromoted)
          }
          if (t.status === 'running') {
            for (const m of t.members) {
              if (!isTerminalMemberStatus(m.status)) {
                if (t.mode === 'collaborative' && m.status === 'holding') {
                  m.activity = undefined
                  continue
                }
                m.status = m.status === 'pending' || m.status === 'holding' ? 'cancelled' : 'failed'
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
      case 'plan':
        return renderPlan(view)
      case 'contracts':
        return renderContracts(view)
      case 'dossiers':
        return renderDossiers(view)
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

  /** Preview diff between the open repo HEAD and a Collaborative Mode team's integration branch. */
  async integrationDiff(teamId: string): Promise<{
    ok: boolean
    branch: string
    promoted: boolean
    files: Array<{ status: string; path: string }>
    stat: string
    message?: string
  }> {
    if (!this.teams.has(teamId)) this.get(teamId)
    const rec = this.teams.get(teamId)
    if (!rec) return { ok: false, branch: '', promoted: false, files: [], stat: '', message: 'Team not found.' }
    const t = rec.t
    const branch = t.integrationBranch ?? ''
    if (!branch || !t.projectRoot || !existsSync(path.join(t.projectRoot, '.git'))) {
      return {
        ok: false,
        branch,
        promoted: Boolean(rec.integrationPromoted),
        files: [],
        stat: '',
        message: 'No git integration branch exists for this team (it may have run in shared workspace mode).'
      }
    }
    const verify = await runGit(t.projectRoot, ['rev-parse', '--verify', branch])
    if (!verify.ok) {
      return {
        ok: false,
        branch,
        promoted: Boolean(rec.integrationPromoted),
        files: [],
        stat: '',
        message: `Integration branch "${branch}" has not been created yet (waiting for Phase 8 Merge Train).`
      }
    }
    const [nameStatus, statRes] = await Promise.all([
      runGit(t.projectRoot, ['diff', '--name-status', `HEAD...${branch}`]),
      runGit(t.projectRoot, ['diff', '--stat', `HEAD...${branch}`])
    ])
    const files = (nameStatus.ok ? nameStatus.stdout : '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [status, ...rest] = line.split('\t')
        return { status: status ?? 'M', path: rest.join('\t') }
      })
      .filter((f) => Boolean(f.path))
    return {
      ok: true,
      branch,
      promoted: Boolean(rec.integrationPromoted),
      files,
      stat: (statRes.ok ? statRes.stdout : '').trim()
    }
  }

  /** Promote (merge or squash-apply) a Collaborative Mode team's integration branch into the user's open repo. */
  async promoteIntegration(
    teamId: string,
    mode: 'merge' | 'squash' = 'merge'
  ): Promise<{ ok: boolean; branch: string; message: string; filesChanged: number }> {
    if (!this.teams.has(teamId)) this.get(teamId)
    const rec = this.teams.get(teamId)
    if (!rec) return { ok: false, branch: '', message: 'Team not found.', filesChanged: 0 }
    const t = rec.t
    const branch = t.integrationBranch ?? ''
    if (!branch || !t.projectRoot || !existsSync(path.join(t.projectRoot, '.git'))) {
      return { ok: false, branch, message: 'No git integration branch available to promote.', filesChanged: 0 }
    }
    const verify = await runGit(t.projectRoot, ['rev-parse', '--verify', branch])
    if (!verify.ok) {
      return { ok: false, branch, message: `Integration branch "${branch}" does not exist yet.`, filesChanged: 0 }
    }
    const dirty = await runGit(t.projectRoot, ['status', '--porcelain'])
    if (dirty.ok && dirty.stdout.trim()) {
      return {
        ok: false,
        branch,
        message: 'Your open repository has uncommitted local changes. Commit or stash them before promoting the integration branch.',
        filesChanged: 0
      }
    }
    const diffPreview = await this.integrationDiff(teamId)
    if (diffPreview.ok && diffPreview.files.length === 0) {
      rec.integrationPromoted = true
      this.touch(rec)
      return { ok: true, branch, message: `Branch "${branch}" is already up to date with HEAD (no new changes).`, filesChanged: 0 }
    }

    const args =
      mode === 'squash'
        ? ['merge', '--squash', branch]
        : ['-c', 'user.name=Codexa', '-c', 'user.email=codexa@local', 'merge', '--no-ff', '--no-edit', branch]
    const res = await runGit(t.projectRoot, args)
    if (!res.ok) {
      if (mode === 'merge') await runGit(t.projectRoot, ['merge', '--abort'])
      return {
        ok: false,
        branch,
        message: `Could not promote "${branch}" cleanly: ${(res.stderr || res.stdout).trim().slice(0, 600)}`,
        filesChanged: 0
      }
    }

    rec.integrationPromoted = true
    this.post(rec, {
      from: 'system',
      kind: 'system',
      channel: 'system',
      text: `Promoted integration branch \`${branch}\` into open repository (${mode === 'squash' ? 'staged squash changes' : 'merged commit'}; ${diffPreview.files.length} file(s)).`
    })
    this.touch(rec)
    this.flush(rec)
    return {
      ok: true,
      branch,
      message:
        mode === 'squash'
          ? `Applied "${branch}" as staged changes (${diffPreview.files.length} file(s)) in your repository.`
          : `Merged "${branch}" (${diffPreview.files.length} file(s)) into your repository.`,
      filesChanged: diffPreview.files.length
    }
  }

  private reportFor(rec: TeamRec): string {
    const t = rec.t
    if (t.mode === 'collaborative') return this.collabCompletionReport(rec)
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

export type { TeamMemberStatus, CollabPhase }

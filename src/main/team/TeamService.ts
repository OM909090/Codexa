import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseSessionWorkspace, sessionIdForScopeKey, type AgentEvent, type ChatMessage, type WorkspaceId } from '@shared/types'
import type { ModelInfo } from '@shared/ipc'
import type { ReasoningEffort } from '@shared/settings'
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
  type CollabHoldState,
  type CollabPhase,
  type CollabPlanItem,
  type CollabReviewVote,
  type DefaultBranchCheck,
  type DefaultMemberVerification,
  type DefaultTeamVerification,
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
import { isHotFilePath, partitionRepositoryForCollab, scanRepoTree } from './collabPartitioner'
import { atomicWrite, ensureDirAsync, runGit, runShellCommand } from './teamRuntimeHelpers'

const log = createLogger('team')

/** Workspaces that can run teams (WhatsApp never: a contact must not drive the owner's agents). */
export const TEAM_WORKSPACES: readonly WorkspaceId[] = ['code', 'assistant', 'telegram']

const MAX_REPORT_CHARS = 64_000
const MAX_BOARD_ENTRIES = 600
const MAX_CHANGE_LOG = 2_000
const MAX_PRIVATE_READ = 256 * 1024
const MAX_DIFF_SIDE = 1_500_000
const MAX_REVIEW_ROUNDS = 4
/**
 * Default-mode verification (F3/F10): how long a member's verify_command
 * may run before it is killed and recorded as timed out. 120 s covers a
 * normal build/test/lint run; a longer suite belongs in the member's own
 * run, not in the completion gate.
 */
const DEFAULT_VERIFY_TIMEOUT_MS = 120_000
/** Tail of a verify command's combined output kept in the verification record (and shown to the lead). */
const MAX_VERIFY_OUTPUT_CHARS = 4_000
/** Scratch worktree (under the team folder) used ONLY to test whether a
 * default-mode member branch merges cleanly into HEAD. Nothing is ever
 * committed there and no branch is moved — see checkDefaultBranches. */
const DEFAULT_MERGE_CHECK_DIR = 'merge-check-worktree'
/**
 * Team budget defaults (F2/K2). A single member attempt is capped by the
 * Orchestrator at 2,000,000 fresh tokens / 500 steps — but that budget is
 * PER ATTEMPT, so a resumed member (or a team of 8) could burn many times
 * that. The team budget is therefore the per-attempt ceiling scaled by team
 * size, capped at 8 members' worth: a 4-member team gets 8M tokens / 2,000
 * steps, a 24-member collab team gets the 16M / 4,000 cap, never 48M. A
 * launch may override either number; a spent budget is never reset by resume.
 */
const TEAM_TOKEN_BUDGET_PER_MEMBER = 2_000_000
const TEAM_STEP_BUDGET_PER_MEMBER = 500
const TEAM_BUDGET_MEMBER_CAP = 8
const DEFAULT_MEMBER_IDLE_TIMEOUT_MINUTES = 15
/** Idle minutes a member may sit with no tool call and no team_update /
 *  board activity before the watchdog marks it blocked. 15 minutes is far
 *  beyond a healthy member's tool-call cadence (seconds to a few minutes,
 *  even for a slow build/test) yet well inside a 500-step runaway, so a
 *  genuinely stuck member is caught hours before it could burn its budget. */
const MIN_MEMBER_IDLE_TIMEOUT_MINUTES = 1
const MAX_MEMBER_IDLE_TIMEOUT_MINUTES = 240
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
  /** Explicit model id from the active provider's chat-model catalog. */
  model?: string
  /** Optional reasoning-effort override for this member. */
  reasoningEffort?: ReasoningEffort
  owns?: string[]
  dependsOn?: string[]
  /** Structured "done" criteria: what "done" looks like (required for code-workspace teams). */
  acceptance?: string
  /** Command to run to verify the work (e.g. build/test/lint; required for code-workspace teams). */
  verifyCommand?: string
  /** Files this member is expected to touch (project-relative). */
  files?: string[]
}

export interface LaunchTeamInput {
  parentRunId: string
  parentToolId?: string
  /** The parent run's memory scope (`<ws>#<session>`). */
  memKey: string
  workspace: WorkspaceId
  title: string
  goal: string
  /** Optional model override inherited by members that omit `model`. */
  defaultModel?: string
  /** Optional reasoning override inherited by members that omit one. */
  defaultReasoningEffort?: ReasoningEffort
  isolation?: TeamIsolation
  mode?: CodeExecMode
  agents?: TeamAgentSpec[]
  /**
   * Explicit opt-in (F13): when true, members may write any project file
   * even though the team declared no ownership. Default false — a team with
   * no ownership is read-only on the project. Only the parent/owner sets this.
   */
  allowUnscopedWrites?: boolean
  /**
   * Team-level budget overrides (F2/K2), summed across ALL member attempts.
   * Absent ⇒ the launch default: per-attempt ceiling (2M tokens / 500 steps)
   * scaled by team size, capped at 8 members' worth (16M tokens / 4,000
   * steps). Must be a non-negative integer when given; 0 = UNLIMITED (no
   * ceiling on that dimension).
   */
  teamTokenBudget?: number
  teamStepBudget?: number
  /**
   * Launch with NO token or step ceiling at all (overrides teamTokenBudget /
   * teamStepBudget): members run as long as the goal needs. Raising a spent
   * budget later with set_team_budget can also switch the team to unlimited.
   */
  unlimitedBudget?: boolean
  /**
   * Per-member idle timeout in minutes for the watchdog (F8). Absent ⇒ 15.
   * A running member with no tool call and no team_update / board activity
   * for this long is marked blocked and the lead is notified.
   */
  memberIdleTimeoutMinutes?: number
  /**
   * When true, block until every member finishes and return the full report.
   * When false (default for parallel work), launch in the background and return
   * immediately so the orchestrator can keep working simultaneously.
   */
  wait?: boolean
}

const REASONING_EFFORT_VALUES: readonly ReasoningEffort[] = ['off', 'low', 'medium', 'high', 'xhigh', 'max']

function asReasoningEffort(value: unknown): ReasoningEffort | undefined {
  return typeof value === 'string' && REASONING_EFFORT_VALUES.includes(value as ReasoningEffort)
    ? (value as ReasoningEffort)
    : undefined
}

export type LaunchTeamResult = { ok: true; team: TeamView; report: string } | { ok: false; error: string }

export interface ResumeMemberInput {
  teamId: string
  agentId?: string
  instruction?: string
  by?: 'owner' | 'orchestrator' | 'system'
}

export interface AdjustTeamBudgetInput {
  /** New whole-team token ceiling; 0 = unlimited. Omit to leave unchanged. */
  teamTokenBudget?: number
  /** New whole-team step ceiling; 0 = unlimited. Omit to leave unchanged. */
  teamStepBudget?: number
  /** Remove both ceilings (overrides teamTokenBudget / teamStepBudget). */
  unlimited?: boolean
  /**
   * When the team was budget-exhausted and the new ceilings leave headroom,
   * resume the stopped members in their own sessions (default true).
   */
  resume?: boolean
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
  /** Provider catalog used to reject invalid/non-chat model assignments. */
  listModels?: () => Promise<ModelInfo[]>
  /** Optional delegated-model preference from settings; empty means inherit the parent. */
  getSubagentModel?: () => string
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
  /** No gate means no authority to run a model-proposed acceptance command. */
  approveVerifyCommand?: (command: string, cwd: string, context: {
    workspace: WorkspaceId; taskId: string; toolId: string; signal: AbortSignal
  }) => Promise<boolean>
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
  /**
   * Pre-exhaustion state of a pending/holding member cancelled by a team-budget
   * stop (runtime only). When the budget is raised and the team resumes, a
   * collaborative member that was merely holding returns to that held stage
   * instead of being woken mid-phase. Cleared on resume/start.
   */
  budgetPausedFrom?: {
    status: 'pending' | 'holding'
    holdState?: CollabHoldState
    stage: string
    queuedPrompt?: string
  }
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
  /** Default-mode verification (F3/F10) is running: checkFinished must not
   *  re-enter it or mark the team done until it finishes. Runtime-only —
   *  a reload mid-verification follows the existing restart rules (the
   *  team is marked failed as interrupted). */
  verifying?: boolean
  verificationController?: AbortController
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

/** Helper implementations live in `./teamRuntimeHelpers` (BUG-169, BUG-179, BUG-213). */

/**
 * The SUBAGENT TEAM & COLLABORATIVE MODE runtime.
 */
export class TeamService implements ITeamRunHooks {
  private readonly teams = new Map<string, TeamRec>()
  /** runId → the member it belongs to. */
  private readonly runs = new Map<string, { teamId: string; agentId: string }>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly loadedWorkspaces = new Set<WorkspaceId>()
  /** Current effective model of each live parent run; children inherit live changes. */
  private readonly parentModels = new Map<string, string>()
  private readonly unsubs: Array<() => void> = []
  private readonly now: () => number

  constructor(private readonly deps: TeamServiceDeps) {
    this.now = deps.now ?? Date.now
    this.unsubs.push(
      deps.bus.on('agent:event', (ev) => this.onAgentEvent(ev)),
      deps.bus.on('session:deleted', (sessionId) => this.onSessionDeleted(sessionId))
    )
  }

  dispose(): void {
    for (const u of this.unsubs) u()
    for (const c of this.controllers.values()) c.abort()
    for (const rec of this.teams.values()) {
      rec.verificationController?.abort()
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

    const configuredModel = this.configuredSubagentModel()
    const configuredModelError = await this.validateModel(configuredModel)
    if (configuredModelError) return { ok: false, error: `Configured subagent model: ${configuredModelError}` }
    const defaultModel = String(input.defaultModel ?? '').trim()
    const modelError = await this.validateModel(defaultModel)
    if (modelError) return { ok: false, error: modelError }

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
    const warnings: string[] = []
    for (const [i, s] of rawSpecs.entries()) {
      const name = String(s?.name ?? '').trim().slice(0, 48)
      const task = String(s?.task ?? '').trim()
      if (!name) errors.push(`agent ${i + 1} has no name`)
      if (!task) errors.push(`agent "${name || i + 1}" has no task`)
      const acceptance = String(s?.acceptance ?? '').trim()
      const verifyCommand = String(s?.verify_command ?? s?.verifyCommand ?? '').trim()
      const doneFiles = parseStringArray(s?.files).map((f) => String(f).trim()).filter(Boolean)
      const requestedModel = String(s?.model ?? '').trim()
      const memberModelError = await this.validateModel(requestedModel)
      if (memberModelError) errors.push(`agent "${name || i + 1}": ${memberModelError}`)
      const reasoningEffort = asReasoningEffort(s?.reasoning_effort ?? s?.reasoningEffort)
      // Structured briefs (F9): code-workspace teams must state what "done" looks
      // like and how to verify it — a vague brief is rejected, not silently accepted.
      if (input.workspace === 'code') {
        if (!acceptance) errors.push(`agent "${name || i + 1}" is missing acceptance criteria (acceptance) — say what "done" looks like`)
        if (!verifyCommand) errors.push(`agent "${name || i + 1}" is missing a verification command (verify_command) — e.g. the build/test/lint command to run`)
      } else if (!acceptance || !verifyCommand) {
        if (!acceptance) warnings.push(`agent "${name || i + 1}" has no acceptance criteria (acceptance) — "done" is undefined for this member`)
        if (!verifyCommand) warnings.push(`agent "${name || i + 1}" has no verification command (verify_command)`)
      }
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
        ...(requestedModel ? { requestedModel, modelSource: 'explicit' as const } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(acceptance ? { acceptance } : {}),
        ...(verifyCommand ? { verifyCommand } : {}),
        ...(doneFiles.length > 0 ? { expectedFiles: doneFiles } : {}),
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
      const ma = members[a]
      if (!ma) continue
      for (let b = a + 1; b < members.length; b++) {
        const mb = members[b]
        if (!mb) continue
        for (const pa of ma.owns) {
          for (const pb of mb.owns) {
            if (patternsOverlap(pa, pb)) errors.push(`"${ma.name}" (${pa}) and "${mb.name}" (${pb}) both claim the same files`)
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
    // F2/F8 — launch-configurable budget + idle timeout. Invalid values are
    // refused with the rest of the plan errors, never silently clamped.
    // 0 = UNLIMITED (no ceiling on that dimension).
    if (input.teamTokenBudget !== undefined && (!Number.isInteger(input.teamTokenBudget) || input.teamTokenBudget < 0)) {
      errors.push('team_token_budget must be a non-negative integer (tokens for the whole team, across all member attempts; 0 = unlimited)')
    }
    if (input.teamStepBudget !== undefined && (!Number.isInteger(input.teamStepBudget) || input.teamStepBudget < 0)) {
      errors.push('team_step_budget must be a non-negative integer (tool-call steps for the whole team, across all member attempts; 0 = unlimited)')
    }
    if (
      input.memberIdleTimeoutMinutes !== undefined &&
      (!Number.isInteger(input.memberIdleTimeoutMinutes) ||
        input.memberIdleTimeoutMinutes < MIN_MEMBER_IDLE_TIMEOUT_MINUTES ||
        input.memberIdleTimeoutMinutes > MAX_MEMBER_IDLE_TIMEOUT_MINUTES)
    ) {
      errors.push(
        `member_idle_timeout_minutes must be an integer between ${MIN_MEMBER_IDLE_TIMEOUT_MINUTES} and ${MAX_MEMBER_IDLE_TIMEOUT_MINUTES} (minutes a running member may sit idle before the watchdog marks it blocked)`
      )
    }
    if (errors.length) return { ok: false, error: `The team plan has problems — fix them and call ${SPAWN_SUBAGENTS_TOOL} again:\n- ${errors.join('\n- ')}` }

    try {
      await ensureDirAsync(teamDir)
      for (const m of members) await ensureDirAsync(m.privateDir)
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
    const launchBudget = this.initialTeamBudget(input, members.length)
    const t: TeamState = {
      teamId,
      title,
      goal,
      workspace: input.workspace,
      parentSessionId,
      parentRunId: input.parentRunId,
      parentMemKey: input.memKey,
      ...(this.parentModels.get(input.parentRunId) ? { inheritedModel: this.parentModels.get(input.parentRunId) } : {}),
      ...(defaultModel ? { defaultModel } : {}),
      ...(asReasoningEffort(input.defaultReasoningEffort) ? { defaultReasoningEffort: asReasoningEffort(input.defaultReasoningEffort) } : {}),
      background: !isWait,
      mode: 'default',
      ...(input.parentToolId ? { parentToolId: input.parentToolId } : {}),
      createdAt: this.now(),
      status: 'running',
      isolation,
      ...(input.allowUnscopedWrites ? { allowUnscopedWrites: true } : {}),
      // F2 — the team budget lives on the record from launch, so it is
      // persisted (team.json) and summed across attempts; resume never resets it.
      // A ceiling of 0 means unlimited (see initialTeamBudget).
      budget: launchBudget,
      ...(input.memberIdleTimeoutMinutes !== undefined ? { memberIdleTimeoutMinutes: input.memberIdleTimeoutMinutes } : {}),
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
      const report = this.reportFor(rec)
      const unscopedNote = input.allowUnscopedWrites
        ? '\n\nUnscoped writes explicitly allowed by launch: this team declared no ownership, so members may write any project file.'
        : ''
      return {
        ok: true,
        team: this.view(rec),
        report:
          warnings.length > 0
            ? `${report}${unscopedNote}\n\nBrief warnings (done criteria missing — not enforced outside the code workspace):\n${warnings.map((w) => `- ${w}`).join('\n')}`
            : `${report}${unscopedNote}`
      }
    }

    const quickReport = [
      `Team "${t.title}" (${members.length} agents) launched in the background.`,
      `Team folder: ${t.dir}`,
      'The agents are running in parallel now. You and the agents can work simultaneously.',
      'You will receive progress reports as each agent finishes (or when they need your help).',
      `Budget (whole team, across all attempts): ${this.budgetLine(rec)}${this.budgetNote(rec)}`,
      'Use check_subagents to inspect their status, message_subagents to guide them, or resume_subagents if any stop.',
      ...(input.allowUnscopedWrites
        ? ['Unscoped writes explicitly allowed by launch: this team declared no ownership, so members may write any project file.']
        : []),
      ...(warnings.length > 0
        ? ['', 'Brief warnings (done criteria missing — not enforced outside the code workspace):', ...warnings.map((w) => `- ${w}`)]
        : [])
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
    const configuredModel = this.configuredSubagentModel()
    const configuredModelError = await this.validateModel(configuredModel)
    if (configuredModelError) return { ok: false, error: `Configured subagent model: ${configuredModelError}` }
    const defaultModel = String(input.defaultModel ?? '').trim()
    const modelError = await this.validateModel(defaultModel)
    if (modelError) return { ok: false, error: modelError }
    // F2/F8 — same launch-configurable budget + idle timeout as default teams.
    // 0 = UNLIMITED (no ceiling on that dimension).
    if (input.teamTokenBudget !== undefined && (!Number.isInteger(input.teamTokenBudget) || input.teamTokenBudget < 0)) {
      return { ok: false, error: 'team_token_budget must be a non-negative integer (tokens for the whole team, across all member attempts; 0 = unlimited).' }
    }
    if (input.teamStepBudget !== undefined && (!Number.isInteger(input.teamStepBudget) || input.teamStepBudget < 0)) {
      return { ok: false, error: 'team_step_budget must be a non-negative integer (tool-call steps for the whole team, across all member attempts; 0 = unlimited).' }
    }
    if (
      input.memberIdleTimeoutMinutes !== undefined &&
      (!Number.isInteger(input.memberIdleTimeoutMinutes) ||
        input.memberIdleTimeoutMinutes < MIN_MEMBER_IDLE_TIMEOUT_MINUTES ||
        input.memberIdleTimeoutMinutes > MAX_MEMBER_IDLE_TIMEOUT_MINUTES)
    ) {
      return {
        ok: false,
        error: `member_idle_timeout_minutes must be an integer between ${MIN_MEMBER_IDLE_TIMEOUT_MINUTES} and ${MAX_MEMBER_IDLE_TIMEOUT_MINUTES} (minutes a running member may sit idle before the watchdog marks it blocked).`
      }
    }

    const project = this.projectRoot()
    const rawAreas = parseObjectArray(input.agents).map((a) => ({
      name: String(a.name ?? '').trim(),
      role: String(a.role ?? '').trim(),
      owns: parseStringArray(a.owns),
      task: String(a.task ?? '').trim(),
      model: String(a.model ?? '').trim(),
      reasoningEffort: asReasoningEffort(a.reasoning_effort ?? a.reasoningEffort)
    }))
    for (const area of rawAreas) {
      const areaModelError = await this.validateModel(area.model)
      if (areaModelError) return { ok: false, error: `Area "${area.name || 'unnamed'}": ${areaModelError}` }
    }
    const areaModelByName = new Map(rawAreas.map((area) => [area.name.toLowerCase(), area]))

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
      const sq = partition.squads[squadIdx] ?? partition.squads[0]
      if (!sq) continue
      const plannerId = squadPlannerIdMap.get(sq.squadId) ?? members[0]?.agentId ?? ''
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
        ...(areaModelByName.get(area.name.toLowerCase())?.model
          ? {
              requestedModel: areaModelByName.get(area.name.toLowerCase())!.model,
              modelSource: 'explicit' as const
            }
          : {}),
        ...(areaModelByName.get(area.name.toLowerCase())?.reasoningEffort
          ? { reasoningEffort: areaModelByName.get(area.name.toLowerCase())!.reasoningEffort }
          : {}),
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
      await ensureDirAsync(teamDir)
      for (const m of members) await ensureDirAsync(m.privateDir)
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
    const chairId = members.find((m) => m.collabRole === 'chair')?.agentId ?? members[0]?.agentId ?? ''
    const isWait = input.wait === true
    const launchBudget = this.initialTeamBudget(input, members.length)

    const t: TeamState = {
      teamId,
      title,
      goal,
      workspace: 'code',
      parentSessionId,
      parentRunId: input.parentRunId,
      parentMemKey: input.memKey,
      ...(this.parentModels.get(input.parentRunId) ? { inheritedModel: this.parentModels.get(input.parentRunId) } : {}),
      ...(defaultModel ? { defaultModel } : {}),
      ...(asReasoningEffort(input.defaultReasoningEffort) ? { defaultReasoningEffort: asReasoningEffort(input.defaultReasoningEffort) } : {}),
      background: !isWait,
      ...(input.parentToolId ? { parentToolId: input.parentToolId } : {}),
      createdAt: this.now(),
      status: 'running',
      isolation,
      mode: 'collaborative',
      collabPhase: 'audit',
      reviewRound: 1,
      boardOwner: 'runtime',
      ...(input.allowUnscopedWrites ? { allowUnscopedWrites: true } : {}),
      // F2 — same team budget as default teams, sized by total membership
      // (planners + workers + verifier), capped at 8 members' worth. A ceiling
      // of 0 means unlimited (see initialTeamBudget).
      budget: launchBudget,
      ...(input.memberIdleTimeoutMinutes !== undefined ? { memberIdleTimeoutMinutes: input.memberIdleTimeoutMinutes } : {}),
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
      `• Budget (whole team, across all attempts): ${this.budgetLine(rec)}${this.budgetNote(rec)}`,
      `• Context Economy: You will receive ONLY brief phase status transitions and the final verified completion summary.`
    ].join('\n')

    return { ok: true, team: this.view(rec), report: thinLaunchReport }
  }

  // ── scheduling ───────────────────────────────────────────────────────────

  private maxParallel(): number {
    const n = this.deps.maxParallel?.() ?? 4
    return Math.max(1, Math.min(16, Math.floor(n) || 4))
  }

  /**
   * Parallelism for this pump (E1). The collab audit phase is read-only —
   * workers only read files and write a dossier, no edits, no merge
   * conflicts — so it may run twice the normal parallelism, capped at 8
   * (min(members, 8) in practice): the default 4 becomes 8, a configured 2
   * becomes 4, a configured 16 stays capped at 8 for audit. Every other
   * phase keeps the launch/configured value, so execute never exceeds it.
   */
  private maxParallelFor(rec?: TeamRec): number {
    const base = this.maxParallel()
    if (rec?.t.mode === 'collaborative' && (rec.t.collabPhase === 'audit' || rec.t.collabPhase === 'report')) {
      return Math.min(8, Math.max(base, base * 2))
    }
    return base
  }

  /**
   * The watchdog (F8). Runs from `pump()` — the existing driver, called on
   * every member start/finish, resume, lead message and phase transition —
   * so there is no new timer daemon and no setInterval. A running member
   * with no tool call and no team_update / board activity for
   * `memberIdleTimeoutMinutes` (default 15) is marked blocked: the flag is
   * set BEFORE the abort so `endRun` preserves `blocked` instead of
   * overwriting it with `cancelled`, the lead is notified via the existing
   * leadInbox + wake seam, and the member stays resumable (`resume_subagents`
   * targets blocked members). A member with a tool call still in flight
   * (`m.tools` non-empty) is NOT idle — a long build/test is work, not a stall.
   */
  private checkWatchdog(rec: TeamRec): void {
    if (rec.t.status !== 'running') return
    const timeoutMs = (rec.t.memberIdleTimeoutMinutes ?? DEFAULT_MEMBER_IDLE_TIMEOUT_MINUTES) * 60_000
    const now = this.now()
    for (const m of rec.t.members) {
      if (m.status !== 'running' || !this.isMemberBusy(m) || !m.runId) continue
      if (m.tools.size > 0) continue
      const last = m.lastActivityAt ?? m.startedAt ?? now
      if (now - last < timeoutMs) continue
      const idleMin = Math.floor((now - last) / 60_000)
      m.watchdogBlockedAt = now
      m.error =
        `Watchdog: no tool call and no team_update / board activity for ${idleMin} min ` +
        `(idle timeout ${rec.t.memberIdleTimeoutMinutes ?? DEFAULT_MEMBER_IDLE_TIMEOUT_MINUTES} min). ` +
        `Marked blocked — resume with resume_subagents to continue from where it left off.`
      m.stage = `blocked · idle ${idleMin} min (watchdog)`
      this.post(rec, {
        from: 'system',
        kind: 'issue',
        channel: 'system',
        text:
          `⚠ Watchdog blocked "${m.name}": no tool call and no team_update / board activity for ${idleMin} min ` +
          `(idle timeout ${rec.t.memberIdleTimeoutMinutes ?? DEFAULT_MEMBER_IDLE_TIMEOUT_MINUTES} min). ` +
          `Its partial work (dossier / report / files changed so far) is kept. Resume it with resume_subagents, or stop it with stop_subagents.`
      })
      this.enqueueLeadNotice(
        rec,
        `[Watchdog · "${rec.t.title}"] "${m.name}" was idle for ${idleMin} min (no tool call, no team_update) and has been marked blocked. ` +
          `Its partial work is kept. Resume it with resume_subagents to continue, or stop it with stop_subagents.`,
        true
      )
      this.controllers.get(m.runId)?.abort()
    }
    this.touch(rec)
  }

  private isMemberRunActive(m: MemberRec): boolean {
    return Boolean(m.runId && this.runs.has(m.runId))
  }

  private isMemberBusy(m: MemberRec): boolean {
    return m.status === 'running' || this.isMemberRunActive(m)
  }

  // ── team budget (F2/K2) + watchdog (F8) ─────────────────────────────────

  /** Default team budget for a team of `memberCount` members (see constants). */
  private defaultTeamBudget(memberCount: number): { maxTokens: number; maxSteps: number } {
    const n = Math.max(1, Math.min(TEAM_BUDGET_MEMBER_CAP, memberCount))
    return { maxTokens: TEAM_TOKEN_BUDGET_PER_MEMBER * n, maxSteps: TEAM_STEP_BUDGET_PER_MEMBER * n }
  }

  /**
   * Resolve the budget a launch starts with. `unlimitedBudget` (the launch
   * flag) wins over any numbers and sets both ceilings to 0 = unlimited;
   * otherwise an explicit `teamTokenBudget` / `teamStepBudget` (0 = unlimited)
   * overrides the per-member-sized default for that dimension.
   */
  private initialTeamBudget(input: LaunchTeamInput, memberCount: number): NonNullable<TeamView['budget']> {
    if (input.unlimitedBudget === true) return { maxTokens: 0, maxSteps: 0 }
    const fallback = this.defaultTeamBudget(memberCount)
    return {
      maxTokens: input.teamTokenBudget ?? fallback.maxTokens,
      maxSteps: input.teamStepBudget ?? fallback.maxSteps
    }
  }

  /** True when neither the token ceiling nor the step ceiling applies. */
  private budgetIsUnlimited(b: TeamView['budget'] | undefined): boolean {
    return Boolean(b && b.maxTokens <= 0 && b.maxSteps <= 0)
  }

  /** Human sentence appended to a launch report's budget line. */
  private budgetNote(rec: TeamRec): string {
    return this.budgetIsUnlimited(rec.t.budget)
      ? ' — UNLIMITED: no token or step ceiling; members run until the goal is done.'
      : ' — members stop and no new member starts once a ceiling is spent; warned at 80%. Adjust or remove the limit with set_team_budget.'
  }

  /** Spend so far, summed across ALL member attempts. `m.tokens` and
   *  `m.toolCalls` are cumulative — `startMember` never resets them, so a
   *  resumed member's earlier attempts still count. That is the whole point:
   *  resume cannot reset the spend. */
  private teamSpent(rec: TeamRec): { tokens: number; steps: number } {
    let tokens = 0
    let steps = 0
    for (const m of rec.t.members) {
      tokens += (m.tokens.input || 0) + (m.tokens.output || 0)
      steps += m.toolCalls || 0
    }
    return { tokens, steps }
  }

  private budgetLine(rec: TeamRec): string {
    const b = rec.t.budget
    if (!b) return 'Budget: not set.'
    const spent = this.teamSpent(rec)
    const finiteTokens = b.maxTokens > 0
    const finiteSteps = b.maxSteps > 0
    const pctT = finiteTokens ? Math.floor((spent.tokens / b.maxTokens) * 100) : 0
    const pctS = finiteSteps ? Math.floor((spent.steps / b.maxSteps) * 100) : 0
    const over80 = !b.exhausted && ((finiteTokens && pctT >= 80) || (finiteSteps && pctS >= 80))
    const state = b.exhausted ? ` — EXHAUSTED (${b.exhaustedBy ?? 'budget'})` : over80 ? ' — ⚠ over 80% used' : ''
    const tokenPart = finiteTokens
      ? `${spent.tokens.toLocaleString()} / ${b.maxTokens.toLocaleString()} tokens (${pctT}%)`
      : `${spent.tokens.toLocaleString()} tokens (unlimited)`
    const stepPart = finiteSteps
      ? `${spent.steps.toLocaleString()} / ${b.maxSteps.toLocaleString()} steps (${pctS}%)`
      : `${spent.steps.toLocaleString()} steps (unlimited)`
    return `Budget: ${tokenPart}, ${stepPart}${state}`
  }

  /** True once the team budget is spent. Never reset by resume or restart —
   *  the flag is persisted on the team record (team.json) with the spend. */
  private isBudgetExhausted(rec: TeamRec): boolean {
    return rec.t.budget?.exhausted === true
  }

  /** 80% warning, once per team: post on the board and wake the lead. */
  private maybeWarnBudget80(rec: TeamRec): void {
    const b = rec.t.budget
    if (!b || b.exhausted || b.warnedAt80) return
    const spent = this.teamSpent(rec)
    const tokenHit = b.maxTokens > 0 && spent.tokens >= b.maxTokens * 0.8
    const stepHit = b.maxSteps > 0 && spent.steps >= b.maxSteps * 0.8
    if (!tokenHit && !stepHit) return
    b.warnedAt80 = true
    const line = `⚠ Team budget 80% used: ${this.budgetLine(rec)}. No member has been stopped yet — new members will not start once the budget is spent.`
    this.post(rec, { from: 'system', kind: 'issue', channel: 'system', text: line })
    this.enqueueLeadNotice(rec, `[Team budget warning · "${rec.t.title}"] ${line}`, true)
    this.touch(rec)
  }

  /**
   * Spend the budget: mark it exhausted, stop the whole team from doing more
   * work, and tell the lead. Running members are aborted (their `endRun`
   * keeps the budget reason); pending/holding members are cancelled with the
   * same reason so the team can actually finish instead of hanging forever
   * with members `pump()` will never start. Called once — the flag guards
   * re-entry from the usage/tool-call events the aborts themselves emit.
   */
  private exhaustBudget(rec: TeamRec, by: 'tokens' | 'steps'): void {
    const b = rec.t.budget
    if (!b || b.exhausted) return
    b.exhausted = true
    b.exhaustedBy = by
    b.exhaustedAt = this.now()
    const spent = this.teamSpent(rec)
    const reason =
      by === 'tokens'
        ? `Team token budget exhausted: ${spent.tokens.toLocaleString()} / ${b.maxTokens.toLocaleString()} tokens spent (context_exhausted) — no further member runs will start. Members keep their sessions. Increase the ceiling or remove the limit with set_team_budget to continue from where they stopped.`
        : `Team step budget exhausted: ${spent.steps.toLocaleString()} / ${b.maxSteps.toLocaleString()} steps spent (context_exhausted) — no further member runs will start. Members keep their sessions. Increase the ceiling or remove the limit with set_team_budget to continue from where they stopped.`
    this.post(rec, { from: 'system', kind: 'issue', channel: 'system', text: `⛔ ${reason}` })
    this.enqueueLeadNotice(rec, `[Team budget exhausted · "${rec.t.title}"] ${reason}`, true)
    for (const m of rec.t.members) {
      if (isTerminalMemberStatus(m.status)) continue
      if (this.isMemberBusy(m) && m.runId) {
        m.error = reason
        this.controllers.get(m.runId)?.abort()
      } else {
        if (m.status === 'pending' || m.status === 'holding') {
          m.budgetPausedFrom = {
            status: m.status,
            ...(m.holdState ? { holdState: m.holdState } : {}),
            stage: m.stage,
            ...(m.queuedPrompt !== undefined ? { queuedPrompt: m.queuedPrompt } : {})
          }
        }
        m.status = 'cancelled'
        m.stage = 'cancelled · team budget exhausted'
        m.error = reason
        m.endedAt = this.now()
        m.queuedPrompt = undefined
      }
    }
    this.touch(rec)
    this.checkFinished(rec)
  }

  /** After any spend event: warn at 80%, exhaust (and stop) at 100%. */
  private checkBudgetAfterSpend(rec: TeamRec): void {
    const b = rec.t.budget
    if (!b || b.exhausted) return
    const spent = this.teamSpent(rec)
    if (b.maxTokens > 0 && spent.tokens >= b.maxTokens) {
      this.exhaustBudget(rec, 'tokens')
      return
    }
    if (b.maxSteps > 0 && spent.steps >= b.maxSteps) {
      this.exhaustBudget(rec, 'steps')
      return
    }
    this.maybeWarnBudget80(rec)
  }

  /** A member is watchdog-blocked when the watchdog (not the member itself)
   *  marked it blocked for idleness. Such a member is excludable from collab
   *  phase gates — it must not stall the phase forever — but its partial
   *  work (dossier / report / files) stays recorded. */
  private isWatchdogBlocked(m: MemberRec): boolean {
    return m.status === 'blocked' && m.watchdogBlockedAt !== undefined
  }

  /** Watchdog-blocked members not yet named in a phase-advance post. */
  private unnotedWatchdogBlocked(rec: TeamRec): MemberRec[] {
    return rec.t.members.filter((m) => this.isWatchdogBlocked(m) && !m.watchdogAdvanceNoted)
  }

  /**
   * Post once that a phase is advancing past watchdog-blocked member(s).
   * Rule: a phase may advance past a member ONLY once it is marked blocked
   * AND the lead has been notified (both happened in checkWatchdog). The
   * post names the skipped members and keeps their partial work on record —
   * nothing is silently dropped. Each member is named once per block.
   */
  private noteSkippedWatchdog(rec: TeamRec, phaseLabel: string): void {
    const skipped = this.unnotedWatchdogBlocked(rec)
    if (skipped.length === 0) return
    for (const m of skipped) m.watchdogAdvanceNoted = true
    this.post(rec, {
      from: 'system',
      kind: 'system',
      channel: 'system',
      text:
        `Phase ${phaseLabel} is advancing past watchdog-blocked member(s) — their partial work (dossier / report / files changed so far) is kept: ` +
        `${skipped.map((m) => `${m.name} (${m.error ?? 'idle'})`).join('; ')}. Resume them with resume_subagents to bring them back.`
    })
    this.touch(rec)
  }

  private noteActivity(rec: TeamRec, m: MemberRec): void {
    m.lastActivityAt = this.now()
    this.touch(rec)
  }

  private pump(rec: TeamRec): void {
    if (rec.t.status !== 'running') return
    // F8 — the watchdog runs here, from the existing driver: pump() is
    // called on every member start/finish, resume, lead message and phase
    // transition, so no new timer daemon is needed.
    this.checkWatchdog(rec)
    if (rec.t.status !== 'running') return
    const members = rec.t.members
    const limit = this.maxParallelFor(rec)

    // Watchdog: in Collaborative Mode, if no member is currently running or pending,
    // check whether the active phase is ready to advance so the team never deadlocks in holding.
    // Watchdog-blocked members do NOT count as "blocked" here — a phase must
    // be able to advance past them (see advanceCollabIfReady), not wait on them.
    if (
      rec.t.mode === 'collaborative' &&
      !rec.advancing &&
      !members.some((m) => m.status === 'pending' || this.isMemberBusy(m) || (m.status === 'blocked' && !this.isWatchdogBlocked(m))) &&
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
      // F2 — a spent team budget starts nothing new. (exhaustBudget already
      // cancels pending members, so this is a defence for a team reloaded
      // with the exhausted flag set.)
      if (this.isBudgetExhausted(rec)) {
        m.stage = 'blocked · team budget exhausted'
        continue
      }
      if (m.queuedPrompt !== undefined) {
        if (running >= limit) {
          m.stage = 'queued'
          continue
        }
        running++
        const prompt = m.queuedPrompt
        m.queuedPrompt = undefined
        this.startMember(rec, m, prompt).catch((err) => swallow(err, 'team.start_member_failed', { agentId: m.agentId }))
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
      if (running >= limit) {
        m.stage = 'queued'
        continue
      }
      running++
      this.startMember(rec, m).catch((err) => swallow(err, 'team.start_member_failed', { agentId: m.agentId }))
    }
    this.touch(rec)
    this.checkFinished(rec)
  }

  /** Queue a holding/pending member to run with a phase-specific wakeup prompt. */
  private enqueueMemberWake(_rec: TeamRec, m: MemberRec, stage: string, prompt: string): void {
    if (this.isMemberBusy(m)) return
    // F8 — never silently revive a watchdog-blocked member: only an explicit
    // resume (resume_subagents / resume()) clears the block and restarts it.
    if (this.isWatchdogBlocked(m)) return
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
    // A new run invalidates any previous default-mode verification of this
    // member (F3/F10): the next completion re-verifies from scratch.
    m.verification = undefined
    m.runs = (m.runs ?? 0) + 1
    m.stopping = false
    m.budgetPausedFrom = undefined
    // F8 — a (re)start clears the watchdog state and (re)starts the idle clock.
    m.watchdogBlockedAt = undefined
    m.watchdogAdvanceNoted = undefined
    m.lastActivityAt = this.now()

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
    const prompt = promptOverride ?? memberBrief(t, m)
    const userTurn: ChatMessage = { role: 'user', content: prompt }
    this.deps.session.bindTask(runId, m.sessionId)
    const ref = this.deps.session.append(m.sessionId, userTurn)
    this.deps.memory.remember(memKey, userTurn, ref || undefined)
    this.deps.bus.emit('agent:event', { type: 'user_message', taskId: runId, workspace: t.workspace, text: prompt, sessionId: m.sessionId })
    if (m.stage === 'starting') m.stage = 'working'
    this.touch(rec)
    const project = t.workspace === 'code' ? (t.projectRoot ?? '') : ''
    const modelPolicy = this.modelFor(runId)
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
          displayPrompt: prompt,
          // Session token budget: a member's spend counts toward its PARENT
          // session's cumulative total (same fresh-input + output accounting),
          // so subagent work cannot outspend the session that launched it.
          // The member keeps its own child session for its transcript; only
          // the budget attribution points at the parent.
          // UNLIMITED team budget: the no-limit choice covers this member's
          // own run too — no per-run token/step stop, and its spend neither
          // charges nor is stopped by the parent-session budget.
          parentSessionId: rec.t.parentSessionId,
          parentMemKey: rec.t.parentMemKey,
          ...(rec.t.budget?.maxTokens === 0 ? { taskTokenBudget: 0, ignoreSessionTokenBudget: true } : {}),
          ...(rec.t.budget?.maxSteps === 0 ? { maxSteps: 0 } : {}),
          ...(modelPolicy?.model ? { model: modelPolicy.model } : {}),
          ...(modelPolicy?.reasoningEffort ? { reasoningEffort: modelPolicy.reasoningEffort } : {}),
          // Request the model's full maxOutputTokens so subagents and team members
          // generate complete, detailed reports rather than hitting low default caps.
          requestMaxOutput: true
        })
    )
    void settled
      .catch((err: unknown) => {
        // Do not overwrite a stop reason the runtime already set: a
        // watchdog abort or a team-budget abort carries its own reason on
        // the member, and the raw AbortError would hide it.
        if (m.watchdogBlockedAt === undefined && !this.isBudgetExhausted(rec)) {
          m.error = err instanceof Error ? err.message : String(err)
        }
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

    // F8 — the watchdog aborted this run for idleness: keep `blocked`
    // (with the watchdog reason) instead of overwriting it with
    // `cancelled`. The member stays resumable; in collab mode the phase
    // may now advance past it (advanceCollabIfReady excludes
    // watchdog-blocked members from its gates). The lead was already
    // notified when the watchdog marked it — no second notice here.
    if (m.watchdogBlockedAt !== undefined) {
      m.status = 'blocked'
      m.stage = m.stage && m.stage.startsWith('blocked ·') ? m.stage : 'blocked · idle (watchdog)'
      m.holdOnAbort = false
      this.postSystem(rec, `${m.name} is blocked (watchdog: idle — see the board post). Its partial work is kept; resume it with resume_subagents.`, m.agentId)
      if (rec.t.mode === 'collaborative') {
        this.enqueueLeadNotice(
          rec,
          `[Collab status · Phase: ${rec.t.collabPhase ?? 'audit'}] Agent "${m.name}" was blocked by the watchdog (idle). The phase may advance past it; its dossier / report / files so far are kept.`,
          false
        )
        this.advanceCollabIfReady(rec)
      }
      this.pump(rec)
      return
    }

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
      m.report ? `Report:\n${m.report}` : ''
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
          text: `[Drill-Down Answer from ${m.name}] ${finalOutput.slice(0, 24_000)}`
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
        text: `[Chair Escalation Guidance] ${guidance.slice(0, 24_000)}`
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
            guidance.slice(0, 24_000),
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
          text: finalOutput.slice(0, 24_000)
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
        // Explicit votes only (F4): a worker that ends its review turn without
        // calling collab_review_plan is UNVOTED — its free-text output is never
        // regex-inferred into ACK/GAP/RISK/OBJECT, and it never defaults to ACK.
        m.reviewVote = 'UNVOTED'
        m.reviewNote = 'No explicit collab_review_plan vote submitted this turn.'
        m.status = 'holding'
        m.holdState = 'waiting_for_lead'
        m.stage = 'holding · UNVOTED — review not submitted'
        this.post(rec, {
          from: 'system',
          kind: 'system',
          channel: 'review',
          text: `Worker ${m.name} ended its review turn without calling collab_review_plan — recorded as UNVOTED. The review phase cannot advance until every active worker votes ACK / GAP / RISK / OBJECT.`
        })
        this.enqueueLeadNotice(
          rec,
          `[Collab status · "${t.title}"] Worker "${m.name}" did not vote in Review Round ${t.reviewRound ?? 1} (UNVOTED). The review phase is blocked until they vote — resume them with resume_subagents if needed.`,
          false
        )
        this.touch(rec)
        this.advanceCollabIfReady(rec)
        return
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
          text: `[Plan Refinement · Round ${t.reviewRound ?? 1}] ${finalOutput.slice(0, 24_000)}`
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
        t.interfacePack = finalOutput.slice(0, 32_000)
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
          text: `[Mobilize Notes · ${m.name}] ${finalOutput.slice(0, 8_000)}`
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
        text: `Worktree ready (${m.files.length} file(s) changed: ${m.files.map((f) => f.path).join(', ') || 'none'}). ${finalOutput.slice(0, 12_000)}`
      })
      this.advanceCollabIfReady(rec)
      return
    }

    if (phase === 'verify' && m.collabRole === 'verifier') {
      if (!t.verifierVerdict) {
        // Explicit verdicts only (F5): a verifier that ends its turn without
        // calling collab_submit_verdict leaves NO verdict — its free-text output
        // is never regex-inferred into VERIFIED/GAPS_FOUND, and a missing verdict
        // never defaults to pass. Completion stays blocked in verify phase.
        m.status = 'holding'
        m.holdState = 'holding_silent'
        m.stage = 'holding · awaiting explicit verdict — call collab_submit_verdict'
        this.post(rec, {
          from: 'system',
          kind: 'system',
          channel: 'system',
          text: `Verifier ${m.name} ended its turn without calling collab_submit_verdict — no verdict recorded. Completion is blocked until the verifier submits an explicit verdict (VERIFIED or GAPS_FOUND).`
        })
        this.enqueueLeadNotice(
          rec,
          `[Collab status · "${t.title}"] Verifier "${m.name}" finished without submitting a verdict. The run is blocked in Phase 9 (verify) awaiting an explicit collab_submit_verdict — resume the verifier if needed.`,
          true
        )
        this.touch(rec)
        return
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
    // Keep the audit text in its own field: collabWorkOrderReady (Phase 7) reuses
    // `report` for the work-order summary, and DOSSIERS.md must remain the durable
    // L1 area dossier from Phase 1–2, not the last execution status.
    m.dossier = clean
    m.dossierReady = true
    try {
      mkdirSync(m.privateDir, { recursive: true })
      atomicWrite(path.join(m.privateDir, 'DOSSIER.md'), `# Area Dossier — ${m.name} (${m.agentId})\n\nOwns: ${m.owns.join(', ')}\n\n${clean}\n`)
    } catch (err) {
      swallow(err, 'team.dossier_write_failed', { agentId: m.agentId })
    }
    this.post(rec, {
      from: m.agentId,
      to: m.plannerId ?? rec.t.chairAgentId,
      kind: 'dossier',
      channel: 'council',
      text: `[Area Dossier · ${m.name} · owns ${m.owns.join(', ')}]\n${clean.slice(0, 2500)}`
    })
  }

  private recordWorkerReview(rec: TeamRec, m: MemberRec, vote: Exclude<CollabReviewVote, 'UNVOTED'>, note: string): void {
    const cleanNote = note.trim().slice(0, 2000)
    m.reviewVote = vote
    m.reviewNote = cleanNote.slice(0, 400)
    const kindMap: Record<Exclude<CollabReviewVote, 'UNVOTED'>, TeamBoardKind> = {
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
      } catch (err) {
        // absent — safe to check gitignore and link
        void err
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
      // F8 — watchdog-blocked workers do not stall the phase: advance past
      // them once at least one dossier exists. With no dossier at all and
      // only blocked workers left, stay put — the lead was already notified
      // and can resume one; advancing to council with nothing to debate
      // would be worse than waiting.
      const gateWorkers = activeWorkers.filter((w) => !this.isWatchdogBlocked(w))
      const readyWorkers = workers.filter((w) => w.dossierReady)
      if (gateWorkers.length === 0) {
        if (readyWorkers.length === 0) {
          if (workers.some((w) => this.isWatchdogBlocked(w))) return
          this.failCollabTeam(rec, 'All Area Workers failed or were cancelled during Phase 1–2 Audit.')
          return
        }
      } else if (activeWorkers.length === 0) {
        this.failCollabTeam(rec, 'All Area Workers failed or were cancelled during Phase 1–2 Audit.')
        return
      }
      this.noteSkippedWatchdog(rec, 'audit')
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
      // F8 — watchdog-blocked planners are skipped, never woken: waking one
      // via enqueueMemberWake would silently revive a blocked member. If
      // every planner is blocked, stay in council — the lead was notified.
      const livePlanners = planners.filter((p) => !this.isWatchdogBlocked(p))
      if (livePlanners.length === 0) return
      this.noteSkippedWatchdog(rec, 'council')
      const chair = livePlanners.find((p) => p.collabRole === 'chair') ?? livePlanners[0]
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
    //    - If ANY active worker is UNVOTED, the phase is BLOCKED here: an unvoted
    //      worker counts toward neither the ACK gate nor the disagreeing set.
    //    - At MAX_REVIEW_ROUNDS with unresolved GAP/RISK/OBJECT votes, the plan is
    //      frozen as FROZEN WITH UNRESOLVED OBJECTIONS (see freezePlanAndMobilizeLead)
    //      — never presented as agreed.
    if (phase === 'review') {
      const anyWorkerActive = workers.some((w) => w.status === 'pending' || this.isMemberBusy(w))
      if (anyWorkerActive) return
      // F8 — watchdog-blocked workers are excluded from the vote gate: an
      // unvoted blocked worker must not hold the review hostage, and a
      // blocked worker's missing vote is not an ACK. With no voting worker
      // left at all, stay in review — the lead was notified and can resume one.
      const votingWorkers = activeWorkers.filter((w) => !this.isWatchdogBlocked(w))
      if (votingWorkers.length === 0) {
        if (activeWorkers.some((w) => this.isWatchdogBlocked(w))) return
        this.failCollabTeam(rec, 'All Area Workers failed or were cancelled during Phase 4 Worker Review.')
        return
      }
      const unvoted = votingWorkers.filter((w) => !w.reviewVote || w.reviewVote === 'UNVOTED')
      if (unvoted.length > 0) {
        // Explicit votes only (F4): stay in review until every active worker has
        // voted. The UNVOTED workers are already named on #review and in the lead
        // notice from onCollabTurnEnd; resume_subagents wakes them to vote.
        return
      }
      const round = t.reviewRound ?? 1
      const disagreeing = votingWorkers.filter(
        (w) => w.reviewVote === 'GAP' || w.reviewVote === 'RISK' || w.reviewVote === 'OBJECT'
      )
      const allWorkersAgreed = disagreeing.length === 0
      this.noteSkippedWatchdog(rec, 'review')

      // Lock workers while Planners either refine or freeze
      t.boardOwner = 'planners'
      for (const w of workers) {
        if (w.status === 'holding') {
          w.holdState = 'waiting_for_lead'
          w.stage = `holding · review round ${round} (${w.reviewVote ?? 'UNVOTED'})`
        }
      }

      const feedbackSummary = votingWorkers
        .map((w) => `- **${w.name}** (\`${w.agentId}\`, owns ${w.owns.join(', ')}): **${w.reviewVote ?? 'UNVOTED'}** — ${w.reviewNote ?? 'No issues raised.'}`)
        .join('\n')

      this.post(rec, {
        from: 'system',
        kind: 'system',
        channel: 'council',
        text: `Phase 4 Worker Review (Round ${round}) complete: ${votingWorkers.filter((w) => w.reviewVote === 'ACK').length}/${votingWorkers.length} Workers voted ACK${disagreeing.length > 0 ? ` (${disagreeing.length} raised GAP/RISK/OBJECT: ${disagreeing.map((w) => `${w.name}:${w.reviewVote}`).join(', ')})` : ' — 100% Worker Agreement reached!'}.`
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
        // F8 — a watchdog-blocked member is never elected as fallback Lead.
        const liveWorkers = activeWorkers.filter((w) => !this.isWatchdogBlocked(w))
        const fallbackLead = liveWorkers.find((w) => w.agentId === t.deputyAgentId) ?? liveWorkers[0]
        if (fallbackLead) {
          t.leadAgentId = fallbackLead.agentId
          fallbackLead.collabRole = 'lead'
          fallbackLead.joinedExecution = true
        } else {
          this.failCollabTeam(rec, 'Lead Worker failed and no fallback Worker was available during Mobilize.')
          return
        }
      }
      // F8 — a watchdog-blocked lead (or worker) does not stall mobilize:
      // the phase advances past it, named in the board post.
      this.noteSkippedWatchdog(rec, 'mobilize')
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
      // F8 — a watchdog-blocked mobilized worker does not stall the merge
      // train: its worktree so far is what it is, and it is named as skipped.
      this.noteSkippedWatchdog(rec, 'execute')
      this.runMergeTrainAndStartVerifier(rec).catch((err) => swallow(err, 'team.merge_train_failed', { teamId: t.teamId }))
      return
    }

    // 6. Verify → Complete/Retry: only an explicit collab_submit_verdict advances
    //    the run. A missing verdict blocks completion in verify phase (F5) — it
    //    is never synthesized from the verifier's status or prose.
    if (phase === 'verify') {
      const verifier = t.members.find((m) => m.collabRole === 'verifier')
      if (verifier && (verifier.status === 'pending' || this.isMemberBusy(verifier))) return
      if (!t.verifierVerdict) {
        return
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
    // F8 — a watchdog-blocked worker is never elected Lead/Deputy: it is
    // idle by definition, so electing it would stall mobilize at once.
    const workers = allWorkers.filter((m) => m.status !== 'failed' && m.status !== 'cancelled' && !this.isWatchdogBlocked(m))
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
    }    t.leadAgentId = undefined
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
    // F5: a plan frozen with unresolved objections is recorded as such — never
    // presented as agreed. The objections are named in PLAN.md (renderPlan) and
    // in the completion report, and the Lead Worker must address them.
    t.planFrozenWithObjections = hasUnresolved ? { unresolved: [...unresolvedNotes], at: this.now() } : undefined
    this.post(rec, {
      from: 'system',
      kind: hasUnresolved ? 'issue' : 'system',
      channel: 'mobilize',
      text: hasUnresolved
        ? `Max review rounds (${MAX_REVIEW_ROUNDS}) reached with ${unresolvedNotes.length} unresolved worker objection(s) — Plan FROZEN WITH UNRESOLVED OBJECTIONS (not agreed by all workers) (${unresolvedNotes.join(' | ')}). Planners are in silent HOLD. Lead Worker elected: ${lead.name} (\`${lead.agentId}\`)${deputy ? `, Deputy: ${deputy.name} (\`${deputy.agentId}\`)` : ''}. Lead must address these unresolved objections in CONTRACTS.md.`
        : `All Workers agreed (ACK) — Plan FROZEN. Planners are now in silent HOLD. Lead Worker elected: ${lead.name} (\`${lead.agentId}\`)${deputy ? `, Deputy: ${deputy.name} (\`${deputy.agentId}\`)` : ''}. The shared board is now controlled by Workers.`
    })
    this.enqueueLeadNotice(
      rec,
      hasUnresolved
        ? `[Collab status · "${t.title}"] Max review rounds reached; Plan FROZEN WITH UNRESOLVED OBJECTIONS (${unresolvedNotes.length} unresolved: ${unresolvedNotes.join(' | ')}). Lead Worker "${lead.name}" is mobilizing execution and must address them.`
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
        const wtPath = w.worktree?.path
        if (!wtPath || !existsSync(wtPath)) continue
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
      // Explicit verdicts only (F5): with no Verifier member there is nobody who
      // can submit a verdict, so the run blocks in verify phase rather than
      // completing with a default pass. (Unreachable in normal launches — a
      // verifier is always created — but never silently pass.)
      this.post(rec, {
        from: 'system',
        kind: 'system',
        channel: 'workroom',
        text: 'Phase 9 blocked: no Independent Verifier member exists, so no explicit verdict can be recorded. The run cannot complete without a collab_submit_verdict.'
      })
      this.enqueueLeadNotice(
        rec,
        `[Collab status · "${t.title}"] Blocked in Phase 9 (verify): no Independent Verifier member exists to submit a verdict.`,
        true
      )
      this.touch(rec)
      return
    }
    if (integrationDir && t.integrationBranch) {
      verifier.worktree = { path: integrationDir, branch: t.integrationBranch }
    }

    const changedSummary = mobilized
      .map((m) => `- **${m.name}** (\`${m.agentId}\`): ${m.files.length ? m.files.map((f) => `${f.path} (+${f.added}/-${f.removed})`).join(', ') : 'no file diffs recorded'} — ${(m.report ?? '').slice(0, 8_000)}`)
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
    // Explicit verdicts only (F5): a missing verdict blocks completion — never
    // default to pass and never infer one. This is a safety net; the verify
    // gate in advanceCollabIfReady and onCollabTurnEnd already refuse to call
    // this without an explicit collab_submit_verdict.
    const verdict = t.verifierVerdict
    if (!verdict) {
      t.collabPhase = 'verify'
      t.boardOwner = 'runtime'
      this.post(rec, {
        from: 'system',
        kind: 'verdict',
        channel: 'system',
        text: 'Phase 9 blocked: no explicit verifier verdict was submitted. Completion requires collab_submit_verdict (VERIFIED or GAPS_FOUND) from the Independent Verifier — resume the verifier if needed.'
      })
      this.enqueueLeadNotice(
        rec,
        `[Collab status · "${t.title}"] Blocked in Phase 9 (verify): no explicit verifier verdict. Completion requires collab_submit_verdict from the Independent Verifier.`,
        true
      )
      this.touch(rec)
      return
    }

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
    // A verifier's report is evidence of review, not a host-observed pass of
    // every acceptance check. Keep per-item integration state intact.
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
      text: `Phase 10 Complete — Verifier reported ${verdict.passed ? 'a pass' : 'unresolved gaps'}. ${verdict.summary}`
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
    const verifier = t.members.find((m) => m.collabRole === 'verifier')
    const reportSections = t.members.map((m) => {
      const files = m.files.length
        ? m.files.map((f) => `${f.path} (+${f.added}/-${f.removed})`).join(', ')
        : 'no file diffs recorded'
      const parts = [`### ${m.name} (\`${m.agentId}\` · ${m.collabRole ?? m.role}) — ${m.status}`, `Files: ${files}`]
      parts.push(m.report ? m.report : 'No final report recorded.')
      if (m.dossier && m.dossier !== m.report) parts.push(`--- Area Dossier (audit) ---\n${m.dossier}`)
      return parts.join('\n')
    })
    return [
      `[Collaborative Run Complete · "${t.title}" (${t.teamId})]`,
      `• Goal: ${t.goal}`,
      `• ${this.budgetLine(rec)}`,
      `• Lifecycle: Triage → Audit (${workers.length} dossiers) → Council → Worker Review (${t.reviewRound ?? 1} round(s)${t.planFrozenWithObjections ? ', frozen WITH UNRESOLVED OBJECTIONS' : ' to 100% ACK'}) → Freeze → Mobilize (Lead: ${lead?.name ?? 'n/a'}) → Execution (${mobilized.length} joined) → Merge Train (\`${t.integrationBranch}\`) → Independent Verifier.`,
      `• Files Modified (${allFiles.length}): ${allFiles.length > 0 ? allFiles.join(', ') : 'none'}`,
      `• Lead Worker Summary:\n${lead?.report ?? 'No report recorded.'}`,
      ...(t.planFrozenWithObjections ? [`• Unresolved objections at freeze: ${t.planFrozenWithObjections.unresolved.join(' | ')}`] : []),
      `• Independent Verifier Verdict: ${t.verifierVerdict?.passed === true ? 'REPORTED PASS' : 'GAPS NOTED'} — ${t.verifierVerdict?.summary ?? 'No explicit verdict recorded.'}`,
      ...(verifier?.report && verifier.report !== t.verifierVerdict?.summary ? [`• Independent Verifier Report:\n${verifier.report}`] : []),
      '',
      '## Full Agent Reports (deep context)',
      ...reportSections,
      '',
      'Worker and verifier reports are claims, not runtime proof. Check the integrated result before claiming success.'
    ].join('\n')
  }

  private checkFinished(rec: TeamRec): void {
    const t = rec.t
    if (t.status !== 'running' || rec.verifying) return
    if (!t.members.every((m) => isTerminalMemberStatus(m.status))) return
    // Default-mode verification (F3/F10): before the team is marked done,
    // verify every member that reported done — re-read its changed files,
    // run its verify_command, and compare the diff against its brief/owns.
    // The team stays `running` (with `rec.verifying` guarding re-entry)
    // until verification finishes; `finishTeam` then marks it done.
    // Collaborative Mode keeps its own Phase 9 verifier and skips this.
    // A team with no member that reported done has nothing to verify.
    if (
      t.mode !== 'collaborative' &&
      !t.defaultVerification &&
      t.members.some((m) => m.status === 'done')
    ) {
      rec.verifying = true
      this.runDefaultVerification(rec).catch((err) => swallow(err, 'team.default_verification_failed', { teamId: t.teamId }))
      return
    }
    this.finishTeam(rec)
  }

  /** Mark the team done/failed/cancelled once every member is terminal (and, in default mode, verified). */
  private finishTeam(rec: TeamRec): void {
    const t = rec.t
    if (t.status !== 'running') return
    const failed = t.members.filter((m) => m.status === 'failed').length
    const cancelled = t.members.filter((m) => m.status === 'cancelled').length
    t.status = failed > 0 ? 'failed' : cancelled === t.members.length ? 'cancelled' : 'done'
    t.endedAt = this.now()
    const v = t.defaultVerification
    this.postSystem(
      rec,
      `Team ${t.status}: ${t.members.filter((m) => m.status === 'done').length}/${t.members.length} agents done.` +
        (v ? ` Default-mode verification: ${this.verificationOutcomeLabel(v.outcome)}.` : '')
    )
    this.flush(rec)
    this.emitNow(rec)
    for (const w of rec.waiters.splice(0)) w()
    log.info(`team ${t.teamId} ${t.status}`)
  }

  private verificationOutcomeLabel(outcome: DefaultTeamVerification['outcome']): string {
    switch (outcome) {
      case 'passed':
        return 'PASSED'
      case 'failed':
        return 'FAILED'
      case 'warnings':
        return 'PASSED WITH WARNINGS'
      case 'not_run':
        return 'NOT RUN'
    }
  }

  /**
   * Default-mode verification (F3/F10). Runs once, after the last member
   * goes terminal and before the team is marked done (see checkFinished).
   * Order: per done member (file re-read → verify_command → diff-vs-brief),
   * then — in worktree isolation — the unmerged-branch mergeability check.
   * The result is stored on the team + each member (persisted via team.json
   * through the normal view()/flush() path), posted on the board, and sent
   * to the lead as a lead notice; a failed verification is never presented
   * as a clean pass. Never leaves the team stuck `running`: any error is
   * recorded as a failed verification and the team still finishes.
   */
  private async runDefaultVerification(rec: TeamRec): Promise<void> {
    const t = rec.t
    const controller = new AbortController()
    rec.verificationController = controller
    const results: DefaultMemberVerification[] = []
    let branches: DefaultBranchCheck[] = []
    let errorNote: string | undefined
    try {
      for (const m of t.members) {
        if (m.status !== 'done') continue
        controller.signal.throwIfAborted()
        results.push(await this.verifyDefaultMember(rec, m, controller.signal))
      }
      controller.signal.throwIfAborted()
      if (t.isolation === 'worktree') branches = await this.checkDefaultBranches(rec)
    } catch (err) {
      errorNote = err instanceof Error ? err.message : String(err)
      log.warn(`team ${t.teamId}: default-mode verification errored`, errorNote)
    }
    rec.verificationController = undefined
    if (!this.teams.has(t.teamId)) return
    const outcome: DefaultTeamVerification['outcome'] = errorNote || controller.signal.aborted
      ? 'failed'
      : results.some((r) => r.outcome === 'failed')
        ? 'failed'
        : results.some((r) => r.outcome === 'warnings') || branches.some((b) => b.mergeable !== true)
          ? 'warnings'
          : 'passed'
    const summary = [
      `${results.length} member(s) verified: ${results.filter((r) => r.outcome === 'passed').length} passed, ` +
        `${results.filter((r) => r.outcome === 'warnings').length} with warnings, ` +
        `${results.filter((r) => r.outcome === 'failed').length} failed.`,
      ...(t.isolation === 'worktree'
        ? [
            `${branches.length} unmerged branch(es): ${branches.filter((b) => b.mergeable === true).length} merge cleanly, ` +
              `${branches.filter((b) => b.mergeable === false).length} conflict, ` +
              `${branches.filter((b) => b.mergeable === null).length} not checked.`
          ]
        : ['Shared isolation: no branches to merge — edits are already in the project tree.']),
      ...(errorNote ? [`Verification itself errored and stopped early: ${errorNote}`] : [])
    ]
    const verification: DefaultTeamVerification = {
      outcome,
      checkedAt: this.now(),
      isolation: t.isolation,
      members: results,
      branches,
      summary
    }
    t.defaultVerification = verification
    for (const r of results) {
      const m = t.members.find((x) => x.agentId === r.agentId)
      if (m) m.verification = r
    }
    const report = this.defaultVerificationReport(rec)
    this.post(rec, { from: 'system', kind: 'system', channel: 'system', text: report })
    this.enqueueLeadNotice(rec, report, true)
    rec.verifying = false
    this.touch(rec)
    this.finishTeam(rec)
  }

  /**
   * Verify one member that reported done. Checks, in order:
   * 1. Re-read every file in its recordChange list — same node:fs re-read
   *    `fileDiff` uses (stat + size-capped read, resolved against the
   *    member's root: its worktree, else the project root). There is no
   *    programmatic file-read seam in the runtime — the collab verifier is
   *    an agent that reads files with its own tools — so this reuses the
   *    service's own read path instead of inventing one.
   * 2. Authorize its verify_command under the workspace policy before using
   *    `runShellCommand` with a 120 s timeout in the member's root, refused
   *    when it matches FORBIDDEN_GIT. No verify_command given ⇒ recorded
   *    as "no verify command given", never invented.
   * 3. Compare the diff against the brief/owns: expected files never
   *    touched, files changed outside owns/granted, undeclared cross-file
   *    changes (reusing recordChange's cross/declared flags), zero files.
   * Outcome: `failed` when the verify command ran and failed (or was
   * refused as unsafe); `warnings` when any mismatch warning fired; else
   * `passed`. Acceptance prose is recorded for the lead — it is not
   * machine-checked.
   */
  private async verifyDefaultMember(rec: TeamRec, m: MemberRec, signal: AbortSignal): Promise<DefaultMemberVerification> {
    const t = rec.t
    const root = this.memberRoot(t, m)
    const warnings: string[] = []
    const unfinished: string[] = []
    const filesChecked: DefaultMemberVerification['filesChecked'] = []
    for (const f of m.files) {
      const abs = path.resolve(root, f.path)
      const entry: DefaultMemberVerification['filesChecked'][number] = {
        path: f.path,
        exists: false,
        bytes: 0,
        empty: false,
        cross: f.cross,
        declared: f.declared
      }
      if (!isWithin(root, abs)) {
        // recordChange already confines paths to the member root; this is a defence only.
        entry.note = 'outside the member root — not re-read'
        warnings.push(`"${f.path}" is outside the member's working root and was not re-read.`)
        unfinished.push(`"${f.path}" could not be re-read (outside the working root)`)
        filesChecked.push(entry)
        continue
      }
      try {
        const s = await stat(abs)
        if (!s.isFile()) {
          entry.note = 'not a regular file'
          warnings.push(`"${f.path}" is not a regular file on disk.`)
        } else {
          entry.exists = true
          entry.bytes = s.size
          if (s.size === 0) {
            entry.empty = true
            if (f.added > 0) warnings.push(`"${f.path}" is empty on disk though ${f.added} line(s) were recorded as added.`)
          } else if (s.size <= MAX_DIFF_SIDE) {
            const content = await readFile(abs, 'utf8')
            if (content.trim().length === 0) {
              entry.empty = true
              if (f.added > 0) warnings.push(`"${f.path}" contains only whitespace though ${f.added} line(s) were recorded as added.`)
            }
          } else {
            entry.note = `too large to re-read fully (${s.size.toLocaleString()} bytes) — existence and size checked only`
          }
        }
      } catch (err) {
        swallow(err, 'team.verify_file_stat_failed', { path: f.path })
        entry.note = 'no longer exists on disk'
        warnings.push(`"${f.path}" was recorded as changed but no longer exists on disk (deleted or moved?).`)
        unfinished.push(`"${f.path}" is gone — re-check what happened to it`)
      }
      filesChecked.push(entry)
    }

    // Diff vs brief/owns.
    const changed = m.files.map((f) => f.path)
    if (changed.length === 0) {
      warnings.push('Reported done but changed no project files.')
      unfinished.push('No project files were changed — nothing to verify against the brief')
    }
    const expected = (m.expectedFiles ?? []).map((f) => normalizeOwnershipPath(f)).filter(Boolean)
    const missingExpected = expected.filter(
      (e) => !changed.some((c) => normalizeOwnershipPath(c) === e || matchesPattern(e, normalizeOwnershipPath(c)))
    )
    if (missingExpected.length > 0) {
      warnings.push(`Expected file(s) never touched: ${missingExpected.join(', ')}.`)
      unfinished.push(`Expected file(s) never touched: ${missingExpected.join(', ')}`)
    }
    const unscoped = t.allowUnscopedWrites === true
    const unexpected = m.files.filter((f) => {
      if (unscoped) return false
      const n = normalizeOwnershipPath(f.path)
      if (m.owns.some((p) => matchesPattern(p, n))) return false
      if (m.granted.some((g) => matchesPattern(g, n) || normalizeOwnershipPath(g) === n)) return false
      return true
    })
    for (const f of unexpected) {
      warnings.push(
        f.cross
          ? `Changed "${f.path}" without declaring it — owned by ${t.members.find((x) => x.agentId === f.owner)?.name ?? f.owner ?? 'another member'}.`
          : `Changed "${f.path}", which is outside its owns (${m.owns.length ? m.owns.join(', ') : 'owns nothing'}) and was never declared.`
      )
      unfinished.push(`"${f.path}" changed outside its brief/owns — confirm the change belongs here`)
    }

    // Acceptance / verify_command from the structured brief.
    const verifyCommand = m.verifyCommand?.trim() || undefined
    let verifyResult: DefaultMemberVerification['verifyResult']
    if (!verifyCommand) {
      verifyResult = { ran: false, ok: false, output: '', reason: 'no verify command given' }
      warnings.push('No verify command was given in the brief — no acceptance check was run.')
      unfinished.push('No verify command given — acceptance checks were not run')
    } else if (FORBIDDEN_GIT.test(verifyCommand)) {
      verifyResult = {
        ran: false,
        ok: false,
        output: '',
        reason: 'verify command refused: subagents never change git state (commit, push, pull, reset, …) — the owner reviews and commits'
      }
      unfinished.push('Verify command refused (git mutation) — acceptance checks were not run')
    } else {
      const approved = this.deps.approveVerifyCommand && !signal.aborted
        ? await this.deps.approveVerifyCommand(verifyCommand, root, {
            workspace: t.workspace, taskId: t.parentRunId, toolId: `verify:${t.teamId}:${m.agentId}`, signal
          }).catch((err) => {
            swallow(err, 'team.verify_approval_failed', { agentId: m.agentId })
            return false
          })
        : false
      if (!approved || signal.aborted) {
        verifyResult = {
          ran: false,
          ok: false,
          output: '',
          reason: 'verify command refused: approval denied, unavailable or cancelled'
        }
        unfinished.push('Verify command was not approved — acceptance checks were not run')
      } else {
        const res = await runShellCommand(root, verifyCommand, DEFAULT_VERIFY_TIMEOUT_MS, signal)
        const output = `${res.stdout}\n${res.stderr}`.trim().slice(-MAX_VERIFY_OUTPUT_CHARS)
        verifyResult = {
          ran: true,
          ok: res.ok,
          ...(res.exitCode !== null ? { exitCode: res.exitCode } : {}),
          ...(res.timedOut ? { timedOut: true } : {}),
          output,
          ...(res.ok
            ? {}
            : {
                reason: res.timedOut
                  ? `verify command timed out after ${DEFAULT_VERIFY_TIMEOUT_MS / 1000}s`
                  : `verify command exited with code ${res.exitCode ?? 'unknown'}`
              })
        }
        if (!res.ok) {
          unfinished.push(`Verify command failed (${verifyResult.reason}) — fix the failure or re-run it before trusting this member's work`)
        }
      }
    }
    const outcome: DefaultMemberVerification['outcome'] =
      (verifyResult.ran && !verifyResult.ok) ||
      (verifyCommand !== undefined && (FORBIDDEN_GIT.test(verifyCommand) || verifyResult.reason?.startsWith('verify command refused:')))
        ? 'failed'
        : warnings.length > 0
          ? 'warnings'
          : 'passed'
    return {
      agentId: m.agentId,
      name: m.name,
      outcome,
      checkedAt: this.now(),
      filesChecked,
      unexpectedFiles: unexpected.map((f) => f.path),
      missingExpectedFiles: missingExpected,
      warnings,
      unfinished,
      ...(m.acceptance ? { acceptance: m.acceptance } : {}),
      ...(verifyCommand ? { verifyCommand } : {}),
      ...(verifyResult ? { verifyResult } : {})
    }
  }

  /**
   * Worktree isolation only: list every member's unmerged branch and check
   * whether it merges cleanly into the current HEAD — using the same `git
   * merge --no-ff` the collab Merge Train uses, but `--no-commit` inside a
   * throwaway worktree under the team folder, so nothing is committed, no
   * branch is moved, and the project tree is untouched. The scratch
   * worktree is removed afterwards. Uncommitted edits in the member's
   * worktree are NOT on the branch, so they are listed separately and are
   * not covered by the merge check. Default mode never auto-merges: the
   * branches are reported and promotion stays the owner's job.
   */
  private async checkDefaultBranches(rec: TeamRec): Promise<DefaultBranchCheck[]> {
    const t = rec.t
    const out: DefaultBranchCheck[] = []
    const repoOk = Boolean(t.projectRoot && existsSync(path.join(t.projectRoot, '.git')))
    for (const m of t.members) {
      if (!m.worktree) continue
      const entry: DefaultBranchCheck = {
        agentId: m.agentId,
        name: m.name,
        branch: m.worktree.branch,
        mergeable: null,
        mergeCheck: '',
        uncommittedFiles: []
      }
      if (!repoOk || !t.projectRoot) {
        entry.mergeCheck = 'merge check not run — no git repository at the project root'
        out.push(entry)
        continue
      }
      const projectRoot = t.projectRoot
      const st = await runGit(m.worktree.path, ['status', '--porcelain'])
      if (st.ok) {
        entry.uncommittedFiles = st.stdout
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(0, 50)
      }
      const rev = await runGit(projectRoot, ['rev-parse', '--verify', m.worktree.branch])
      if (!rev.ok) {
        entry.mergeCheck = `merge check not run — branch "${m.worktree.branch}" does not exist in the repository`
        out.push(entry)
        continue
      }
      const scratch = path.join(t.dir, DEFAULT_MERGE_CHECK_DIR)
      if (existsSync(scratch)) {
        await runGit(projectRoot, ['worktree', 'remove', '--force', scratch])
        if (existsSync(scratch)) {
          try {
            rmSync(scratch, { recursive: true, force: true })
          } catch (err) {
            swallow(err, 'team.scratch_cleanup_failed', { scratch })
          }
        }
      }
      const add = await runGit(projectRoot, ['worktree', 'add', '--detach', scratch, 'HEAD'])
      if (!add.ok) {
        entry.mergeCheck = `merge check not run — could not create a scratch worktree: ${(add.stderr || add.stdout).trim().slice(0, 300)}`
        out.push(entry)
        continue
      }
      try {
        const merge = await runGit(scratch, [
          '-c',
          'user.name=Codexa',
          '-c',
          'user.email=codexa@local',
          'merge',
          '--no-commit',
          '--no-ff',
          m.worktree.branch
        ])
        if (merge.ok) {
          await runGit(scratch, ['merge', '--abort'])
          entry.mergeable = true
          entry.mergeCheck = 'merges cleanly into the current HEAD (checked in a throwaway worktree; nothing was committed or merged)'
        } else {
          await runGit(scratch, ['merge', '--abort'])
          entry.mergeable = false
          entry.mergeCheck = `CONFLICTS with the current HEAD — merge it by hand and resolve: ${(merge.stderr || merge.stdout).trim().slice(0, 600)}`
        }
      } finally {
        await runGit(projectRoot, ['worktree', 'remove', '--force', scratch])
        await runGit(projectRoot, ['worktree', 'prune'])
      }
      out.push(entry)
    }
    return out
  }

  /** One member's verification, as report lines (shared by reportFor, check_subagents and the lead notice). */
  private verificationLinesForMember(v: DefaultMemberVerification): string[] {
    const lines = [
      `Verification: ${v.outcome === 'passed' ? 'PASSED' : v.outcome === 'failed' ? 'FAILED' : 'PASSED WITH WARNINGS'}`,
      `  Files re-read (${v.filesChecked.length}): ${
        v.filesChecked.length
          ? v.filesChecked.map((f) => `${f.path}${f.exists ? (f.empty ? ' (empty!)' : '') : ' (MISSING)'}`).join(', ')
          : 'none — member changed no files'
      }`
    ]
    if (v.verifyCommand) {
      const r = v.verifyResult
      lines.push(
        r?.ran
          ? `  Verify command \`${v.verifyCommand}\`: ${r.ok ? `passed (exit ${r.exitCode ?? 0})` : `FAILED (${r.reason ?? `exit ${r.exitCode ?? '?'}`})`}${
              r.output ? `\n${r.output.slice(0, 1500)}` : ''
            }`
          : `  Verify command \`${v.verifyCommand}\`: not run — ${r?.reason ?? 'unknown reason'}`
      )
    } else {
      lines.push('  Verify command: no verify command given — no acceptance check was run (none was invented).')
    }
    if (v.acceptance) lines.push(`  Acceptance (from the brief — prose, not machine-checked): ${v.acceptance.slice(0, 500)}`)
    for (const w of v.warnings) lines.push(`  ⚠ MISMATCH WARNING: ${w}`)
    if (v.unfinished.length > 0) lines.push(`  Unfinished: ${v.unfinished.join('; ')}`)
    return lines
  }

  /** Unmerged-branch lines (shared by reportFor, check_subagents and the lead notice). */
  private verificationBranchLines(v: DefaultTeamVerification): string[] {
    return v.branches.map((b) => {
      const state = b.mergeable === true ? 'merges cleanly into HEAD' : b.mergeable === false ? 'CONFLICTS with HEAD' : 'merge check not run'
      const uncommitted =
        b.uncommittedFiles.length > 0
          ? ` — ${b.uncommittedFiles.length} uncommitted file(s) in the worktree (not on the branch, not covered by the merge check): ${b.uncommittedFiles
              .slice(0, 10)
              .join(', ')}`
          : ''
      return `- ${b.name}: branch \`${b.branch}\` — ${state}. ${b.mergeCheck}${uncommitted} (NOT auto-merged in default mode — the owner merges it.)`
    })
  }

  /** The full default-mode verification report sent to the lead (board + leadInbox) at team completion. */
  private defaultVerificationReport(rec: TeamRec): string {
    const t = rec.t
    const v = t.defaultVerification
    if (!v) return ''
    const lines = [
      `[Default-mode verification · "${t.title}" (${t.teamId}) — ${this.verificationOutcomeLabel(v.outcome)}]`,
      t.isolation === 'shared'
        ? 'Shared isolation: edits are already in the project tree, so there is no merge step — verification re-read the changed files, ran each member\'s verify command, and flagged mismatches against the brief/owns.'
        : 'Worktree isolation: each member worked on its own branch. Branches are NOT auto-merged in default mode — the owner merges them (promoteIntegration is collab-only); mergeability was checked in a throwaway worktree and is reported below.',
      ''
    ]
    for (const mv of v.members) {
      lines.push(`## ${mv.name} — ${this.verificationOutcomeLabel(mv.outcome)}`)
      lines.push(...this.verificationLinesForMember(mv))
      lines.push('')
    }
    for (const m of t.members) {
      if (m.status === 'done') continue
      lines.push(`## ${m.name} — not verified (did not report done; status: ${m.status}${m.error ? ` — ${m.error}` : ''})`)
      lines.push('')
    }
    if (v.branches.length > 0) {
      lines.push('Unmerged worktree branches:')
      lines.push(...this.verificationBranchLines(v))
      lines.push('')
    }
    lines.push(...v.summary)
    return lines.join('\n')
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
      this.attemptLeadWake(rec).catch((err) => swallow(err, 'team.lead_wake_failed', { teamId: rec.t.teamId }))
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

    const failedOrCancelled = t.members.filter((m) => isResumableMemberStatus(m.status) || m.status === 'blocked')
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
      return workers.filter((w) => !w.reviewVote || w.reviewVote === 'UNVOTED')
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

    // F2 — a spent budget is never reset by plain resume. The team was
    // wound down when the budget exhausted; resuming would re-spend it. The
    // lead can raise the ceiling or remove the limit with set_team_budget,
    // which clears the exhausted state and resumes the stopped agents in
    // their own sessions (from where they left off).
    if (this.isBudgetExhausted(rec)) {
      return {
        ok: false,
        message: `Team budget exhausted (${this.budgetLine(rec)}). Resume cannot restart this team — raise the ceiling or remove the limit with set_team_budget (pass resume: true, or call resume_subagents after it) to continue from where the agents stopped; otherwise launch a new team if the work still needs doing.`,
        resumedCount: 0
      }
    }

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
      // F8 — watchdog-blocked members are resumable, like failed/cancelled
      // ones: resume continues them in their own session from where they
      // left off ("don't redo, re-check state first").
      targetAgents = t.members.filter((m) => isResumableMemberStatus(m.status) || m.status === 'holding' || m.status === 'blocked')
    }

    if (targetAgents.length === 0) {
      return { ok: false, message: 'No stopped or failed agents to resume.', resumedCount: 0 }
    }

    let resumedCount = 0
    let restoredHolding = 0
    let busy = t.members.filter((x) => this.isMemberBusy(x)).length
    for (const m of targetAgents) {
      if (this.isMemberBusy(m)) continue
      const oldStatus = m.status
      const oldError = m.error

      // A collaborative member that was only holding/pending when a budget stop
      // cancelled it returns to that held stage instead of being woken to run a
      // turn out of phase; pump()/advanceCollabIfReady() then drives the phase.
      if (t.mode === 'collaborative' && m.budgetPausedFrom) {
        const paused = m.budgetPausedFrom
        m.budgetPausedFrom = undefined
        m.error = undefined
        m.stopping = false
        m.resumable = false
        m.verification = undefined
        m.watchdogBlockedAt = undefined
        m.watchdogAdvanceNoted = undefined
        m.endedAt = undefined
        if (t.status !== 'running') {
          t.status = 'running'
          t.endedAt = undefined
          t.defaultVerification = undefined
        }
        if (paused.status === 'holding') {
          m.status = 'holding'
          if (paused.holdState) m.holdState = paused.holdState
          m.stage = paused.stage
          m.queuedPrompt = paused.queuedPrompt
        } else {
          m.status = 'pending'
          m.stage = paused.stage
          m.queuedPrompt = paused.queuedPrompt
        }
        resumedCount++
        restoredHolding++
        continue
      }

      m.budgetPausedFrom = undefined
      m.error = undefined
      m.stopping = false
      m.resumable = false
      // Resuming invalidates this member's default-mode verification (F3/F10).
      m.verification = undefined
      // F8 — resuming clears the watchdog state; startMember clears it too,
      // but a member queued for a free slot must not look blocked meanwhile.
      m.watchdogBlockedAt = undefined
      m.watchdogAdvanceNoted = undefined
      if (t.status !== 'running') {
        t.status = 'running'
        t.endedAt = undefined
        // Reopening a finished team invalidates its default-mode
        // verification (F3/F10): the next completion re-verifies.
        t.defaultVerification = undefined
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
      if (busy >= this.maxParallelFor(rec)) {
        m.status = 'pending'
        m.stage = 'queued'
        m.queuedPrompt = resumePrompt
        continue
      }
      busy++
      m.status = 'running'
      m.stage = 'resuming'
      this.startMember(rec, m, resumePrompt).catch((err) => swallow(err, 'team.resume_member_failed', { agentId: m.agentId }))
    }

    if (restoredHolding > 0) this.pump(rec)
    this.touch(rec)
    const msg = `Resumed ${resumedCount} agent${resumedCount === 1 ? '' : 's'} in team "${t.title}".`
    log.info(msg, { teamId: t.teamId })
    return { ok: true, message: msg, resumedCount }
  }

  /**
   * Change a team's budget ceilings mid-run (raise, lower, remove a limit, or
   * switch to unlimited). A budget-exhausted team whose new ceilings leave
   * headroom has its exhausted state cleared; by default (`resume !== false`)
   * the members that were stopped are then resumed in their OWN sessions, so
   * all their context and progress is kept — they continue where they stopped.
   */
  async adjustBudget(
    teamId: string,
    patch: AdjustTeamBudgetInput
  ): Promise<{ ok: boolean; message: string; resumedCount: number }> {
    let rec = this.teams.get(teamId)
    if (!rec) {
      for (const w of TEAM_WORKSPACES) this.loadWorkspace(w)
      rec = this.teams.get(teamId)
    }
    if (!rec) return { ok: false, message: 'No such team.', resumedCount: 0 }
    const t = rec.t
    const unlimited = patch.unlimited === true
    if (!unlimited && patch.teamTokenBudget === undefined && patch.teamStepBudget === undefined) {
      return {
        ok: false,
        message: 'Provide team_token_budget and/or team_step_budget (0 = unlimited), or unlimited: true.',
        resumedCount: 0
      }
    }
    for (const [label, value] of [
      ['team_token_budget', patch.teamTokenBudget],
      ['team_step_budget', patch.teamStepBudget]
    ] as const) {
      if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
        return { ok: false, message: `${label} must be a non-negative integer (0 = unlimited).`, resumedCount: 0 }
      }
    }

    const b: NonNullable<TeamView['budget']> = t.budget ?? (t.budget = { maxTokens: 0, maxSteps: 0 })
    const wasExhausted = b.exhausted === true
    const prevTokens = b.maxTokens
    const prevSteps = b.maxSteps
    if (unlimited) {
      b.maxTokens = 0
      b.maxSteps = 0
    } else {
      if (patch.teamTokenBudget !== undefined) b.maxTokens = patch.teamTokenBudget
      if (patch.teamStepBudget !== undefined) b.maxSteps = patch.teamStepBudget
    }
    const changed = b.maxTokens !== prevTokens || b.maxSteps !== prevSteps
    const spent = this.teamSpent(rec)
    const tokenOver = b.maxTokens > 0 && spent.tokens >= b.maxTokens
    const stepOver = b.maxSteps > 0 && spent.steps >= b.maxSteps
    if (tokenOver || stepOver) {
      // Still over a ceiling (e.g. the new ceiling is below what was already spent).
      b.exhausted = true
      b.exhaustedBy = tokenOver ? 'tokens' : 'steps'
      b.exhaustedAt = b.exhaustedAt ?? this.now()
    } else {
      b.exhausted = false
      delete b.exhaustedBy
      delete b.exhaustedAt
    }
    // Re-arm the 80% warning so it fires once against the new ceiling.
    if (changed) delete b.warnedAt80
    this.post(rec, {
      from: 'system',
      kind: 'system',
      channel: 'system',
      text: `Team budget updated: ${this.budgetLine(rec)}.`
    })
    this.touch(rec)

    if (b.exhausted) {
      return {
        ok: false,
        message: `Budget updated (${this.budgetLine(rec)}), but the team is still over its ceiling (${b.exhaustedBy}). Raise it further, or pass unlimited: true, to resume.`,
        resumedCount: 0
      }
    }

    let resumedCount = 0
    let resumeNote = ''
    if (wasExhausted) {
      if (patch.resume === false) {
        resumeNote =
          ' Stopped members were NOT resumed (resume: false). Their sessions are kept — call resume_subagents or set_team_budget again with resume: true to continue.'
      } else {
        const res = await this.resume({ teamId, by: patch.by ?? 'orchestrator' })
        resumedCount = res.resumedCount
        resumeNote = res.ok ? ` ${res.message}` : ` Auto-resume did not run: ${res.message}`
        if (res.ok) this.pump(rec)
      }
    }
    log.info(`team ${t.teamId} budget adjusted`, { maxTokens: b.maxTokens, maxSteps: b.maxSteps, wasExhausted, resumedCount })
    return { ok: true, message: `Budget updated (${this.budgetLine(rec)}).${resumeNote}`, resumedCount }
  }

  /** Stop a team (or one member). Pending/holding members are cancelled, running ones aborted. */
  cancel(teamId: string, agentId?: string, why = 'cancelled by the owner'): { ok: boolean; message: string } {
    const rec = this.teams.get(teamId)
    if (!rec) return { ok: false, message: 'No such team.' }
    let n = 0
    if (!agentId && rec.verificationController) {
      rec.verificationController.abort()
      n++
    }
    for (const m of rec.t.members) {
      if (agentId && m.agentId !== agentId && m.name.toLowerCase() !== agentId.toLowerCase()) continue
      // F8 — a watchdog-blocked member can be stopped too: it is not running,
      // but it is not finished either, and the owner must be able to end it.
      if (m.status === 'pending' || m.status === 'holding' || m.status === 'blocked') {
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
      // F3/F10 — a stale default-mode merge-check scratch worktree, if a
      // verification was interrupted before its finally-block removed it.
      const mergeCheckDir = path.join(t.dir, DEFAULT_MERGE_CHECK_DIR)
      if (existsSync(mergeCheckDir)) wtPaths.add(mergeCheckDir)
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
        this.noteActivity(rec, m)
        // F2 — steps are spend: a tool call can be the event that spends
        // the last step of the team budget, so check (and stop) here.
        this.checkBudgetAfterSpend(rec)
        return
      case 'tool_result':
        m.tools.delete(ev.toolId)
        m.activity = [...m.tools.values()].pop()
        this.noteActivity(rec, m)
        return
      case 'diff':
        this.noteActivity(rec, m)
        this.recordChange(rec, m, ev.path, ev.added, ev.removed)
        return
      case 'usage':
        if (ev.purpose) return
        m.tokens = { input: m.tokens.input + (ev.inputTokens || 0), output: m.tokens.output + (ev.outputTokens || 0) }
        this.noteActivity(rec, m)
        // F2 — tokens are spend: a usage event can be the event that spends
        // the last token of the team budget, so check (and stop) here. The
        // Orchestrator's per-run budget surfaces the same condition as
        // `context_exhausted`; the team stop reason reuses that wording.
        this.checkBudgetAfterSpend(rec)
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

  /** Keep an active parent model available to teams launched by that run. */
  setParentModel(taskId: string, model: string): void {
    const selected = String(model ?? '').trim()
    if (!taskId || !selected) return
    this.parentModels.delete(taskId)
    this.parentModels.set(taskId, selected)
    for (const rec of this.teams.values()) {
      if (rec.t.parentRunId !== taskId || rec.t.inheritedModel === selected) continue
      rec.t.inheritedModel = selected
      this.touch(rec)
    }
    // Parent runs are short-lived map entries; bounded pruning protects against
    // interrupted runs that never reach the normal cleanup path.
    while (this.parentModels.size > 1_000) {
      const oldest = this.parentModels.keys().next().value as string | undefined
      if (!oldest) break
      this.parentModels.delete(oldest)
    }
  }

  clearParentModel(taskId: string): void {
    this.parentModels.delete(taskId)
  }

  /** Current effective model policy for one member run. */
  modelFor(taskId: string): { model?: string; reasoningEffort?: ReasoningEffort } | null {
    const hit = this.memberOfRun(taskId)
    if (!hit) return null
    const { rec, m } = hit
    const model = m.requestedModel || rec.t.defaultModel || this.configuredSubagentModel() || this.parentModels.get(rec.t.parentRunId) || rec.t.inheritedModel
    const reasoningEffort = m.reasoningEffort ?? rec.t.defaultReasoningEffort
    return {
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {})
    }
  }

  /** The active provider's selectable chat models for lead-agent discovery. */
  async listAvailableModels(): Promise<ModelInfo[]> {
    if (!this.deps.listModels) return []
    try {
      const models = await this.deps.listModels()
      return models
        .filter((model) => !model.kind || model.kind === 'chat')
        .sort((a, b) => a.name.localeCompare(b.name))
    } catch (err) {
      log.warn('could not list subagent models', err)
      return []
    }
  }

  /** Set or clear a member's model override from the lead tool or owner UI. */
  async setMemberModel(
    memKey: string,
    agentTarget: string,
    model: string,
    reasoningEffort?: ReasoningEffort,
    teamIdFilter?: string
  ): Promise<{ ok: boolean; message: string }> {
    const selectedModel = String(model ?? '').trim()
    const inherit = !selectedModel || selectedModel.toLowerCase() === 'inherit' || selectedModel.toLowerCase() === 'default'
    if (!inherit) {
      const error = await this.validateModel(selectedModel)
      if (error) return { ok: false, message: error }
    }
    const sessionId = sessionIdForScopeKey(memKey)
    if (!sessionId && !teamIdFilter) {
      return { ok: false, message: 'Conversation scope is unavailable; refusing to change models across unrelated teams.' }
    }
    const teams = [...this.teams.values()].filter(
      (r) => (!sessionId || r.t.parentSessionId === sessionId) && (!teamIdFilter || r.t.teamId === teamIdFilter)
    )
    if (!teams.length) return { ok: false, message: 'No subagent teams found for this conversation.' }
    const target = String(agentTarget ?? '').trim()
    if (!target) return { ok: false, message: 'Specify a subagent name, id, or "all".' }
    let changed = 0
    const labels: string[] = []
    for (const rec of teams) {
      const members = target.toLowerCase() === 'all'
        ? rec.t.members
        : rec.t.members.filter((m) => m.agentId === target || m.name.toLowerCase() === target.toLowerCase() || m.agentId === slug(target, 24))
      for (const member of members) {
        if (inherit) {
          member.requestedModel = undefined
          member.modelSource = 'inherit'
        } else {
          member.requestedModel = selectedModel
          member.modelSource = 'explicit'
        }
        if (reasoningEffort !== undefined) member.reasoningEffort = reasoningEffort
        member.effectiveModel = inherit
          ? rec.t.defaultModel || this.configuredSubagentModel() || this.parentModels.get(rec.t.parentRunId) || rec.t.inheritedModel
          : selectedModel
        changed++
        labels.push(`${member.name} → ${member.effectiveModel ?? 'parent default'}${inherit ? ' (inherited)' : ''}`)
        this.post(rec, {
          from: 'orchestrator',
          to: member.agentId,
          kind: 'note',
          text: inherit
            ? 'Your model assignment was cleared. Use the parent/team model on your next generation step.'
            : `Your model has been changed to ${selectedModel}. Apply it at the next generation boundary; do not restart or discard current work.`
        })
      }
      if (members.length) this.touch(rec)
    }
    if (!changed) return { ok: false, message: `No member named "${target}" was found in this conversation's teams.` }
    return {
      ok: true,
      message: `Updated ${changed} subagent model assignment${changed === 1 ? '' : 's'}: ${labels.join('; ')}. Running members apply changes at their next model-call boundary.`
    }
  }

  /** Owner-facing model change scoped to one team; used by the drill-in selector. */
  async setMemberModelInTeam(
    teamId: string,
    agentId: string,
    model: string,
    reasoningEffort?: ReasoningEffort
  ): Promise<{ ok: boolean; message: string }> {
    const rec = this.teams.get(teamId)
    if (!rec || rec.deleted) return { ok: false, message: 'Team not found.' }
    return this.setMemberModel(rec.t.parentMemKey ?? '', agentId, model, reasoningEffort, teamId)
  }

  private configuredSubagentModel(): string {
    try {
      return String(this.deps.getSubagentModel?.() ?? '').trim()
    } catch {
      return ''
    }
  }

  private async validateModel(model: string): Promise<string | null> {
    if (!model) return null
    if (!this.deps.listModels) return null
    try {
      const models = await this.deps.listModels()
      if (!models.length) return null
      const match = models.find((item) => item.id === model && (!item.kind || item.kind === 'chat'))
      return match ? null : `Model "${model}" is not present in the active provider's chat-model list. Use a model id returned by listModels.`
    } catch (err) {
      log.warn('model validation could not load provider catalog', err)
      return null
    }
  }

  promptBlockFor(ctx: { taskId: string; workspace: WorkspaceId }): string {
    const hit = this.memberOfRun(ctx.taskId)
    return hit ? memberPrompt(hit.rec.t, hit.m) : ''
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
      // F13 — empty ownership defaults to NO-WRITE. When NO member in the team
      // declared file ownership globs (e.g. research/audit subagents), the old
      // code returned an empty allowed list — and `checkOwnership` treats an
      // empty allowed list as UNRESTRICTED, so the member could write anywhere
      // while its prompt said "do not modify the project". Now the member gets
      // the NO_PROJECT_WRITES sentinel (a pattern no real path matches), so
      // project writes are refused and only its private/team folders (the
      // exemptRoots below) stay writable. The ONLY escape is the explicit
      // launch-time opt-in `allowUnscopedWrites`, which restores the old
      // unrestricted behaviour and is recorded on the team + in the docs.
      const anyTeamOwns = rec.t.members.some((mem) => mem.owns.length > 0) || (rec.t.planItems?.length ?? 0) > 0
      const unscoped = rec.t.allowUnscopedWrites === true
      const allowed = unscoped
        ? []
        : [...(m.owns.length ? m.owns : [NO_PROJECT_WRITES]), ...plannedForMember, ...m.granted]
      // F15 — only the Lead may change shared interfaces without declaring.
      // Every other member gets `false`, so an interface/shared-file change
      // must go through `team_declare` (which, for a hot file or a file owned
      // by a running member, needs lead approval — see `memberDeclare`).
      // NOTE: this flag is currently record-only — `checkOwnership` and the
      // file tools do not read it — so it documents the policy in the
      // ownership record; the hot-file / running-owner approval gate above is
      // what enforces the declare path today.
      const isLead = m.agentId === rec.t.leadAgentId || m.collabRole === 'lead'
      return {
        taskId,
        agentId: m.agentId,
        allowedPaths: allowed,
        restrictedPaths: anyTeamOwns ? [] : peerRestricted,
        allowSharedInterfaceChanges: isLead,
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
    // F8 — a team_update is board activity: it resets the idle clock, so a
    // member that keeps reporting progress is never watchdog-blocked.
    this.noteActivity(rec, m)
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
    // F8 — posting on the board is activity: it resets the idle clock.
    this.noteActivity(rec, m)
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
      this.enqueueLeadNotice(rec, `Message from "${m.name}" (${kind}): ${text.slice(0, 16_000)}`, true)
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
    const decl = t.declarations.slice(-20).map((d) => {
      const status =
        d.status === 'pending'
          ? ` — ⏳ PENDING APPROVAL (${d.pendingReason ?? 'needs lead decision'}; do not edit yet)`
          : d.status === 'denied'
            ? ` — ✗ DENIED${d.decisionNote ? `: ${d.decisionNote}` : ''}`
            : ''
      return `- ${t.members.find((x) => x.agentId === d.agentId)?.name ?? d.agentId}: ${d.path} (${d.lines}) — ${d.reason}${status}`
    })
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
    // F14 — declarations that need approval do NOT grant immediately.
    // Instant-grant stays for the low-risk case (a file nobody owns that is
    // not hot). Approval is required when (a) the target is a shared hot
    // file (package.json, tsconfig.json, src/shared/ipc.ts, … — the same
    // rule that builds the team's hotFiles list), or (b) the target is owned
    // by a member that is currently running: granting while the owner is
    // mid-edit is exactly how two agents write conflicting content to one
    // file. A pending declaration grants NOTHING — the file stays restricted
    // (vetCall / the ownership guard refuse it) until the lead decides.
    const isHot = isHotFilePath(p) || (t.hotFiles ?? []).includes(p)
    const ownerRunning = Boolean(owner && this.isMemberBusy(owner))
    // A member declaring a file it already owns needs no approval: the
    // hot-file gate already exempts explicit ownership (see `vetCall`).
    const alreadyOwned = m.owns.some((pat) => matchesPattern(pat, p))
    const pendingReason = alreadyOwned
      ? undefined
      : isHot
        ? 'hot file'
        : ownerRunning
          ? `owned by ${owner!.name}, who is currently running`
          : undefined
    const decl: TeamDeclaration = {
      id: randomUUID().slice(0, 8),
      at: this.now(),
      agentId: m.agentId,
      path: p,
      lines: String(d.lines ?? '').trim().slice(0, 120) || 'unspecified',
      reason: reason.slice(0, 1000),
      ...(owner ? { owner: owner.agentId } : {}),
      ...(pendingReason
        ? { status: 'pending' as const, pendingReason }
        : { status: 'granted' as const })
    }
    t.declarations.push(decl)
    if (pendingReason) {
      // No grant. Tell the owner (or the lead, when the file is unowned-but-
      // hot) on the board AND wake the lead, so the decision is actionable
      // from check_subagents / FILE_OWNERSHIP.md / the Territory UI.
      this.post(rec, {
        from: m.agentId,
        ...(owner ? { to: owner.agentId } : { to: t.leadAgentId ?? 'orchestrator' }),
        kind: 'declare',
        ...(t.mode === 'collaborative' ? { channel: 'workroom' as const } : {}),
        text:
          `Declaration AWAITING APPROVAL (${decl.id}): I want to change ${p} (${decl.lines}): ${decl.reason} ` +
          `— this is a ${pendingReason}, so I cannot edit it yet. Lead: approve with team_approve_declaration (declaration_id: "${decl.id}") or deny with team_reject_declaration.`,
        path: p,
        lines: decl.lines
      })
      this.enqueueLeadNotice(
        rec,
        `Declaration awaiting your decision (${decl.id}): "${m.name}" wants to change ${p} (${decl.lines}) — ${decl.reason}. ` +
          `It is a ${pendingReason}. Approve with team_approve_declaration or deny with team_reject_declaration (declaration_id: "${decl.id}").`,
        true
      )
      this.touch(rec)
      return (
        `Declaration recorded as PENDING (${decl.id}) — not granted yet. ${p} is a ${pendingReason}. ` +
        `The ${owner ? `owner (${owner.name}) and the lead` : 'lead'} have been asked to decide; ` +
        `do NOT edit ${p} until team_approve_declaration grants it (check team_read for the decision).`
      )
    }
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
    this.touch(rec)
    return `Declared. You may now edit ${p}; ${owner ? `${owner.name} has been told` : 'recorded'} in FILE_OWNERSHIP.md.`
  }

  /**
   * Lead-only decision on a PENDING declaration (F14), via the
   * `team_approve_declaration` / `team_reject_declaration` lead tools.
   * Members cannot call these (they are lead tools — see `allows()`).
   *
   * Approve: grants exactly that one file (pushed to the member's `granted`,
   * as an instant declaration does) and tells the member on the board.
   * Deny: leaves the file restricted and tells the member why. Either way
   * the decision is recorded on the declaration (FILE_OWNERSHIP.md /
   * team.json) so it is auditable.
   */
  decideDeclaration(
    memKey: string,
    declarationId: string,
    approve: boolean,
    note?: string,
    teamIdFilter?: string
  ): string {
    const sessionId = sessionIdForScopeKey(memKey)
    if (!sessionId && !teamIdFilter) {
      return 'Conversation scope is unavailable; refusing to change models across unrelated teams.'
    }
    const teams = [...this.teams.values()].filter(
      (r) => (!sessionId || r.t.parentSessionId === sessionId) && (!teamIdFilter || r.t.teamId === teamIdFilter)
    )
    if (teams.length === 0) return 'No subagent teams found for this conversation.'
    const id = String(declarationId ?? '').trim()
    if (!id) return 'Give the declaration_id from check_subagents (pending declarations list their id).'
    for (const rec of teams) {
      const t = rec.t
      const decl = t.declarations.find((x) => x.id === id)
      if (!decl) continue
      const member = t.members.find((x) => x.agentId === decl.agentId)
      const memberName = member?.name ?? decl.agentId
      if (decl.status === 'granted' || decl.status === undefined) {
        // `undefined` = recorded before declaration statuses existed (F14):
        // every declaration granted immediately then, so it is already granted.
        return `Declaration "${id}" (${decl.path}) was already granted — ${memberName} may already edit it.`
      }
      if (decl.status === 'denied') {
        return `Declaration "${id}" (${decl.path}) was already denied${decl.decisionNote ? ` (${decl.decisionNote})` : ''} — ${memberName} still may not edit it.`
      }
      const cleanNote = String(note ?? '').trim().slice(0, 500)
      decl.status = approve ? 'granted' : 'denied'
      decl.decidedAt = this.now()
      decl.decidedBy = 'orchestrator'
      if (cleanNote) decl.decisionNote = cleanNote
      if (approve) {
        if (member && !member.granted.includes(decl.path)) member.granted.push(decl.path)
        this.post(rec, {
          from: 'orchestrator',
          to: decl.agentId,
          kind: 'declare',
          text: `Approved: your declaration "${id}" for ${decl.path} (${decl.lines}) is granted — you may edit it now.${cleanNote ? ` Note from the lead: ${cleanNote}` : ''}`,
          path: decl.path,
          lines: decl.lines
        })
        this.touch(rec)
        return `Approved declaration "${id}": ${memberName} may now edit ${decl.path}.`
      }
      this.post(rec, {
        from: 'orchestrator',
        to: decl.agentId,
        kind: 'declare',
        text: `Denied: your declaration "${id}" for ${decl.path} (${decl.lines}) was refused${cleanNote ? ` — ${cleanNote}` : ''}. Do not edit ${decl.path}; record what needs to change there and let the owner apply it.`,
        path: decl.path,
        lines: decl.lines
      })
      this.touch(rec)
      return `Denied declaration "${id}": ${memberName} still may not edit ${decl.path}${cleanNote ? ` (${cleanNote})` : ''}.`
    }
    return `No declaration with id "${id}" in this conversation's teams. Use check_subagents to list pending declarations and their ids.`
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
    if (input.vote === 'UNVOTED' || !validVotes.includes(input.vote)) {
      // Explicit votes only (F4): an invalid or missing vote is refused, never
      // defaulted to ACK. The worker stays UNVOTED until it votes explicitly.
      // The `=== 'UNVOTED'` check also narrows `input.vote` below, so the
      // narrowed vote is assignable to recordWorkerReview's
      // `Exclude<CollabReviewVote, 'UNVOTED'>` parameter.
      return 'Refused: collab_review_plan requires an explicit vote (ACK, GAP, RISK, or OBJECT). No vote was recorded.'
    }
    const vote: Exclude<CollabReviewVote, 'UNVOTED'> = input.vote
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
    if (typeof input.passed !== 'boolean' || typeof input.summary !== 'string' || !input.summary.trim()) {
      return 'Refused: verdict requires a boolean passed value and a non-empty evidence summary.'
    }
    rec.t.verifierVerdict = {
      passed: input.passed,
      summary: input.summary.trim().slice(0, MAX_REPORT_CHARS),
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
    // F8 — checking the team also drives the watchdog: pump() only runs on
    // member events, so a member that went fully silent produces no pump
    // call at all. The lead inspecting the team (check_subagents) is the
    // other existing drive point — a stuck member is caught here at the
    // latest, instead of only when another member happens to finish.
    for (const rec of teams) if (rec.t.status === 'running') this.checkWatchdog(rec)
    const out: string[] = []
    for (const rec of teams) {
      const t = rec.t
      out.push(`=== Team "${t.title}" (${t.teamId}) — Status: ${t.status}${t.mode === 'collaborative' ? ` · Collaborative Phase: ${t.collabPhase ?? 'audit'} (Review Round ${t.reviewRound ?? 1})` : ''} ===`)
      out.push(`Goal: ${t.goal}`)
      out.push(`Folder: ${t.dir}`)
      // F2/F8 — budget spent vs ceiling (with the 80% / exhausted state)
      // and watchdog-blocked members, so check_subagents alone shows them.
      out.push(this.budgetLine(rec))
      // F3/F10 — default-mode verification outcome (per-member detail is
      // in the member loop below; branches follow it).
      if (t.defaultVerification) {
        const dv = t.defaultVerification
        out.push(`Verification (default mode): ${this.verificationOutcomeLabel(dv.outcome)} — ${dv.summary.join(' ')}`)
      }
      const watchdogBlocked = t.members.filter((m) => this.isWatchdogBlocked(m))
      for (const m of watchdogBlocked) {
        const idleMin = Math.max(
          0,
          Math.floor(((m.watchdogBlockedAt ?? this.now()) - (m.lastActivityAt ?? m.startedAt ?? this.now())) / 60_000)
        )
        out.push(
          `    Watchdog: ${m.name} blocked after ${idleMin} min idle — no tool call / team_update. Resume with resume_subagents, or stop with stop_subagents.`
        )
      }
      if (t.mode === 'collaborative') {
        out.push(`Board Authority: ${t.boardOwner ?? 'runtime'} · Chair: ${t.chairAgentId ?? '—'} · Lead Worker: ${t.leadAgentId ?? 'pending'}`)
        if (t.planFrozenWithObjections) {
          out.push(`Plan frozen WITH UNRESOLVED OBJECTIONS: ${t.planFrozenWithObjections.unresolved.join(' | ')}`)
        }
      }
      out.push(`Members (${t.members.length}):`)
      for (const m of t.members) {
        if (agentFilter && m.agentId !== agentFilter && m.name.toLowerCase() !== agentFilter.toLowerCase()) continue
        const resumable = isResumableMemberStatus(m.status) ? ' [resumable]' : ''
        out.push(`  • ${m.name} (${m.collabRole ? `${m.collabRole} · ` : ''}${m.role}): ${m.status}${resumable} — stage: ${m.stage}`)
        if (m.owns.length > 0) out.push(`    Owns: ${m.owns.join(', ')}`)
        if (m.reviewVote) out.push(`    Review vote: ${m.reviewVote}${m.reviewNote ? ` — ${m.reviewNote}` : ''}`)
        if (m.files.length > 0) out.push(`    Files changed (${m.files.length}): ${m.files.map((f) => f.path).join(', ')}`)
        // F3/F10 — default-mode verification for this member (files re-read,
        // verify command result, mismatch warnings, unfinished work).
        if (m.verification) {
          const mv = m.verification
          out.push(
            `    Verification: ${mv.outcome}${
              mv.verifyResult?.ran
                ? ` — verify command ${mv.verifyResult.ok ? 'passed' : `FAILED (${mv.verifyResult.reason ?? `exit ${mv.verifyResult.exitCode ?? '?'}`})`}`
                : mv.verifyCommand
                  ? ' — verify command not run'
                  : ' — no verify command given'
            }`
          )
          for (const w of mv.warnings) out.push(`      ⚠ ${w}`)
          if (mv.unfinished.length > 0) out.push(`      Unfinished: ${mv.unfinished.join('; ')}`)
        } else if (t.defaultVerification && m.status !== 'done') {
          out.push(`    Verification: not run — member did not report done (status: ${m.status}).`)
        }
        out.push(`    Tokens: ${((m.tokens.input || 0) + (m.tokens.output || 0)).toLocaleString()} (in ${(m.tokens.input || 0).toLocaleString()} / out ${(m.tokens.output || 0).toLocaleString()}) · tool calls: ${m.toolCalls}`)
        if (m.error) out.push(`    Error: ${m.error}`)
        if (m.report) out.push(`    Report: ${m.report}`)
      }
      if (t.defaultVerification && t.defaultVerification.branches.length > 0) {
        out.push('Unmerged worktree branches (default mode does NOT auto-merge — the owner merges them):')
        for (const b of this.verificationBranchLines(t.defaultVerification)) out.push(`  ${b}`)
      }
      if (rec.leadInbox.length > 0) {
        out.push(`Pending unread notices for you (${rec.leadInbox.length}):`)
        for (const n of rec.leadInbox) out.push(`  - ${n.content}`)
      }
      // F14 — pending declarations are the lead's actionable queue: each one
      // names the id the approve/reject tools need, so the lead can decide
      // from check_subagents alone.
      const pendingDecls = t.declarations.filter((d) => d.status === 'pending')
      if (pendingDecls.length > 0) {
        out.push(`Pending declarations awaiting YOUR decision (${pendingDecls.length}):`)
        for (const d of pendingDecls) {
          out.push(
            `  - "${d.id}": ${t.members.find((x) => x.agentId === d.agentId)?.name ?? d.agentId} wants ${d.path} (${d.lines}) — ${d.reason} [${d.pendingReason ?? 'needs approval'}]. ` +
              `Approve: team_approve_declaration (declaration_id: "${d.id}"); deny: team_reject_declaration (declaration_id: "${d.id}").`
          )
        }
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

  /**
   * Lead tool backing `set_team_budget`: raise/lower/remove a team's token or
   * step ceiling (or switch to unlimited) and auto-resume members stopped by
   * an exhausted budget. Applies to every team in this conversation unless
   * `teamIdFilter` names one.
   */
  async leadSetBudget(
    memKey: string,
    opts: {
      teamIdFilter?: string
      teamTokenBudget?: number
      teamStepBudget?: number
      unlimited?: boolean
      resume?: boolean
    }
  ): Promise<string> {
    const sessionId = sessionIdForScopeKey(memKey)
    const teams = [...this.teams.values()].filter(
      (r) => (!sessionId || r.t.parentSessionId === sessionId) && (!opts.teamIdFilter || r.t.teamId === opts.teamIdFilter)
    )
    if (teams.length === 0) return 'No subagent teams found for this conversation.'
    const results: string[] = []
    for (const rec of teams) {
      const res = await this.adjustBudget(rec.t.teamId, {
        ...(opts.teamTokenBudget !== undefined ? { teamTokenBudget: opts.teamTokenBudget } : {}),
        ...(opts.teamStepBudget !== undefined ? { teamStepBudget: opts.teamStepBudget } : {}),
        ...(opts.unlimited !== undefined ? { unlimited: opts.unlimited } : {}),
        ...(opts.resume !== undefined ? { resume: opts.resume } : {}),
        by: 'orchestrator'
      })
      const prefix = teams.length > 1 ? `Team "${rec.t.title}": ` : ''
      results.push(`${prefix}${res.message}`)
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
          budgetPausedFrom: _b,
          ...view
        } = m
        void _r
        void _l
        void _i
        void _t
        void _g
        void _q
        void _h
        void _b
        const effectiveModel =
          m.requestedModel || t.defaultModel || this.configuredSubagentModel() || this.parentModels.get(t.parentRunId) || t.inheritedModel
        return {
          ...view,
          ...(effectiveModel ? { effectiveModel } : {}),
          modelSource: m.requestedModel ? 'explicit' : t.defaultModel ? 'team' : this.configuredSubagentModel() ? 'configured' : 'inherit',
          ...(!m.reasoningEffort && t.defaultReasoningEffort ? { reasoningEffort: t.defaultReasoningEffort } : {}),
          // F8 — a watchdog-blocked member is resumable, like a failed one.
          resumable: isResumableMemberStatus(m.status) || m.status === 'blocked',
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
    } catch (err) {
      void err
      return
    }
    for (const s of sessions) {
      const teamsDir = path.join(sessionsDir, s, 'shared', 'teams')
      let ids: string[] = []
      try {
        ids = readdirSync(teamsDir)
      } catch (err) {
        void err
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
      } catch (err) {
        void err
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
        } catch (err) {
          void err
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
    } catch (err) {
      void err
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
    } catch (err) {
      void err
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
    const v = t.defaultVerification
    const lines = [
      `Team "${t.title}" ${t.status}: ${done}/${t.members.length} agents done.${v ? ` Default-mode verification: ${this.verificationOutcomeLabel(v.outcome)}.` : ''}`,
      this.budgetLine(rec),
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
      lines.push(m.report ? `Report:\n${m.report}` : 'No report.')
      if (m.verification) lines.push(...this.verificationLinesForMember(m.verification))
      else if (v && m.status !== 'done') lines.push('Verification: not run — member did not report done.')
      lines.push('')
    }
    if (v && v.branches.length > 0) {
      lines.push('Unmerged worktree branches (default mode does NOT auto-merge — the owner merges them):')
      lines.push(...this.verificationBranchLines(v))
      lines.push('')
    }
    const issues = t.board.filter((e) => (e.kind === 'issue' || e.kind === 'question') && !e.resolved).slice(-10)
    if (issues.length) {
      lines.push('Open issues / questions on the board:')
      for (const e of issues) lines.push(`- ${t.members.find((x) => x.agentId === e.from)?.name ?? e.from}: ${e.text}`)
    }
    const pendingDecls = t.declarations.filter((d) => d.status === 'pending')
    if (pendingDecls.length) {
      lines.push('Pending declarations awaiting the lead decision:')
      for (const d of pendingDecls) {
        lines.push(
          `- "${d.id}": ${t.members.find((x) => x.agentId === d.agentId)?.name ?? d.agentId} wants ${d.path} (${d.lines}) — ${d.reason} [${d.pendingReason ?? 'needs approval'}]`
        )
      }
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

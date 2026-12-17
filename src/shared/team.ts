import type { WorkspaceId } from './types'
import type { ReasoningEffort } from './settings'

/**
 * SUBAGENT TEAMS & COLLABORATIVE MODE — the shared contract between TeamService (main),
 * CollaborativeController, its tools, and every renderer surface (Composer mode picker,
 * launch card, read-only drill-in, Agent Territory).
 *
 * A team is launched by one parent ("orchestrator") run with `spawn_subagents` or
 * `launch_collaborative_team`. Its coordination lives on disk, inside the parent
 * session's own data area:
 *
 *   ~/.codexa/workspaces/<ws>/sessions/<session>/
 *     agents/<agentId>/                 ← each subagent's PRIVATE folder (holds DOSSIER.md)
 *     shared/teams/<teamId>/
 *       TASKS.md                        ← who does what, live status per task
 *       FILE_OWNERSHIP.md               ← who owns which files + declared cross-file edits
 *       BOARD.md                        ← the shared message board (channels, notes, reviews)
 *       CHANGES.md                      ← every file change, by agent
 *       PLAN.md                         ← (collaborative mode) council draft & frozen plan + work orders
 *       CONTRACTS.md                    ← (collaborative mode) lead worker interface pack & contracts
 *       DOSSIERS.md                     ← (collaborative mode) aggregated L1 area dossiers by squad
 *       team.json                       ← the machine-readable source of the docs
 */

/** Code workspace execution mode: normal (`default`) or multi-stage `collaborative`. */
export type CodeExecMode = 'default' | 'collaborative'

/** Lifecycle phases of a Collaborative Mode run (Code workspace only). */
export type CollabPhase =
  | 'triage'
  | 'audit'
  | 'report'
  | 'council'
  | 'review'
  | 'refine'
  | 'freeze'
  | 'mobilize'
  | 'execute'
  | 'integrate'
  | 'verify'
  | 'complete'

/** Specialized role within a Collaborative Mode run. */
export type CollabRole =
  | 'planner'
  | 'chair'
  | 'worker'
  | 'lead'
  | 'deputy'
  | 'sublead'
  | 'verifier'

/** Hold sub-state for agents waiting between collaborative phases. */
export type CollabHoldState =
  | 'active'
  | 'holding_dossier'
  | 'watching_council'
  | 'waiting_for_lead'
  | 'holding_silent'
  | 'mobilized'

/** Structured worker review vote during Phase 4 (Worker Review). `UNVOTED` is an
 * explicit recorded state — a worker that ends its review turn without calling
 * `collab_review_plan` — never an inferred vote, and never counted as ACK. */
export type CollabReviewVote = 'ACK' | 'GAP' | 'RISK' | 'OBJECT' | 'UNVOTED'

/** Typed shared-board channels in Collaborative Mode. */
export type TeamBoardChannel =
  | 'council'
  | 'review'
  | 'mobilize'
  | 'contracts'
  | 'workroom'
  | 'system'

export type TeamMemberStatus =
  | 'pending'
  | 'running'
  | 'holding'
  | 'blocked'
  | 'done'
  | 'failed'
  | 'cancelled'

export type TeamStatus = 'running' | 'done' | 'failed' | 'cancelled'
/** `shared`: work in the open project, ownership-enforced. `worktree`: an isolated git worktree per agent. */
export type TeamIsolation = 'shared' | 'worktree'

export interface TeamFileChange {
  /** Project-relative path. */
  path: string
  added: number
  removed: number
  edits: number
  lastAt: number
  /** The member that OWNS this path, when it is not the member that changed it. */
  owner?: string
  /** The change landed in another member's files. */
  cross: boolean
  /** That cross-file change was declared on the board before it was made. */
  declared: boolean
}

/** One file re-read during default-mode verification (F3/F10). */
export interface DefaultVerifiedFile {
  /** Project-relative path (as recorded by recordChange). */
  path: string
  /** The file still exists on disk under the member's root. */
  exists: boolean
  /** Bytes on disk (0 when missing). */
  bytes: number
  /** True when the file exists but is empty / whitespace-only. */
  empty: boolean
  /** The change landed in another member's files (from recordChange). */
  cross: boolean
  /** That cross-file change was declared before it was made. */
  declared: boolean
  /** Why this file needs a second look (missing, empty despite additions, too large to re-read, …). */
  note?: string
}

/** An unmerged worktree branch left behind by a default-mode member (F3/F10). */
export interface DefaultBranchCheck {
  agentId: string
  name: string
  branch: string
  /** Null when the merge check could not run (see mergeCheck). */
  mergeable: boolean | null
  /** Human-readable merge-check result. */
  mergeCheck: string
  /** Uncommitted files in the member's worktree — not on the branch, so not covered by the merge check. */
  uncommittedFiles: string[]
}

export type DefaultVerificationOutcome = 'passed' | 'failed' | 'warnings' | 'not_run'

/** Default-mode verification result for one member that reported done (F3/F10). */
export interface DefaultMemberVerification {
  agentId: string
  name: string
  outcome: Exclude<DefaultVerificationOutcome, 'not_run'>
  checkedAt: number
  /** Every file in the member's recordChange list, re-read from disk. */
  filesChecked: DefaultVerifiedFile[]
  /** Changed files outside the member's owns / granted paths (includes undeclared cross-file changes). */
  unexpectedFiles: string[]
  /** Brief files (expectedFiles) the member never touched. */
  missingExpectedFiles: string[]
  /** Mismatch warnings: zero files changed, undeclared cross-file edits, files outside owns/brief, missing expected files, no verify command. */
  warnings: string[]
  /** What is unfinished or was not checkable. */
  unfinished: string[]
  /** Acceptance criteria from the brief, recorded for the lead (prose is not machine-checked). */
  acceptance?: string
  /** The verify_command from the brief, when one was given. */
  verifyCommand?: string
  verifyResult?: {
    /** False when the check did not run (see reason). */
    ran: boolean
    ok: boolean
    exitCode?: number
    timedOut?: boolean
    /** Tail of combined stdout/stderr (truncated). */
    output: string
    /** Why the check did not run, or why it failed. */
    reason?: string
  }
}

/** Default-mode verification result for a whole team (F3/F10). */
export interface DefaultTeamVerification {
  outcome: DefaultVerificationOutcome
  checkedAt: number
  isolation: TeamIsolation
  /** One entry per member that reported done, in member order. */
  members: DefaultMemberVerification[]
  /** One entry per member worktree branch (worktree isolation only). */
  branches: DefaultBranchCheck[]
  /** Short summary lines (also shown in check_subagents). */
  summary: string[]
}

export interface TeamMemberView {
  agentId: string
  name: string
  role: string
  brief: string
  /** Explicit per-member model override. Absent means inherit the team/parent model. */
  requestedModel?: string
  /** Model currently resolved for this member, including inherited selection. */
  effectiveModel?: string
  modelSource?: 'inherit' | 'team' | 'configured' | 'explicit'
  reasoningEffort?: ReasoningEffort
  /** Path patterns this member may modify. */
  owns: string[]
  dependsOn: string[]
  /** The member's own (child) session — what the drill-in view shows. */
  sessionId: string
  /** The member's CURRENT run id (its agent events' taskId) while it runs. */
  runId?: string
  status: TeamMemberStatus
  /** Free-text stage the member reports (`reading`, `implementing`, `verifying`, `holding · dossier ready`…). */
  stage: string
  progress?: string
  /** What it is doing right now (the running tool), while running. */
  activity?: string
  toolCalls: number
  startedAt?: number
  endedAt?: number
  /** The member's final answer / work-order report (may be written after its audit). */
  report?: string
  /** Durable L1 area dossier from Phase 1–2 — kept separate from the later work-order
   *  report so DOSSIERS.md still shows the audit after execution overwrites `report`. */
  dossier?: string
  error?: string
  /** Absolute path of the member's private folder. */
  privateDir: string
  files: TeamFileChange[]
  worktree?: { path: string; branch: string }
  tokens: { input: number; output: number }
  /** How many runs the member has had (more than 1 ⇒ it was resumed/woken). */
  runs?: number
  /** A stop was requested and the run is still unwinding. */
  stopping?: boolean
  /**
   * Stopped, failed, or holding before finishing. Resuming continues the member in its
   * OWN session — the brief, every tool call and result are kept — instead of
   * starting the task again.
   */
  resumable?: boolean
  /** Collaborative Mode role (`planner`, `chair`, `worker`, `lead`, `deputy`, `sublead`, `verifier`). */
  collabRole?: CollabRole
  /** Squad identifier (`squad-1`, `squad-2`, …) linking up to 5 workers to their planner. */
  squadId?: string
  /** Agent ID of the squad planner supervising this worker (at most 5 workers per planner). */
  plannerId?: string
  /** Hold state in Collaborative Mode (`holding_dossier`, `watching_council`, `holding_silent`, `mobilized`). */
  holdState?: CollabHoldState
  /** Worker's structured opinion from Phase 4 Review (`ACK` | `GAP` | `RISK` | `OBJECT`, or `UNVOTED` when no explicit vote was submitted). */
  reviewVote?: CollabReviewVote
  /** Short summary of the worker's review opinion. */
  reviewNote?: string
  /** Structured "done" criteria from the spawn brief (F9): what "done" looks like. */
  acceptance?: string
  /** Command to run to verify this member's work (e.g. build/test/lint). */
  verifyCommand?: string
  /** Files this member is expected to touch (project-relative, from the spawn brief). */
  expectedFiles?: string[]
  /** Default-mode verification result for this member (F3/F10) — set when
   *  the team completes, after the runtime re-reads its changed files and
   *  runs its verify_command. Absent until then (or when the member never
   *  reported done). */
  verification?: DefaultMemberVerification
  /** Wall-clock ms of the member's last tool call / result / team_update /
   *  board post — the watchdog's idle clock. Not updated by streamed text. */
  lastActivityAt?: number
  /** Wall-clock ms when the watchdog marked this member blocked for idleness.
   *  Present only for watchdog-blocked members (not for a member that called
   *  team_update with status "blocked"). Cleared on resume/start. */
  watchdogBlockedAt?: number
  /** True once a phase-advance post has named this watchdog-blocked member
   *  as skipped, so the advance does not re-announce it every pump. */
  watchdogAdvanceNoted?: boolean
  /** True once the worker has saved its durable area dossier (`DOSSIER.md`). */
  dossierReady?: boolean
  /** True once the worker has joined the Lead Worker's execution team in Phase 6. */
  joinedExecution?: boolean
  /** Assigned per-worker work order from the Lead Worker in Phase 7. */
  workOrder?: string
  /** True once the worker's worktree changes pass local checks and are ready for the Merge Train. */
  workOrderReady?: boolean
}

export type TeamBoardKind =
  | 'note'
  | 'issue'
  | 'question'
  | 'answer'
  | 'declare'
  | 'status'
  | 'system'
  | 'dossier'
  | 'council'
  | 'review_ack'
  | 'review_gap'
  | 'review_risk'
  | 'review_object'
  | 'join_request'
  | 'join_accept'
  | 'contract'
  | 'work_order'
  | 'escalate'
  | 'verdict'

export interface TeamBoardEntry {
  id: string
  at: number
  /** agentId, `orchestrator`, or `system`. */
  from: string
  /** agentId, `orchestrator`, `planners`, `workers`, or absent = everyone. */
  to?: string
  kind: TeamBoardKind
  /** Optional typed channel (`council`, `review`, `mobilize`, `contracts`, `workroom`, `system`). */
  channel?: TeamBoardChannel
  text: string
  path?: string
  lines?: string
  resolved?: boolean
}

/** A cross-file change a member announced BEFORE touching another member's file. */
export interface TeamDeclaration {
  id: string
  at: number
  agentId: string
  path: string
  lines: string
  reason: string
  /** The member that owns the path (absent = unowned). */
  owner?: string
  /**
   * Approval state (F14). `granted` = the member may edit the path (the
   * pre-F14 behaviour for every declaration, and the state of declarations
   * recorded before this field existed). `pending` = a hot file, or a file
   * owned by a currently-running member — no grant yet, the lead must decide
   * with `team_approve_declaration` / `team_reject_declaration`. `denied` =
   * the lead refused it; the file stays restricted.
   */
  status?: 'granted' | 'pending' | 'denied'
  /** Why a declaration is pending (e.g. "hot file", "owned by X, who is running"). */
  pendingReason?: string
  /** When the lead decided a pending declaration (approve or deny). */
  decidedAt?: number
  /** Agent id / name of the decider (the lead orchestrator run). */
  decidedBy?: string
  /** Note recorded with the decision (the denial reason, when denied). */
  decisionNote?: string
}

/** Structured plan item frozen by the Planner Council in Phase 5. */
export interface CollabPlanItem {
  id: string
  title: string
  areaOwnerId: string
  files: string[]
  interfaceContract: string
  acceptanceCheck: string
  dependsOn?: string[]
  status: 'planned' | 'mobilized' | 'in_progress' | 'ready' | 'merged' | 'verified'
}

export interface TeamView {
  teamId: string
  title: string
  goal: string
  workspace: WorkspaceId
  parentSessionId: string
  /** The orchestrator run that launched the team. */
  parentRunId: string
  /** Parent model captured at launch and refreshed while the parent is active. */
  inheritedModel?: string
  /** Optional model applied to members without an explicit per-member override. */
  defaultModel?: string
  defaultReasoningEffort?: ReasoningEffort
  /** The `spawn_subagents` or `launch_collaborative_team` tool call that launched it. */
  parentToolId?: string
  createdAt: number
  endedAt?: number
  status: TeamStatus
  isolation: TeamIsolation
  projectRoot?: string
  /** Absolute path of the team's shared folder. */
  dir: string
  docs: {
    tasks: string
    ownership: string
    board: string
    changes: string
    plan?: string
    contracts?: string
    dossiers?: string
  }
  members: TeamMemberView[]
  board: TeamBoardEntry[]
  declarations: TeamDeclaration[]
  /** The parent conversation's memory scope (`<ws>#<id>`): where team updates are delivered. */
  parentMemKey?: string
  /** Launched in the background: the orchestrator kept working and gets each report as it lands. */
  background?: boolean
  /** Updates (reports, questions) the orchestrator has not received yet. */
  pendingUpdates?: number
  /** Execution mode (`default` or `collaborative`). */
  mode?: CodeExecMode
  /** Current lifecycle phase when `mode === 'collaborative'`. */
  collabPhase?: CollabPhase
  /** Current Worker Review iteration round (1-based; increments whenever Planners refine the plan after GAP/RISK/OBJECT). */
  reviewRound?: number
  /** Who currently controls posting on the shared board in Collaborative Mode. */
  boardOwner?: 'planners' | 'workers' | 'runtime'
  /** Elected Chair Planner agentId in Collaborative Mode. */
  chairAgentId?: string
  /** Elected Lead Worker agentId (owns the most affected files) in Collaborative Mode. */
  leadAgentId?: string
  /** Deputy Worker agentId in Collaborative Mode. */
  deputyAgentId?: string
  /** Independent Verifier agentId in Collaborative Mode. */
  verifierAgentId?: string
  /** Candidate integration branch built by the Phase 8 Merge Train. */
  integrationBranch?: string
  /** Shared "hot files" (package.json, route registries, barrel files) gated during integration. */
  hotFiles?: string[]
  /**
   * Explicit launch-time opt-in (F13): when true, members may write any
   * project file even though the team declared no ownership. Default (absent
   * / false) is the safe default — a team with no ownership is read-only on
   * the project. Only the parent/owner can set this at launch.
   */
  allowUnscopedWrites?: boolean
  /** Structured plan items produced by the Planner Council and refined after Worker Review. */
  planItems?: CollabPlanItem[]
  /** Published interface contracts from the Lead Worker before parallel worktree edits. */
  interfacePack?: string
  /** Independent verifier's final verdict (`VERIFIED` or `GAPS_FOUND`) and evidence summary. Only ever set by an explicit `collab_submit_verdict` call — never inferred or defaulted. */
  verifierVerdict?: { passed: boolean; summary: string; checkedAt: number }
  /**
   * Default-mode verification result (F3/F10): the runtime's re-read of
   * every done member's changed files, its verify_command results, the
   * diff-vs-brief mismatch warnings, and (worktree isolation) the unmerged
   * branches with their mergeability. Set once, just before the team is
   * marked done — a team whose verification failed keeps status `done`
   * (its members did finish) and says so here, in the completion report
   * and in check_subagents, instead of being presented as a clean pass.
   * There is no new TeamStatus value for this: `failed` would misstate
   * the outcome (the members finished; the checks did not all pass) and
   * would wrongly mark the members resumable.
   */
  defaultVerification?: DefaultTeamVerification
  /** Set when a plan was frozen after the maximum review rounds with unresolved GAP/RISK/OBJECT votes. The plan is NOT agreed in that case — the objections are named here and in PLAN.md. */
  planFrozenWithObjections?: { unresolved: string[]; at: number }
  /**
   * Team-level budget (F2/K2), summed across ALL member attempts — never
   * reset by resume. Defaults are set at launch from the per-run ceilings
   * (2,000,000 tokens / 500 steps per member attempt, scaled by team size
   * and capped at 8 members' worth); the launch may override either number,
   * and 0 means UNLIMITED (no ceiling on that dimension). The lead can change
   * either ceiling mid-run with `set_team_budget` (including to unlimited);
   * raising a spent budget clears the exhausted state and resumes the stopped
   * members in their own sessions. `warnedAt80` / `exhausted` are runtime
   * state, persisted in team.json so a restart does not reset the spend or
   * the warning.
   */
  budget?: {
    /** Maximum tokens across all member attempts; 0 = unlimited. */
    maxTokens: number
    /** Maximum tool-call steps across all member attempts; 0 = unlimited. */
    maxSteps: number
    warnedAt80?: boolean
    exhausted?: boolean
    exhaustedAt?: number
    /** 'tokens' | 'steps' — which ceiling the team hit. */
    exhaustedBy?: 'tokens' | 'steps'
  }
  /** Per-member idle timeout in minutes for the watchdog (F8). Default 15. */
  memberIdleTimeoutMinutes?: number
}

/** What `team:changed` carries — the whole (bounded) view. */
export type TeamSummary = TeamView

export type TeamDocName = 'tasks' | 'ownership' | 'board' | 'changes' | 'plan' | 'contracts' | 'dossiers'

export interface TeamPrivateFile {
  /** Path relative to the member's private folder. */
  rel: string
  size: number
  mtime: number
  dir: boolean
}

export const TEAM_MAX_MEMBERS = 8
export const COLLAB_MAX_WORKERS_PER_PLANNER = 5
export const COLLAB_MAX_MEMBERS = 24

/** Tool names — one definition for the registry, the gate, the UI and the WhatsApp denylist. */
export const SPAWN_SUBAGENTS_TOOL = 'spawn_subagents'
export const LAUNCH_COLLAB_TOOL = 'launch_collaborative_team'

export const TEAM_TOOL_NAMES = [
  'team_update',
  'team_post',
  'team_read',
  'team_declare',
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
] as const
export type TeamToolName = (typeof TEAM_TOOL_NAMES)[number]

/**
 * The orchestrator's controls over a team it launched. Offered only to a run
 * whose conversation HAS a team (and never to a member).
 */
export const TEAM_LEAD_TOOL_NAMES = [
  'check_subagents',
  'message_subagents',
  'resume_subagents',
  'stop_subagents',
  'set_team_budget',
  'list_subagent_models',
  'set_subagent_model',
  'team_approve_declaration',
  'team_reject_declaration'
] as const
export type TeamLeadToolName = (typeof TEAM_LEAD_TOOL_NAMES)[number]

export function isTeamMemberTool(name: string): boolean {
  return (TEAM_TOOL_NAMES as readonly string[]).includes(name)
}

export function isTeamLeadTool(name: string): boolean {
  return (TEAM_LEAD_TOOL_NAMES as readonly string[]).includes(name)
}

export function isTerminalMemberStatus(s: TeamMemberStatus): boolean {
  return s === 'done' || s === 'failed' || s === 'cancelled'
}

/** Stopped or failed before finishing — the member can continue in its own session. */
export function isResumableMemberStatus(s: TeamMemberStatus): boolean {
  return s === 'failed' || s === 'cancelled'
}

/**
 * Transcript tags of the updates a team sends its orchestrator.
 *
 * `team-update`: a turn the runtime STARTED to deliver reports while the
 * orchestrator was idle (it opens a new task). `team-note`: reports that joined
 * a turn already running. Both are persisted as user-role turns — the model must
 * keep them in its context — and both are rendered as team updates, never as
 * something the owner typed.
 */
export const TEAM_UPDATE_SOURCE = 'team-update'
export const TEAM_NOTE_SOURCE = 'team-note'

const TEAM_UPDATE_HEAD = /^\[Team update · "(.+?)" — from your subagents[^\]\n]*\]\s*\n?/

/** The first line of every team update block. */
export function teamUpdateHeader(title: string): string {
  return `[Team update · "${title}" — from your subagents, not from the owner]`
}

/** Split a team update into its team title and body (null when the text is not one). */
export function parseTeamUpdate(text: string): { title: string; body: string } | null {
  const m = TEAM_UPDATE_HEAD.exec(text)
  if (!m) return null
  return { title: m[1] ?? 'Team', body: text.slice(m[0].length).trim() }
}

/**
 * Robustly normalize an argument that models may send as a native array, an
 * XML-wrapped object (`{ item: [...] }`), an index map (`{ "0": {...} }`), or a
 * JSON-encoded string.
 */
export function parseObjectArray(v: unknown): Array<Record<string, unknown>> {
  if (!v) return []
  if (typeof v === 'string') {
    const trimmed = v.trim()
    if (!trimmed) return []
    try {
      const parsed = JSON.parse(trimmed)
      return parseObjectArray(parsed)
    } catch {
      return []
    }
  }
  if (Array.isArray(v)) {
    const out: Array<Record<string, unknown>> = []
    for (const item of v) {
      if (typeof item === 'string') {
        try {
          const parsed = JSON.parse(item)
          if (typeof parsed === 'object' && parsed !== null) {
            out.push(parsed as Record<string, unknown>)
            continue
          }
        } catch {
          // not JSON string
        }
        out.push({ name: item, task: item })
      } else if (typeof item === 'object' && item !== null) {
        out.push(item as Record<string, unknown>)
      }
    }
    return out
  }
  if (typeof v === 'object' && v !== null) {
    const obj = v as Record<string, unknown>
    if ('item' in obj) return parseObjectArray(obj.item)
    if ('items' in obj) return parseObjectArray(obj.items)
    if ('agents' in obj) return parseObjectArray(obj.agents)
    // Check if numeric-keyed object { "0": {...}, "1": {...} }
    const values = Object.values(obj)
    if (values.length > 0 && values.every((val) => typeof val === 'object' && val !== null && !Array.isArray(val))) {
      return values as Array<Record<string, unknown>>
    }
    return [obj]
  }
  return []
}

/**
 * Robustly normalize a string-list argument that models may send as a string,
 * comma/newline-separated string, JSON string, or `{ item: string | string[] }`.
 */
export function parseStringArray(v: unknown): string[] {
  if (!v) return []
  if (typeof v === 'string') {
    const trimmed = v.trim()
    if (!trimmed) return []
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed)
        return parseStringArray(parsed)
      } catch {
        // fall through
      }
    }
    if (trimmed.includes('\n')) return trimmed.split('\n').map((s) => s.trim()).filter(Boolean)
    if (trimmed.includes(',')) return trimmed.split(',').map((s) => s.trim()).filter(Boolean)
    return [trimmed]
  }
  if (Array.isArray(v)) {
    const out: string[] = []
    for (const item of v) {
      out.push(...parseStringArray(item))
    }
    return out
  }
  if (typeof v === 'object' && v !== null) {
    const obj = v as Record<string, unknown>
    if ('item' in obj) return parseStringArray(obj.item)
    if ('items' in obj) return parseStringArray(obj.items)
    return Object.values(obj).flatMap((val) => parseStringArray(val))
  }
  return []
}

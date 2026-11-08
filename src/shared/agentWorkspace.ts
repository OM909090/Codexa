/**
 * AGENT WORKSPACE — the renderer-facing shape of a parallel coding task.
 *
 * This is a SEPARATE type from the main-process `TaskWorkspaceRecord`
 * deliberately: the renderer must not receive absolute filesystem paths (the
 * worktree location is an implementation detail, and an absolute path in a
 * renderer payload is a path an XSS or a bug could exfiltrate), and it must
 * not be able to write back into the record.
 *
 * What the renderer gets is what it needs to SHOW and DECIDE:
 *   • which task this is, and which agent is running it;
 *   • the branch it will land on (a name, not a path);
 *   • the base and head COMMITS (short ids — enough to verify ancestry);
 *   • the file ownership scope, so the owner can see the boundaries;
 *   • the lifecycle state, so the panel can show `Preparing → Working →
 *     Changes Ready → Validating → Awaiting Review → Integrated`;
 *   • the conflicts and the validation outcome.
 */

/** The lifecycle of a coding task's workspace. */
export type AgentWorkspaceStage =
  | 'preparing'
  | 'working'
  | 'changes_ready'
  | 'validating'
  | 'awaiting_review'
  | 'integrated'
  | 'blocked'
  | 'conflict'
  | 'failed'
  | 'cancelled'
  | 'recovery_required'

/**
 * The PIPELINE's stage — the state of a change on its way to the owner's
 * branch.
 *
 * Deliberately a DIFFERENT vocabulary from {@link AgentWorkspaceStage}: the
 * record lifecycle says where the TASK is ("working", "changes ready"), while
 * this says where the CHANGE is in the review → validate → promote pipeline
 * ("review", "conflict", "checks").
 *
 * The review declares THIS type, not the lifecycle one. It used to declare the
 * lifecycle type while carrying the pipeline's values — a type lie that only
 * typechecked because the IPC bridge is untyped generics.
 */
export type AgentWorkspaceReviewStage =
  | 'review'
  | 'validate'
  | 'candidate'
  | 'conflict'
  | 'checks'
  | 'awaiting_review'
  | 'integrated'
  | 'blocked'
  | 'failed'

/** A task's workspace, as the renderer sees it. */
export interface AgentWorkspaceView {
  /** The task id (a delegated task id, or a top-level task id). */
  taskId: string
  /** The agent within the task (empty for a top-level task). */
  agentId: string
  /** The branch the change will land on. A NAME — never a path. */
  branchName: string
  /** The short base commit the task started from. */
  baseCommit: string
  /** The short head commit the task is at now. */
  headCommit: string
  /** The current lifecycle stage. */
  stage: AgentWorkspaceStage
  /** The paths the task may modify (patterns, relative to the repo root). */
  allowedPaths: string[]
  /** The paths the task must not modify. */
  restrictedPaths: string[]
  /** Epoch ms of the last activity. */
  lastActivityAt: number
  /** The validation outcome of the most recent check run. */
  validationStatus: 'unknown' | 'passed' | 'failed' | 'skipped'
  /** A human-readable note (an error, a conflict explanation). */
  notes: string
  /** True when the worktree directory was missing when the app last started. */
  recoveryRequired: boolean
}

/** One file in a task's change set, with the REAL diff-derived counts. */
export interface AgentWorkspaceFile {
  path: string
  status: 'added' | 'modified' | 'deleted' | 'renamed' | string
  added: number
  removed: number
  binary: boolean
}

/** A conflict between two tasks, or a textual merge conflict. */
export interface AgentWorkspaceConflict {
  kind: 'overlapping_scope' | 'shared_interface' | 'textual' | 'unexpected_file'
  detail: string
  /** The other task involved, when the conflict is with a peer. */
  otherTaskId?: string
}

/** The review of one task's changes. */
export interface AgentWorkspaceReview {
  taskId: string
  /** The PIPELINE stage — see {@link AgentWorkspaceReviewStage}. */
  stage: AgentWorkspaceReviewStage
  branchName: string
  baseCommit: string
  headCommit: string
  files: AgentWorkspaceFile[]
  /** The unified diff (may be large — the renderer renders it as text). */
  diff: string
  totalAdded: number
  totalRemoved: number
  conflicts: AgentWorkspaceConflict[]
  /** Files the task touched that its declared scope does not cover. */
  unexpectedFiles: string[]
  mergeable: boolean
  /** A human-readable explanation of the current state. */
  message: string
}

/** The outcome of a validation run. */
export interface AgentWorkspaceCheckResult {
  label: string
  ok: boolean
  output: string
}

/** The outcome of a promotion attempt. */
export interface AgentWorkspacePromotion {
  ok: boolean
  target?: string
  commit?: string
  reason?: string
  /** The candidate branch, preserved on failure so nothing is lost. */
  preservedCandidate?: string
}

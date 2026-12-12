/**
 * AgentWorkspaceManager
 *
 * Manages per-task Git worktrees so that concurrent swarm agents work in
 * isolated directories and cannot accidentally overwrite each other's files.
 *
 * Responsibilities:
 *  - Allocate a unique worktree + branch for each coding task.
 *  - Persist allocations to SQLite so they survive an app restart.
 *  - Protect uncommitted work during cleanup.
 *  - Detect and report repeated patch conflicts (loop detection).
 *  - Expose a summary diff for the integration pipeline.
 *
 * Integration points:
 *  - GitService: all Git operations are delegated here.
 *  - DatabaseService: task_workspaces table (schema v37).
 *  - AgentRunner: injects the worktree path via getRoot() override.
 *  - createBackend.ts: constructs this service and wires it.
 */

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { createLogger } from '@shared/logger'
import { workspacesRoot } from '../agent/tools/workspaceRoots'
import type { GitService } from './GitService'
import type { FileOwnership } from '@shared/fileOwnership'
import type { AgentWorkspaceStage, AgentWorkspaceView } from '@shared/agentWorkspace'
import type { Database as BetterSqliteDatabase } from 'better-sqlite3'
import type { IDatabaseService } from '../contracts'

const log = createLogger('agent:workspace-manager')

/** How many times the same patch fingerprint on the same file may fail before
 *  the task is blocked and the user is asked to intervene. */
const LOOP_THRESHOLD = 3
/** The maximum number of tracked patch-failure counters. */
const MAX_PATCH_FAILURES = 500

// ── Public types ─────────────────────────────────────────────────────────────

export type TaskWorkspaceStatus =
  | 'pending'
  | 'active'
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'integration_pending'
  | 'integrated'

export interface TaskWorkspaceRecord {
  /** Unique allocation id (also used as the SQLite primary key). */
  id: string
  /** The swarm run id or outer task id that requested this workspace. */
  taskId: string
  /** Sub-agent id within a swarm run (empty when it is a top-level task). */
  agentId: string
  /** Absolute path to the project repository root. */
  repositoryRoot: string
  /** Absolute path to the linked worktree directory. */
  worktreePath: string
  /** Branch name checked out in the worktree. */
  branchName: string
  /** The HEAD commit at allocation time — the "before" baseline for diffs. */
  baseCommit: string
  /** The HEAD commit as of last reconcile — updated by checkpointProgress(). */
  headCommit: string
  /** Comma-separated glob patterns this task is permitted to modify. */
  allowedPaths: string
  /** Comma-separated glob patterns this task must NOT modify. */
  restrictedPaths: string
  /** Current lifecycle status. */
  status: TaskWorkspaceStatus
  /** ISO-8601 creation timestamp. */
  createdAt: string
  /** ISO-8601 last-activity timestamp. */
  lastActivityAt: string
  /** Validation result from the most recent integration attempt. */
  validationStatus: 'unknown' | 'passed' | 'failed' | 'skipped'
  /** Human-readable notes (errors, conflict info). */
  notes: string
}

export interface AllocateOptions {
  taskId: string
  agentId?: string
  repositoryRoot: string
  /** A human-readable slug used in the branch name (e.g. "fix-session-bar"). */
  taskSlug?: string
  allowedPaths?: string[]
  restrictedPaths?: string[]
}

export interface ReconcileResult {
  /** Records that were still in the DB but whose worktree path is missing. */
  missing: TaskWorkspaceRecord[]
  /** Records that were successfully updated after an app restart. */
  restored: TaskWorkspaceRecord[]
  /** Records with stale/expired lock entries that were cleared. */
  staleCleaned: number
}

// ── Service ──────────────────────────────────────────────────────────────────

export class AgentWorkspaceManager {
  /**
   * Patch fingerprint counters for loop detection.
   * Key: `${taskId}:${filePath}:${patchHash}`  Value: failure count
   */
  private readonly patchFailures = new Map<string, number>()

  /**
   * The in-memory record store, used when there is NO database (SQLite
   * unavailable ⇒ the app runs without persistence). The manager must still
   * work in that mode: an agent gets its worktree, and the allocation is
   * visible for the life of the process. It simply does not survive a restart,
   * which the reconcile path reports honestly.
   */
  private readonly memory = new Map<string, TaskWorkspaceRecord>()
  /**
   * In-flight allocations, keyed by task id.
   *
   * Makes `allocate()` atomic per task: a second call while the first is
   * still creating the worktree joins it instead of creating a duplicate.
   */
  private readonly inflight = new Map<string, Promise<TaskWorkspaceRecord>>()

  constructor(
    private readonly git: GitService,
    private readonly db: IDatabaseService | null,
    /**
     * Grants a directory to the PathValidator so the jailed file/shell tools
     * may operate inside it. WITHOUT this the worktree is unreachable by the
     * agent: every path in it resolves outside every granted root and the
     * tools refuse the call. Optional so unit tests can run without a
     * validator.
     */
    private readonly grantRoot?: (dir: string) => void,
    /**
     * Where worktrees are created. Defaults to the agent data root's worktree
     * pool. Overridable so a test (or an owner with a preferred location)
     * can redirect it — the default must never be the app data dir, which the
     * PathValidator blocks as a credential store.
     */
    private readonly poolRoot?: string
  ) {}

  /**
   * Allocate a fresh worktree and branch for a task.
   *
   * Idempotent: if an active allocation already exists for `taskId`, it is
   * returned without creating a second worktree.
   */
  async allocate(opts: AllocateOptions): Promise<TaskWorkspaceRecord> {
    // ATOMIC per task. The idempotency check used to be a plain read followed
    // by several awaits before the worktree was created — so two concurrent
    // calls for the same task both passed the check and both created a branch
    // and a worktree. The second allocation then won the "which record is
    // this?" lookup arbitrarily.
    const inflight = this.inflight.get(opts.taskId)
    if (inflight) return inflight
    const work = this.allocateInner(opts).finally(() => this.inflight.delete(opts.taskId))
    this.inflight.set(opts.taskId, work)
    return work
  }

  private async allocateInner(opts: AllocateOptions): Promise<TaskWorkspaceRecord> {
    // Check for an existing active allocation (restart / double-call safety).
    const existing = this.findActive(opts.taskId)
    if (existing) {
      log.debug('reusing existing worktree allocation', { taskId: opts.taskId, worktreePath: existing.worktreePath })
      return existing
    }

    const id = randomUUID()
    const slug = sanitizeSlug(opts.taskSlug ?? opts.taskId)
    const shortId = id.slice(0, 8)
    const branchName = `agent/${slug}-${shortId}`

    // Place worktrees in a dedicated pool directory so they are never inside
    // the project repository (which would make them visible to the user's tree).
    //
    // The pool lives under the AGENT DATA ROOT (`~/.codexa/workspaces`), NOT
    // the app data dir (`~/.config/codexa`): the PathValidator blocks the app
    // data dir as a credential store, so a worktree placed there would be
    // unreachable by the very tools that are supposed to work in it.
    const poolDir = path.join(
      this.poolRoot ?? path.join(workspacesRoot(homedir()), 'code', 'worktree-pool'),
      sanitizeSlug(path.basename(opts.repositoryRoot))
    )
    await fsp.mkdir(poolDir, { recursive: true })
    // Grant the pool so the jailed tools may write inside the worktree.
    try {
      this.grantRoot?.(poolDir)
    } catch (err) {
      log.warn('could not grant the worktree pool to the path validator', { poolDir, err })
    }
    const worktreePath = path.join(poolDir, `${slug}-${shortId}`)

    // Ensure we are starting from the repo root, not a subdirectory.
    const repoRoot = (await this.git.repoRoot(opts.repositoryRoot)) ?? opts.repositoryRoot
    const baseCommit = await this.git.currentCommit(repoRoot)

    try {
      await this.git.createBranch(repoRoot, branchName, baseCommit || undefined)
      await this.git.addWorktree(repoRoot, worktreePath, branchName)
    } catch (err) {
      log.error('failed to allocate worktree', { branchName, worktreePath, err })
      throw new Error(`AgentWorkspaceManager: could not allocate worktree for task ${opts.taskId}: ${err}`)
    }

    const now = new Date().toISOString()
    const record: TaskWorkspaceRecord = {
      id,
      taskId: opts.taskId,
      agentId: opts.agentId ?? '',
      repositoryRoot: repoRoot,
      worktreePath,
      branchName,
      baseCommit,
      headCommit: baseCommit,
      allowedPaths: (opts.allowedPaths ?? []).join(','),
      restrictedPaths: (opts.restrictedPaths ?? []).join(','),
      status: 'active',
      createdAt: now,
      lastActivityAt: now,
      validationStatus: 'unknown',
      notes: ''
    }
    this.persist(record)
    log.info('allocated worktree', { taskId: opts.taskId, branchName, worktreePath })
    return record
  }

  /**
   * Update the tracked HEAD commit for an active task (call after each commit).
   */
  async checkpointProgress(taskId: string): Promise<void> {
    const rec = this.findActive(taskId)
    if (!rec) return
    await this.refreshHead(rec)
  }

  /**
   * Refresh a record's head commit from the LIVE worktree.
   *
   * The head commit is what the candidate branch is created at, so a stale
   * value meant the candidate contained NONE of the agent's work — and the
   * promotion then fast-forwarded the target to a branch with no changes and
   * reported success. Resolving it live at the moment it is needed (rather
   * than trusting a cached field) is what closes that.
   */
  async refreshHead(rec: TaskWorkspaceRecord): Promise<string> {
    const head = await this.git.currentCommit(rec.worktreePath).catch((err) => {
      log.debug('refreshHead failed, keeping previous headCommit', { taskId: rec.taskId, err })
      return rec.headCommit
    })
    if (head && head !== rec.headCommit) {
      rec.headCommit = head
      rec.lastActivityAt = new Date().toISOString()
      this.persist(rec)
    }
    return rec.headCommit
  }

  /**
   * Mark a task as completed and eligible for integration review.
   */
  complete(taskId: string): TaskWorkspaceRecord | null {
    const rec = this.findActive(taskId)
    if (!rec) return null
    rec.status = 'integration_pending'
    rec.lastActivityAt = new Date().toISOString()
    this.persist(rec)
    return rec
  }

  /**
   * Mark a task as INTEGRATED — its change landed on the target branch.
   *
   * Separate from {@link complete} (which means "the work is done, it is
   * ready for review"): without this the `integrated` stage was unreachable,
   * so a successfully promoted task stayed in the "active" list forever and
   * never appeared in the "done" list.
   */
  markIntegrated(taskId: string): TaskWorkspaceRecord | null {
    const rec = this.load(taskId)
    if (!rec) return null
    rec.status = 'integrated'
    rec.validationStatus = 'passed'
    rec.lastActivityAt = new Date().toISOString()
    this.persist(rec)
    // The in-memory record is no longer needed once the task is terminal.
    this.memory.delete(rec.id)
    return rec
  }

  /**
   * Record the outcome of the most recent validation run.
   *
   * The panel shows this, and without it the status stayed "unknown" for the
   * whole life of the task — so a task that had passed its checks looked
   * exactly like one that had never been checked.
   */
  setValidationStatus(taskId: string, status: 'unknown' | 'passed' | 'failed' | 'skipped'): void {
    const rec = this.load(taskId)
    if (!rec) return
    rec.validationStatus = status
    this.persist(rec)
  }

  /**
   * Mark a task as failed.
   */
  fail(taskId: string, reason: string): TaskWorkspaceRecord | null {
    const rec = this.load(taskId)
    if (!rec) return null
    rec.status = 'failed'
    rec.notes = reason.slice(0, 1024)
    rec.lastActivityAt = new Date().toISOString()
    this.persist(rec)
    return rec
  }

  /**
   * Mark a task as blocked (loop detected, or repeated conflicts).
   */
  block(taskId: string, reason: string): TaskWorkspaceRecord | null {
    const rec = this.load(taskId)
    if (!rec) return null
    rec.status = 'blocked'
    rec.notes = reason.slice(0, 1024)
    rec.lastActivityAt = new Date().toISOString()
    this.persist(rec)
    return rec
  }

  /**
   * Safely remove a worktree after the task is finished.
   *
   * Will NOT remove when uncommitted work exists unless `force` is set.
   */
  async releaseWorktree(
    taskId: string,
    opts?: { force?: boolean }
  ): Promise<{ ok: boolean; reason?: string }> {
    const rec = this.load(taskId)
    if (!rec) return { ok: false, reason: 'no allocation found for this task' }
    if (!(await pathExists(rec.worktreePath))) {
      // Already gone — clean up the DB record.
      rec.status = 'cancelled'
      this.persist(rec)
      return { ok: true }
    }
    const result = await this.git.removeWorktree(rec.repositoryRoot, rec.worktreePath, opts)
    if (result.ok) {
      rec.status = 'cancelled'
      rec.lastActivityAt = new Date().toISOString()
      this.persist(rec)
    }
    return result
  }

  /**
   * Get the unified diff for a task's work (branch vs. base commit).
   * Used by the integration-pipeline review surface.
   */
  async getTaskDiff(taskId: string): Promise<string> {
    const rec = this.load(taskId)
    if (!rec) return ''
    // From the AGENT'S WORKTREE, against the working tree — so uncommitted
    // changes are included.
    return this.git.worktreeDiffWithUntracked(rec.worktreePath, rec.baseCommit)
  }

  /**
   * Check whether a task's branch merges cleanly into the repo HEAD.
   */
  async checkMergeability(
    taskId: string
  ): Promise<{ mergeable: boolean; conflictFiles: string[] }> {
    const rec = this.load(taskId)
    if (!rec) return { mergeable: false, conflictFiles: ['(task not found)'] }
    return this.git.checkMergeFeasibility(rec.repositoryRoot, rec.branchName)
  }

  // ── Loop / patch-conflict detection ──────────────────────────────────────

  /**
   * Record a failed patch attempt. Returns `true` when the failure count for
   * this exact (taskId, filePath, patchHash) triple exceeds LOOP_THRESHOLD —
   * the caller should block the task and surface the conflict for manual review.
   */
  recordPatchFailure(taskId: string, filePath: string, patchHash: string): boolean {
    const key = `${taskId}:${filePath}:${patchHash}`
    const count = (this.patchFailures.get(key) ?? 0) + 1
    // Refresh the insertion order so the eviction below is least-recently-used.
    this.patchFailures.delete(key)
    this.patchFailures.set(key, count)
    // Bound the map: one entry per (task, file, patch) would otherwise grow
    // for the life of the process.
    while (this.patchFailures.size > MAX_PATCH_FAILURES) {
      const oldest = this.patchFailures.keys().next()
      if (oldest.done) break
      this.patchFailures.delete(oldest.value)
    }
    if (count >= LOOP_THRESHOLD) {
      log.warn('patch loop detected', { taskId, filePath, count })
      this.block(
        taskId,
        `Patch loop: the same change to "${filePath}" has failed ${count} times consecutively. Manual review required.`
      )
      return true
    }
    return false
  }

  /** Clear the patch-failure counter for a file (call on success). */
  clearPatchFailures(taskId: string, filePath: string): void {
    for (const key of this.patchFailures.keys()) {
      if (key.startsWith(`${taskId}:${filePath}:`)) this.patchFailures.delete(key)
    }
  }

  // ── Recovery on startup ───────────────────────────────────────────────────

  /**
   * On app startup, reconcile persisted records against actual Git worktree
   * state. Restores statuses conservatively:
   * - If the worktree directory is missing → mark as 'failed', preserve the record.
   * - If the worktree is still present → restore status to what was persisted.
   *
   * Never deletes or resets a worktree that has uncommitted work.
   */
  async reconcileOnStartup(): Promise<ReconcileResult> {
    const all = this.loadAll()
    const missing: TaskWorkspaceRecord[] = []
    const restored: TaskWorkspaceRecord[] = []

    for (const rec of all) {
      // Skip already-terminal states — nothing to reconcile.
      if (rec.status === 'integrated' || rec.status === 'cancelled') continue

      if (!(await pathExists(rec.worktreePath))) {
        log.warn('worktree directory missing on startup', { taskId: rec.taskId, worktreePath: rec.worktreePath })
        if (rec.status === 'active' || rec.status === 'pending') {
          rec.status = 'failed'
          rec.notes = `Worktree directory no longer exists (detected on startup): ${rec.worktreePath}`
          rec.lastActivityAt = new Date().toISOString()
          this.persist(rec)
        }
        missing.push(rec)
      } else {
        // Worktree still present — update the head commit.
        const head = await this.git.currentCommit(rec.worktreePath).catch((err) => {
          log.debug('startup reconcile currentCommit failed', { taskId: rec.taskId, err })
          return rec.headCommit
        })
        if (head && head !== rec.headCommit) {
          rec.headCommit = head
          this.persist(rec)
        }
        restored.push(rec)
      }
    }

    // Prune any stale Git worktree admin files for directories that are gone.
    // Best-effort — don't let a prune failure block startup.
    const roots = new Set(all.map((r) => r.repositoryRoot).filter(Boolean))
    for (const r of roots) {
      // A prune failure is not worth reporting: the reconciliation itself
      // already recorded the state it found.
      if (await pathExists(r)) {
        await this.git.pruneWorktrees(r).catch((err) => {
          log.debug('startup reconcile pruneWorktrees failed', { root: r, err })
        })
      }
    }

    return { missing, restored, staleCleaned: missing.length }
  }

  // ── Queries ───────────────────────────────────────────────────────────────

  getRecord(taskId: string): TaskWorkspaceRecord | null {
    return this.load(taskId)
  }

  /**
   * Every workspace, as the RENDERER view.
   *
   * The absolute worktree path is deliberately dropped: the renderer never
   * needs it, and an absolute path in a renderer payload is a path a bug or
   * an injection could exfiltrate. The branch NAME is enough for the owner to
   * recognise and verify the change.
   */
  listViews(): AgentWorkspaceView[] {
    return this.listAll(200).map((r) => this.toView(r))
  }

  /** One workspace, as the renderer view. */
  viewFor(taskId: string): AgentWorkspaceView | null {
    const rec = this.load(taskId)
    return rec ? this.toView(rec) : null
  }

  /** The renderer projection of a record. */
  private toView(rec: TaskWorkspaceRecord): AgentWorkspaceView {
    return {
      taskId: rec.taskId,
      agentId: rec.agentId,
      branchName: rec.branchName,
      // Short ids: enough to verify ancestry, not enough to be a commit range.
      baseCommit: rec.baseCommit.slice(0, 8),
      headCommit: rec.headCommit.slice(0, 8),
      stage: stageFor(rec.status),
      allowedPaths: splitPatterns(rec.allowedPaths),
      restrictedPaths: splitPatterns(rec.restrictedPaths),
      lastActivityAt: Date.parse(rec.lastActivityAt) || 0,
      validationStatus: rec.validationStatus,
      notes: rec.notes,
      recoveryRequired: rec.notes.includes('no longer exists')
    }
  }

  /**
   * The FILE OWNERSHIP scope of a run, resolved from its injected ids.
   *
   * The tool layer calls this with the tool input, which carries the run's
   * trusted `__taskId` / `__subAgentId`. A run with no allocation (an
   * ordinary typed turn, an agent that fell back to the shared root) has no
   * scope ⇒ unrestricted, which preserves the existing behaviour exactly.
   */
  ownershipFor(input: Record<string, unknown>): FileOwnership | null {
    const taskId = typeof input.__taskId === 'string' ? input.__taskId : ''
    const agentId = typeof input.__subAgentId === 'string' ? input.__subAgentId : ''
    // Prefer the sub-agent's own record (by agent_id, with task_id fallback); then the task's.
    const rec = (agentId && (this.loadByAgentId(agentId) ?? this.load(agentId))) || (taskId && this.load(taskId))
    if (!rec) return null
    const split = (s: string): string[] =>
      s
        .split(',')
        .map((x) => x.trim())
        .filter((x) => x.length > 0)
    return {
      taskId: rec.taskId,
      agentId: rec.agentId,
      allowedPaths: split(rec.allowedPaths),
      restrictedPaths: split(rec.restrictedPaths),
      allowSharedInterfaceChanges: false
    }
  }

  listActive(): TaskWorkspaceRecord[] {
    if (!this.db) {
      return [...this.memory.values()].filter(
        (r) =>
          r.status === 'pending' ||
          r.status === 'active' ||
          r.status === 'integration_pending' ||
          r.status === 'blocked'
      )
    }
    try {
      const stmt = (this.db as unknown as { raw: BetterSqliteDatabase }).raw
        .prepare(`SELECT * FROM task_workspaces WHERE status IN ('pending','active','integration_pending','blocked')`)
      return (stmt.all()).map(rowToRecord)
    } catch (err) {
      log.debug('listActive query failed', err)
      return []
    }
  }

  listAll(limit = 100): TaskWorkspaceRecord[] {
    if (!this.db) {
      return [...this.memory.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit)
    }
    try {
      const stmt = (this.db as unknown as { raw: BetterSqliteDatabase }).raw
        .prepare(`SELECT * FROM task_workspaces ORDER BY created_at DESC LIMIT ?`)
      return (stmt.all(limit)).map(rowToRecord)
    } catch (err) {
      log.debug('listAll query failed', err)
      return []
    }
  }

  // ── Persistence (SQLite) ──────────────────────────────────────────────────

  private persist(rec: TaskWorkspaceRecord): void {
    // The in-memory copy is ALWAYS written — it is the store of record when
    // there is no database, and a fast lookup path when there is one.
    this.memory.set(rec.id, { ...rec })
    if (!this.db) return
    try {
      ;(this.db as unknown as { raw: BetterSqliteDatabase }).raw
        .prepare(
          `INSERT INTO task_workspaces
            (id, task_id, agent_id, repository_root, worktree_path, branch_name,
             base_commit, head_commit, allowed_paths, restricted_paths, status,
             created_at, last_activity_at, validation_status, notes)
           VALUES
            (@id, @taskId, @agentId, @repositoryRoot, @worktreePath, @branchName,
             @baseCommit, @headCommit, @allowedPaths, @restrictedPaths, @status,
             @createdAt, @lastActivityAt, @validationStatus, @notes)
           ON CONFLICT(id) DO UPDATE SET
             head_commit       = excluded.head_commit,
             status            = excluded.status,
             last_activity_at  = excluded.last_activity_at,
             validation_status = excluded.validation_status,
             notes             = excluded.notes`
        )
        .run(recordToRow(rec))
    } catch (err) {
      log.warn('failed to persist task workspace record', { id: rec.id, err })
    }
  }

  private load(taskId: string): TaskWorkspaceRecord | null {
    if (!this.db) {
      // No database: the in-memory store is the record of truth.
      let found: TaskWorkspaceRecord | null = null
      for (const rec of this.memory.values()) {
        if (rec.taskId !== taskId) continue
        if (!found || rec.createdAt > found.createdAt) found = rec
      }
      return found
    }
    try {
      const row = (this.db as unknown as { raw: BetterSqliteDatabase }).raw
        .prepare(`SELECT * FROM task_workspaces WHERE task_id = ? ORDER BY created_at DESC LIMIT 1`)
        .get(taskId)
      return row ? rowToRecord(row) : null
    } catch (err) {
      log.debug('load task_workspaces query failed', { taskId, err })
      return null
    }
  }

  private loadByAgentId(agentId: string): TaskWorkspaceRecord | null {
    if (!this.db) {
      let found: TaskWorkspaceRecord | null = null
      for (const rec of this.memory.values()) {
        if (rec.agentId !== agentId) continue
        if (!found || rec.createdAt > found.createdAt) found = rec
      }
      return found
    }
    try {
      const row = (this.db as unknown as { raw: BetterSqliteDatabase }).raw
        .prepare(`SELECT * FROM task_workspaces WHERE agent_id = ? ORDER BY created_at DESC LIMIT 1`)
        .get(agentId)
      return row ? rowToRecord(row) : null
    } catch (err) {
      log.debug('loadByAgentId query failed', { agentId, err })
      return null
    }
  }

  private findActive(taskId: string): TaskWorkspaceRecord | null {
    if (!this.db) {
      let found: TaskWorkspaceRecord | null = null
      for (const rec of this.memory.values()) {
        if (rec.taskId !== taskId) continue
        if (rec.status !== 'pending' && rec.status !== 'active') continue
        if (!found || rec.createdAt > found.createdAt) found = rec
      }
      return found
    }
    try {
      const row = (this.db as unknown as { raw: BetterSqliteDatabase }).raw
        .prepare(
          `SELECT * FROM task_workspaces WHERE task_id = ? AND status IN ('pending','active') ORDER BY created_at DESC LIMIT 1`
        )
        .get(taskId)
      return row ? rowToRecord(row) : null
    } catch (err) {
      log.debug('findActive query failed', { taskId, err })
      return null
    }
  }

  private loadAll(): TaskWorkspaceRecord[] {
    if (!this.db) return [...this.memory.values()]
    try {
      const rows = (this.db as unknown as { raw: BetterSqliteDatabase }).raw
        .prepare(`SELECT * FROM task_workspaces`)
        .all()
      return (rows).map(rowToRecord)
    } catch (err) {
      log.debug('loadAll query failed', err)
      return []
    }
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fsp.access(p)
    return true
  } catch (err) {
    void err
    return false
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * The renderer-facing stage for a record's status.
 *
 * The record's status is a LIFECYCLE state; the panel shows a REVIEW state.
 * They are related but not identical: a task that is `integration_pending` is
 * "changes ready", and one that is `blocked` may be blocked for a reason the
 * panel should show.
 */
function stageFor(status: TaskWorkspaceStatus): AgentWorkspaceStage {
  switch (status) {
    case 'pending':
      return 'preparing'
    case 'active':
      return 'working'
    case 'integration_pending':
      return 'changes_ready'
    case 'integrated':
      return 'integrated'
    case 'blocked':
      return 'blocked'
    case 'failed':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
    default:
      return 'working'
  }
}

/** Split a comma-separated pattern list into trimmed, non-empty patterns. */
function splitPatterns(s: string): string[] {
  return s
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x.length > 0)
}

// ── Row mappers ───────────────────────────────────────────────────────────────

function recordToRow(r: TaskWorkspaceRecord): Record<string, unknown> {
  return {
    id: r.id,
    taskId: r.taskId,
    agentId: r.agentId,
    repositoryRoot: r.repositoryRoot,
    worktreePath: r.worktreePath,
    branchName: r.branchName,
    baseCommit: r.baseCommit,
    headCommit: r.headCommit,
    allowedPaths: r.allowedPaths,
    restrictedPaths: r.restrictedPaths,
    status: r.status,
    createdAt: r.createdAt,
    lastActivityAt: r.lastActivityAt,
    validationStatus: r.validationStatus,
    notes: r.notes
  }
}

function rowToRecord(row: unknown): TaskWorkspaceRecord {
  const r = row as Record<string, unknown>
  return {
    id: String(r['id'] ?? ''),
    taskId: String(r['task_id'] ?? ''),
    agentId: String(r['agent_id'] ?? ''),
    repositoryRoot: String(r['repository_root'] ?? ''),
    worktreePath: String(r['worktree_path'] ?? ''),
    branchName: String(r['branch_name'] ?? ''),
    baseCommit: String(r['base_commit'] ?? ''),
    headCommit: String(r['head_commit'] ?? ''),
    allowedPaths: String(r['allowed_paths'] ?? ''),
    restrictedPaths: String(r['restricted_paths'] ?? ''),
    status: (r['status'] as TaskWorkspaceStatus) ?? 'pending',
    createdAt: String(r['created_at'] ?? ''),
    lastActivityAt: String(r['last_activity_at'] ?? ''),
    validationStatus: (r['validation_status'] as TaskWorkspaceRecord['validationStatus']) ?? 'unknown',
    notes: String(r['notes'] ?? '')
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Sanitize a string for safe use in a directory / branch name.
 * Keeps alphanumerics, hyphens, and underscores; replaces everything else.
 */
function sanitizeSlug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
}

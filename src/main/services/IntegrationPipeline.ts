/**
 * INTEGRATION PIPELINE
 *
 * A completed agent task's changes never land in the user's branch directly.
 * They go through a controlled pipeline:
 *
 *   1. REVIEW      — inspect the ACTUAL diff (not the agent's account of it).
 *   2. VALIDATE    — check ownership, base ancestry, unexpected files, and
 *                    merge feasibility before anything is attempted.
 *   3. CANDIDATE   — build the change on a candidate branch / worktree.
 *   4. CONFLICT    — detect textual AND semantic conflicts.
 *   5. CHECKS      — run the repository's own validation commands.
 *   6. PROMOTE     — only then merge, and only with the safeguards below.
 *
 * FAILURE IS SAFE BY CONSTRUCTION
 * ───────────────────────────────
 * Every failure path PRESERVES the candidate branch and the agent's original
 * worktree. Nothing here resets, force-checks-out, or discards the user's
 * working tree: a failed promotion leaves the candidate in place so the owner
 * can inspect it, and the agent's branch still holds every commit.
 *
 * WHY A SEPARATE CANDIDATE
 * ─────────────────────────
 * Merging straight into the user's branch means a half-finished integration
 * can leave the working tree in a conflicted state with the owner's unsaved
 * editor buffers on top. A candidate branch means the user's branch is only
 * touched at the very last step, and even then the merge is abortable.
 */

import {
  matchesPattern,
  normalizeOwnershipPath,
  overlappingScopes,
  type FileOwnership
} from '@shared/fileOwnership'
import type { GitService } from './GitService'
import type { AgentWorkspaceManager, TaskWorkspaceRecord } from './AgentWorkspaceManager'

/**
 * The stage a candidate is currently in.
 *
 * The SAME vocabulary the renderer receives (see
 * {@link AgentWorkspaceReviewStage}) — one definition, so the pipeline and the
 * panel cannot disagree about what a stage means.
 */
export type IntegrationStage = import('@shared/agentWorkspace').AgentWorkspaceReviewStage

/** One file in a candidate's change set. */
export interface ChangedFile {
  path: string
  /** 'added' | 'modified' | 'deleted' | 'renamed'. */
  status: string
  /** Lines added (from the real diff). */
  added: number
  /** Lines removed (from the real diff). */
  removed: number
  /** True when the file is binary (no line counts are meaningful). */
  binary: boolean
}

/** A semantic conflict two tasks will produce. */
export interface SemanticConflict {
  kind: 'overlapping_scope' | 'shared_interface'
  detail: string
  /** The tasks involved. */
  taskIds: string[]
}

/** The full result of a review. */
export interface IntegrationReview {
  taskId: string
  stage: IntegrationStage
  /** The task's branch. */
  branchName: string
  /** The base commit the task started from. */
  baseCommit: string
  /** The task's current HEAD. */
  headCommit: string
  /** The real change set. */
  files: ChangedFile[]
  /** The unified diff. */
  diff: string
  /** Total lines added across the change set. */
  totalAdded: number
  /** Total lines removed across the change set. */
  totalRemoved: number
  /** Semantic conflicts detected. */
  conflicts: SemanticConflict[]
  /** Files present in the change set that the task did not declare. */
  unexpectedFiles: string[]
  /** Whether the branch merges into the target without textual conflict. */
  mergeable: boolean
  /** Files that conflict textually. */
  conflictFiles: string[]
  /** A human-readable explanation of the current state. */
  message: string
}

/** The result of a promotion attempt. */
export interface PromotionResult {
  ok: boolean
  /** The branch the change was promoted onto. */
  target?: string
  /** The commit created by the promotion, when one was. */
  commit?: string
  /** Why the promotion did not happen. */
  reason?: string
  /** The candidate branch, preserved on failure. */
  preservedCandidate?: string
}

/** The validation commands to run, resolved from the repository. */
export interface ValidationCommand {
  /** The command's argv (never a shell string). */
  argv: string[]
  /** The working directory (the candidate worktree). */
  cwd: string
  /** A human label for the report. */
  label: string
}

/** How the pipeline is told what to validate. */
export interface IntegrationPipelineDeps {
  git: GitService
  workspaces: AgentWorkspaceManager
  /**
   * The validation commands for a repository, resolved from its package.json /
   * build config. Returned as argv arrays so nothing is shell-interpolated.
   * Empty ⇒ the candidate is promoted without checks (the owner opted out).
   */
  validationCommands?: (repoRoot: string) => ValidationCommand[]
  /**
   * Runs one validation command. Returns `{ ok, output }`. Injected so tests
   * can run the pipeline without spawning a package manager.
   */
  runCommand?: (cmd: ValidationCommand) => Promise<{ ok: boolean; output: string }>
  /**
   * Creates the candidate branch + worktree for a task. Returns the candidate
   * branch name and worktree path.
   */
  createCandidate?: (task: TaskWorkspaceRecord) => Promise<{ branch: string; worktreePath: string }>
  /**
   * Merges the candidate into the target branch. Returns the new commit.
   * Injected so the pipeline never runs a destructive Git command directly.
   */
  promote?: (opts: {
    target: string
    candidateBranch: string
    candidateWorktree: string
    /** The repository root — where the promotion actually happens. */
    targetRoot: string
    taskId: string
  }) => Promise<{ ok: boolean; commit?: string; reason?: string }>
  /**
   * The branch changes are promoted onto when the owner names none.
   *
   * A FUNCTION, so the current branch is resolved at promotion time rather
   * than at construction time — the repository's checked-out branch changes
   * over the life of the app, and a value captured when the pipeline was
   * built would be stale.
   */
  defaultTarget?: string | (() => string | Promise<string>)
  /**
   * Removes the candidate branch and worktree for a task.
   *
   * Called after a promotion lands, so a second promotion of the same task
   * does not fail on "branch already exists" and a full second copy of the
   * repository does not sit on disk forever.
   */
  discardCandidate?: (task: TaskWorkspaceRecord) => Promise<void>
}

export class IntegrationPipeline {
  constructor(private readonly deps: IntegrationPipelineDeps) {}

  /**
   * Stage 1 + 2 + 4 — review a completed task's changes.
   *
   * Reads the ACTUAL diff from Git (never the agent's report), computes the
   * per-file line counts from that diff, checks the task's declared scope for
   * unexpected files, and probes merge feasibility.
   */
  async review(taskId: string): Promise<IntegrationReview> {
    const task = this.deps.workspaces.getRecord(taskId)
    if (!task) {
      return this.emptyReview(taskId, 'failed', 'No workspace allocation was found for this task.')
    }

    // The REAL diff — not the agent's account of it.
    //
    // Taken from the AGENT'S WORKTREE, against the working tree, so it
    // includes changes the agent made but did not commit. A two-dot
    // commit-to-commit range compared only the COMMITS, so an agent that
    // edited files without committing them produced an EMPTY diff — the review
    // said "this task produced no changes" and the task could never be
    // integrated.
    const diff = await this.deps.git.worktreeDiffWithUntracked(task.worktreePath, task.baseCommit)
    const files = parseDiffFiles(diff)

    // Files the task touched that its declared scope does not cover.
    const unexpectedFiles = this.findUnexpectedFiles(task, files)

    // Semantic conflicts against the other active tasks.
    const conflicts = this.findSemanticConflicts(task)

    // Textual merge feasibility — a dry-run merge that is always aborted.
    const merge = await this.deps.git.checkMergeFeasibility(task.repositoryRoot, task.branchName)

    const totalAdded = files.reduce((n, f) => n + f.added, 0)
    const totalRemoved = files.reduce((n, f) => n + f.removed, 0)

    let stage: IntegrationStage = 'review'
    let message = 'Ready for review.'
    if (conflicts.length > 0) {
      stage = 'conflict'
      message = `Semantic conflict with another task: ${conflicts.map((c) => c.detail).join('; ')}`
    } else if (unexpectedFiles.length > 0) {
      stage = 'blocked'
      message = `This change touches ${unexpectedFiles.length} file(s) outside the task's declared scope.`
    } else if (!merge.mergeable && merge.reason) {
      // The merge check could not RUN (an old Git, a bad ref) — that is not a
      // conflict, and reporting it as one would block a legitimate task on a
      // problem that does not exist.
      stage = 'blocked'
      message = merge.reason
    } else if (!merge.mergeable) {
      stage = 'conflict'
      message = `Merge conflict in ${merge.conflictFiles.length} file(s): ${merge.conflictFiles.join(', ')}`
    } else if (files.length === 0) {
      stage = 'failed'
      message = 'This task produced no changes to review.'
    }

    return {
      taskId,
      stage,
      branchName: task.branchName,
      baseCommit: task.baseCommit,
      headCommit: task.headCommit,
      files,
      diff,
      totalAdded,
      totalRemoved,
      conflicts,
      unexpectedFiles,
      mergeable: merge.mergeable,
      conflictFiles: merge.conflictFiles,
      message
    }
  }

  /**
   * Stage 5 — run the repository's own validation commands against the
   * candidate.
   *
   * Returns every command's outcome. A failure STOPS the pipeline — the
   * candidate is preserved and never promoted.
   */
  async runChecks(
    taskId: string,
    /**
     * The directory the checks run IN.
     *
     * It must be the CANDIDATE — the tree that actually contains the agent's
     * changes. Running them in the owner's checkout tested a tree without the
     * change (so a broken change passed its check), let an unrelated
     * pre-existing failure block the promotion, and wrote coverage output and
     * `node_modules` into the owner's working tree.
     */
    worktreePath?: string
  ): Promise<{ ok: boolean; results: { label: string; ok: boolean; output: string }[] }> {
    const task = this.deps.workspaces.getRecord(taskId)
    if (!task) return { ok: false, results: [] }

    const cwd = worktreePath ?? task.worktreePath
    const commands = (this.deps.validationCommands?.(task.repositoryRoot) ?? []).map((cmd) => ({
      ...cmd,
      cwd
    }))
    if (commands.length === 0) {
      // A repository with no check scripts: record that honestly rather than
      // leaving the validation status at "unknown" forever.
      this.deps.workspaces.setValidationStatus(taskId, 'skipped')
      return { ok: true, results: [] }
    }

    const runner = this.deps.runCommand
    if (!runner) return { ok: false, results: [] }

    const results: { label: string; ok: boolean; output: string }[] = []
    for (const cmd of commands) {
      let outcome: { ok: boolean; output: string }
      try {
        outcome = await runner(cmd)
      } catch (err) {
        outcome = { ok: false, output: String(err) }
      }
      results.push({ label: cmd.label, ok: outcome.ok, output: outcome.output.slice(0, 8000) })
      // Stop at the first failure: a later check would run against a tree that
      // already failed, and its result would be noise.
      if (!outcome.ok) break
    }
    const ok = results.every((r) => r.ok)
    this.deps.workspaces.setValidationStatus(taskId, ok ? 'passed' : 'failed')
    if (!ok) {
      this.deps.workspaces.block(
        taskId,
        `Validation failed: ${results.find((r) => !r.ok)?.label ?? 'a check'}`
      )
    }
    return { ok, results }
  }

  /**
   * Stage 3 + 6 — build a candidate and promote it.
   *
   * The promotion is refused when the review found a conflict, when
   * validation failed, or when the task touched files outside its scope. A
   * refused promotion PRESERVES the candidate: nothing is reset, and the
   * agent's own branch is untouched.
   */
  async promote(taskId: string, opts?: { target?: string }): Promise<PromotionResult> {
    const review = await this.review(taskId)
    if (review.stage === 'conflict' || review.stage === 'blocked' || review.stage === 'failed') {
      return {
        ok: false,
        reason: review.message,
        preservedCandidate: review.branchName
      }
    }

    const task = this.deps.workspaces.getRecord(taskId)
    if (!task) return { ok: false, reason: 'No workspace allocation was found for this task.' }

    // RESOLVE THE TARGET BEFORE CREATING THE CANDIDATE.
    //
    // The target used to be resolved AFTER the candidate branch and a full
    // second copy of the repository had been created — so a missing target
    // left a candidate worktree behind on every attempt, and the panel's
    // "default: current" was a lie (nothing ever computed the default, so an
    // empty field ALWAYS failed).
    const target = opts?.target ?? (await resolveDefaultTarget(this.deps.defaultTarget))
    if (!target) {
      return { ok: false, reason: 'No target branch was given.' }
    }

    // Build the candidate (a separate branch + worktree) so the user's branch
    // is only touched at the very last step.
    let candidate: { branch: string; worktreePath: string }
    try {
      candidate = this.deps.createCandidate
        ? await this.deps.createCandidate(task)
        : { branch: `${task.branchName}-candidate`, worktreePath: task.worktreePath }
    } catch (err) {
      return {
        ok: false,
        reason: `Could not create the candidate branch: ${err}`,
        preservedCandidate: task.branchName
      }
    }

    // Run the validation commands against the CANDIDATE — the tree that
    // contains the agent's changes.
    const checks = await this.runChecks(taskId, candidate.worktreePath)
    if (!checks.ok) {
      return {
        ok: false,
        reason: 'Validation failed — the candidate was NOT promoted.',
        preservedCandidate: candidate.branch
      }
    }

    // Promote.
    if (!this.deps.promote) {
      return { ok: false, reason: 'No promotion handler is wired.', preservedCandidate: candidate.branch }
    }

    const promoted = await this.deps.promote({
      target,
      candidateBranch: candidate.branch,
      candidateWorktree: candidate.worktreePath,
      targetRoot: task.repositoryRoot,
      taskId
    })

    if (!promoted.ok) {
      // The candidate is PRESERVED — the owner can inspect it, and the agent's
      // original branch still holds every commit.
      return {
        ok: false,
        reason: promoted.reason ?? 'Promotion failed.',
        preservedCandidate: candidate.branch
      }
    }

    // The candidate has served its purpose: clean it up so the task can be
    // promoted again (a second attempt would otherwise fail on "branch
    // already exists") and so a full second copy of the repository does not
    // sit on disk forever.
    try {
      await this.deps.discardCandidate?.(task)
    } catch {
      // A cleanup failure must not turn a successful promotion into a failure —
      // the change HAS landed. The leftover candidate is harmless.
    }
    this.deps.workspaces.markIntegrated(taskId)
    return { ok: true, target, commit: promoted.commit }
  }

  // ── helpers ───────────────────────────────────────────────────────────────

  /**
   * The files in the change set that the task's DECLARED scope does not cover.
   *
   * A task that edits a file it never declared is either confused about its
   * scope or picked up an unrelated change (a formatter, a generated file).
   * Either way the integration owner must look at it before it is promoted.
   */
  private findUnexpectedFiles(task: TaskWorkspaceRecord, files: ChangedFile[]): string[] {
    const allowed = splitPatterns(task.allowedPaths)
    const restricted = splitPatterns(task.restrictedPaths)
    // An empty allowed list means "unrestricted" — nothing is unexpected.
    if (allowed.length === 0) return []
    const out: string[] = []
    for (const f of files) {
      const p = normalizeOwnershipPath(f.path)
      // THE SAME MATCHER THE TOOL LAYER ENFORCES WITH. The two used to
      // disagree: the tool layer honoured `src/*` and `**`, this one only
      // understood a bare prefix. So a task scoped `src/*` was PERMITTED to
      // write `src/deep/x.ts` and then had that very file flagged as
      // out-of-scope — the review refused to promote a change the agent had
      // been explicitly allowed to make. And `**` (the unrestricted idiom)
      // flagged EVERY file, blocking every promotion.
      if (restricted.some((r) => matchesPattern(r, p))) {
        out.push(p)
        continue
      }
      if (!allowed.some((a) => matchesPattern(a, p))) out.push(p)
    }
    return out
  }

  /**
   * Semantic conflicts between this task and the other ACTIVE tasks.
   *
   * Two tasks that declare the same path will both succeed in their own
   * worktrees and then conflict at merge time. Flagging it BEFORE the merge
   * is what turns a confusing conflict into an explicit decision.
   */
  private findSemanticConflicts(task: TaskWorkspaceRecord): SemanticConflict[] {
    const mine = this.scopeOf(task)
    if (!mine) return []
    const out: SemanticConflict[] = []
    for (const other of this.deps.workspaces.listActive()) {
      if (other.id === task.id) continue
      const theirs = this.scopeOf(other)
      if (!theirs) continue
      const overlap = overlappingScopes(mine, theirs)
      if (overlap.length > 0) {
        out.push({
          kind: 'overlapping_scope',
          detail: `Both "${task.taskId}" and "${other.taskId}" claim ${overlap.join(', ')}`,
          taskIds: [task.taskId, other.taskId]
        })
      }
    }
    return out
  }

  /** A task's declared scope, or null when it declares none. */
  private scopeOf(task: TaskWorkspaceRecord): FileOwnership | null {
    const allowed = splitPatterns(task.allowedPaths)
    const restricted = splitPatterns(task.restrictedPaths)
    if (allowed.length === 0 && restricted.length === 0) return null
    return {
      taskId: task.taskId,
      agentId: task.agentId,
      allowedPaths: allowed,
      restrictedPaths: restricted,
      allowSharedInterfaceChanges: false
    }
  }

  /** A review skeleton for a task that does not exist. */
  private emptyReview(taskId: string, stage: IntegrationStage, message: string): IntegrationReview {
    return {
      taskId,
      stage,
      branchName: '',
      baseCommit: '',
      headCommit: '',
      files: [],
      diff: '',
      totalAdded: 0,
      totalRemoved: 0,
      conflicts: [],
      unexpectedFiles: [],
      mergeable: false,
      conflictFiles: [],
      message
    }
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

/**
 * The branch a promotion targets when the owner names none.
 *
 * The dep may be a plain string or a function — a function is resolved AT
 * PROMOTION TIME, because the repository's checked-out branch changes over the
 * life of the app and a value captured when the pipeline was constructed would
 * be stale.
 */
async function resolveDefaultTarget(
  dep: string | (() => string | Promise<string>) | undefined
): Promise<string> {
  if (typeof dep === 'function') {
    try {
      return (await dep()) ?? ''
    } catch {
      return ''
    }
  }
  return dep ?? ''
}

/** Split a comma-separated pattern list into trimmed, non-empty patterns. */
function splitPatterns(s: string): string[] {
  return s
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x.length > 0)
}

/**
 * Parse a unified diff into per-file line counts.
 *
 * The counts come from the DIFF ITSELF — the `+` and `-` lines — not from the
 * file sizes or from a model's description. A `+++`/`---` header pair is
 * skipped (it is metadata, not a change), and a binary file is reported as
 * binary with zero counts rather than being miscounted.
 */
export function parseDiffFiles(diff: string): ChangedFile[] {
  const out: ChangedFile[] = []
  if (!diff) return out
  let current: ChangedFile | null = null
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      // FLUSH the previous file. Without this the parser kept only the LAST
      // file in the diff — so a change set with three files reported one, the
      // per-file line counts described only that one, and the scope check (which
      // iterates this list) NEVER SAW an out-of-scope file unless it happened
      // to sort last. A safety gate that only fires depending on file order is
      // not a safety gate.
      if (current) out.push(current)
      // The `diff --git a/<old> b/<new>` header carries the paths, and it is
      // the ONLY path source for a BINARY change: Git emits
      // "Binary files ... differ" instead of the `---`/`+++` header pair, so a
      // parser that only reads those headers drops binary files entirely —
      // and a dropped file is a file whose change never reaches the owner.
      const paths = parseDiffGitHeader(line.slice('diff --git '.length))
      current = { path: paths.newPath || paths.oldPath, status: 'modified', added: 0, removed: 0, binary: false }
      continue
    }
    if (line.startsWith('+++ ')) {
      // The new path. `+++ /dev/null` means the file was DELETED — the path
      // must then come from the `---` line, or the entry would be dropped and
      // a pure deletion would look like "no changes at all".
      const p = line.slice(4).trim()
      if (p === '/dev/null') {
        if (current) current.status = 'deleted'
        continue
      }
      const path = stripDiffPath(p)
      if (!current) {
        current = { path, status: 'modified', added: 0, removed: 0, binary: false }
      } else {
        current.path = path
      }
      continue
    }
    if (line.startsWith('--- ')) {
      // The old path. `--- /dev/null` means the file was ADDED.
      const p = line.slice(4).trim()
      if (p === '/dev/null') {
        if (current) current.status = 'added'
        continue
      }
      const oldPath = stripDiffPath(p)
      if (!current) {
        current = { path: oldPath, status: 'modified', added: 0, removed: 0, binary: false }
      } else if (!current.path) {
        // A deletion: the `---` line carries the path (the `+++` was /dev/null).
        current.path = oldPath
      }
      continue
    }
    if (!current) continue
    if (line.startsWith('new file mode')) {
      current.status = 'added'
      continue
    }
    if (line.startsWith('deleted file mode')) {
      current.status = 'deleted'
      continue
    }
    if (line.startsWith('rename from') || line.startsWith('rename to')) {
      current.status = 'renamed'
      continue
    }
    if (line.startsWith('Binary files') || line.startsWith('GIT binary patch')) {
      current.binary = true
      continue
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      current.added++
      continue
    }
    if (line.startsWith('-') && !line.startsWith('---')) {
      current.removed++
      continue
    }
  }
  // FLUSH the last file. The loop above flushes on every `diff --git` header,
  // so the file that ends the diff is still pending here.
  if (current) out.push(current)
  return out
}

/**
 * Parse the paths out of a `diff --git a/<old> b/<new>` header.
 *
 * The header format is `a/<old> b/<new>`, but a path containing a SPACE
 * makes the split ambiguous. Git quotes such paths, so the last space-
 * separated token is the new path unless it is quoted.
 */
function parseDiffGitHeader(rest: string): { oldPath: string; newPath: string } {
  // The new path is the last token; the old path is everything between the
  // first `a/` and the last ` b/`.
  const sep = rest.lastIndexOf(' b/')
  if (sep < 0) {
    return { oldPath: stripDiffPath(rest.replace(/^a\//, '')), newPath: '' }
  }
  const oldPart = rest.slice(0, sep)
  const newPart = rest.slice(sep + 1)
  return {
    oldPath: stripDiffPath(oldPart.replace(/^a\//, '')),
    newPath: stripDiffPath(newPart)
  }
}

/**
 * Strip the `a/` / `b/` prefix Git puts on diff paths, and any trailing
 * timestamp column some tools append.
 */
function stripDiffPath(p: string): string {
  const withoutTab = p.split('\t')[0]!.trim()
  return withoutTab.replace(/^[ab]\//, '')
}

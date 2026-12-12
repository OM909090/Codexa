import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, promises as fsp } from 'node:fs'
import path from 'node:path'
import { createLogger } from '@shared/logger'
import type { PathValidator } from '../security/PathValidator'

const execFileAsync = promisify(execFile)
const log = createLogger('git:service')
/** The largest single untracked file that is inlined into a diff. */
const MAX_UNTRACKED_FILE_BYTES = 512 * 1024
/** The total budget for inlining untracked files into a diff. */
const MAX_UNTRACKED_DIFF_BYTES = 8 * 1024 * 1024

export interface GitFileChange {
  path: string
  status: 'modified' | 'added' | 'deleted' | 'untracked' | 'renamed'
  staged: boolean
}

export interface GitRepoStatus {
  isRepo: boolean
  branch: string
  clean: boolean
  files: GitFileChange[]
  error?: string
}

export interface GitWorktreeInfo {
  path: string
  /** Resolved HEAD commit SHA. Empty string for a new/empty worktree. */
  head: string
  /** Checked-out branch name. Empty string when in detached-HEAD state. */
  branch: string
  /** True when the path still exists on disk. */
  exists: boolean
}

export class GitService {
  constructor(private readonly paths?: PathValidator) {}

  private validate(root: string): string {
    return this.paths ? this.paths.validate(root) : root
  }

  // ── read operations ───────────────────────────────────────────────────────

  async status(root: string): Promise<GitRepoStatus> {
    try {
      const safeRoot = this.validate(root)
      const { stdout: isInside } = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: safeRoot,
        timeout: 5000
      })
      if (isInside.trim() !== 'true') {
        return { isRepo: false, branch: '', clean: true, files: [] }
      }

      let branch = 'HEAD'
      try {
        const { stdout: b } = await execFileAsync('git', ['branch', '--show-current'], { cwd: safeRoot, timeout: 5000 })
        branch = b.trim() || 'HEAD'
      } catch (err) {
        log.debug('git branch --show-current failed (detached HEAD):', err)
      }

      const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain', '-uall'], {
        cwd: safeRoot,
        timeout: 10000
      })

      const files: GitFileChange[] = []
      for (const line of statusOut.split('\n')) {
        if (!line || line.length < 3) continue
        const x = line[0]
        const y = line[1]
        let filePath = line.slice(3).trim()
        if (filePath.includes(' -> ')) {
          filePath = (filePath.split(' -> ').pop() ?? filePath).trim()
        }
        filePath = filePath.replace(/^"|"$/g, '')

        let status: GitFileChange['status'] = 'modified'
        if (x === '?' && y === '?') status = 'untracked'
        else if (x === 'A' || y === 'A') status = 'added'
        else if (x === 'D' || y === 'D') status = 'deleted'
        else if (x === 'R' || y === 'R') status = 'renamed'
        else status = 'modified'

        files.push({ path: filePath, status, staged: x !== ' ' && x !== '?' })
      }

      return { isRepo: true, branch, clean: files.length === 0, files }
    } catch (err) {
      // A folder that simply is not a git repo is the COMMON case (a freshly
      // opened project, /tmp, a downloaded archive) — logging a full stack per
      // status poll flooded the log. Treat "not a git repository" as a quiet
      // isRepo:false; only surface genuine failures.
      const msg = String(err)
      if (msg.includes('not a git repository')) {
        return { isRepo: false, branch: '', clean: true, files: [] }
      }
      log.warn('git status check failed:', err)
      return { isRepo: false, branch: '', clean: true, files: [], error: msg }
    }
  }

  async diff(root: string, filePath?: string): Promise<string> {
    try {
      const safeRoot = this.validate(root)
      const args = ['diff']
      if (filePath) args.push('--', filePath)
      const { stdout } = await execFileAsync('git', args, { cwd: safeRoot, timeout: 15000 })
      return stdout
    } catch (err) {
      log.warn('git diff failed:', err)
      return ''
    }
  }

  async headContent(root: string, filePath: string): Promise<string> {
    try {
      const safeRoot = this.validate(root)
      const { stdout } = await execFileAsync('git', ['show', `HEAD:${filePath}`], {
        cwd: safeRoot,
        timeout: 15000,
        maxBuffer: 16 * 1024 * 1024
      })
      // Match FileService.read: refuse binary so DiffPane never gets NULs that
      // crash Monaco and surface as the global "A UI error occurred." toast.
      if (stdout.includes('\0')) {
        throw new Error('file appears to be binary; refusing to read as text')
      }
      return stdout
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/binary/i.test(msg)) throw err instanceof Error ? err : new Error(msg)
      log.warn('git show HEAD failed:', filePath, err)
      return ''
    }
  }

  /**
   * The current HEAD commit SHA for a repo root.
   * Returns empty string when the repo is uninitialised or has no commits.
   */
  async currentCommit(root: string): Promise<string> {
    try {
      const safeRoot = this.validate(root)
      const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: safeRoot, timeout: 5000 })
      return stdout.trim()
    } catch (err) {
      log.debug('git currentCommit failed:', err)
      return ''
    }
  }

  /**
   * The top-level working-tree directory for any path inside a Git repo.
   * Returns null when `root` is not inside a Git repo.
   */
  async repoRoot(root: string): Promise<string | null> {
    try {
      const safeRoot = this.validate(root)
      const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
        cwd: safeRoot,
        timeout: 5000
      })
      return stdout.trim() || null
    } catch (err) {
      log.debug('git repoRoot failed:', err)
      return null
    }
  }

  /**
   * List all registered worktrees for the repo that contains `root`.
   */
  async listWorktrees(root: string): Promise<GitWorktreeInfo[]> {
    try {
      const safeRoot = this.validate(root)
      const { stdout } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], {
        cwd: safeRoot,
        timeout: 10000
      })
      return parseWorktreeList(stdout)
    } catch (err) {
      log.warn('git worktree list failed:', err)
      return []
    }
  }

  // ── write operations ──────────────────────────────────────────────────────

  async restore(root: string, filePath?: string): Promise<{ success: boolean; message: string }> {
    try {
      const safeRoot = this.validate(root)
      if (filePath) {
        await execFileAsync('git', ['checkout', 'HEAD', '--', filePath], { cwd: safeRoot, timeout: 10000 })
        return { success: true, message: `Restored ${filePath} from Git HEAD.` }
      } else {
        await execFileAsync('git', ['checkout', 'HEAD', '--', '.'], { cwd: safeRoot, timeout: 15000 })
        return { success: true, message: 'Restored all modified working tree files from Git HEAD.' }
      }
    } catch (err) {
      log.warn('git restore failed:', err)
      return { success: false, message: `Git restore failed: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  /**
   * Create a new branch pointing at `baseCommit` (defaults to HEAD) in the
   * repo that contains `root`.
   *
   * Safe: throws a typed error when the branch already exists so callers can
   * choose a different name rather than silently overwriting it.
   */
  async createBranch(root: string, branchName: string, baseCommit?: string): Promise<void> {
    const safeRoot = this.validate(root)
    const args = ['branch', branchName]
    if (baseCommit) args.push(baseCommit)
    await execFileAsync('git', args, { cwd: safeRoot, timeout: 10000 })
    log.debug('created branch', { root: safeRoot, branchName, baseCommit })
  }

  /**
   * Add a linked worktree at `worktreePath` on `branchName`.
   *
   * The branch must already exist (use {@link createBranch} first).
   * Returns the resolved worktree path.
   *
   * Safety guarantees:
   * - Uses argument arrays — no shell interpolation.
   * - Validates `root` with PathValidator when wired.
   * - Will not add a worktree if one already exists at that path (idempotent).
   */
  async addWorktree(root: string, worktreePath: string, branchName: string): Promise<string> {
    const safeRoot = this.validate(root)
    // Idempotent: if the directory already exists and is a valid worktree, return it.
    if (existsSync(worktreePath)) {
      const existing = await this.listWorktrees(root)
      const found = existing.find((w) => w.path === worktreePath && w.exists)
      if (found) {
        log.debug('worktree already exists, reusing', { worktreePath })
        return worktreePath
      }
    }
    await execFileAsync('git', ['worktree', 'add', worktreePath, branchName], {
      cwd: safeRoot,
      timeout: 30000
    })
    log.info('added worktree', { root: safeRoot, worktreePath, branchName })
    return worktreePath
  }

  /**
   * Remove a linked worktree.
   *
   * Safety: checks for uncommitted / untracked work first and refuses to remove
   * unless `force` is explicitly set — preserving the user's work by default.
   */
  async removeWorktree(
    root: string,
    worktreePath: string,
    opts?: { force?: boolean }
  ): Promise<{ ok: boolean; reason?: string }> {
    const safeRoot = this.validate(root)

    // Guard: refuse silent destruction of uncommitted work unless force is set.
    if (!opts?.force) {
      const dirty = await this.worktreeHasUncommittedWork(root, worktreePath)
      if (dirty) {
        return {
          ok: false,
          reason: `Worktree at ${worktreePath} has uncommitted or untracked changes. Commit or stash them first, or pass force:true to discard.`
        }
      }
    }

    try {
      const args = ['worktree', 'remove']
      if (opts?.force) args.push('--force')
      args.push(worktreePath)
      await execFileAsync('git', args, { cwd: safeRoot, timeout: 15000 })
      log.info('removed worktree', { root: safeRoot, worktreePath, force: opts?.force })
      return { ok: true }
    } catch (err) {
      log.warn('git worktree remove failed:', err)
      return { ok: false, reason: String(err) }
    }
  }

  /**
   * Prune stale worktree administrative files for entries whose directories
   * no longer exist. Safe read-only equivalent: use {@link listWorktrees} first.
   */
  async pruneWorktrees(root: string): Promise<void> {
    try {
      const safeRoot = this.validate(root)
      await execFileAsync('git', ['worktree', 'prune'], { cwd: safeRoot, timeout: 15000 })
    } catch (err) {
      log.warn('git worktree prune failed:', err)
    }
  }

  /**
   * Check whether a worktree path has uncommitted changes or untracked files.
   * Used by {@link removeWorktree} to protect uncommitted work.
   */
  async worktreeHasUncommittedWork(root: string, worktreePath: string): Promise<boolean> {
    try {
      // Validate the repo root so a caller cannot point this at an arbitrary
      // path; the worktree path itself is the cwd (its index is independent).
      this.validate(root)
      const { stdout } = await execFileAsync('git', ['status', '--porcelain', '-uall'], {
        cwd: worktreePath,
        timeout: 10000
      })
      // Any non-empty output means dirty state.
      return stdout.trim().length > 0
    } catch (err) {
      // If we can't read its status, assume dirty as the safe direction.
      log.warn('could not check worktree status, assuming dirty', { root, worktreePath, err })
      return true
    }
  }

  /**
   * The unified diff of a worktree's CHANGES against a base commit.
   *
   * WHY IT RUNS IN THE WORKTREE, AGAINST THE WORKING TREE
   * ---------------------------------------------------
   * Two things this must get right:
   *
   *   1. It must run with the WORKTREE as its cwd. A diff taken from the
   *      repository root compares the root's working tree — the OWNER's
   *      files — not the agent's.
   *   2. It must include UNCOMMITTED work. An agent edits files; it does not
   *      necessarily commit them (nothing in the runtime commits on its
   *      behalf). A two-dot range (`git diff base..branch`) compares COMMITS
   *      only, so an agent's uncommitted edits produced an EMPTY diff — the
   *      review said "this task produced no changes", and the task could never
   *      be integrated. `git diff <base>` run in the worktree compares the base
   *      commit against the worktree's working tree, which covers both the
   *      committed and the uncommitted case.
   */
  async worktreeDiff(worktreePath: string, baseCommit: string): Promise<string> {
    try {
      const { stdout } = await execFileAsync('git', ['diff', baseCommit], {
        cwd: worktreePath,
        timeout: 30000,
        maxBuffer: 8 * 1024 * 1024
      })
      return stdout
    } catch (err) {
      log.warn('git worktree diff failed:', err)
      return ''
    }
  }

  /**
   * The unified diff of a worktree's changes, INCLUDING the files that are
   * new and the files that were removed.
   *
   * `git diff <base>` covers a new file (as an addition) and a removed file
   * (as a deletion) — but only for files Git already tracks in the base. An
   * UNTRACKED file (one the agent created and never added) is invisible to
   * `git diff`, so this adds the untracked set and reports each as an
   * addition.
   */
  async worktreeDiffWithUntracked(worktreePath: string, baseCommit: string): Promise<string> {
    const tracked = await this.worktreeDiff(worktreePath, baseCommit)
    try {
      const { stdout } = await execFileAsync('git', ['ls-files', '--others', '--exclude-standard'], {
        cwd: worktreePath,
        timeout: 10000
      })
      const untracked = stdout.split('\n').map((s) => s.trim()).filter((s) => s.length > 0)
      if (untracked.length === 0) return tracked
      const parts: string[] = [tracked]
      // A hard byte budget. Reading EVERY untracked file's content is how a
      // worktree containing build output (or a dependency tree) turned a
      // review into a multi-gigabyte read. A file over the per-file cap is
      // reported as a binary addition — it is still VISIBLE in the change set,
      // which is what the review actually needs.
      let budget = MAX_UNTRACKED_DIFF_BYTES
      for (const rel of untracked.slice(0, 200)) {
        try {
          const abs = path.join(worktreePath, rel)
          let size = 0
          try {
            size = (await fsp.stat(abs)).size
          } catch (err) {
            log.debug('could not stat untracked file:', abs, err)
            size = 0
          }
          if (size > MAX_UNTRACKED_FILE_BYTES) {
            // Too large to inline — report it as a binary addition so the file
            // is still visible without reading it.
            parts.push(
              [
                `diff --git a/${rel} b/${rel}`,
                'new file mode 100644',
                '--- /dev/null',
                `+++ b/${rel}`,
                `Binary files /dev/null and b/${rel} differ`
              ].join('\n')
            )
            continue
          }
          if (budget <= 0) break
          const rawBuf = await fsp.readFile(abs)
          if (rawBuf.byteLength > MAX_UNTRACKED_FILE_BYTES || rawBuf.includes(0)) {
            parts.push(
              [
                `diff --git a/${rel} b/${rel}`,
                'new file mode 100644',
                '--- /dev/null',
                `+++ b/${rel}`,
                `Binary files /dev/null and b/${rel} differ`
              ].join('\n')
            )
            continue
          }
          const content = rawBuf.toString('utf8')
          budget -= content.length
          const lines = content.split('\n')
          if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
          parts.push(
            [
              `diff --git a/${rel} b/${rel}`,
              'new file mode 100644',
              '--- /dev/null',
              `+++ b/${rel}`,
              `@@ -0,0 +1,${lines.length} @@`,
              ...lines.map((l) => `+${l}`)
            ].join('\n')
          )
        } catch (err) {
          log.debug('untracked file read failed, treating as binary:', rel, err)
          // A binary or unreadable untracked file — report it as a binary
          // addition so it is still VISIBLE in the change set.
          parts.push(
            [
              `diff --git a/${rel} b/${rel}`,
              'new file mode 100644',
              '--- /dev/null',
              `+++ b/${rel}`,
              `Binary files /dev/null and b/${rel} differ`
            ].join('\n')
          )
        }
      }
      return parts.filter((p) => p.length > 0).join('\n')
    } catch (err) {
      log.warn('git untracked listing failed:', err)
      return tracked
    }
  }

  /**
   * Commit EVERYTHING in a worktree — tracked changes, new files, deletions.
   *
   * WHY THIS EXISTS
   * ───────────────
   * An agent writes files; it does not commit them. Nothing in the runtime
   * commits on its behalf. So the agent's work lived in the worktree's
   * WORKING TREE, and the promotion built the candidate branch from the
   * worktree's HEAD — which was still the base commit. The candidate therefore
   * contained NONE of the agent's work, and the promotion fast-forwarded the
   * target to an empty branch and reported SUCCESS. The owner was told a
   * change landed; the branch was unchanged.
   *
   * The commit is made ON THE AGENT'S OWN BRANCH, in the agent's own worktree.
   * It is the agent's work being recorded — not the owner's branch being
   * touched, and not the user's working tree being written to.
   *
   * Returns the new commit sha, the unchanged HEAD when there was nothing to
   * commit, or null when git itself failed.
   */
  async commitAll(worktreePath: string, message: string): Promise<string | null> {
    try {
      // Stage everything, including deletions and untracked files.
      await execFileAsync('git', ['add', '-A'], { cwd: worktreePath, timeout: 30000 })
      // Is there anything staged?
      const { stdout: staged } = await execFileAsync(
        'git',
        ['diff', '--cached', '--name-only'],
        { cwd: worktreePath, timeout: 15000 }
      )
      if (staged.trim().length === 0) {
        // Nothing to commit — the agent's work was already committed, or it
        // produced no changes. The caller decides what that means.
        const { stdout: head } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
          cwd: worktreePath,
          timeout: 10000
        })
        return head.trim()
      }
      // Without a configured identity `git commit` refuses, the failure lands in
      // the catch below, and promotion silently ships the base commit instead of
      // the agent's work. Supply a labelled agent identity only where none exists.
      const identity = await this.fallbackIdentityArgs(worktreePath)
      await execFileAsync('git', [...identity, 'commit', '-m', message, '--no-verify'], {
        cwd: worktreePath,
        timeout: 30000
      })
      const { stdout: head } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
        cwd: worktreePath,
        timeout: 10000
      })
      return head.trim()
    } catch (err) {
      log.warn('git commitAll failed:', err)
      return null
    }
  }

  /** `-c user.*` overrides for whichever of name/email the repo has no value for. */
  private async fallbackIdentityArgs(cwd: string): Promise<string[]> {
    const has = async (key: string): Promise<boolean> => {
      try {
        const { stdout } = await execFileAsync('git', ['config', '--get', key], { cwd, timeout: 5000 })
        return stdout.trim().length > 0
      } catch (err) {
        // `git config --get` exits 1 when the key is unset — that is the answer.
        log.debug(`git identity ${key} not configured:`, err instanceof Error ? err.message : err)
        return false
      }
    }
    const [name, email] = await Promise.all([has('user.name'), has('user.email')])
    const args: string[] = []
    if (!name && !process.env.GIT_AUTHOR_NAME) args.push('-c', 'user.name=Codexa Agent')
    if (!email && !process.env.GIT_AUTHOR_EMAIL) args.push('-c', 'user.email=codexa-agent@localhost')
    return args
  }

  /**
   * Delete a branch. Used to clean up the candidate after a promotion.
   *
   * REFUSES when the branch is checked out in any worktree — deleting it then
   * would leave that worktree pointing at a branch that no longer exists.
   */
  async deleteBranch(root: string, branchName: string): Promise<{ ok: boolean; reason?: string }> {
    try {
      const safeRoot = this.validate(root)
      const worktrees = await this.listWorktrees(safeRoot)
      if (worktrees.some((w) => w.branch === branchName && w.exists)) {
        return { ok: false, reason: 'The branch is checked out in a worktree; remove that worktree first.' }
      }
      await execFileAsync('git', ['branch', '-D', branchName], { cwd: safeRoot, timeout: 10000 })
      return { ok: true }
    } catch (err: unknown) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) }
    }
  }

  /**
   * Check whether `branchName` merges cleanly into `targetBranch`.
   *
   * READ-ONLY BY CONSTRUCTION.
   * ─────────────────────────
   * This uses `git merge-tree --write-tree`, which performs the merge in the
   * OBJECT DATABASE and reports the result — it never touches the working
   * tree, the index, or HEAD. The previous implementation ran a real
   * `git merge --no-commit` in the user's checkout and then aborted it, which
   * meant the feasibility check MUTATED THE OWNER'S WORKING TREE: for the
   * duration of the merge the tree held a half-merged state, any uncommitted
   * work could conflict with it, and an abort could fail leaving the user's
   * checkout in a conflicted state with no recovery. A feasibility CHECK
   * must not be able to damage the thing it is checking.
   *
   * Exit code 0 ⇒ the merge is clean. Exit code 1 ⇒ a conflict; the
   * conflicting paths are printed by `--name-only` on stdout.
   *
   * Requires Git ≥ 2.38 (the `--write-tree` form). On an older Git the
   * check reports "not mergeable" with an explanatory conflict list rather
   * than silently claiming success.
   */
  async checkMergeFeasibility(
    root: string,
    branchName: string,
    targetBranch = 'HEAD'
  ): Promise<{ mergeable: boolean; conflictFiles: string[]; reason?: string }> {
    const safeRoot = this.validate(root)
    try {
      // --write-tree: do a real merge, but only in the object database.
      // --name-only: on conflict, print the conflicting paths (one per line)
      // instead of the tree object.
      await execFileAsync(
        'git',
        ['merge-tree', '--write-tree', '--name-only', targetBranch, branchName],
        { cwd: safeRoot, timeout: 30000 }
      )
      // Exit 0 ⇒ clean. The first line of stdout is the resulting tree object;
      // the rest are informational messages.
      return { mergeable: true, conflictFiles: [] }
    } catch (err: unknown) {
      // Exit 1 ⇒ conflict. The conflicting paths are on STDOUT (the
      // `--name-only` form), and the human-readable "CONFLICT (content): ..."
      // lines follow it.
      //
      // Node's execFile puts stdout/stderr on the ERROR OBJECT, not in its
      // message — the message is only "Command failed: <cmd>". Reading the
      // message (which is what this did) meant the conflict list was ALWAYS
      // empty, so every conflict was reported as "Merge conflict in 0 file(s)".
      const e = err as { stdout?: string; stderr?: string; message?: string; code?: number }
      const stdout = typeof e.stdout === 'string' ? e.stdout : ''
      const stderr = typeof e.stderr === 'string' ? e.stderr : ''
      const msg = e.message ?? String(err)
      // Git < 2.38 lacks `--write-tree`; fall back to classic 3-way
      // `git merge-tree <base> <target> <branch>`, which is also 100% read-only
      // (never touches the working tree or index).
      if (/unknown option|unrecognized option|usage: git merge-tree/i.test(`${msg}\n${stderr}`)) {
        return await this.checkMergeFeasibilityLegacy(safeRoot, branchName, targetBranch)
      }
      // A REAL conflict is signalled by Git's "CONFLICT (...)" marker. Without
      // this check every other failure — a deleted branch, a typo, a bad ref —
      // was reported as a conflict, and the task was permanently blocked on a
      // conflict that did not exist.
      const hasConflict = /CONFLICT \(/.test(stdout) || /CONFLICT \(/.test(stderr)
      if (!hasConflict) {
        return {
          mergeable: false,
          conflictFiles: [],
          reason: `The merge check could not run: ${firstLine(stderr || msg)}`
        }
      }
      return { mergeable: false, conflictFiles: parseConflictFiles(stdout, stderr) }
    }
  }

  /**
   * Read-only 3-way merge feasibility check for Git < 2.38 (where `merge-tree
   * --write-tree` does not exist). Runs `git merge-base` followed by classic
   * `git merge-tree <base> <target> <branch>`, which computes the merge purely
   * in memory without modifying the working tree or index.
   */
  private async checkMergeFeasibilityLegacy(
    safeRoot: string,
    branchName: string,
    targetBranch: string
  ): Promise<{ mergeable: boolean; conflictFiles: string[]; reason?: string }> {
    let base: string
    try {
      const mb = await execFileAsync('git', ['merge-base', targetBranch, branchName], {
        cwd: safeRoot,
        timeout: 30000
      })
      base = mb.stdout.trim()
      if (!base) {
        return { mergeable: false, conflictFiles: [], reason: 'The merge check could not determine a common merge base.' }
      }
    } catch (err: unknown) {
      const e = err as { stderr?: string; message?: string }
      const stderr = typeof e.stderr === 'string' ? e.stderr : ''
      const msg = e.message ?? String(err)
      return {
        mergeable: false,
        conflictFiles: [],
        reason: `The merge check could not run: ${firstLine(stderr || msg)}`
      }
    }

    try {
      const { stdout } = await execFileAsync('git', ['merge-tree', base, targetBranch, branchName], {
        cwd: safeRoot,
        timeout: 30000,
        maxBuffer: 16 * 1024 * 1024
      })
      const conflicts = parseLegacyMergeTreeConflicts(stdout)
      if (conflicts.length > 0) {
        return { mergeable: false, conflictFiles: conflicts }
      }
      return { mergeable: true, conflictFiles: [] }
    } catch (err: unknown) {
      const e = err as { stderr?: string; message?: string }
      const stderr = typeof e.stderr === 'string' ? e.stderr : ''
      const msg = e.message ?? String(err)
      return {
        mergeable: false,
        conflictFiles: [],
        reason: `The merge check could not run: ${firstLine(stderr || msg)}`
      }
    }
  }

  /**
   * The branch a worktree has checked out, or '' for a detached HEAD.
   */
  async currentBranch(root: string): Promise<string> {
    try {
      const safeRoot = this.validate(root)
      const { stdout } = await execFileAsync('git', ['branch', '--show-current'], {
        cwd: safeRoot,
        timeout: 10000
      })
      return stdout.trim()
    } catch (err) {
      log.debug('git currentBranch failed:', err)
      return ''
    }
  }

  /**
   * Fast-forward a branch to another one, PROTECTING uncommitted work.
   *
   * This is the promotion primitive. `git merge --ff-only` refuses when the
   * incoming change would overwrite a locally-modified file — Git aborts with
   * "Your local changes … would be overwritten by merge" and the owner's
   * uncommitted work and unsaved editor buffers are left EXACTLY as they
   * were. That is the guarantee a controlled promotion needs: the owner
   * never loses work to an agent's change.
   *
   * It also refuses when the branches have DIVERGED (the target is not an
   * ancestor of the source), because a fast-forward is then impossible. That
   * is the right answer, not a limitation: reconciling a diverged history is
   * the owner's decision, not something a promotion does silently.
   */
  async fastForward(
    root: string,
    sourceBranch: string
  ): Promise<{ ok: boolean; commit?: string; reason?: string }> {
    // The target is whichever branch is checked out here.
    const current = await this.currentBranch(root)
    if (!current) {
      return { ok: false, reason: 'No branch is checked out in that directory.' }
    }
    return this.fastForwardTo(root, current, sourceBranch)
  }

  /**
   * Fast-forward a SPECIFIC branch to another one, safely.
   *
   * WHY NOT JUST `git merge --ff-only` IN THE OWNER'S CHECKOUT
   * -------------------------------------------------------
   * `git merge` always acts on the branch that is CHECKED OUT in the directory
   * it runs in. So a promotion that asked for `main` but ran in a checkout on
   * `feature` would advance `feature` — while reporting "promoted to main".
   * The owner was told one thing and another happened.
   *
   * This resolves the target explicitly:
   *   * the target branch is checked out SOMEWHERE (the owner's checkout, or a
   *     worktree) -> the fast-forward happens THERE, in that worktree, so Git's
   *     own protection against overwriting uncommitted work applies;
   *   * the target branch is checked out NOWHERE -> the branch POINTER is
   *     advanced with `git update-ref`, which touches no working tree at all.
   *
   * In both cases the fast-forward must be a REAL one: the target's current
   * commit must be an ancestor of the source. A diverged history is refused —
   * reconciling it is the owner's decision, not a promotion's.
   */
  async fastForwardTo(
    root: string,
    targetBranch: string,
    sourceBranch: string
  ): Promise<{ ok: boolean; commit?: string; reason?: string }> {
    const safeRoot = this.validate(root)
    // The target is a BRANCH NAME, never a ref path. A renderer-supplied
    // `refs/stash` would have let it overwrite the owner's stash; a
    // `refs/remotes/origin/main` would have moved a remote-tracking ref; and
    // a name starting with `-` would have been passed to git as an OPTION.
    const canonical = canonicalBranchName(targetBranch)
    if (!canonical) {
      return { ok: false, reason: `"${targetBranch}" is not a valid branch name.` }
    }
    const source = canonicalBranchName(sourceBranch)
    if (!source) {
      return { ok: false, reason: `"${sourceBranch}" is not a valid branch name.` }
    }
    targetBranch = canonical
    sourceBranch = source
    try {
      // Is the target an ancestor of the source? (A fast-forward is possible.)
      try {
        await execFileAsync(
          'git',
          ['merge-base', '--is-ancestor', targetBranch, sourceBranch],
          { cwd: safeRoot, timeout: 15000 }
        )
      } catch (err) {
        log.debug('git merge-base --is-ancestor failed:', err)
        return {
          ok: false,
          reason:
            `The target branch "${targetBranch}" has moved since this task started, so it cannot be ` +
            'fast-forwarded. The candidate was preserved — review it and reconcile manually.'
        }
      }
      // Where (if anywhere) is the target branch checked out?
      const worktrees = await this.listWorktrees(safeRoot)
      // The worktree list reports BARE branch names, so the comparison must
      // use the canonical form too. When the target carried a `refs/heads/`
      // prefix the lookup missed the owner's worktree and the code took the
      // update-ref path — advancing the branch pointer UNDERNEATH the owner's
      // checkout, so their working tree no longer matched the branch they were
      // on, and Git's own protection against overwriting uncommitted work was
      // skipped entirely.
      const holder = worktrees.find((w) => w.branch === canonical && w.exists)
      if (holder) {
        // The branch is checked out: merge THERE, so Git protects that
        // worktree's uncommitted work.
        await execFileAsync('git', ['merge', '--ff-only', sourceBranch], {
          cwd: holder.path,
          timeout: 60000
        })
      } else {
        // Checked out nowhere: advance the POINTER. No working tree is
        // touched, so nothing the owner has open can be disturbed.
        const { stdout: sha } = await execFileAsync('git', ['rev-parse', sourceBranch], {
          cwd: safeRoot,
          timeout: 10000
        })
        // ALWAYS `refs/heads/<name>` — a validated name, never a caller-
        // supplied ref path.
        const ref = `refs/heads/${canonical}`
        await execFileAsync('git', ['update-ref', ref, sha.trim()], { cwd: safeRoot, timeout: 10000 })
      }
      const { stdout } = await execFileAsync('git', ['rev-parse', targetBranch], {
        cwd: safeRoot,
        timeout: 10000
      })
      return { ok: true, commit: stdout.trim() }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/local changes .* would be overwritten/i.test(msg)) {
        return {
          ok: false,
          reason:
            'Your uncommitted changes would be overwritten by this integration. ' +
            'Commit or stash them, then promote again — nothing was changed.'
        }
      }
      return { ok: false, reason: `The fast-forward failed: ${firstLine(msg)}` }
    }
  }

  /**
   * Merge `branchName` into `targetBranch` and create a merge commit.
   *
   * ONLY ever called against a CANDIDATE worktree — never against the owner's
   * checkout. The candidate's HEAD is fast-forwarded to the merge result, so
   * the owner's branch is untouched until they explicitly promote it.
   *
   * Returns the new commit sha, or an error message.
   */
  async mergeInto(
    candidateWorktree: string,
    targetBranch: string,
    branchName: string
  ): Promise<{ ok: boolean; commit?: string; reason?: string }> {
    // `targetBranch` names the branch the candidate is based on. The merge
    // itself is `branchName` INTO the candidate's checked-out branch, so the
    // parameter is only used to name the result — the candidate worktree is
    // already checked out on the branch that must receive the change.
    void targetBranch
    try {
      // --no-ff: always record a merge commit, so the promotion is visible in
      // the history as a distinct step (a fast-forward would be invisible).
      await execFileAsync('git', ['merge', '--no-ff', '--no-edit', branchName], {
        cwd: candidateWorktree,
        timeout: 60000
      })
      const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
        cwd: candidateWorktree,
        timeout: 10000
      })
      return { ok: true, commit: stdout.trim() }
    } catch (err: unknown) {
      // A conflicted merge leaves MERGE_HEAD in the candidate worktree. Abort
      // it so the candidate is usable again — the candidate is disposable, but
      // it must not be left in a state where the next attempt fails for a
      // different reason.
      await execFileAsync('git', ['merge', '--abort'], { cwd: candidateWorktree, timeout: 10000 }).catch(
        (abortErr: unknown) => {
          log.debug('git merge --abort had nothing to abort', String(abortErr))
        }
      )
      const msg = err instanceof Error ? err.message : String(err)
      return { ok: false, reason: `Merge failed: ${firstLine(msg)}` }
    }
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

/**
 * Parse the `git worktree list --porcelain` output.
 *
 * Format (one block per worktree, blank-line separated):
 *   worktree /path/to/wt
 *   HEAD <sha>
 *   branch refs/heads/<name>  |  detached
 */
function parseWorktreeList(raw: string): GitWorktreeInfo[] {
  const out: GitWorktreeInfo[] = []
  const blocks = raw.split(/\n\n+/)
  for (const block of blocks) {
    if (!block.trim()) continue
    const lines = block.split('\n')
    let path = ''
    let head = ''
    let branch = ''
    for (const line of lines) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length).trim()
      else if (line.startsWith('HEAD ')) head = line.slice('HEAD '.length).trim()
      else if (line.startsWith('branch ')) branch = line.slice('branch '.length).replace('refs/heads/', '').trim()
      else if (line === 'detached') branch = ''
    }
    if (path) out.push({ path, head, branch, exists: existsSync(path) })
  }
  return out
}

/**
 * Extract conflict file paths from a merge failure.
 *
 * Two sources, because the two Git forms report differently:
 *   • `git merge-tree --write-tree --name-only` prints the conflicting PATHS
 *     on stdout, one per line, before the informational "CONFLICT (content):"
 *     messages.
 *   • A regular `git merge` prints "CONFLICT (content): Merge conflict in
 *     <file>" on stderr.
 *
 * The path-only lines are distinguished from the messages by the absence of a
 * "CONFLICT" marker and the absence of a space (a path with a space in it
 * would be quoted by Git, so the quoted form is also accepted).
 */
function parseConflictFiles(stdout: string, stderr: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (p: string): void => {
    const clean = p.replace(/^"|"$/g, '').trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    out.push(clean)
  }
  // The `CONFLICT (…): Merge conflict in <file>` form.
  for (const line of stderr.split('\n')) {
    const m = line.match(/Merge conflict in (.+)$/)
    if (m?.[1]) push(m[1])
  }
  // The `merge-tree --name-only` form: bare path lines before the messages.
  for (const line of stdout.split('\n')) {
    const t = line.trim()
    if (!t) continue
    if (t.startsWith('CONFLICT') || t.startsWith('Auto-merging') || t.startsWith('warning:')) continue
    // A tree object hash (the first line of a successful merge-tree) is not a path.
    if (/^[0-9a-f]{40,64}$/i.test(t)) continue
    push(t)
  }
  return out
}

/**
 * Parse conflicting file paths from classic 3-way `git merge-tree <base> <ours> <theirs>`
 * output (Git < 2.38). Each section starts at column 0 with a status header
 * (`changed in both`, `added in both`, `removed in local`, `removed in remote`,
 * `merged`, etc.), followed by indented `base`/`our`/`their`/`result` entry lines
 * and optional unified diff lines. A section represents a real conflict when:
 *   - its diff emits conflict markers (`<<<<<<<`), OR
 *   - it is a tree conflict (`added in both` with conflict markers or differing
 *     blobs, or modify/delete where one side modified and the other removed).
 */
export function parseLegacyMergeTreeConflicts(stdout: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (p: string): void => {
    const clean = p.replace(/^"|"$/g, '').trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    out.push(clean)
  }

  let section = ''
  let currentPath = ''
  let hasBase = false
  let hasOur = false
  let hasTheir = false
  let hasConflictMarker = false
  let baseSha = ''
  let ourSha = ''
  let theirSha = ''

  const flush = (): void => {
    if (!section || !currentPath) return
    const isModifyDelete =
      (section === 'removed in local' && hasBase && hasTheir && baseSha !== theirSha) ||
      (section === 'removed in remote' && hasBase && hasOur && baseSha !== ourSha)
    const isAddAdd = section === 'added in both' && hasOur && hasTheir && ourSha !== theirSha
    if (hasConflictMarker || isModifyDelete || isAddAdd) {
      push(currentPath)
    }
  }

  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (!line) continue

    // Top-level section headers begin at column 0 and are not diff markers.
    if (!/^\s/.test(line) && !line.startsWith('@@') && !line.startsWith('+') && !line.startsWith('-') && !line.startsWith('<') && !line.startsWith('=') && !line.startsWith('>')) {
      flush()
      section = line.trim()
      currentPath = ''
      hasBase = false
      hasOur = false
      hasTheir = false
      hasConflictMarker = false
      baseSha = ''
      ourSha = ''
      theirSha = ''
      continue
    }

    const entry = /^\s+(base|our|their|result)\s+\d+\s+([0-9a-f]+)\s+(.+)$/.exec(line)
    if (entry) {
      const role = entry[1] ?? ''
      const sha = entry[2] ?? ''
      const filePath = entry[3] ?? ''
      if (!currentPath) currentPath = filePath
      if (role === 'base') {
        hasBase = true
        baseSha = sha
      } else if (role === 'our') {
        hasOur = true
        ourSha = sha
      } else if (role === 'their') {
        hasTheir = true
        theirSha = sha
      }
      continue
    }

    if (/^\+?<{7}\s/.test(line) || /^CONFLICT\s*\(/.test(line)) {
      hasConflictMarker = true
    }
  }
  flush()
  return out
}

/**
 * A validated git BRANCH NAME.
 *
 * Returns the canonical name, or null when the input is not a valid branch.
 *
 * WHY THIS EXISTS
 * ───────────────
 * The promotion target arrives from the RENDERER. It was used to build a ref
 * path (`refs/heads/<target>`) — but the `refs/` prefix was preserved when the
 * caller supplied one, so a renderer could ask for `refs/stash` and OVERWRITE
 * the OWNER'S STASH, or `refs/remotes/origin/main` and move a remote-tracking
 * ref, or `refs/heads/HEAD` and create a branch literally named HEAD.
 *
 * A branch name is a plain path component: it may contain letters, digits,
 * `.`, `_`, `-` and `/`, it may not start with `-` (git would read it as an
 * option), it may not contain `..`, and it may not be a ref path.
 */
function canonicalBranchName(raw: string): string | null {
  const name = (raw ?? '').trim()
  if (!name) return null
  // A ref path is not a branch name.
  if (name.startsWith('refs/')) return null
  // An option is not a branch name.
  if (name.startsWith('-')) return null
  // Git's own rules, minus the ones that only apply to full ref paths.
  if (name.includes('..')) return null
  if (name.includes('//')) return null
  if (name.endsWith('/') || name.endsWith('.')) return null
  if (name.endsWith('.lock')) return null
  // Only the characters git allows in a branch name.
  if (!/^[A-Za-z0-9._\/-]+$/.test(name)) return null
  // A path component may not begin with a dot.
  for (const part of name.split('/')) {
    if (!part) return null
    if (part.startsWith('.')) return null
  }
  return name
}

/**
 * The first non-empty line of a message, for a compact error.
 */
function firstLine(msg: string): string {
  for (const line of msg.split('\n')) {
    const t = line.trim()
    if (t) return t
  }
  return 'unknown error'
}

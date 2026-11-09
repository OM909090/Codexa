/**
 * WorkspaceGitService — the Git surface the Code workspace's Source Control
 * view needs. Kept separate from GitService (which owns the agent→candidate
 * promotion pipeline) so the two never interlock: this one is READ-ONLY for
 * history and MUTATING for stage/commit/branch operations the owner chose.
 *
 * Every method:
 *   • validates the repo root through the PathValidator jail,
 *   • shells out to the real git CLI with an argument array (no shell
 *     interpolation),
 *   • returns typed DTOs (never raw git output to the renderer), and
 *   • fails CLOSED: any error returns a typed failure, never a half-parsed
 *     success.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createLogger } from '@shared/logger'
import type { PathValidator } from '../security/PathValidator'
import type {
  GitAheadBehind,
  GitApplyPatchResult,
  GitBlameLine,
  GitBranchCompare,
  GitBranches,
  GitCommitResult,
  GitCommitStat,
  GitLogEntry,
  GitRemoteInfo,
  GitStashEntry,
  GitStatusEntry,
  GitTag
} from '@shared/gitTypes'
const execFileAsync = promisify(execFile)
const log = createLogger('git:workspace')
export class WorkspaceGitService {
  constructor(private readonly paths?: PathValidator) {}
  private validate(root: string): string {
    return this.paths ? this.paths.validate(root) : root
  }
  private async git(root: string, args: string[], timeout = 10000): Promise<{ stdout: string; stderr: string }> {
    return execFileAsync('git', args, { cwd: this.validate(root), timeout, encoding: 'utf8' }) as Promise<{
      stdout: string
      stderr: string
    }>
  }
  /**
   * Extract a useful one-line reason from a git failure. execFile puts stdout
   * and stderr on the ERROR OBJECT (not in `.message`, which is only "Command
   * failed: ..."), so parse those first.
   */
  private errMsg(err: unknown): string {
    const e = err as { stdout?: string; stderr?: string; message?: string }
    const stderr = typeof e?.stderr === 'string' ? e.stderr : ''
    const stdout = typeof e?.stdout === 'string' ? e.stdout : ''
    const line = (stderr || stdout)
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !/^hint:/i.test(l))
    if (line) return line
    const msg = e?.message ?? String(err)
    // Pull the trailing reason out of "Command failed: git branch -d x" by
    // finding the last meaningful line of the combined output.
    return msg.split('\n').filter(Boolean).slice(-1)[0] ?? 'unknown error'
  }
  private async isRepo(root: string): Promise<boolean> {
    try {
      const { stdout } = await this.git(root, ['rev-parse', '--is-inside-work-tree'], 3000)
      return stdout.trim() === 'true'
    } catch {
      return false
    }
  }
  /** All changes (staged + unstaged + untracked), like `git status --porcelain=v1 -uall`. */
  async status(root: string): Promise<GitStatusEntry[]> {
    try {
      if (!(await this.isRepo(root))) return []
      const { stdout } = await this.git(root, ['status', '--porcelain=v1', '-uall'], 10000)
      const out: GitStatusEntry[] = []
      for (const line of stdout.split('\n')) {
        if (!line || line.length < 3) continue
        const x = line[0] ?? ' '
        const y = line[1] ?? ' '
        let filePath = line.slice(3).trim()
        if (filePath.includes(' -> ')) filePath = filePath.split(' -> ').pop()!.trim()
        filePath = filePath.replace(/^"|"$/g, '')
        const map = (c: string): GitStatusEntry['status'] => {
          if (c === 'A') return 'added'
          if (c === 'D') return 'deleted'
          if (c === 'R') return 'renamed'
          if (c === 'C') return 'copied'
          if (c === 'T') return 'typechange'
          if (c === 'M') return 'modified'
          if (c === '?') return 'untracked'
          return 'modified'
        }
        const staged: GitStatusEntry = {
          path: filePath,
          status: map(x),
          staged: x !== ' ' && x !== '?'
        }
        out.push(staged)
        if (y !== ' ' && y !== '?') {
          out.push({ path: filePath, status: map(y), staged: false })
        } else if (x === '?' && y === '?') {
          // Untracked shows as one entry (already pushed with status untracked).
        }
      }
      return out
    } catch (err) {
      log.warn('git status failed:', err)
      return []
    }
  }
  /** Local + remote branches with ahead/behind and upstream. */
  async branches(root: string): Promise<GitBranches> {
    const empty: GitBranches = { local: [], remote: [] }
    try {
      if (!(await this.isRepo(root))) return empty
      // Local branches with upstream + ahead/behind in one pass.
      const { stdout } = await this.git(
        root,
        ['branch', '--format=%(refname:short)|%(upstream:short)|%(upstream:track)|%(HEAD)|%(objectname:short)'],
        10000
      )
      const local = [] as GitBranches['local']
      for (const raw of stdout.split('\n')) {
        if (!raw.trim()) continue
        const [name, upstream, track, headMark, sha] = raw.split('|')
        if (!name) continue
        const current = (headMark ?? '').trim() === '*'
        let ahead = 0
        let behind = 0
        const m = /(ahead (\d+))?(behind (\d+))?/.exec(track ?? '')
        if (m) {
          ahead = m[2] ? parseInt(m[2], 10) : 0
          behind = m[4] ? parseInt(m[4], 10) : 0
        }
        local.push({ name: name.trim(), current, ahead, behind, upstream: (upstream ?? '').trim(), lastCommit: (sha ?? '').trim() })
      }
      const { stdout: remoteOut } = await this.git(root, ['branch', '-r', '--format=%(refname:short)|%(HEAD)'], 10000)
      const remote = [] as GitBranches['remote']
      for (const raw of remoteOut.split('\n')) {
        if (!raw.trim()) continue
        const [name, headMark] = raw.split('|')
        if (!name) continue
        remote.push({ name: name.trim(), current: (headMark ?? '').trim() === '*' })
      }
      return { local, remote }
    } catch (err) {
      log.warn('git branches failed:', err)
      return empty
    }
  }
  /** First-parent history from HEAD, bounded. */
  async log(root: string, limit = 100, skip = 0): Promise<GitLogEntry[]> {
    try {
      if (!(await this.isRepo(root))) return []
      const n = Math.max(1, Math.min(500, Math.floor(limit)))
      const s = Math.max(0, Math.floor(skip))
      // Record separators: %x1e between records, %x1f between fields.
      // --shortstat yields one ` N files changed, X insertions(+), Y deletions(-)`
      // line AFTER each record line (absent on merge commits).
      const fmt = ['%H', '%P', '%an', '%ae', '%at', '%s', '%D'].join('%x1f') + '%x1e'
      const { stdout } = await this.git(root, ['log', `--max-count=${n}`, `--skip=${s}`, '--date-order', `--format=${fmt}`, '--shortstat'], 15000)
      const out: GitLogEntry[] = []
      // git prints `<record>\x1e\n\n <shortstat>\n` — the stat for a commit
      // lands AFTER its delimiter and BEFORE the next record, so splitting on
      // \x1e alone cannot pair them. Walk the stream LINE BY LINE instead: a
      // line with \x1f is a record, a shortstat line patches the PREVIOUS
      // record, and anything else is noise.
      const statRe = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/
      for (const rawLine of stdout.split('\n')) {
        const line = rawLine.trim()
        if (!line) continue
        const m = statRe.exec(line)
        if (m && !line.includes('\x1f')) {
          const last = out[out.length - 1]
          if (last) {
            last.filesChanged = parseInt(m[1] ?? '0', 10) || 0
            last.added = parseInt(m[2] ?? '0', 10) || 0
            last.removed = parseInt(m[3] ?? '0', 10) || 0
          }
          continue
        }
        if (!line.includes('\x1f')) continue
        const [sha = '', parents = '', author = '', email = '', at = '', subject = '', refsRaw = ''] = line.replace(/\x1e$/, '').split('\x1f')
        if (!sha) continue
        const ts = parseInt(at ?? '0', 10) || 0
        const refs = (refsRaw ?? '').split(',').map((r) => r.trim()).filter(Boolean)
        out.push({
          sha,
          shortSha: sha.slice(0, 7),
          parents: parents.trim().split(/\s+/).filter(Boolean),
          author: author ?? '',
          email: email ?? '',
          timestamp: ts * 1000,
          subject: subject ?? '',
          reachableFromHead: true,
          refs,
          added: 0,
          removed: 0,
          filesChanged: 0
        })
      }
      return out
    } catch (err) {
      log.warn('git log failed:', err)
      return []
    }
  }
  /**
   * Per-commit file stats (numstat) for the graph drill-down.
   * `git diff-tree -r --root --numstat --no-commit-id <sha>` is arg-array only;
   * the sha is validated as hex so it can never become a flag.
   */
  async commitStat(root: string, sha: string): Promise<GitCommitStat> {
    const empty = { sha: '', shortSha: '', added: 0, removed: 0, files: [] as GitCommitStat['files'] }
    try {
      if (!(await this.isRepo(root))) return empty
      const clean = String(sha ?? '').trim().toLowerCase()
      if (!/^[0-9a-f]{4,40}$/.test(clean)) return empty
      const { stdout } = await this.git(root, ['diff-tree', '-r', '--root', '--no-commit-id', '--numstat', clean], 10000)
      const files: GitCommitStat['files'] = []
      let added = 0
      let removed = 0
      for (const line of stdout.split('\n')) {
        if (!line.trim()) continue
        const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line)
        if (!m) continue
        const a = m[1] === '-' ? 0 : parseInt(m[1] ?? '0', 10) || 0
        const d = m[2] === '-' ? 0 : parseInt(m[2] ?? '0', 10) || 0
        // Rename entries look like `dir/{old => new}/file` or `old => new`;
        // keep the tail as-is — it names both sides.
        files.push({ path: m[3] ?? '', added: a, removed: d })
        added += a
        removed += d
      }
      return { sha: clean, shortSha: clean.slice(0, 7), added, removed, files }
    } catch (err) {
      log.warn('git commit stat failed:', err)
      return empty
    }
  }
  /** ahead/behind vs the upstream of the current branch. */
  async aheadBehind(root: string): Promise<GitAheadBehind> {
    const fallback: GitAheadBehind = { branch: '', upstream: '', ahead: 0, behind: 0, isRepo: false }
    try {
      if (!(await this.isRepo(root))) return fallback
      const { stdout: branch } = await this.git(root, ['branch', '--show-current'], 3000)
      const name = branch.trim() || 'HEAD'
      const { stdout: upstream } = await this.git(root, ['rev-parse', '--abbrev-ref', '@{upstream}'], 3000).catch(() => ({ stdout: '' }))
      const up = upstream.trim()
      if (!up) return { branch: name, upstream: '', ahead: 0, behind: 0, isRepo: true }
      const { stdout: counts } = await this.git(root, ['rev-list', '--left-right', '--count', `HEAD...${up}`], 5000)
      const [ahead, behind] = counts.trim().split('\t').map((n) => parseInt(n, 10) || 0)
      return { branch: name, upstream: up, ahead: ahead ?? 0, behind: behind ?? 0, isRepo: true }
    } catch (err) {
      log.warn('git ahead/behind failed:', err)
      return fallback
    }
  }
  /** Configured remotes with their fetch/push URLs. */
  async remotes(root: string): Promise<GitRemoteInfo[]> {
    try {
      if (!(await this.isRepo(root))) return []
      const { stdout } = await this.git(root, ['remote', '-v'], 5000)
      const map = new Map<string, GitRemoteInfo>()
      for (const line of stdout.split('\n')) {
        const m = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line.trim())
        if (!m) continue
        const [, name, url, kind] = m
        const existing = map.get(name!) ?? { name: name!, url: url! }
        if (kind === 'fetch') existing.fetchUrl = url
        else existing.pushUrl = url
        existing.url = existing.url || url!
        map.set(name!, existing)
      }
      return [...map.values()]
    } catch (err) {
      log.warn('git remotes failed:', err)
      return []
    }
  }
  /** Stashes, newest first. */
  async stashList(root: string): Promise<GitStashEntry[]> {
    try {
      if (!(await this.isRepo(root))) return []
      const { stdout } = await this.git(root, ['stash', 'list', '--format=%gd|%gs|%at'], 5000)
      const out: GitStashEntry[] = []
      for (const raw of stdout.split('\n')) {
        if (!raw.trim()) continue
        const m = /^stash@\{(\d+)\}\|(.+)\|(\d+)$/.exec(raw.trim())
        if (!m) continue
        const index = parseInt(m[1] ?? '0', 10)
        const message = m[2] ?? ''
        const ts = parseInt(m[3] ?? '0', 10) || 0
        const branch = /^(.*?):/.exec(message)?.[1] ?? ''
        out.push({ index, message, branch, timestamp: ts * 1000 })
      }
      return out
    } catch (err) {
      log.warn('git stash list failed:', err)
      return []
    }
  }
  /** Tags (annotated when available). */
  async tags(root: string): Promise<GitTag[]> {
    try {
      if (!(await this.isRepo(root))) return []
      const { stdout } = await this.git(root, ['tag', '--format=%(refname:strip=2)|%(objectname)|%(contents:subject)'], 5000)
      const out: GitTag[] = []
      for (const raw of stdout.split('\n')) {
        if (!raw.trim()) continue
        const [name, sha, subject] = raw.split('|')
        if (!name) continue
        out.push({ name: name.trim(), sha: (sha ?? '').trim(), message: (subject ?? '').trim() || undefined })
      }
      return out
    } catch (err) {
      log.warn('git tags failed:', err)
      return []
    }
  }
  /** Compare the current branch against another rev (default: main/master). */
  async branchCompare(root: string, base = 'main'): Promise<GitBranchCompare> {
    const zero: GitBranchCompare = { ahead: 0, behind: 0, aheadSha: '', behindSha: '' }
    try {
      if (!(await this.isRepo(root))) return zero
      const ahead = await this.git(root, ['rev-list', '--count', `${base}..HEAD`]).catch(() => ({ stdout: '0' }))
      const behind = await this.git(root, ['rev-list', '--count', `HEAD..${base}`]).catch(() => ({ stdout: '0' }))
      const aheadSha = await this.git(root, ['rev-parse', 'HEAD']).catch(() => ({ stdout: '' }))
      const behindSha = await this.git(root, ['rev-parse', base]).catch(() => ({ stdout: '' }))
      return {
        ahead: parseInt(ahead.stdout.trim(), 10) || 0,
        behind: parseInt(behind.stdout.trim(), 10) || 0,
        aheadSha: aheadSha.stdout.trim(),
        behindSha: behindSha.stdout.trim()
      }
    } catch (err) {
      log.warn('git branchCompare failed:', err)
      return zero
    }
  }
  /** Blame lines for a file (bounded). */
  async blame(root: string, filePath: string, maxLines = 2000): Promise<GitBlameLine[]> {
    try {
      if (!(await this.isRepo(root))) return []
      const rel = filePath.replace(/^\/+/, '')
      const n = Math.max(1, Math.min(5000, Math.floor(maxLines)))
      // porcelain format: <sha> <orig-line> <final-line> <num-lines> ...
      const { stdout } = await this.git(root, ['blame', '--porcelain', '-w', '-L', `1,+${n}`, '--', rel], 15000)
      const out: GitBlameLine[] = []
      let cur: Partial<GitBlameLine> | null = null
      let sha = ''
      for (const raw of stdout.split('\n')) {
        if (!raw) continue
        if (/^[0-9a-f]{40}\s/.test(raw)) {
          const m = /^([0-9a-f]{40})\s+(\d+)\s+(\d+)/.exec(raw)
          cur = { line: parseInt(m?.[3] ?? '0', 10), sha: m?.[1] ?? '' }
          sha = m?.[1] ?? ''
          if (cur) cur.sha = sha
          continue
        }
        if (cur) {
          const m = /^(author|author-time|summary)\s+(.*)$/.exec(raw)
          if (m) {
            if (m[1] === 'author') cur.author = m[2]
            else if (m[1] === 'author-time') cur.timestamp = (parseInt(m[2]!, 10) || 0) * 1000
            continue
          }
          if (raw.startsWith('\t')) {
            cur.content = raw.slice(1)
            out.push({
              line: cur.line ?? 0,
              sha: cur.sha ?? '',
              shortSha: (cur.sha ?? '').slice(0, 7),
              author: cur.author ?? '',
              timestamp: cur.timestamp ?? 0,
              content: cur.content
            })
            cur = null
          }
        }
      }
      return out
    } catch (err) {
      log.warn('git blame failed:', err)
      return []
    }
  }
  /** Stage (or unstage) an entire file. */
  async setStaged(root: string, filePath: string, staged: boolean): Promise<GitCommitResult> {
    try {
      if (!(await this.isRepo(root))) return { ok: false, message: 'Not a git repository.' }
      const rel = filePath.replace(/^\/+/, '')
      await this.git(root, staged ? ['add', '--', rel] : ['restore', '--staged', '--', rel], 10000)
      return { ok: true, message: staged ? `Staged ${rel}` : `Unstaged ${rel}` }
    } catch (err) {
      log.warn('git setStaged failed:', filePath, err)
      return { ok: false, message: `Git stage failed: ${this.errMsg(err)}` }
    }
  }
  /** Commit staged changes (empty-staged ⇒ error). */
  async commit(root: string, message: string): Promise<GitCommitResult> {
    try {
      const trimmed = (message ?? '').trim()
      if (!trimmed) return { ok: false, message: 'A commit message is required.' }
      if (trimmed.length > 5000) return { ok: false, message: 'Commit message is too long.' }
      if (!(await this.isRepo(root))) return { ok: false, message: 'Not a git repository.' }
      const { stdout: staged } = await this.git(root, ['diff', '--cached', '--name-only'], 10000)
      if (!staged.trim()) return { ok: false, message: 'Nothing staged to commit.' }
      await this.git(root, ['commit', '-m', trimmed, '--no-verify'], 30000)
      const { stdout: head } = await this.git(root, ['rev-parse', 'HEAD'], 5000)
      return { ok: true, commit: head.trim(), message: `Committed ${staged.trim().split('\n').length} file(s).` }
    } catch (err) {
      log.warn('git commit failed:', err)
      return { ok: false, message: `Commit failed: ${this.errMsg(err)}` }
    }
  }
  /** Create a branch at HEAD. */
  async createBranch(root: string, branchName: string): Promise<GitCommitResult> {
    const canonical = canonicalBranchName(branchName)
    if (!canonical) return { ok: false, message: `"${branchName}" is not a valid branch name.` }
    try {
      if (!(await this.isRepo(root))) return { ok: false, message: 'Not a git repository.' }
      await this.git(root, ['branch', canonical], 10000)
      return { ok: true, message: `Created branch ${canonical}` }
    } catch (err) {
      return { ok: false, message: `Branch create failed: ${this.errMsg(err)}` }
    }
  }
  /** Switch to an existing branch. */
  async checkout(root: string, branchName: string, opts?: { create?: boolean }): Promise<GitCommitResult> {
    const canonical = canonicalBranchName(branchName)
    if (!canonical) return { ok: false, message: `"${branchName}" is not a valid branch name.` }
    try {
      if (!(await this.isRepo(root))) return { ok: false, message: 'Not a git repository.' }
      const args = opts?.create ? ['checkout', '-b', canonical] : ['checkout', canonical]
      await this.git(root, args, 15000)
      return { ok: true, message: `Switched to ${canonical}` }
    } catch (err) {
      return { ok: false, message: `Checkout failed: ${this.errMsg(err)}` }
    }
  }
  /** Rename the current branch (or any branch). */
  async renameBranch(root: string, oldName: string, newName: string): Promise<GitCommitResult> {
    const from = canonicalBranchName(oldName)
    const to = canonicalBranchName(newName)
    if (!from || !to) return { ok: false, message: 'One of the branch names is invalid.' }
    try {
      if (!(await this.isRepo(root))) return { ok: false, message: 'Not a git repository.' }
      await this.git(root, ['branch', '-m', from, to], 10000)
      return { ok: true, message: `Renamed ${from} → ${to}` }
    } catch (err) {
      return { ok: false, message: `Rename failed: ${this.errMsg(err)}` }
    }
  }
  /** Delete a branch. Refuses to delete the checked-out branch. */
  async deleteBranch(root: string, branchName: string, opts?: { force?: boolean }): Promise<GitCommitResult> {
    const canonical = canonicalBranchName(branchName)
    if (!canonical) return { ok: false, message: `"${branchName}" is not a valid branch name.` }
    try {
      if (!(await this.isRepo(root))) return { ok: false, message: 'Not a git repository.' }
      const { stdout: current } = await this.git(root, ['branch', '--show-current'], 3000)
      if (current.trim() === canonical) {
        return { ok: false, message: `Cannot delete the branch you are on (${canonical}). Switch away first.` }
      }
      await this.git(root, ['branch', opts?.force ? '-D' : '-d', canonical], 10000)
      return { ok: true, message: `Deleted branch ${canonical}` }
    } catch (err) {
      return { ok: false, message: `Delete failed: ${this.errMsg(err)}` }
    }
  }
  /** Push the current branch to its upstream (sets upstream if absent). */
  async push(root: string): Promise<GitCommitResult> {
    try {
      if (!(await this.isRepo(root))) return { ok: false, message: 'Not a git repository.' }
      const { stdout: branch } = await this.git(root, ['branch', '--show-current'], 3000)
      const name = branch.trim()
      if (!name) return { ok: false, message: 'No branch is checked out.' }
      const { stdout: upstream } = await this.git(root, ['rev-parse', '--abbrev-ref', '@{upstream}']).catch(() => ({ stdout: '' }))
      if (!upstream.trim()) {
        await this.git(root, ['push', '-u', 'origin', name], 60000)
        return { ok: true, message: `Pushed ${name} (upstream set to origin/${name}).` }
      }
      await this.git(root, ['push'], 60000)
      return { ok: true, message: `Pushed ${name}.` }
    } catch (err) {
      return { ok: false, message: `Push failed: ${this.errMsg(err)}` }
    }
  }
  /** Pull the current branch (fast-forward only). */
  async pull(root: string): Promise<GitCommitResult> {
    try {
      if (!(await this.isRepo(root))) return { ok: false, message: 'Not a git repository.' }
      await this.git(root, ['pull', '--ff-only'], 60000)
      return { ok: true, message: 'Pulled (fast-forward).' }
    } catch (err) {
      return { ok: false, message: `Pull failed: ${this.errMsg(err)}. Commit or stash local work first.` }
    }
  }
  /** Fetch all remotes (tags included). */
  async fetch(root: string): Promise<GitCommitResult> {
    try {
      if (!(await this.isRepo(root))) return { ok: false, message: 'Not a git repository.' }
      await this.git(root, ['fetch', '--tags', '--prune'], 60000)
      return { ok: true, message: 'Fetched (pruned, tags included).' }
    } catch (err) {
      return { ok: false, message: `Fetch failed: ${this.errMsg(err)}` }
    }
  }
  /**
   * Apply a unified-diff patch.
   *
   * mode:
   *   'worktree' (default) — write the patch to the working tree only. Used by
   *                          the agent change-review flow: the agent produced
   *                          the file on disk; applying a hunk here puts the
   *                          file back and the editor adopts it.
   *   'cached'             — stage ONLY the patch in the index (leave the
   *                          working tree alone). This is the hunk-staging
   *                          primitive every Source Control UI uses.
   *   'index'              — apply to both index and working tree (git apply
   *                          --index). Only works when BOTH sides match the
   *                          patch's pre-image; caller beware.
   */
  async applyPatch(
    root: string,
    patch: string,
    opts?: { mode?: 'worktree' | 'cached' | 'index' }
  ): Promise<GitApplyPatchResult> {
    // Do NOT trim() the patch: git apply needs the trailing newline on the last
    // context line, and trim() silently removes it, yielding "corrupt patch"
    // at the final line. Only require that it is non-empty.
    const text = patch ?? ''
    if (!text.trim()) return { ok: false, message: 'Empty patch.', files: [] }
    // A patch bigger than this is not a hunk — refuse rather than stream it via stdin.
    if (text.length > 8 * 1024 * 1024) return { ok: false, message: 'Patch too large.', files: [] }
    try {
      if (!(await this.isRepo(root))) return { ok: false, message: 'Not a git repository.', files: [] }
      const mode = opts?.mode ?? 'worktree'
      const args = ['apply']
      if (mode === 'cached') args.push('--cached')
      else if (mode === 'index') args.push('--index')
      const child = execFile('git', args, { cwd: this.validate(root), timeout: 30000, maxBuffer: 16 * 1024 * 1024 })
      if (child.stdin) {
        child.stdin.write(text)
        child.stdin.end()
      }
      await new Promise<void>((resolve, reject) => {
        child.on('error', reject)
        child.on('close', (code) => {
          if (code === 0) resolve()
          else reject(new Error(`git apply exited with code ${code}`))
        })
      })
      // Files touched, as reported by the patch itself (best-effort).
      const files = [...text.matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1] ?? '').filter(Boolean)
      return { ok: true, message: `Applied patch to ${files.length} file(s).`, files }
    } catch (err) {
      return { ok: false, message: `Apply failed: ${this.errMsg(err)}`, files: [] }
    }
  }
  /** Create a stash of all worktree changes. */
  async stashPush(root: string, message?: string): Promise<GitCommitResult> {
    try {
      if (!(await this.isRepo(root))) return { ok: false, message: 'Not a git repository.' }
      const args = ['stash', 'push']
      if (message?.trim()) args.push('-m', message.trim())
      await this.git(root, args, 15000)
      return { ok: true, message: 'Stashed changes.' }
    } catch (err) {
      return { ok: false, message: `Stash failed: ${this.errMsg(err)}` }
    }
  }
  /** Pop the newest stash. */
  async stashPop(root: string): Promise<GitCommitResult> {
    try {
      if (!(await this.isRepo(root))) return { ok: false, message: 'Not a git repository.' }
      await this.git(root, ['stash', 'pop'], 15000)
      return { ok: true, message: 'Stash popped.' }
    } catch (err) {
      return { ok: false, message: `Stash pop failed: ${this.errMsg(err)}` }
    }
  }
  /** Drop a stash by index. */
  async stashDrop(root: string, index: number): Promise<GitCommitResult> {
    try {
      const i = Math.floor(index)
      if (!Number.isFinite(i) || i < 0) return { ok: false, message: 'Invalid stash index.' }
      if (!(await this.isRepo(root))) return { ok: false, message: 'Not a git repository.' }
      await this.git(root, ['stash', 'drop', `stash@{${i}}`], 10000)
      return { ok: true, message: `Dropped stash@{${i}}.` }
    } catch (err) {
      return { ok: false, message: `Stash drop failed: ${this.errMsg(err)}` }
    }
  }
}
/** A validated branch name (same rules as GitService.canonicalBranchName). */
function canonicalBranchName(raw: string): string | null {
  const name = (raw ?? '').trim()
  if (!name) return null
  if (name.startsWith('refs/')) return null
  if (name.startsWith('-')) return null
  if (name.includes('..')) return null
  if (name.includes('//')) return null
  if (name.endsWith('/') || name.endsWith('.')) return null
  if (name.endsWith('.lock')) return null
  if (!/^[A-Za-z0-9._\-/]+$/.test(name)) return null
  for (const part of name.split('/')) {
    if (!part || part.startsWith('.')) return null
  }
  return name
}

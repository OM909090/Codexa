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
import { access, mkdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { createLogger } from '@shared/logger'
import { sleep } from '@shared/utils'
import { workspacesRoot } from '../agent/tools/workspaceRoots'
import type { PathValidator } from '../security/PathValidator'
import { escapeGitRegex, isSafeGitDate } from '@shared/gitSearch'
import {
  GRAPH_LOG_FORMAT,
  changeKindOf,
  classifyGitError,
  gitErrorLine,
  isSafeRemoteName,
  isSafeRemoteUrl,
  isSafeRepoPath,
  isSafeRevision,
  mergeChangedFiles,
  parseLogRecords,
  parseNameStatusZ,
  parseNumstatZ,
  parseStatusV2
} from './gitParsers'
import type {
  GitAheadBehind,
  GitApplyPatchResult,
  GitBlameLine,
  GitBranchCompare,
  GitBranches,
  GitChangedFile,
  GitCommitDetails,
  GitCommitResult,
  GitCommitStat,
  GitComparison,
  GitDiffSides,
  GitDiffTarget,
  GitErrorCode,
  GitFilePatch,
  GitGraphPage,
  GitGraphQuery,
  GitInProgressOperation,
  GitLogEntry,
  GitOpResult,
  GitOperation,
  GitRemoteInfo,
  GitRepoState,
  GitStashDetails,
  GitStashEntry,
  GitStatusEntry,
  GitTag,
  GitWorkingFile,
  GitWorkingTree,
  GitWorktreeInfo,
  GitWorktreeCreateRequest,
  GitWorktreeCreateResult
} from '@shared/gitTypes'

/** Largest file content sent to the diff view, per side. */
const MAX_DIFF_SIDE_BYTES = 1_500_000
/** Largest unified patch sent for hunk staging. */
const MAX_PATCH_BYTES = 1_500_000
/** Network operations (fetch / pull / push) get this long before they are stopped. */
const NETWORK_TIMEOUT_MS = 120_000

type ExecError = Error & { stdout?: string; stderr?: string; killed?: boolean; signal?: string | null; code?: unknown }

const EMPTY_REPO_STATE: GitRepoState = {
  isRepo: false,
  root: '',
  gitDir: '',
  commonDir: '',
  isLinkedWorktree: false,
  branch: '',
  detached: false,
  unborn: false,
  headSha: '',
  headSubject: '',
  upstream: '',
  upstreamGone: false,
  ahead: 0,
  behind: 0,
  remotes: [],
  defaultRemote: '',
  operation: 'none',
  changes: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
  stashCount: 0
}

/** A fresh "not a repository" state (the IPC answer when no folder is open). */
export function emptyRepoState(): GitRepoState {
  return { ...EMPTY_REPO_STATE, remotes: [], changes: { ...EMPTY_REPO_STATE.changes } }
}

/** The ops that change history or throw work away — refused without `confirmed: true`. */
function needsConfirmation(op: GitOperation): string | null {
  switch (op.op) {
    case 'discard':
      return op.confirmed ? null : 'Discarding changes deletes the uncommitted edits in these files. This cannot be undone.'
    case 'apply-patch':
      return op.reverse && !op.cached && !op.confirmed
        ? 'Reverting these lines removes them from the working tree. This cannot be undone.'
        : null
    case 'branch-delete':
      return op.force && !op.confirmed ? 'Force-deleting a branch loses commits that are not merged anywhere else.' : null
    case 'remote-branch-delete':
      return op.confirmed ? null : 'Deleting a remote branch removes it for every collaborator.'
    case 'rebase':
      return op.confirmed ? null : 'Rebasing rewrites the commits of the current branch; their SHAs change.'
    case 'reset':
      return op.confirmed ? null : 'Resetting moves the current branch to another commit.'
    case 'push':
      return op.forceWithLease && !op.confirmed ? 'A force push overwrites the remote branch history.' : null
    case 'stash-drop':
      return op.confirmed ? null : 'Dropping a stash deletes the changes it holds.'
    case 'remote-remove':
      return op.confirmed ? null : 'Removing a remote also removes its remote-tracking branches.'
    case 'worktree-remove':
      return op.confirmed ? null : 'Removing a worktree deletes its folder.'
    case 'tag-delete':
      return op.confirmed ? null : 'Deleting a tag removes it locally.'
    default:
      return null
  }
}

function recoveryHint(code: GitErrorCode): string {
  switch (code) {
    case 'auth':
      return ' — check your credentials (credential helper or SSH key). Codexa never waits on a hidden password prompt.'
    case 'network':
      return ' — check the network connection and the remote URL.'
    case 'rejected':
      return ' — the remote has commits you do not have. Pull (or rebase) first.'
    case 'conflict':
      return ' — resolve the conflicted files, stage them, then Continue (or Abort).'
    case 'dirty':
      return ' — commit or stash your local changes first.'
    case 'lock':
      return ' — another git process holds the lock. If none is running, delete the .git/index.lock file.'
    case 'no_upstream':
      return ' — publish the branch to give it an upstream.'
    case 'timeout':
      return ' — the operation was stopped after waiting too long.'
    default:
      return ''
  }
}

/** Sanitize and bound raw git stderr/stdout before surfacing to logs or the UI. */
export function sanitizeGitStderr(raw: string, max = 300): string {
  const cleaned = (raw ?? '')
    // Strip ANSI escape sequences
     
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    // Redact embedded credentials in remote URLs (e.g. https://user:token@github.com)
    .replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1***:***@')
    // Redact token-looking query params or headers
    .replace(/(access_token|token|password|secret)=([^\s&'"]+)/gi, '$1=***')
    // Strip control chars other than newline/tab
     
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim()
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned
}

function tailText(s: string, max = 1200): string {
  const cleaned = sanitizeGitStderr(s, max * 2)
  return cleaned.length > max ? `…${cleaned.slice(cleaned.length - max)}` : cleaned
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p)
    return true
  } catch (err) {
    void err
    return false
  }
}

function quoteArg(a: string): string {
  return /^[A-Za-z0-9._/@:=+,%{}~^-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`
}

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true
  return false
}


const execFileAsync = promisify(execFile)
const log = createLogger('git:workspace')
export class WorkspaceGitService {
  constructor(private readonly paths?: PathValidator) {}
  /**
   * Repository top-levels DERIVED from a validated root. When the owner opens a
   * sub-folder of a repo, git must still run at the top-level (porcelain paths
   * are top-relative) even though only the sub-folder is a granted root.
   */
  private readonly derivedTops = new Set<string>()
  private validate(root: string): string {
    const resolved = path.resolve(root)
    if (this.derivedTops.has(resolved)) return resolved
    return this.paths ? this.paths.validate(root) : root
  }
  private rememberTop(top: string): void {
    if (this.derivedTops.size > 256) this.derivedTops.clear()
    this.derivedTops.add(path.resolve(top))
  }
  private async git(root: string, args: string[], timeout = 10000): Promise<{ stdout: string; stderr: string }> {
    return execFileAsync('git', args, { cwd: this.validate(root), timeout, encoding: 'utf8' })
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
    if (line) return sanitizeGitStderr(line, 300)
    const msg = e?.message ?? String(err)
    // Pull the trailing reason out of "Command failed: git branch -d x" by
    // finding the last meaningful line of the combined output.
    return sanitizeGitStderr(msg.split('\n').filter(Boolean).slice(-1)[0] ?? 'unknown error', 300)
  }
  private async isRepo(root: string): Promise<boolean> {
    try {
      const { stdout } = await this.git(root, ['rev-parse', '--is-inside-work-tree'], 3000)
      return stdout.trim() === 'true'
    } catch (err) {
      log.debug('git isRepo check failed:', err)
      return false
    }
  }
  /** The top-level working tree for `root`, or null when it is not in a repo. */
  private async repoTopLevel(root: string): Promise<string | null> {
    try {
      const { stdout } = await this.git(root, ['rev-parse', '--show-toplevel'], 3000)
      return stdout.trim() || null
    } catch (err) {
      log.debug('git repoTopLevel failed:', err)
      return null
    }
  }
  /** Canonical absolute path of `root` for worktree comparisons. */
  private resolveWorktreeRoot(root: string): string | null {
    try {
      return path.resolve(this.validate(root))
    } catch (err) {
      log.debug('resolveWorktreeRoot failed:', err)
      return null
    }
  }
  private samePath(a: string, b: string): boolean {
    try {
      return path.resolve(a) === path.resolve(b)
    } catch (err) {
      void err
      return a === b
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
        if (filePath.includes(' -> ')) filePath = (filePath.split(' -> ').pop() ?? filePath).trim()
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
      const { stdout: upstream } = await this.git(root, ['rev-parse', '--abbrev-ref', '@{upstream}'], 3000).catch(
        (err) => {
          log.debug('git upstream lookup failed:', err)
          return { stdout: '' }
        }
      )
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
        if (!name || !url) continue
        const existing = map.get(name) ?? { name, url }
        if (kind === 'fetch') existing.fetchUrl = url
        else existing.pushUrl = url
        existing.url = existing.url || url
        map.set(name, existing)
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
      const ahead = await this.git(root, ['rev-list', '--count', `${base}..HEAD`]).catch((err) => {
        log.debug('git branchCompare ahead failed:', err)
        return { stdout: '0' }
      })
      const behind = await this.git(root, ['rev-list', '--count', `HEAD..${base}`]).catch((err) => {
        log.debug('git branchCompare behind failed:', err)
        return { stdout: '0' }
      })
      const aheadSha = await this.git(root, ['rev-parse', 'HEAD']).catch((err) => {
        log.debug('git branchCompare HEAD failed:', err)
        return { stdout: '' }
      })
      const behindSha = await this.git(root, ['rev-parse', base]).catch((err) => {
        log.debug('git branchCompare base failed:', err)
        return { stdout: '' }
      })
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
            else if (m[1] === 'author-time') cur.timestamp = (parseInt(m[2] ?? '0', 10) || 0) * 1000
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
  /** Create a branch at HEAD, or at `baseRef` when one is given (sha / branch-like). */
  async createBranch(root: string, branchName: string, baseRef?: string): Promise<GitCommitResult> {
    const canonical = canonicalBranchName(branchName)
    if (!canonical) return { ok: false, message: `"${branchName}" is not a valid branch name.` }
    const base = (baseRef ?? '').trim()
    if (base && !isSafeRef(base)) return { ok: false, message: `"${base}" is not a valid base ref.` }
    try {
      if (!(await this.isRepo(root))) return { ok: false, message: 'Not a git repository.' }
      const args = ['branch', canonical]
      if (base) args.push(base)
      await this.git(root, args, 10000)
      return { ok: true, message: base ? `Created branch ${canonical} at ${base.slice(0, 12)}` : `Created branch ${canonical}` }
    } catch (err) {
      return { ok: false, message: `Branch create failed: ${this.errMsg(err)}` }
    }
  }
  /** Registered worktrees of the repo. `current` marks the worktree whose
   *  resolved path matches `root` (the folder the user has open). */
  async worktrees(root: string): Promise<GitWorktreeInfo[]> {
    try {
      if (!(await this.isRepo(root))) return []
      const { stdout } = await this.git(root, ['worktree', 'list', '--porcelain'], 10000)
      const currentRoot = this.resolveWorktreeRoot(root)
      const out: GitWorktreeInfo[] = []
      for (const block of stdout.split(/\n\n+/)) {
        if (!block.trim()) continue
        let pathOut = ''
        let head = ''
        let branch = ''
        for (const line of block.split('\n')) {
          if (line.startsWith('worktree ')) pathOut = line.slice('worktree '.length).trim()
          else if (line.startsWith('HEAD ')) head = line.slice('HEAD '.length).trim()
          else if (line.startsWith('branch ')) branch = line.slice('branch '.length).replace('refs/heads/', '').trim()
          else if (line === 'detached') branch = ''
        }
        if (!pathOut) continue
        out.push({
          path: pathOut,
          head,
          branch,
          exists: await pathExists(pathOut),
          current: !!currentRoot && this.samePath(pathOut, currentRoot)
        })
      }
      // The open folder is always first — the renderer lists "current" on top.
      out.sort((a, b) => Number(b.current) - Number(a.current))
      return out
    } catch (err) {
      log.warn('git worktree list failed:', err)
      return []
    }
  }

  /** Create a linked worktree.
   *
   *  Placement: `~/.codexa/workspaces/code/worktree-pool/<repo>/<branch-slug>-<id>`
   *  — outside the repo, inside the granted worktree pool. The pool dir is
   *  granted to the PathValidator so the file tools and the renderer may work in it.
   *
   *  Either creates a NEW branch from `baseRef` (default HEAD) or checks out an
   *  EXISTING local branch. When the branch is already checked out in another
   *  worktree git refuses — the error message is surfaced verbatim. */
  async createWorktree(root: string, req: GitWorktreeCreateRequest): Promise<GitWorktreeCreateResult> {
    try {
      if (!(await this.isRepo(root))) return { ok: false, message: 'Not a git repository.' }
      const branch = canonicalBranchName(req?.branch ?? '')
      if (!branch) return { ok: false, message: `"${req?.branch ?? ''}" is not a valid branch name.` }
      const useExisting = req?.existingBranch === true
      // A ref used as a base must not become a flag or a rev range.
      const baseRef = (req?.baseRef ?? '').trim()
      if (!useExisting && baseRef && !isSafeRef(baseRef)) {
        return { ok: false, message: `"${baseRef}" is not a valid base ref.` }
      }

      const repoRoot = (await this.repoTopLevel(root)) ?? this.validate(root)
      const poolDir = path.join(
        workspacesRoot(homedir()),
        'code',
        'worktree-pool',
        sanitizeSlug(path.basename(repoRoot))
      )
      await mkdir(poolDir, { recursive: true })
      // The jailed file tools + the renderer must reach the new worktree.
      let poolGranted = false
      try {
        this.paths?.grantRoot(poolDir)
        poolGranted = true
      } catch (err) {
        log.warn('could not grant the worktree pool to the path validator', { poolDir, err })
      }

      const slug = sanitizeSlug(branch.replace(/\//g, '-')) || 'worktree'
      const shortId = randomUUID().slice(0, 8)
      const worktreePath = path.join(poolDir, `${slug}-${shortId}`)

      if (useExisting) {
        // Branch must exist and must not already be checked out anywhere.
        await this.git(repoRoot, ['rev-parse', '--verify', `refs/heads/${branch}`], 5000)
        await this.git(repoRoot, ['worktree', 'add', worktreePath, branch], 30000)
      } else {
        const base = baseRef || 'HEAD'
        await this.git(repoRoot, ['worktree', 'add', '-b', branch, worktreePath, base], 30000)
      }
      // Only grant the individual worktree if granting `poolDir` failed — avoids
      // exhausting PathValidator's MAX_ROOTS = 32 cap when creating many worktrees.
      if (!poolGranted) {
        try {
          this.paths?.grantRoot(worktreePath)
        } catch (err) {
          log.debug('could not grant individual worktree path:', err)
        }
      }
      log.info('created worktree', { repoRoot, worktreePath, branch, base: baseRef || 'HEAD' })
      return { ok: true, message: `Created worktree for ${branch}`, path: worktreePath, branch }
    } catch (err) {
      log.warn('git worktree create failed:', err)
      return { ok: false, message: `Worktree create failed: ${this.errMsg(err)}` }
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
      const { stdout: upstream } = await this.git(root, ['rev-parse', '--abbrev-ref', '@{upstream}']).catch((err) => {
        log.debug('git push upstream lookup failed:', err)
        return { stdout: '' }
      })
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

  // ═══════════════════════════════════════════════════════════════════════════
  // GIT WORKSPACE — structured reads and the single serialized operation channel
  // ═══════════════════════════════════════════════════════════════════════════

  /** Per-repository FIFO for mutating commands: two writers never race for a lock. */
  private readonly opQueues = new Map<string, Promise<unknown>>()

  /**
   * Run git with the workspace environment.
   *
   *  • argument arrays only — nothing is ever interpolated into a shell;
   *  • `GIT_TERMINAL_PROMPT=0` + batch-mode SSH: an auth problem FAILS (and is
   *    classified) instead of hanging forever on an invisible prompt;
   *  • English messages (`LANGUAGE=C`) so failures classify reliably;
   *  • `GIT_EDITOR=true`: continue/merge never block on an editor;
   *  • reads run with `GIT_OPTIONAL_LOCKS=0`, so a status refresh never rewrites
   *    the index (which would wake the index watcher and loop).
   */
  private exec(
    cwd: string,
    args: string[],
    opts: { timeout?: number; write?: boolean; input?: string; network?: boolean } = {}
  ): Promise<{ stdout: string; stderr: string }> {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      LANGUAGE: 'C',
      LC_MESSAGES: 'C',
      GIT_EDITOR: 'true',
      GIT_SEQUENCE_EDITOR: 'true',
      GIT_MERGE_AUTOEDIT: 'no'
    }
    if (!opts.write) env.GIT_OPTIONAL_LOCKS = '0'
    if (opts.network && !process.env.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes -o ConnectTimeout=20'
    return new Promise((resolve, reject) => {
      const child = execFile(
        'git',
        args,
        { cwd, env, timeout: opts.timeout ?? 15000, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
        (err, stdout, stderr) => {
          if (err) {
            const e = err as ExecError
            e.stdout = String(stdout ?? '')
            e.stderr = String(stderr ?? '')
            reject(e)
            return
          }
          resolve({ stdout: String(stdout), stderr: String(stderr) })
        }
      )
      // Never leave stdin open: a command that reads it would wait forever.
      child.stdin?.end(opts.input ?? undefined)
    })
  }

  /** Read a blob as bytes (`HEAD:path`, `:path`, `<sha>:path`). Null when it does not exist. */
  private readBlob(cwd: string, spec: string): Promise<Buffer | null> {
    return new Promise((resolve) => {
      const child = execFile(
        'git',
        ['cat-file', 'blob', spec],
        { cwd, timeout: 15000, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } },
        (err, stdout) => resolve(err ? null : (stdout))
      )
      child.stdin?.end()
    })
  }

  /** A mutating command: retried twice on a transient lock, then reported. */
  private async write(
    cwd: string,
    args: string[],
    opts: { timeout?: number; input?: string; network?: boolean } = {}
  ): Promise<{ stdout: string; stderr: string }> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.exec(cwd, args, { ...opts, write: true })
      } catch (err) {
        const e = err as ExecError
        if (attempt < 2 && classifyGitError(`${e.stderr ?? ''}\n${e.message}`) === 'lock') {
          await sleep(250 * (attempt + 1))
          continue
        }
        throw err
      }
    }
  }

  private serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.opQueues.get(key) ?? Promise.resolve()
    const next = prev
      .catch((err) => {
        log.debug('git opQueue predecessor failed:', err)
      })
      .then(fn)
    const tail = next.catch((err) => {
      log.debug('git opQueue step failed:', err)
    })
    this.opQueues.set(key, tail)
    void tail.then(() => {
      if (this.opQueues.get(key) === tail) this.opQueues.delete(key)
    })
    return next
  }

  private failure(err: unknown, prefix: string): GitOpResult {
    const e = err as ExecError
    const stderr = e?.stderr ?? ''
    const stdout = e?.stdout ?? ''
    const timedOut = e?.killed === true || e?.signal === 'SIGTERM'
    const code: GitErrorCode = timedOut ? 'timeout' : classifyGitError(`${stderr}\n${stdout}\n${e?.message ?? ''}`)
    const line = timedOut
      ? 'git took too long and was stopped'
      : sanitizeGitStderr(gitErrorLine(stderr, stdout || (e?.message ?? '')), 300)
    return { ok: false, code, message: `${prefix}: ${line}${recoveryHint(code)}`, detail: tailText(`${stderr}\n${stdout}`) }
  }

  /** The top-level of the repository containing `root` (validated), or null. */
  async toplevel(root: string): Promise<string | null> {
    let cwd: string
    try {
      cwd = this.validate(root)
    } catch (err) {
      log.debug('git toplevel validate failed:', err)
      return null
    }
    try {
      const { stdout } = await this.exec(cwd, ['rev-parse', '--show-toplevel'], { timeout: 5000 })
      const top = stdout.trim()
      if (!top) return null
      this.rememberTop(top)
      return top
    } catch (err) {
      log.debug('git toplevel rev-parse failed:', err)
      return null
    }
  }

  /** The git dirs of `root` (for the watcher): this worktree's and the shared one. */
  async gitDirs(root: string): Promise<{ top: string; gitDir: string; commonDir: string } | null> {
    let cwd: string
    try {
      cwd = this.validate(root)
    } catch (err) {
      log.debug('gitDirs validate failed:', err)
      return null
    }
    try {
      const { stdout } = await this.exec(cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'], { timeout: 5000 })
      const [top = '', gitDir = '', common = ''] = stdout.split('\n').map((s) => s.trim())
      if (!top || !gitDir) return null
      this.rememberTop(top)
      return { top, gitDir, commonDir: common ? path.resolve(cwd, common) : gitDir }
    } catch (err) {
      log.debug('gitDirs rev-parse failed:', err)
      return null
    }
  }

  /** Everything the repository header shows, in one call. */
  async repoState(root: string): Promise<GitRepoState> {
    const dirs = await this.gitDirs(root)
    if (!dirs) return { ...EMPTY_REPO_STATE }
    const { top, gitDir, commonDir } = dirs
    const [statusRes, remotesRes, stashRes] = await Promise.all([
      this.exec(top, ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all'], { timeout: 30000 }).catch(
        (err) => {
          log.debug('repoState status failed:', err)
          return { stdout: '', stderr: '' }
        }
      ),
      this.exec(top, ['remote'], { timeout: 5000 }).catch((err) => {
        log.debug('repoState remote failed:', err)
        return { stdout: '', stderr: '' }
      }),
      this.exec(top, ['rev-list', '--walk-reflogs', '--count', 'refs/stash'], { timeout: 5000 }).catch((err) => {
        log.debug('repoState stash count failed:', err)
        return { stdout: '0', stderr: '' }
      })
    ])
    const st = parseStatusV2(statusRes.stdout)
    const unborn = st.oid === '(initial)'
    const detached = st.branch === '(detached)'
    const headSha = unborn ? '' : st.oid
    const headSubject = headSha
      ? (
          await this.exec(top, ['log', '-1', '--format=%s', headSha], { timeout: 5000 }).catch((err) => {
            log.debug('repoState headSubject failed:', err)
            return { stdout: '' }
          })
        ).stdout.trim()
      : ''
    const changes = { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }
    for (const e of st.entries) {
      if (e.untracked) changes.untracked++
      else if (e.conflict) changes.conflicted++
      else {
        if (e.x !== '.') changes.staged++
        if (e.y !== '.') changes.unstaged++
      }
    }
    const remotes = remotesRes.stdout.split('\n').map((s) => s.trim()).filter(Boolean)
    let operation: GitInProgressOperation = 'none'
    if ((await pathExists(path.join(gitDir, 'rebase-merge'))) || (await pathExists(path.join(gitDir, 'rebase-apply')))) operation = 'rebase'
    else if (await pathExists(path.join(gitDir, 'MERGE_HEAD'))) operation = 'merge'
    else if (await pathExists(path.join(gitDir, 'CHERRY_PICK_HEAD'))) operation = 'cherry-pick'
    else if (await pathExists(path.join(gitDir, 'REVERT_HEAD'))) operation = 'revert'
    else if (await pathExists(path.join(gitDir, 'BISECT_LOG'))) operation = 'bisect'
    let lastFetchAt: number | undefined
    try {
      lastFetchAt = (await stat(path.join(commonDir, 'FETCH_HEAD'))).mtimeMs
    } catch (err) {
      log.debug('repoState FETCH_HEAD stat failed:', err)
      lastFetchAt = undefined
    }
    return {
      isRepo: true,
      root: top,
      gitDir,
      commonDir,
      isLinkedWorktree: path.resolve(gitDir) !== path.resolve(commonDir),
      branch: detached ? '' : st.branch,
      detached,
      unborn,
      headSha,
      headSubject,
      upstream: st.upstream,
      upstreamGone: Boolean(st.upstream) && !st.hasAb,
      ahead: st.ahead,
      behind: st.behind,
      remotes,
      defaultRemote: remotes.includes('origin') ? 'origin' : (remotes[0] ?? ''),
      operation,
      changes,
      stashCount: Number.parseInt(stashRes.stdout.trim(), 10) || 0,
      ...(lastFetchAt !== undefined ? { lastFetchAt } : {})
    }
  }

  /** One page of history for the commit graph. */
  async graph(root: string, q: GitGraphQuery = {}): Promise<GitGraphPage> {
    const top = await this.toplevel(root)
    const empty: GitGraphPage = { commits: [], hasMore: false, headSha: '', argsPreview: '' }
    if (!top) return empty
    const limit = Math.max(1, Math.min(1000, Math.floor(q.limit ?? 200)))
    const skip = Math.max(0, Math.floor(q.skip ?? 0))
    const args = ['log', '--date-order', '--decorate=full', `--format=${GRAPH_LOG_FORMAT}`, `--max-count=${limit + 1}`]
    if (skip) args.push(`--skip=${skip}`)
    const greps: string[] = []
    for (const t of q.messageTerms ?? []) if (t.trim()) greps.push(escapeGitRegex(t.trim()))
    if (q.messageRegex?.trim()) greps.push(q.messageRegex.trim())
    if (greps.length > 0) {
      args.push('--extended-regexp', '--regexp-ignore-case')
      for (const g of greps) args.push(`--grep=${g}`)
      if (greps.length > 1) args.push('--all-match')
    }
    if (q.author?.trim()) {
      args.push(`--author=${escapeGitRegex(q.author.trim())}`)
      if (greps.length === 0) args.push('--regexp-ignore-case')
    }
    if (q.since && isSafeGitDate(q.since)) args.push(`--since=${q.since}`)
    if (q.until && isSafeGitDate(q.until)) args.push(`--until=${q.until}`)
    // The revisions to walk.
    if (q.ref) {
      if (!isSafeRevision(q.ref)) return { ...empty, argsPreview: `invalid ref: ${q.ref}` }
      args.push(q.ref)
    } else {
      switch (q.scope ?? 'all') {
        case 'current':
          args.push('HEAD')
          break
        case 'local':
          args.push('--branches', 'HEAD')
          break
        case 'remote':
          args.push('--remotes')
          break
        case 'tags':
          args.push('--tags', 'HEAD')
          break
        case 'current-upstream': {
          args.push('HEAD')
          const up = await this.exec(top, ['rev-parse', '--abbrev-ref', '@{upstream}'], { timeout: 3000 }).catch((err) => {
            log.debug('graph upstream lookup failed:', err)
            return { stdout: '' }
          })
          if (up.stdout.trim()) args.push('@{upstream}')
          break
        }
        default:
          args.push('--branches', '--remotes', '--tags', 'HEAD')
      }
    }
    if (q.path?.trim()) {
      const p = q.path.trim()
      if (p.startsWith('-') || p.includes('\0') || p.length > 1000) return { ...empty, argsPreview: `invalid path: ${p}` }
      args.push('--', p)
    }
    const argsPreview = `git ${args.filter((a) => !a.startsWith('--format=')).map(quoteArg).join(' ')}`
    const head = await this.exec(top, ['rev-parse', '--verify', '--quiet', 'HEAD'], { timeout: 3000 }).catch((err) => {
      log.debug('graph HEAD lookup failed:', err)
      return { stdout: '' }
    })
    const headSha = head.stdout.trim()
    if (!headSha && !(q.scope === 'remote' || q.scope === 'all' || q.ref)) return { ...empty, argsPreview }
    try {
      // An unborn HEAD cannot be named as a revision — drop it so remotes/tags still list.
      const runArgs = headSha ? args : args.filter((a) => a !== 'HEAD')
      const { stdout } = await this.exec(top, runArgs, { timeout: 30000 })
      const commits = parseLogRecords(stdout)
      const hasMore = commits.length > limit
      return { commits: hasMore ? commits.slice(0, limit) : commits, hasMore, headSha, argsPreview }
    } catch (err) {
      log.warn('git graph read failed:', (err as ExecError).stderr ?? err)
      return { ...empty, headSha, argsPreview }
    }
  }

  /** The files a commit changed vs its first parent (or the empty tree for a root). */
  private async changedFiles(top: string, base: string | null, target: string): Promise<GitChangedFile[]> {
    const nameArgs = base
      ? ['diff', '-M', '--name-status', '-z', base, target]
      : ['diff-tree', '-r', '--root', '--no-commit-id', '-M', '--name-status', '-z', target]
    const statArgs = base
      ? ['diff', '-M', '--numstat', '-z', base, target]
      : ['diff-tree', '-r', '--root', '--no-commit-id', '-M', '--numstat', '-z', target]
    const [names, stats] = await Promise.all([this.exec(top, nameArgs, { timeout: 20000 }), this.exec(top, statArgs, { timeout: 20000 })])
    return mergeChangedFiles(parseNameStatusZ(names.stdout), parseNumstatZ(stats.stdout))
  }

  async commitDetails(root: string, rev: string): Promise<GitCommitDetails | null> {
    const top = await this.toplevel(root)
    if (!top || !isSafeRevision(rev)) return null
    try {
      const { stdout: full } = await this.exec(top, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { timeout: 5000 })
      const sha = full.trim()
      if (!sha) return null
      const fmt = ['%H', '%P', '%an', '%ae', '%at', '%cn', '%ce', '%ct', '%s', '%b'].join('%x1f')
      const { stdout } = await this.exec(top, ['show', '-s', `--format=${fmt}`, sha], { timeout: 10000 })
      const [h = sha, p = '', an = '', ae = '', at = '0', cn = '', ce = '', ct = '0', s = '', ...bodyParts] = stdout.split('\x1f')
      const parents = p.trim() ? p.trim().split(/\s+/) : []
      const [files, branchesRes, tagsRes] = await Promise.all([
        this.changedFiles(top, parents[0] ?? null, sha).catch((err) => {
          log.debug('commitDetails changedFiles failed:', err)
          return [] as GitChangedFile[]
        }),
        this.exec(top, ['branch', '-a', '--contains', sha, '--format=%(refname:short)'], { timeout: 8000 }).catch((err) => {
          log.debug('commitDetails branches failed:', err)
          return { stdout: '' }
        }),
        this.exec(top, ['tag', '--points-at', sha], { timeout: 5000 }).catch((err) => {
          log.debug('commitDetails tags failed:', err)
          return { stdout: '' }
        })
      ])
      const branches = branchesRes.stdout
        .split('\n')
        .map((b) => b.trim())
        .filter((b) => b && !b.endsWith('/HEAD') && !b.startsWith('('))
        .slice(0, 40)
      return {
        sha: h.trim(),
        shortSha: h.trim().slice(0, 7),
        parents,
        author: an,
        email: ae,
        authorDate: (Number(at) || 0) * 1000,
        committer: cn,
        committerEmail: ce,
        commitDate: (Number(ct) || 0) * 1000,
        subject: s,
        body: bodyParts.join('\x1f').trim(),
        files,
        added: files.reduce((n, f) => n + f.added, 0),
        removed: files.reduce((n, f) => n + f.removed, 0),
        branches,
        tags: tagsRes.stdout.split('\n').map((t) => t.trim()).filter(Boolean)
      }
    } catch (err) {
      log.warn('git commit details failed:', (err as ExecError).stderr ?? err)
      return null
    }
  }

  /** The working tree with both sides of every path and per-side line counts. */
  async workingTree(root: string): Promise<GitWorkingTree> {
    const top = await this.toplevel(root)
    if (!top) return { isRepo: false, files: [] }
    try {
      const [statusRes, stagedRes, unstagedRes] = await Promise.all([
        this.exec(top, ['status', '--porcelain=v2', '-z', '--untracked-files=all'], { timeout: 30000 }),
        this.exec(top, ['diff', '--cached', '-M', '--numstat', '-z'], { timeout: 30000 }).catch((err) => {
          log.debug('workingTree staged numstat failed:', err)
          return { stdout: '' }
        }),
        this.exec(top, ['diff', '--numstat', '-z'], { timeout: 30000 }).catch((err) => {
          log.debug('workingTree unstaged numstat failed:', err)
          return { stdout: '' }
        })
      ])
      const st = parseStatusV2(statusRes.stdout)
      const staged = new Map(parseNumstatZ(stagedRes.stdout).map((s) => [s.path, s]))
      const unstaged = new Map(parseNumstatZ(unstagedRes.stdout).map((s) => [s.path, s]))
      const files: GitWorkingFile[] = st.entries.map((e) => {
        const s = staged.get(e.path)
        const u = unstaged.get(e.path)
        if (e.conflict) {
          return {
            path: e.path,
            index: null,
            worktree: 'unmerged',
            untracked: false,
            conflict: e.conflict,
            stagedAdded: 0,
            stagedRemoved: 0,
            unstagedAdded: u?.added ?? 0,
            unstagedRemoved: u?.removed ?? 0,
            binary: u?.binary ?? false
          }
        }
        return {
          path: e.path,
          ...(e.oldPath ? { oldPath: e.oldPath } : {}),
          index: e.untracked ? null : changeKindOf(e.x),
          worktree: e.untracked ? null : changeKindOf(e.y),
          untracked: e.untracked,
          stagedAdded: s?.added ?? 0,
          stagedRemoved: s?.removed ?? 0,
          unstagedAdded: u?.added ?? 0,
          unstagedRemoved: u?.removed ?? 0,
          binary: Boolean(s?.binary || u?.binary)
        }
      })
      return { isRepo: true, files }
    } catch (err) {
      log.warn('git working tree failed:', (err as ExecError).stderr ?? err)
      return { isRepo: true, files: [] }
    }
  }

  /** Read a working-tree file for a diff side, refusing anything outside the repo. */
  private async readWorktree(top: string, rel: string): Promise<Buffer | null> {
    if (!isSafeRepoPath(rel)) return null
    const abs = path.resolve(top, rel)
    const relCheck = path.relative(top, abs)
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) return null
    try {
      const s = await stat(abs)
      if (!s.isFile()) return null
      if (s.size > MAX_DIFF_SIDE_BYTES) return Buffer.alloc(MAX_DIFF_SIDE_BYTES + 1)
      return await readFile(abs)
    } catch (err) {
      log.debug('readWorktree failed:', rel, err)
      return null
    }
  }

  /** The two sides of one file for the diff viewer (real blobs, real files). */
  async diffSides(root: string, target: GitDiffTarget): Promise<GitDiffSides | null> {
    const top = await this.toplevel(root)
    if (!top || !target || !isSafeRepoPath(target.path)) return null
    if ('oldPath' in target && target.oldPath && !isSafeRepoPath(target.oldPath)) return null
    const rel = target.path
    let before: Buffer | null = null
    let after: Buffer | null = null
    let beforeLabel = ''
    let afterLabel = ''
    switch (target.kind) {
      case 'unstaged':
        before = await this.readBlob(top, `:${rel}`)
        after = await this.readWorktree(top, rel)
        beforeLabel = 'Index'
        afterLabel = 'Working Tree'
        break
      case 'staged':
        before = await this.readBlob(top, `HEAD:${rel}`)
        after = await this.readBlob(top, `:${rel}`)
        beforeLabel = 'HEAD'
        afterLabel = 'Index'
        break
      case 'head':
        before = await this.readBlob(top, `HEAD:${rel}`)
        after = await this.readWorktree(top, rel)
        beforeLabel = 'HEAD'
        afterLabel = 'Working Tree'
        break
      case 'commit': {
        if (!isSafeRevision(target.sha)) return null
        before = await this.readBlob(top, `${target.sha}^:${target.oldPath ?? rel}`)
        after = await this.readBlob(top, `${target.sha}:${rel}`)
        beforeLabel = `${target.sha.slice(0, 7)}^`
        afterLabel = target.sha.slice(0, 7)
        break
      }
      case 'refs': {
        if (!isSafeRevision(target.from) || (target.to !== 'WORKTREE' && !isSafeRevision(target.to))) return null
        before = await this.readBlob(top, `${target.from}:${target.oldPath ?? rel}`)
        after = target.to === 'WORKTREE' ? await this.readWorktree(top, rel) : await this.readBlob(top, `${target.to}:${rel}`)
        beforeLabel = target.from
        afterLabel = target.to === 'WORKTREE' ? 'Working Tree' : target.to
        break
      }
      default:
        return null
    }
    const tooLarge = (before?.length ?? 0) > MAX_DIFF_SIDE_BYTES || (after?.length ?? 0) > MAX_DIFF_SIDE_BYTES
    const binary = !tooLarge && ((before ? looksBinary(before) : false) || (after ? looksBinary(after) : false))
    return {
      path: rel,
      before: tooLarge || binary || !before ? '' : before.toString('utf8'),
      after: tooLarge || binary || !after ? '' : after.toString('utf8'),
      beforeLabel,
      afterLabel,
      binary,
      tooLarge
    }
  }

  /** The unified patch of one working-tree path (the source for hunk staging). */
  async filePatch(root: string, rel: string, staged: boolean): Promise<GitFilePatch | null> {
    const top = await this.toplevel(root)
    if (!top || !isSafeRepoPath(rel)) return null
    try {
      const args = ['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '-U3', '-M']
      if (staged) args.push('--cached')
      args.push('--', rel)
      const { stdout } = await this.exec(top, args, { timeout: 20000 })
      const tooLarge = stdout.length > MAX_PATCH_BYTES
      return {
        path: rel,
        staged,
        patch: tooLarge ? '' : stdout,
        binary: /^Binary files .* differ$/m.test(stdout) || stdout.includes('GIT binary patch'),
        tooLarge
      }
    } catch (err) {
      log.warn('git file patch failed:', (err as ExecError).stderr ?? err)
      return null
    }
  }

  /** Compare two refs (or a ref against the working tree). */
  async compareRefs(root: string, from: string, to: string): Promise<GitComparison | null> {
    const top = await this.toplevel(root)
    if (!top || !isSafeRevision(from) || (to !== 'WORKTREE' && !isSafeRevision(to))) return null
    try {
      const toRev = to === 'WORKTREE' ? 'HEAD' : to
      const [mb, aheadRes, behindRes] = await Promise.all([
        this.exec(top, ['merge-base', from, toRev], { timeout: 10000 }).catch((err) => {
          log.debug('compareRefs merge-base failed:', err)
          return { stdout: '' }
        }),
        this.exec(top, ['log', '--date-order', '--decorate=full', `--format=${GRAPH_LOG_FORMAT}`, '--max-count=300', `${from}..${toRev}`], { timeout: 20000 }).catch((err) => {
          log.debug('compareRefs ahead log failed:', err)
          return { stdout: '' }
        }),
        this.exec(top, ['log', '--date-order', '--decorate=full', `--format=${GRAPH_LOG_FORMAT}`, '--max-count=300', `${toRev}..${from}`], { timeout: 20000 }).catch((err) => {
          log.debug('compareRefs behind log failed:', err)
          return { stdout: '' }
        })
      ])
      const nameArgs = to === 'WORKTREE' ? ['diff', '-M', '--name-status', '-z', from] : ['diff', '-M', '--name-status', '-z', from, to]
      const statArgs = to === 'WORKTREE' ? ['diff', '-M', '--numstat', '-z', from] : ['diff', '-M', '--numstat', '-z', from, to]
      const [names, stats] = await Promise.all([this.exec(top, nameArgs, { timeout: 30000 }), this.exec(top, statArgs, { timeout: 30000 })])
      const files = mergeChangedFiles(parseNameStatusZ(names.stdout), parseNumstatZ(stats.stdout))
      return {
        from,
        to,
        mergeBase: mb.stdout.trim(),
        ahead: parseLogRecords(aheadRes.stdout),
        behind: parseLogRecords(behindRes.stdout),
        files,
        added: files.reduce((n, f) => n + f.added, 0),
        removed: files.reduce((n, f) => n + f.removed, 0)
      }
    } catch (err) {
      log.warn('git compare failed:', (err as ExecError).stderr ?? err)
      return null
    }
  }

  /** What one stash holds. */
  async stashDetails(root: string, index: number): Promise<GitStashDetails | null> {
    const top = await this.toplevel(root)
    const i = Math.floor(index)
    if (!top || !Number.isFinite(i) || i < 0) return null
    const ref = `stash@{${i}}`
    try {
      const { stdout: meta } = await this.exec(top, ['log', '-1', '--walk-reflogs', '--format=%gs%x1f%at', ref], { timeout: 5000 })
      const [message = '', at = '0'] = meta.trim().split('\x1f')
      const files = await this.changedFiles(top, `${ref}^1`, ref)
      const untrackedRes = await this.exec(top, ['ls-tree', '-r', '--name-only', `${ref}^3`], { timeout: 5000 }).catch((err) => {
        log.debug('stashDetails untracked lookup failed:', err)
        return { stdout: '' }
      })
      return {
        index: i,
        message,
        timestamp: (Number(at) || 0) * 1000,
        files,
        untracked: untrackedRes.stdout.split('\n').map((s) => s.trim()).filter(Boolean)
      }
    } catch (err) {
      log.warn('git stash details failed:', (err as ExecError).stderr ?? err)
      return null
    }
  }

  /** True when HEAD is already on a remote (amending it rewrites shared history). */
  private async headIsPushed(top: string): Promise<boolean> {
    try {
      await this.exec(top, ['merge-base', '--is-ancestor', 'HEAD', '@{upstream}'], { timeout: 5000 })
      return true
    } catch (err) {
      log.debug('headIsPushed upstream check failed, checking remote branches:', err)
      const r = await this.exec(top, ['branch', '-r', '--contains', 'HEAD'], { timeout: 5000 }).catch((err2) => {
        log.debug('headIsPushed remote branch check failed:', err2)
        return { stdout: '' }
      })
      return r.stdout.trim().length > 0
    }
  }

  /**
   * Run one mutating operation. Serialized per repository; destructive ops need
   * `confirmed`; every failure is classified so the UI can offer a recovery.
   */
  async runOp(root: string, op: GitOperation): Promise<GitOpResult> {
    const top = await this.toplevel(root)
    if (!top) return { ok: false, code: 'not_repo', message: 'This folder is not inside a Git repository.' }
    const confirm = needsConfirmation(op)
    if (confirm) return { ok: false, code: 'needs_confirmation', message: confirm }
    return this.serialize(top, () => this.runOpInner(top, op))
  }

  private async runOpInner(top: string, op: GitOperation): Promise<GitOpResult> {
    const ok = (message: string, extra: Partial<GitOpResult> = {}): GitOpResult => ({ ok: true, message, ...extra })
    const invalid = (message: string): GitOpResult => ({ ok: false, code: 'invalid', message })
    const paths = (list: unknown): string[] | null => {
      if (!Array.isArray(list) || list.length === 0 || list.length > 5000) return null
      const out = list.filter((p): p is string => typeof p === 'string')
      return out.length === list.length && out.every(isSafeRepoPath) ? out : null
    }
    const headExists = async (): Promise<boolean> =>
      Boolean(
        (
          await this.exec(top, ['rev-parse', '--verify', '--quiet', 'HEAD'], { timeout: 3000 }).catch((err) => {
            log.debug('runOpInner headExists check failed:', err)
            return { stdout: '' }
          })
        ).stdout.trim()
      )
    const newHead = async (): Promise<string> =>
      (
        await this.exec(top, ['rev-parse', 'HEAD'], { timeout: 3000 }).catch((err) => {
          log.debug('runOpInner newHead lookup failed:', err)
          return { stdout: '' }
        })
      ).stdout.trim()
    try {
      switch (op.op) {
        case 'stage': {
          const ps = paths(op.paths)
          if (!ps) return invalid('No valid paths to stage.')
          await this.write(top, ['--literal-pathspecs', 'add', '-A', '--', ...ps])
          return ok(ps.length === 1 ? `Staged ${ps[0]}` : `Staged ${ps.length} files`)
        }
        case 'unstage': {
          const ps = paths(op.paths)
          if (!ps) return invalid('No valid paths to unstage.')
          if (await headExists()) await this.write(top, ['--literal-pathspecs', 'restore', '--staged', '--', ...ps])
          else await this.write(top, ['--literal-pathspecs', 'rm', '--cached', '-r', '-q', '--', ...ps])
          return ok(ps.length === 1 ? `Unstaged ${ps[0]}` : `Unstaged ${ps.length} files`)
        }
        case 'stage-all':
          await this.write(top, ['add', '-A'])
          return ok('Staged all changes')
        case 'unstage-all':
          if (await headExists()) await this.write(top, ['reset', '-q'])
          else await this.write(top, ['rm', '--cached', '-r', '-q', '.'])
          return ok('Unstaged all changes')
        case 'discard': {
          const ps = paths(op.paths)
          if (!ps) return invalid('No valid paths to discard.')
          const wt = await this.workingTree(top)
          const byPath = new Map(wt.files.map((f) => [f.path, f]))
          const untracked = ps.filter((p) => byPath.get(p)?.untracked)
          const tracked = ps.filter((p) => !byPath.get(p)?.untracked)
          if (tracked.length) await this.write(top, ['--literal-pathspecs', 'restore', '--worktree', '--', ...tracked])
          if (untracked.length) await this.write(top, ['--literal-pathspecs', 'clean', '-f', '-q', '--', ...untracked])
          return ok(ps.length === 1 ? `Discarded changes in ${ps[0]}` : `Discarded changes in ${ps.length} files`)
        }
        case 'apply-patch': {
          const text = op.patch ?? ''
          if (!text.trim()) return invalid('Empty patch.')
          if (text.length > MAX_PATCH_BYTES * 2) return invalid('Patch too large.')
          const args = ['apply', '--recount', '--whitespace=nowarn']
          if (op.cached) args.push('--cached')
          if (op.reverse) args.push('--reverse')
          args.push('-')
          await this.write(top, args, { input: text })
          const what = op.cached ? (op.reverse ? 'Unstaged' : 'Staged') : op.reverse ? 'Reverted' : 'Applied'
          return ok(`${what} the selected changes`)
        }
        case 'commit': {
          const message = (op.message ?? '').trim()
          if (!op.amend && !message) return invalid('A commit message is required.')
          if (message.length > 20_000) return invalid('Commit message is too long.')
          if (!op.amend && !op.all && !op.allowEmpty) {
            const staged = await this.exec(top, ['diff', '--cached', '--name-only'], { timeout: 10000 })
            if (!staged.stdout.trim()) {
              return { ok: false, code: 'nothing', message: 'Nothing is staged. Stage the changes to commit first, or use "Stage all & commit".' }
            }
          }
          if (op.amend) {
            if (!(await headExists())) return invalid('There is no commit to amend yet.')
            if (!op.confirmed && (await this.headIsPushed(top))) {
              return {
                ok: false,
                code: 'needs_confirmation',
                message:
                  'The last commit is already pushed. Amending gives it a new SHA, so collaborators who pulled it will see diverged history.'
              }
            }
          }
          const args = ['commit']
          if (op.amend) args.push('--amend')
          if (op.all) args.push('-a')
          if (op.signoff) args.push('-s')
          if (op.sign) args.push('-S')
          if (op.allowEmpty) args.push('--allow-empty')
          if (message) args.push('-m', message)
          else args.push('--no-edit')
          await this.write(top, args, { timeout: 300_000 })
          const sha = await newHead()
          return ok(op.amend ? `Amended commit (${sha.slice(0, 7)})` : `Committed ${sha.slice(0, 7)}`, { commit: sha })
        }
        case 'checkout': {
          if (!isSafeRevision(op.ref)) return invalid(`"${op.ref}" is not a valid ref.`)
          if (op.stashFirst) {
            await this.write(top, ['stash', 'push', '-u', '-m', `codexa: before switching to ${op.ref}`])
          }
          await this.write(top, op.detach ? ['checkout', '--detach', op.ref] : ['checkout', op.ref], { timeout: 60000 })
          return ok(op.stashFirst ? `Switched to ${op.ref} (your changes are in the stash)` : `Switched to ${op.ref}`)
        }
        case 'branch-create': {
          const name = canonicalBranchName(op.name)
          if (!name) return invalid(`"${op.name}" is not a valid branch name.`)
          if (op.base && !isSafeRevision(op.base)) return invalid(`"${op.base}" is not a valid base.`)
          if (op.checkout) await this.write(top, ['checkout', '-b', name, ...(op.base ? [op.base] : [])], { timeout: 60000 })
          else await this.write(top, ['branch', name, ...(op.base ? [op.base] : [])])
          return ok(op.checkout ? `Created and switched to ${name}` : `Created branch ${name}`)
        }
        case 'branch-rename': {
          const from = canonicalBranchName(op.from)
          const to = canonicalBranchName(op.to)
          if (!from || !to) return invalid('One of the branch names is invalid.')
          await this.write(top, ['branch', '-m', from, to])
          return ok(`Renamed ${from} → ${to}`)
        }
        case 'branch-delete': {
          const name = canonicalBranchName(op.name)
          if (!name) return invalid(`"${op.name}" is not a valid branch name.`)
          const cur = await this.exec(top, ['branch', '--show-current'], { timeout: 3000 })
          if (cur.stdout.trim() === name) return invalid(`"${name}" is checked out. Switch to another branch first.`)
          await this.write(top, ['branch', op.force ? '-D' : '-d', name])
          return ok(`Deleted branch ${name}`)
        }
        case 'remote-branch-delete': {
          if (!isSafeRemoteName(op.remote)) return invalid('Invalid remote name.')
          const branch = canonicalBranchName(op.branch)
          if (!branch) return invalid('Invalid branch name.')
          await this.write(top, ['push', op.remote, '--delete', branch], { timeout: NETWORK_TIMEOUT_MS, network: true })
          return ok(`Deleted ${op.remote}/${branch}`)
        }
        case 'branch-track': {
          const remoteBranch = (op.remoteBranch ?? '').trim()
          if (!isSafeRevision(remoteBranch) || !remoteBranch.includes('/')) return invalid('Pick a remote branch such as origin/feature.')
          const local = canonicalBranchName(op.localName?.trim() || remoteBranch.slice(remoteBranch.indexOf('/') + 1))
          if (!local) return invalid('Invalid local branch name.')
          await this.write(top, ['checkout', '-b', local, '--track', remoteBranch], { timeout: 60000 })
          return ok(`Created ${local} tracking ${remoteBranch}`)
        }
        case 'set-upstream': {
          const branch = canonicalBranchName(op.branch)
          if (!branch || !isSafeRevision(op.upstream)) return invalid('Invalid branch or upstream.')
          await this.write(top, ['branch', `--set-upstream-to=${op.upstream}`, branch])
          return ok(`${branch} now tracks ${op.upstream}`)
        }
        case 'unset-upstream': {
          const branch = canonicalBranchName(op.branch)
          if (!branch) return invalid('Invalid branch name.')
          await this.write(top, ['branch', '--unset-upstream', branch])
          return ok(`${branch} no longer tracks an upstream`)
        }
        case 'merge': {
          if (!isSafeRevision(op.ref)) return invalid(`"${op.ref}" is not a valid ref.`)
          const args = ['merge', '--no-edit']
          if (op.mode === 'no-ff') args.push('--no-ff')
          else if (op.mode === 'ff-only') args.push('--ff-only')
          else if (op.mode === 'squash') args.push('--squash')
          args.push(op.ref)
          await this.write(top, args, { timeout: 120_000 })
          return ok(op.mode === 'squash' ? `Squashed ${op.ref} into the index — commit to finish` : `Merged ${op.ref}`, { commit: await newHead() })
        }
        case 'rebase': {
          if (!isSafeRevision(op.onto)) return invalid(`"${op.onto}" is not a valid ref.`)
          await this.write(top, ['rebase', op.onto], { timeout: 300_000 })
          return ok(`Rebased onto ${op.onto}`, { commit: await newHead() })
        }
        case 'cherry-pick':
        case 'revert': {
          if (!isSafeRevision(op.sha)) return invalid('Invalid commit.')
          const parents = await this.exec(top, ['rev-list', '--parents', '-n', '1', op.sha], { timeout: 5000 })
          const isMerge = parents.stdout.trim().split(/\s+/).length > 2
          const args = op.op === 'cherry-pick' ? ['cherry-pick'] : ['revert', '--no-edit']
          if (isMerge) args.push('-m', '1')
          args.push(op.sha)
          await this.write(top, args, { timeout: 120_000 })
          return ok(op.op === 'cherry-pick' ? `Cherry-picked ${op.sha.slice(0, 7)}` : `Reverted ${op.sha.slice(0, 7)}`, { commit: await newHead() })
        }
        case 'reset': {
          if (!isSafeRevision(op.sha)) return invalid('Invalid commit.')
          if (!['soft', 'mixed', 'hard'].includes(op.mode)) return invalid('Invalid reset mode.')
          await this.write(top, ['reset', `--${op.mode}`, op.sha])
          return ok(`Reset (${op.mode}) to ${op.sha.slice(0, 7)}`, { commit: await newHead() })
        }
        case 'abort': {
          const cmd = { merge: 'merge', rebase: 'rebase', 'cherry-pick': 'cherry-pick', revert: 'revert' }[op.what]
          if (!cmd) return invalid('Nothing to abort.')
          await this.write(top, [cmd, '--abort'])
          return ok(`Aborted the ${op.what}`)
        }
        case 'continue': {
          const cmd = { merge: 'merge', rebase: 'rebase', 'cherry-pick': 'cherry-pick', revert: 'revert' }[op.what]
          if (!cmd) return invalid('Nothing to continue.')
          await this.write(top, [cmd, '--continue'], { timeout: 120_000 })
          return ok(`Continued the ${op.what}`, { commit: await newHead() })
        }
        case 'fetch': {
          if (op.remote && !isSafeRemoteName(op.remote)) return invalid('Invalid remote name.')
          const args = op.remote ? ['fetch', op.remote] : ['fetch', '--all']
          if (op.prune !== false) args.push('--prune')
          await this.write(top, args, { timeout: NETWORK_TIMEOUT_MS, network: true })
          return ok(op.remote ? `Fetched ${op.remote}` : 'Fetched all remotes')
        }
        case 'pull': {
          await this.write(top, op.rebase ? ['pull', '--rebase'] : ['pull', '--ff-only'], { timeout: NETWORK_TIMEOUT_MS, network: true })
          return ok(op.rebase ? 'Pulled and rebased' : 'Pulled (fast-forward)', { commit: await newHead() })
        }
        case 'push': {
          const state = await this.repoState(top)
          if (!state.branch) return invalid('No branch is checked out (detached HEAD). Create a branch first.')
          if (!state.upstream && !op.remote) {
            return { ok: false, code: 'no_upstream', message: `${state.branch} has no upstream yet. Publish it to push.` }
          }
          const args = ['push']
          if (op.forceWithLease) args.push('--force-with-lease')
          if (op.remote) {
            if (!isSafeRemoteName(op.remote)) return invalid('Invalid remote name.')
            args.push(op.remote, state.branch)
          }
          await this.write(top, args, { timeout: NETWORK_TIMEOUT_MS, network: true })
          return ok(op.forceWithLease ? `Force-pushed ${state.branch} (with lease)` : `Pushed ${state.branch}`)
        }
        case 'publish': {
          const state = await this.repoState(top)
          if (!state.branch) return invalid('No branch is checked out (detached HEAD). Create a branch first.')
          const remote = op.remote ?? state.defaultRemote
          if (!remote) return { ok: false, code: 'invalid', message: 'This repository has no remote. Add one under Remotes first.' }
          if (!isSafeRemoteName(remote)) return invalid('Invalid remote name.')
          await this.write(top, ['push', '-u', remote, state.branch], { timeout: NETWORK_TIMEOUT_MS, network: true })
          return ok(`Published ${state.branch} to ${remote}`)
        }
        case 'sync': {
          const state = await this.repoState(top)
          if (!state.branch) return invalid('No branch is checked out (detached HEAD).')
          if (!state.upstream) return { ok: false, code: 'no_upstream', message: `${state.branch} has no upstream yet. Publish it first.` }
          const remote = state.upstream.split('/')[0] ?? state.defaultRemote
          if (remote && isSafeRemoteName(remote)) await this.write(top, ['fetch', remote, '--prune'], { timeout: NETWORK_TIMEOUT_MS, network: true })
          const after = await this.repoState(top)
          const steps: string[] = []
          if (after.behind > 0) {
            await this.write(top, ['pull', '--ff-only'], { timeout: NETWORK_TIMEOUT_MS, network: true })
            steps.push(`pulled ${after.behind}`)
          }
          const final = await this.repoState(top)
          if (final.ahead > 0) {
            await this.write(top, ['push'], { timeout: NETWORK_TIMEOUT_MS, network: true })
            steps.push(`pushed ${final.ahead}`)
          }
          return ok(steps.length ? `Synced: ${steps.join(', ')}` : 'Already in sync')
        }
        case 'stash-push': {
          const args = ['stash', 'push']
          if (op.includeUntracked) args.push('-u')
          if (op.keepIndex) args.push('--keep-index')
          if (op.stagedOnly) args.push('--staged')
          const msg = (op.message ?? '').trim()
          if (msg) args.push('-m', msg.slice(0, 500))
          if (op.paths && op.paths.length) {
            const ps = paths(op.paths)
            if (!ps) return invalid('Invalid paths.')
            args.push('--', ...ps)
          }
          const res = await this.write(top, args)
          if (/No local changes to save/i.test(`${res.stdout}${res.stderr}`)) return { ok: false, code: 'nothing', message: 'There are no local changes to stash.' }
          return ok('Stashed changes')
        }
        case 'stash-apply': {
          const i = Math.floor(op.index)
          if (!Number.isFinite(i) || i < 0) return invalid('Invalid stash.')
          await this.write(top, ['stash', op.pop ? 'pop' : 'apply', `stash@{${i}}`])
          return ok(op.pop ? `Popped stash@{${i}}` : `Applied stash@{${i}}`)
        }
        case 'stash-drop': {
          const i = Math.floor(op.index)
          if (!Number.isFinite(i) || i < 0) return invalid('Invalid stash.')
          await this.write(top, ['stash', 'drop', `stash@{${i}}`])
          return ok(`Dropped stash@{${i}}`)
        }
        case 'stash-branch': {
          const i = Math.floor(op.index)
          const name = canonicalBranchName(op.branch)
          if (!Number.isFinite(i) || i < 0 || !name) return invalid('Invalid stash or branch name.')
          await this.write(top, ['stash', 'branch', name, `stash@{${i}}`], { timeout: 60000 })
          return ok(`Created ${name} from stash@{${i}}`)
        }
        case 'remote-add': {
          if (!isSafeRemoteName(op.name)) return invalid('Remote names may use letters, digits, dot, dash and underscore.')
          if (!isSafeRemoteUrl(op.url)) return invalid('That remote URL is not accepted.')
          await this.write(top, ['remote', 'add', op.name.trim(), op.url.trim()])
          return ok(`Added remote ${op.name.trim()}`)
        }
        case 'remote-remove': {
          if (!isSafeRemoteName(op.name)) return invalid('Invalid remote name.')
          await this.write(top, ['remote', 'remove', op.name])
          return ok(`Removed remote ${op.name}`)
        }
        case 'remote-rename': {
          if (!isSafeRemoteName(op.from) || !isSafeRemoteName(op.to)) return invalid('Invalid remote name.')
          await this.write(top, ['remote', 'rename', op.from, op.to])
          return ok(`Renamed remote ${op.from} → ${op.to}`)
        }
        case 'remote-set-url': {
          if (!isSafeRemoteName(op.name)) return invalid('Invalid remote name.')
          if (!isSafeRemoteUrl(op.url)) return invalid('That remote URL is not accepted.')
          await this.write(top, ['remote', 'set-url', op.name, op.url.trim()])
          return ok(`Updated the URL of ${op.name}`)
        }
        case 'worktree-add': {
          const res = await this.createWorktree(top, { branch: op.branch, ...(op.base ? { baseRef: op.base } : {}), existingBranch: op.existing === true })
          return res.ok ? ok(res.message, { ...(res.path ? { path: res.path } : {}) }) : { ok: false, code: classifyGitError(res.message), message: res.message }
        }
        case 'worktree-remove': {
          const list = await this.worktrees(top)
          const target = list.find((w) => this.samePath(w.path, op.path))
          if (!target) return invalid('That folder is not a worktree of this repository.')
          // The main worktree owns the shared git dir (`<main>/.git`) — never removable.
          const common = (await this.gitDirs(top))?.commonDir ?? ''
          if (common && this.samePath(path.dirname(common), target.path)) return invalid('The main worktree cannot be removed.')
          if (this.samePath(target.path, top)) return invalid('This is the worktree you have open. Open another one first.')
          await this.write(top, ['worktree', 'remove', ...(op.force ? ['--force'] : []), target.path], { timeout: 60000 })
          return ok(`Removed worktree ${path.basename(target.path)}`)
        }
        case 'worktree-prune':
          await this.write(top, ['worktree', 'prune'])
          return ok('Pruned stale worktree records')
        case 'tag-create': {
          const name = canonicalBranchName(op.name)
          if (!name || !isSafeRevision(op.sha)) return invalid('Invalid tag name or commit.')
          const msg = (op.message ?? '').trim()
          await this.write(top, msg ? ['tag', '-a', name, '-m', msg, op.sha] : ['tag', name, op.sha])
          return ok(`Tagged ${op.sha.slice(0, 7)} as ${name}`)
        }
        case 'tag-delete': {
          const name = canonicalBranchName(op.name)
          if (!name) return invalid('Invalid tag name.')
          await this.write(top, ['tag', '-d', name])
          return ok(`Deleted tag ${name}`)
        }
        default:
          return invalid('Unknown git operation.')
      }
    } catch (err) {
      const verb = op.op.replace(/-/g, ' ')
      return this.failure(err, `${verb.charAt(0).toUpperCase()}${verb.slice(1)} failed`)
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
/** Keeps alphanumerics, hyphens, underscores; collapses the rest. */
function sanitizeSlug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
}
/** A ref that can be used as a base for a new branch (sha or branch-ish name). */
function isSafeRef(raw: string): boolean {
  const r = (raw ?? '').trim()
  if (!r) return false
  if (r.startsWith('-')) return false
  if (r.includes('..') || r.includes('//') || r.includes(' ') || r.includes('\t')) return false
  if (r.includes('~') || r.includes('^') || r.includes(':') || r.includes('?') || r.includes('*') || r.includes('[')) return false
  return /^[A-Za-z0-9._\-/]+$/.test(r)
}

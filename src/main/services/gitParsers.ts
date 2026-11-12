/**
 * Pure parsers for the machine-readable git formats the Git workspace reads
 * (`status --porcelain=v2 -z`, `--numstat -z`, `--name-status -z`, delimited
 * `log` records) plus the error classifier and the argument validators.
 *
 * Kept free of I/O so every format is exercised directly by the tests, and so a
 * format drift fails a unit test rather than silently mis-rendering the UI.
 */
import type { GitChangeKind, GitChangedFile, GitErrorCode, GitGraphCommit, GitGraphQuery, GitRef } from '@shared/gitTypes'

const GRAPH_SCOPES: readonly string[] = ['all', 'current', 'local', 'remote', 'current-upstream', 'tags']

/**
 * Coerce an untrusted graph query from the renderer into a bounded, typed one.
 * Every string is length-capped and every number is clamped, so no renderer bug
 * can request an unbounded walk or smuggle an oversized argument into git.
 */
export function sanitizeGraphQuery(raw: Record<string, unknown>): GitGraphQuery {
  const text = (v: unknown, max: number): string | undefined =>
    typeof v === 'string' && v.trim().length > 0 ? v.trim().slice(0, max) : undefined
  const num = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)
  const terms = Array.isArray(raw.messageTerms)
    ? raw.messageTerms
        .filter((t): t is string => typeof t === 'string')
        .map((t) => t.trim().slice(0, 200))
        .filter(Boolean)
        .slice(0, 8)
    : []
  const scope = typeof raw.scope === 'string' && GRAPH_SCOPES.includes(raw.scope) ? (raw.scope as GitGraphQuery['scope']) : undefined
  const messageRegex = text(raw.messageRegex, 200)
  const author = text(raw.author, 200)
  const path = text(raw.path, 1000)
  const since = text(raw.since, 40)
  const until = text(raw.until, 40)
  const ref = text(raw.ref, 250)
  return {
    ...(scope ? { scope } : {}),
    limit: Math.max(1, Math.min(1000, Math.floor(num(raw.limit, 200)))),
    skip: Math.max(0, Math.floor(num(raw.skip, 0))),
    ...(terms.length ? { messageTerms: terms } : {}),
    ...(messageRegex ? { messageRegex } : {}),
    ...(author ? { author } : {}),
    ...(path ? { path } : {}),
    ...(since ? { since } : {}),
    ...(until ? { until } : {}),
    ...(ref ? { ref } : {})
  }
}

// ── status --porcelain=v2 -z --branch ───────────────────────────────────────

export interface StatusV2Entry {
  path: string
  oldPath?: string
  /** Index-side code (`.` = unchanged). */
  x: string
  /** Worktree-side code (`.` = unchanged). */
  y: string
  untracked: boolean
  /** Set for `u` (unmerged) entries: the two-letter XY code. */
  conflict?: string
}

export interface StatusV2 {
  oid: string
  branch: string
  upstream: string
  ahead: number
  behind: number
  /** `# branch.ab` was present (absent with an upstream ⇒ the upstream is gone). */
  hasAb: boolean
  entries: StatusV2Entry[]
}

export function parseStatusV2(stdout: string): StatusV2 {
  const out: StatusV2 = { oid: '', branch: '', upstream: '', ahead: 0, behind: 0, hasAb: false, entries: [] }
  const fields = stdout.split('\0')
  for (let i = 0; i < fields.length; i++) {
    const rec = fields[i] ?? ''
    if (!rec) continue
    if (rec.startsWith('# ')) {
      const [, key = '', ...rest] = rec.split(' ')
      const value = rest.join(' ')
      if (key === 'branch.oid') out.oid = value
      else if (key === 'branch.head') out.branch = value
      else if (key === 'branch.upstream') out.upstream = value
      else if (key === 'branch.ab') {
        out.hasAb = true
        const m = /^\+(\d+) -(\d+)$/.exec(value)
        if (m) {
          out.ahead = Number(m[1])
          out.behind = Number(m[2])
        }
      }
      continue
    }
    const type = rec.charAt(0)
    if (type === '?') {
      out.entries.push({ path: rec.slice(2), x: '.', y: '.', untracked: true })
      continue
    }
    if (type === '!') continue
    if (type === '1') {
      // 1 XY sub mH mI mW hH hI path
      const parts = splitN(rec, 9)
      const xy = parts[1] ?? '..'
      out.entries.push({ path: parts[8] ?? '', x: xy.charAt(0), y: xy.charAt(1), untracked: false })
      continue
    }
    if (type === '2') {
      // 2 XY sub mH mI mW hH hI Xscore path \0 origPath
      const parts = splitN(rec, 10)
      const xy = parts[1] ?? '..'
      const orig = fields[i + 1] ?? ''
      i++
      out.entries.push({ path: parts[9] ?? '', oldPath: orig || undefined, x: xy.charAt(0), y: xy.charAt(1), untracked: false })
      continue
    }
    if (type === 'u') {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      const parts = splitN(rec, 11)
      const xy = parts[1] ?? 'UU'
      out.entries.push({ path: parts[10] ?? '', x: xy.charAt(0), y: xy.charAt(1), untracked: false, conflict: xy })
    }
  }
  return out
}

/** Split on single spaces into at most `n` parts — the last part keeps its spaces (paths). */
function splitN(s: string, n: number): string[] {
  const out: string[] = []
  let rest = s
  for (let k = 0; k < n - 1; k++) {
    const sp = rest.indexOf(' ')
    if (sp < 0) break
    out.push(rest.slice(0, sp))
    rest = rest.slice(sp + 1)
  }
  out.push(rest)
  return out
}

/** A porcelain status letter as a change kind (null for `.` = unchanged). */
export function changeKindOf(code: string): GitChangeKind | null {
  switch (code) {
    case 'M':
      return 'modified'
    case 'A':
      return 'added'
    case 'D':
      return 'deleted'
    case 'R':
      return 'renamed'
    case 'C':
      return 'copied'
    case 'T':
      return 'typechange'
    case 'U':
      return 'unmerged'
    default:
      return null
  }
}

// ── --numstat -z / --name-status -z ─────────────────────────────────────────

export interface NumstatEntry {
  path: string
  oldPath?: string
  added: number
  removed: number
  binary: boolean
}

export function parseNumstatZ(stdout: string): NumstatEntry[] {
  const out: NumstatEntry[] = []
  const t = stdout.split('\0')
  for (let i = 0; i < t.length; i++) {
    const tok = t[i] ?? ''
    if (!tok) continue
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(tok)
    if (!m) continue
    const binary = m[1] === '-' || m[2] === '-'
    const added = binary ? 0 : Number(m[1])
    const removed = binary ? 0 : Number(m[2])
    if (m[3] === '') {
      // Rename/copy: the two paths follow as their own NUL-terminated fields.
      const oldPath = t[i + 1] ?? ''
      const path = t[i + 2] ?? ''
      i += 2
      out.push({ path, oldPath, added, removed, binary })
    } else {
      out.push({ path: m[3] ?? '', added, removed, binary })
    }
  }
  return out
}

export interface NameStatusEntry {
  change: GitChangeKind
  path: string
  oldPath?: string
}

export function parseNameStatusZ(stdout: string): NameStatusEntry[] {
  const out: NameStatusEntry[] = []
  const t = stdout.split('\0')
  for (let i = 0; i < t.length; i++) {
    const code = t[i] ?? ''
    if (!code) continue
    const letter = code.charAt(0)
    const change = changeKindOf(letter) ?? 'modified'
    if (letter === 'R' || letter === 'C') {
      const oldPath = t[i + 1] ?? ''
      const path = t[i + 2] ?? ''
      i += 2
      out.push({ change, path, oldPath })
    } else {
      const path = t[i + 1] ?? ''
      i += 1
      out.push({ change, path })
    }
  }
  return out
}

/** Join name-status (what changed) with numstat (how much). */
export function mergeChangedFiles(names: NameStatusEntry[], stats: NumstatEntry[]): GitChangedFile[] {
  const byPath = new Map<string, NumstatEntry>()
  for (const s of stats) byPath.set(s.path, s)
  return names.map((n) => {
    const s = byPath.get(n.path)
    return {
      path: n.path,
      ...(n.oldPath ? { oldPath: n.oldPath } : {}),
      change: n.change,
      added: s?.added ?? 0,
      removed: s?.removed ?? 0,
      binary: s?.binary ?? false
    }
  })
}

// ── log records ─────────────────────────────────────────────────────────────

/** The `--format` every graph read uses; fields are 0x1f-separated, records 0x1e-terminated. */
export const GRAPH_LOG_FORMAT = ['%H', '%P', '%an', '%ae', '%at', '%ct', '%s', '%D'].join('%x1f') + '%x1e'

export function parseLogRecords(stdout: string): GitGraphCommit[] {
  const out: GitGraphCommit[] = []
  for (const raw of stdout.split('\x1e')) {
    const rec = raw.replace(/^\s+/, '')
    if (!rec) continue
    const [sha = '', parents = '', author = '', email = '', at = '0', ct = '0', subject = '', deco = ''] = rec.split('\x1f')
    if (!/^[0-9a-f]{7,64}$/.test(sha)) continue
    out.push({
      sha,
      shortSha: sha.slice(0, 7),
      parents: parents.trim() ? parents.trim().split(/\s+/) : [],
      author,
      email,
      authorDate: (Number(at) || 0) * 1000,
      commitDate: (Number(ct) || 0) * 1000,
      subject,
      refs: parseDecorations(deco)
    })
  }
  return out
}

/** `%D` under `--decorate=full`, e.g. `HEAD -> refs/heads/main, refs/remotes/origin/main, tag: refs/tags/v1`. */
export function parseDecorations(raw: string): GitRef[] {
  const out: GitRef[] = []
  for (const part of (raw ?? '').split(',')) {
    const r = part.trim()
    if (!r) continue
    if (r === 'HEAD') {
      out.push({ name: 'HEAD', kind: 'head' })
      continue
    }
    if (r.startsWith('HEAD -> ')) {
      out.push({ name: 'HEAD', kind: 'head' })
      const target = r.slice('HEAD -> '.length)
      if (target.startsWith('refs/heads/')) out.push({ name: target.slice('refs/heads/'.length), kind: 'local', current: true })
      continue
    }
    if (r.startsWith('tag: ')) {
      const t = r.slice(5)
      out.push({ name: t.startsWith('refs/tags/') ? t.slice('refs/tags/'.length) : t, kind: 'tag' })
      continue
    }
    if (r.startsWith('refs/heads/')) {
      out.push({ name: r.slice('refs/heads/'.length), kind: 'local' })
      continue
    }
    if (r.startsWith('refs/remotes/')) {
      const name = r.slice('refs/remotes/'.length)
      if (name.endsWith('/HEAD')) continue
      out.push({ name, kind: 'remote' })
    }
    // refs/stash, refs/notes/*, refs/codexa/* … are not branch labels.
  }
  return out
}

// ── errors ──────────────────────────────────────────────────────────────────

/** Map git's (English, see LANGUAGE=C) stderr to a recovery class. */
export function classifyGitError(text: string): GitErrorCode {
  const t = text ?? ''
  if (/not a git repository/i.test(t)) return 'not_repo'
  if (/index\.lock|Unable to create '.*\.lock'|another git process seems to be running|cannot lock ref/i.test(t)) return 'lock'
  if (/Authentication failed|could not read (Username|Password)|terminal prompts disabled|Permission denied \(publickey|invalid username or password|returned error: 40[13]|Host key verification failed/i.test(t)) return 'auth'
  if (/Could not resolve host|unable to access|Connection (timed out|refused|reset)|Network is unreachable|Operation timed out|Could not read from remote repository|early EOF|The remote end hung up/i.test(t)) return 'network'
  if (/\[rejected\]|non-fast-forward|fetch first|Updates were rejected|stale info|Not possible to fast-forward|have diverged/i.test(t)) return 'rejected'
  if (/CONFLICT|Automatic merge failed|could not apply|needs merge|unmerged|Resolve all conflicts|after resolving the conflicts/i.test(t)) return 'conflict'
  if (/would be overwritten by|Please commit your changes or stash them|Your local changes|untracked working tree files would be/i.test(t)) return 'dirty'
  if (/no upstream|has no upstream branch|no tracking information|does not have an upstream/i.test(t)) return 'no_upstream'
  if (/nothing to commit|nothing added to commit|no changes added to commit|No local changes to save|nothing to stash/i.test(t)) return 'nothing'
  if (/is not a valid|invalid reference|not a valid object name|unknown revision|bad revision|did not match any|already exists|is already (checked out|used by worktree)|not fully merged/i.test(t)) return 'invalid'
  return 'unknown'
}

/** One readable line from a git failure (stderr first, hints skipped). */
export function gitErrorLine(stderr: string, stdout = ''): string {
  const lines = `${stderr}\n${stdout}`
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^hint:/i.test(l))
  const fatal = lines.find((l) => /^(fatal|error):/i.test(l))
  return (fatal ?? lines[0] ?? 'git failed').replace(/^(fatal|error):\s*/i, '')
}

// ── argument validation (never let input become a flag or a range) ──────────

/** A revision usable as ONE argument: a sha, a branch/tag/remote ref, `HEAD~2`, `stash@{1}`. */
export function isSafeRevision(raw: string): boolean {
  const r = (raw ?? '').trim()
  if (!r || r.length > 250) return false
  if (r.startsWith('-')) return false
  if (r.includes('..') || /\s/.test(r)) return false
  return /^[A-Za-z0-9._/@{}~^-]+$/.test(r)
}

export function isSafeRemoteName(raw: string): boolean {
  const r = (raw ?? '').trim()
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(r)
}

export function isSafeRemoteUrl(raw: string): boolean {
  const r = (raw ?? '').trim()
  if (!r || r.length > 2000 || r.startsWith('-') || /\s/.test(r)) return false
  // ext:: transports run arbitrary commands — never accept them from the UI.
  if (/^ext::/i.test(r)) return false
  return true
}

/** A repo-relative path for a literal pathspec: no NUL, no absolute escape, no `..` climb. */
export function isSafeRepoPath(raw: string): boolean {
  if (typeof raw !== 'string' || !raw || raw.length > 4096 || raw.includes('\0')) return false
  if (raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw)) return false
  return !raw.split(/[\\/]/).includes('..')
}

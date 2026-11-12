import type { GitGraphQuery } from './gitTypes'

/**
 * Commit search — turns what the owner typed into REAL git history filters.
 *
 * Git does not understand natural language, and this module never pretends it
 * does: every phrase it recognises maps to one concrete `git log` option, and
 * the result carries `chips` that say exactly what each filter became, so the
 * owner can see (and correct) the interpretation instead of trusting a black box.
 *
 * Recognised, in order:
 *   1. explicit tokens   author:alice  path:src/x  since:2026-01-01  until:…  msg:"…"  ref:main  sha:abc123
 *   2. a bare hex SHA    a1b2c3d (4–40 hex chars)
 *   3. date phrases      today, yesterday, this/last week|month|year, last N days, N weeks ago, since/before <date>
 *   4. author phrases    by <name>, authored by <name>, author <name>
 *   5. path phrases      in/under/touching/modified/changed <path-or-word>
 *   6. bug-fix wording   fix, fixes, bug, bugs, hotfix  →  message regex fix|bug|hotfix
 *   7. whatever is left  →  message terms (ALL must match, case-insensitive)
 */

export interface GitSearchChip {
  label: string
  value: string
}

export interface ParsedGitSearch {
  /** The filters to merge into a graph query. */
  filters: Pick<GitGraphQuery, 'messageTerms' | 'messageRegex' | 'author' | 'path' | 'since' | 'until' | 'ref'>
  /** A SHA to jump to (exact commit lookup), when the input named one. */
  sha?: string
  /** What each filter became, for display. */
  chips: GitSearchChip[]
  empty: boolean
}

const STOPWORDS = new Set([
  'show', 'find', 'search', 'list', 'get', 'give', 'me', 'all', 'any', 'every', 'the', 'a', 'an', 'commit', 'commits',
  'change', 'changes', 'changed', 'history', 'that', 'which', 'with', 'related', 'relating', 'regarding', 'about', 'to',
  'of', 'in', 'on', 'for', 'and', 'or', 'from', 'containing', 'contain', 'contains', 'mentioning', 'mention', 'made',
  'were', 'was', 'is', 'are', 'what', 'did', 'do', 'i', 'we', 'my', 'our', 'please', 'recent', 'latest', 'where',
  'particular', 'specific', 'someone', 'author', 'authors', 'by', 'git', 'log', 'some', 'there', 'have', 'has', 'been'
])

/** Long words mapped to the stem that actually appears in file names. */
const PATH_STEMS: Record<string, string> = {
  authentication: 'auth',
  authorization: 'auth',
  authenticate: 'auth',
  configuration: 'config',
  configurations: 'config',
  database: 'db',
  databases: 'db',
  repository: 'repo',
  repositories: 'repo',
  dependencies: 'dep',
  dependency: 'dep',
  documentation: 'doc',
  docs: 'doc',
  tests: 'test',
  testing: 'test',
  styles: 'style',
  stylesheet: 'style'
}

const DAY = 86_400_000

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** Local date as `YYYY-MM-DD` (git reads it as local midnight). */
export function isoDay(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Local timestamp as `YYYY-MM-DDTHH:MM:SS` (git accepts ISO 8601). */
function isoStamp(ms: number): string {
  const d = new Date(ms)
  return `${isoDay(ms)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function startOfDay(ms: number): number {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

const UNIT_MS: Record<string, number> = { day: DAY, week: 7 * DAY, month: 30 * DAY, year: 365 * DAY }

function unitOf(word: string): number | undefined {
  const w = word.toLowerCase().replace(/s$/, '')
  return UNIT_MS[w]
}

/** A date token the owner typed: ISO, `yesterday`, `today`. Undefined when unrecognised. */
function parseDateWord(word: string, now: number): string | undefined {
  const w = word.toLowerCase()
  if (w === 'today') return isoDay(startOfDay(now))
  if (w === 'yesterday') return isoDay(startOfDay(now) - DAY)
  if (/^\d{4}-\d{2}-\d{2}$/.test(w)) return w
  if (/^\d{4}-\d{2}$/.test(w)) return `${w}-01`
  return undefined
}

/** Escape a literal for git's extended regex (`--grep -E`, `--author`). */
export function escapeGitRegex(s: string): string {
  return s.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
}

/** Characters git accepts in a date expression — anything else is dropped, never passed. */
export function isSafeGitDate(s: string): boolean {
  return /^[0-9A-Za-z:.+\- ]{1,40}$/.test(s)
}

export function parseGitSearch(input: string, now: number = Date.now()): ParsedGitSearch {
  const filters: ParsedGitSearch['filters'] = {}
  const chips: GitSearchChip[] = []
  let text = ` ${(input ?? '').trim()} `
  if (!text.trim()) return { filters, chips, empty: true }

  // ── 1. explicit tokens ────────────────────────────────────────────────────
  const tokenRe = /\s(author|path|file|since|after|until|before|msg|message|ref|branch|sha|commit):("([^"]*)"|(\S+))/gi
  text = text.replace(tokenRe, (_m, key: string, _v, quoted: string | undefined, bare: string | undefined) => {
    const value = (quoted ?? bare ?? '').trim()
    if (!value) return ' '
    switch (key.toLowerCase()) {
      case 'author':
        filters.author = value
        break
      case 'path':
      case 'file':
        filters.path = value.includes('*') && !value.startsWith(':') ? `:(glob)${value}` : value
        break
      case 'since':
      case 'after':
        if (isSafeGitDate(value)) filters.since = parseDateWord(value, now) ?? value
        break
      case 'until':
      case 'before':
        if (isSafeGitDate(value)) filters.until = parseDateWord(value, now) ?? value
        break
      case 'msg':
      case 'message':
        filters.messageTerms = [...(filters.messageTerms ?? []), value]
        break
      case 'ref':
      case 'branch':
        filters.ref = value
        break
      case 'sha':
      case 'commit':
        if (/^[0-9a-f]{4,40}$/i.test(value)) return ` ${value} `
        break
    }
    return ' '
  })

  // ── 2. a bare SHA (the whole remaining input, or one hex token) ───────────
  let sha: string | undefined
  // Inside a sentence a token only counts as a SHA when it mixes digits and
  // hex letters — "defaced" is a word, "3fa9c1e" is a commit.
  text = text.replace(/\s([0-9a-f]{7,40})(?=\s)/gi, (m, hex: string) => {
    if (sha || !/\d/.test(hex) || !/[a-f]/i.test(hex)) return m
    sha = hex.toLowerCase()
    return ' '
  })
  if (!sha) {
    const only = text.trim()
    // The same rule as inside a sentence: a word of pure hex letters ("defaced")
    // is a word, not a commit. A SHA must contain at least one digit.
    if (/^[0-9a-f]{4,40}$/i.test(only) && /\d/.test(only)) {
      sha = only.toLowerCase()
      text = ' '
    }
  }

  // ── 3. date phrases ───────────────────────────────────────────────────────
  const sod = startOfDay(now)
  const datePhrases: Array<[RegExp, (m: RegExpExecArray) => void]> = [
    [/\b(?:in the |within the )?(?:last|past) (\d{1,3}) (days?|weeks?|months?|years?)\b/i, (m) => {
      const unit = unitOf(m[2]!)
      if (unit) filters.since = isoStamp(now - Number(m[1]) * unit)
    }],
    [/\b(\d{1,3}) (days?|weeks?|months?|years?) ago\b/i, (m) => {
      const unit = unitOf(m[2]!)
      if (unit) filters.since = isoStamp(now - Number(m[1]) * unit)
    }],
    [/\b(?:since|after) (\d{4}-\d{2}(?:-\d{2})?|yesterday|today)\b/i, (m) => {
      filters.since = parseDateWord(m[1]!, now)
    }],
    [/\b(?:before|until) (\d{4}-\d{2}(?:-\d{2})?|yesterday|today)\b/i, (m) => {
      filters.until = parseDateWord(m[1]!, now)
    }],
    [/\b(?:last|past) week\b/i, () => { filters.since = isoStamp(now - 7 * DAY) }],
    [/\b(?:last|past) month\b/i, () => { filters.since = isoStamp(now - 30 * DAY) }],
    [/\b(?:last|past) year\b/i, () => { filters.since = isoStamp(now - 365 * DAY) }],
    [/\bthis week\b/i, () => {
      const d = new Date(sod)
      const back = (d.getDay() + 6) % 7 // Monday-based week
      filters.since = isoDay(sod - back * DAY)
    }],
    [/\bthis month\b/i, () => {
      const d = new Date(now)
      filters.since = isoDay(new Date(d.getFullYear(), d.getMonth(), 1).getTime())
    }],
    [/\bthis year\b/i, () => {
      filters.since = `${new Date(now).getFullYear()}-01-01`
    }],
    [/\byesterday\b/i, () => {
      filters.since = isoDay(sod - DAY)
      filters.until = isoDay(sod)
    }],
    [/\btoday\b/i, () => { filters.since = isoDay(sod) }]
  ]
  for (const [re, apply] of datePhrases) {
    const m = re.exec(text)
    if (!m) continue
    apply(m)
    text = text.replace(m[0], ' ')
  }

  // ── 4. author phrases ─────────────────────────────────────────────────────
  if (!filters.author) {
    const authorRe = /\b(?:authored by|written by|committed by|by|author)\s+("([^"]+)"|([A-Za-z][\w.'-]*(?:\s+[A-Z][\w.'-]*)?))/
    const m = authorRe.exec(text)
    if (m) {
      const name = (m[2] ?? m[3] ?? '').trim()
      const article = /^(a|an|the|me|my|someone|anyone|particular)$/i.test(name.split(/\s+/)[0] ?? '')
      if (name && !article) {
        filters.author = name
        text = text.replace(m[0], ' ')
      }
    }
  }

  // ── 5. path phrases ───────────────────────────────────────────────────────
  if (!filters.path) {
    const pathRe = /\b(?:in|under|inside|touching|touched|modifying|modified|modify|changing|affecting|affected|editing|edited)\s+("([^"]+)"|(\S+))/i
    const m = pathRe.exec(text)
    if (m) {
      const raw = (m[2] ?? m[3] ?? '').replace(/[.,;!?]+$/, '')
      const looksLikePath = /[/\\*]|\.\w{1,6}$/.test(raw)
      if (raw && looksLikePath) {
        filters.path = raw.includes('*') ? `:(glob)${raw}` : raw
        text = text.replace(m[0], ' ')
      } else if (raw && raw.length >= 3 && !STOPWORDS.has(raw.toLowerCase())) {
        const word = raw.toLowerCase().replace(/[^a-z0-9_-]/g, '')
        const stem = PATH_STEMS[word] ?? word.replace(/(ations?|ing|ers?|s)$/, '')
        const usable = stem.length >= 3 ? stem : word
        if (usable) {
          filters.path = `:(glob,icase)**/*${usable}*`
          text = text.replace(m[0], ' ')
        }
      }
    }
  }

  // ── 6. bug-fix wording ────────────────────────────────────────────────────
  if (/\b(bug ?fix(es)?|bugs?|fix(es|ed|ing)?|hotfix(es)?)\b/i.test(text)) {
    filters.messageRegex = 'fix|bug|hotfix'
    text = text.replace(/\b(bug ?fix(es)?|bugs?|fix(es|ed|ing)?|hotfix(es)?)\b/gi, ' ')
  }

  // ── 7. what is left is the message ───────────────────────────────────────
  const terms = text
    .replace(/[“”"'`.,;:!?()[\]{}]+/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w.toLowerCase()))
  if (terms.length > 0) filters.messageTerms = [...(filters.messageTerms ?? []), ...terms.map((t) => t.toLowerCase())]

  if (filters.author) chips.push({ label: 'author', value: filters.author })
  if (filters.since) chips.push({ label: 'since', value: filters.since })
  if (filters.until) chips.push({ label: 'until', value: filters.until })
  if (filters.path) chips.push({ label: 'path', value: filters.path })
  if (filters.messageRegex) chips.push({ label: 'message ~', value: filters.messageRegex })
  if (filters.messageTerms?.length) chips.push({ label: 'message has', value: filters.messageTerms.join(' + ') })
  if (filters.ref) chips.push({ label: 'from ref', value: filters.ref })
  if (sha) chips.push({ label: 'commit', value: sha.slice(0, 12) })

  const empty = chips.length === 0
  return { filters, ...(sha ? { sha } : {}), chips, empty }
}

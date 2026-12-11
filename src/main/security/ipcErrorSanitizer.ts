/**
 * IPC boundary sanitizers and safe search compilers.
 *
 * Kept free of runtime `electron` imports so every rule is pure and directly
 * unit-testable outside an Electron main process.
 */
import { createLogger } from '@shared/logger'
import { redactSecretsInText } from './EnvScrubber'

const log = createLogger('security:ipc')

const MAX_IPC_ERROR_LENGTH = 400
const MAX_SEARCH_REGEX_LENGTH = 256
const MAX_GLOB_LENGTH = 256
const MAX_GLOB_DOUBLE_STARS = 4

/**
 * Raw SQLite / native DB error prefixes that expose internal table/schema
 * details and should never be forwarded verbatim to the renderer.
 */
const SQLITE_ERROR_RE = /\b(?:SQLITE_[A-Z_]+|SqliteError)\b[^\n]*/gi

/**
 * Absolute OS filesystem paths (POSIX common roots + Windows drive paths + UNC
 * shares) scrubbed before an error message crosses the IPC boundary.
 */
const UNIX_ABS_PATH_RE =
  /(?:^|(?<=[\s'"`(:=,]))\/(?:Users|home|root|var|tmp|private|opt|etc|proc|sys|mnt|media|srv|usr|Library|Applications|Volumes)\/[^\s'"`),;:]+/g
const WINDOWS_ABS_PATH_RE = /(?:^|(?<=[\s'"`(:=,]))[A-Za-z]:\\[^\s'"`),;:]+/g
const UNC_PATH_RE = /(?:^|(?<=[\s'"`(:=,]))\\\\[^\s'"`),;:]+/g

/**
 * Scrub an error thrown by an IPC handler before re-throwing across the
 * contextBridge boundary:
 *   1. Strips stack trace frames if embedded in the message.
 *   2. Redacts secrets/tokens via {@link redactSecretsInText}.
 *   3. Replaces raw SQLite internals with a generic storage message.
 *   4. Masks absolute OS filesystem paths with `<path>`.
 *   5. Clamps length so huge diagnostic blobs never cross IPC.
 */
export function sanitizeIpcErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  // Keep only the message portion before any appended stack lines.
  const firstBlock = raw.split(/\r?\n\s+at\s+/)[0] ?? raw
  let clean = redactSecretsInText(firstBlock)
  if (SQLITE_ERROR_RE.test(clean)) {
    clean = clean.replace(SQLITE_ERROR_RE, 'a local storage error occurred')
  }
  clean = clean
    .replace(UNIX_ABS_PATH_RE, '<path>')
    .replace(WINDOWS_ABS_PATH_RE, '<path>')
    .replace(UNC_PATH_RE, '<path>')
    .trim()

  if (!clean) return 'Operation failed'
  if (clean.length > MAX_IPC_ERROR_LENGTH) {
    return `${clean.slice(0, MAX_IPC_ERROR_LENGTH - 3)}...`
  }
  return clean
}

/**
 * Heuristic check for catastrophic-backtracking (ReDoS) regex structures before
 * compiling a user-supplied workspace search pattern on the main thread.
 *
 * Rejects:
 *   - patterns exceeding {@link MAX_SEARCH_REGEX_LENGTH}
 *   - backreferences (`\1`–`\9`, `\k<name>`)
 *   - excessive bounded repetition (`{N}` / `{N,M}` where any bound > 100)
 *   - nested quantifiers such as `(a+)+`, `(a*)*`, `(a+)*`, `(a{1,5})+`, `([a-z]+)+`
 *   - quantified groups containing alternation (`(a|aa)+`) or unbounded wildcards (`(.*a)+`)
 */
export function validateSafeSearchRegex(pattern: string): { ok: true } | { ok: false; reason: string } {
  if (pattern.length > MAX_SEARCH_REGEX_LENGTH) {
    return { ok: false, reason: `pattern exceeds maximum length of ${MAX_SEARCH_REGEX_LENGTH} characters` }
  }
  // Backreferences make JS RegExp matching NP-complete.
  if (/(^|[^\\])(?:\\\\)*\\(?:[1-9]|k<[^>]+>)/.test(pattern)) {
    return { ok: false, reason: 'backreferences are not allowed in workspace search regexes' }
  }
  // Excessive bounded quantifiers like `a{1,10000}`.
  const repMatches = pattern.matchAll(/\{(\d+)(?:,(\d*))?\}/g)
  for (const m of repMatches) {
    const low = Number(m[1])
    const high = m[2] ? Number(m[2]) : low
    if (low > 100 || high > 100) {
      return { ok: false, reason: 'repetition count exceeds maximum bound (100)' }
    }
  }

  // Single-pass group stack analysis to detect nested quantifiers or
  // alternation inside a quantified group without relying on regex-on-regex.
  interface GroupFrame {
    hasQuantifier: boolean
    hasAlternation: boolean
  }
  const stack: GroupFrame[] = []
  let inCharClass = false
  let escaped = false

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === undefined) continue
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false
      continue
    }
    if (ch === '[') {
      inCharClass = true
      continue
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false })
      continue
    }
    if (ch === '|') {
      const top = stack[stack.length - 1]
      if (top) top.hasAlternation = true
      continue
    }
    if (ch === ')') {
      const frame = stack.pop()
      if (!frame) continue
      const next = pattern[i + 1]
      const isQuantified = next === '+' || next === '*' || next === '{'
      if (isQuantified && (frame.hasQuantifier || frame.hasAlternation)) {
        return { ok: false, reason: 'nested quantifiers or quantified alternations can cause catastrophic backtracking' }
      }
      const parent = stack[stack.length - 1]
      if (parent && (isQuantified || frame.hasQuantifier)) {
        parent.hasQuantifier = true
      }
      continue
    }
    if (ch === '+' || ch === '*' || ch === '{') {
      const top = stack[stack.length - 1]
      if (top) top.hasQuantifier = true
    }
  }

  return { ok: true }
}

/**
 * Compile a user-supplied workspace search regex after verifying length and
 * backtracking safety. Throws a clear Error on unsafe or syntactically invalid
 * patterns.
 */
export function compileSafeSearchRegex(pattern: string, caseSensitive: boolean): RegExp {
  const check = validateSafeSearchRegex(pattern)
  if (!check.ok) {
    throw new Error(`Unsafe regular expression: ${check.reason}`)
  }
  try {
    return new RegExp(pattern, caseSensitive ? 'g' : 'gi')
  } catch (err) {
    throw new Error(`Invalid regular expression: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export interface CompiledGlob {
  re: RegExp
  hasSlash: boolean
  pattern: string
}

/**
 * Compile comma/newline-separated glob patterns for workspace file search,
 * capping pattern length / recursive wildcards and logging malformed entries
 * instead of silently dropping them.
 */
export function compileSearchGlobs(
  raw: string,
  onInvalidPattern?: (pattern: string, reason: string) => void
): CompiledGlob[] {
  const out: CompiledGlob[] = []
  const reportInvalid = (pattern: string, reason: string): void => {
    log.warn('ignoring malformed search glob pattern', { pattern: pattern.slice(0, 80), reason })
    onInvalidPattern?.(pattern, reason)
  }

  for (const part of raw.split(/[\n,;]+/)) {
    const trimmed = part.trim()
    if (!trimmed) continue
    if (trimmed.length > MAX_GLOB_LENGTH) {
      reportInvalid(trimmed, `exceeds maximum glob length (${MAX_GLOB_LENGTH})`)
      continue
    }
    if (trimmed.includes('\0')) {
      reportInvalid(trimmed, 'contains null byte')
      continue
    }
    const norm = trimmed.replace(/\\/g, '/').replace(/^\.\//, '')
    const doubleStarCount = (norm.match(/\*\*/g) ?? []).length
    if (doubleStarCount > MAX_GLOB_DOUBLE_STARS) {
      reportInvalid(trimmed, `contains too many recursive wildcards (max ${MAX_GLOB_DOUBLE_STARS})`)
      continue
    }
    const hasSlash = norm.includes('/')
    let rx = '^'
    for (let i = 0; i < norm.length; i++) {
      const ch = norm[i]
      if (ch === undefined) continue
      if (ch === '*') {
        if (norm[i + 1] === '*') {
          if (norm[i + 2] === '/') {
            rx += '(?:.*/)?'
            i += 2
          } else {
            rx += '.*'
            i += 1
          }
        } else {
          rx += '[^/]*'
        }
      } else if (ch === '?') {
        rx += '[^/]'
      } else if (/[.+^${}()|[\]\\]/.test(ch)) {
        rx += '\\' + ch
      } else {
        rx += ch
      }
    }
    rx += '$'
    try {
      out.push({ re: new RegExp(rx, 'i'), hasSlash, pattern: trimmed })
    } catch (err) {
      reportInvalid(trimmed, err instanceof Error ? err.message : String(err))
    }
  }
  return out
}

/**
 * Filesystem path firewall for the main process.
 *
 * Every path that crosses into a filesystem operation is funnelled through
 * `validate()`. The validator resolves the path (following symlinks when the
 * target exists), then enforces multiple rules:
 *   1. The resolved path must live under a granted project root.
 *   2. The resolved path must NOT live under a protected system location.
 *   3. Path length must not exceed OS limits (DoS prevention).
 *   4. No device files, FIFOs, or kernel interfaces.
 *   5. No double-encoding tricks or null bytes.
 *
 * Granted roots are themselves realpath-resolved so symlink games can't smuggle
 * a path "inside" a root that actually points elsewhere.
 */
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, resolve, sep, normalize } from 'node:path'
import { homedir } from 'node:os'
import { createLogger } from '@shared/logger'

const log = createLogger('security:path')

/** Maximum path length (Linux PATH_MAX is 4096). */
const MAX_PATH_LENGTH = 4096

/** Maximum number of granted roots to prevent resource exhaustion. */
const MAX_ROOTS = 32

/** Absolute system locations no operation may ever touch. */
const PROTECTED_ABSOLUTE: readonly string[] = [
  '/etc',
  '/sys',
  '/proc',
  '/boot',
  '/dev',
  '/var/run',
  '/run',
  '/usr/sbin',
  '/sbin'
]

/**
 * Protected locations relative to the user's home directory. These are
 * credential / key / secret stores that an AI file tool has no legitimate
 * reason to read or write — blocking them prevents secret exfiltration and
 * persistence even though the home directory is a granted root for normal work.
 */
const PROTECTED_HOME_RELATIVE: readonly string[] = [
  '.ssh',
  '.gnupg',
  '.gpg',
  '.aws',
  '.config/codexa',
  '.config/gcloud',
  '.config/gh',
  '.config/op',          // 1Password CLI
  '.docker',
  '.kube',
  '.mozilla',
  '.chrome',
  '.local/share/keyrings',
  '.local/share/kwalletd',
  '.netrc',
  '.git-credentials',
  '.npmrc',
  '.pypirc',
  '.bash_history',
  '.zsh_history',
  '.node_repl_history',
  '.python_history',
  '.psql_history',
  '.mysql_history',
  '.lesshst',
  '.viminfo',
  '.password-store',
  '.vault-token',
  '.terraform.d',
  '.config/helm',
  '.config/doctl'
]

/**
 * Filename patterns that are sensitive regardless of location (matched against
 * the final path component). These prevent the agent from reading secrets that
 * happen to live inside a granted project root.
 */
const SENSITIVE_FILENAME_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/i,            // .env, .env.local, .env.production
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /^.*\.pem$/i,
  /^.*\.key$/i,
  /^.*\.p12$/i,
  /^.*\.pfx$/i,
  /^.*\.jks$/i,
  /^master\.key$/i,
  /^credentials\.json$/i,
  /^service[_-]?account.*\.json$/i
]

/** On case-insensitive filesystems (macOS default, Windows) `~/.SSH/id_rsa`
 *  resolves to the same file as `~/.ssh/id_rsa`, so case-sensitive protected-
 *  path comparisons can be bypassed. Compare case-insensitively there. */
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32'
function fold(s: string): string {
  return CASE_INSENSITIVE_FS ? s.toLowerCase() : s
}

export class PathValidator {
  private readonly roots = new Set<string>()
  private readonly protectedPaths: readonly string[]
  private sensitiveFilenameChecks = true

  constructor() {
    const home = homedir()
    this.protectedPaths = [
      ...PROTECTED_ABSOLUTE,
      ...PROTECTED_HOME_RELATIVE.map((rel) => resolve(home, rel))
    ]
  }

  /** Record an allowed project root (resolved to its realpath). */
  grantRoot(absPath: string): void {
    if (absPath.includes('\0')) {
      throw new Error('PathValidator: root contains null byte')
    }
    if (!isAbsolute(absPath)) {
      throw new Error(`PathValidator: root must be absolute: ${absPath}`)
    }
    if (absPath.length > MAX_PATH_LENGTH) {
      throw new Error('PathValidator: root path exceeds maximum length')
    }
    if (this.roots.size >= MAX_ROOTS) {
      throw new Error(`PathValidator: maximum number of granted roots (${MAX_ROOTS}) reached`)
    }
    const real = this.toRealPath(resolve(absPath))
    this.roots.add(real)
    log.info('granted root', real)
  }

  /**
   * Optionally disable sensitive filename checks for testing or trusted contexts.
   * Should remain enabled in production.
   */
  setSensitiveFilenameChecks(enabled: boolean): void {
    this.sensitiveFilenameChecks = enabled
  }

  /**
   * Resolve `p`, follow symlinks when the target exists, and verify the result
   * is inside a granted root and outside every protected path. Returns the safe
   * resolved path or throws.
   */
  validate(p: string): string {
    // --- Pre-resolution checks ---
    if (p.includes('\0')) {
      this.deny(p, 'null byte in path')
    }
    if (p.length > MAX_PATH_LENGTH) {
      this.deny(p, `path exceeds maximum length (${MAX_PATH_LENGTH} chars)`)
    }

    // Detect percent-encoding traversal tricks, but only the sequences that are
    // actually dangerous if some downstream layer decodes them: encoded null
    // (%00), encoded path separators (%2f "/", %5c "\"), and encoded ".."
    // (%2e%2e, or an encoded dot adjacent to a literal dot). A LONE encoded dot
    // (%2e → ".") is harmless and no longer rejected, so ordinary filenames that
    // happen to contain "%2e" aren't false-flagged.
    if (/%00|%2f|%5c|%2e%2e|%2e\.|\.%2e/i.test(p)) {
      this.deny(p, 'percent-encoded path traversal detected')
    }

    // Normalize to collapse redundant separators and resolve . / ..
    const normalized = normalize(p)
    const resolved = this.toRealPath(resolve(normalized))

    // --- Post-resolution checks ---
    if (this.isProtected(resolved)) {
      this.deny(resolved, 'path is under a protected system location')
    }

    if (!this.isWithinRoot(resolved)) {
      this.deny(resolved, 'path is outside every granted root')
    }

    // Block device files and special filesystem entries.
    if (this.isDeviceOrSpecial(resolved)) {
      this.deny(resolved, 'device files and special filesystem entries are blocked')
    }

    // Sensitive filename check (secrets that may live inside project roots).
    if (this.sensitiveFilenameChecks && this.isSensitiveFilename(resolved)) {
      this.deny(resolved, 'file matches a sensitive credential pattern')
    }

    return resolved
  }

  /**
   * Validate a path for read-only access with relaxed filename sensitivity.
   * Used for file listing/tree operations where seeing names is acceptable
   * but content access would still be blocked.
   */
  validateForListing(p: string): string {
    const prev = this.sensitiveFilenameChecks
    this.sensitiveFilenameChecks = false
    try {
      return this.validate(p)
    } finally {
      this.sensitiveFilenameChecks = prev
    }
  }

  /**
   * realpathSync when the target exists; otherwise resolve the deepest existing
   * ancestor and re-attach the non-existent tail. This lets us validate paths
   * for files that are about to be created while still defeating symlinks.
   */
  private toRealPath(absPath: string): string {
    try {
      return realpathSync(absPath)
    } catch {
      const parts = absPath.split(sep)
      // Walk up until we find an existing ancestor we can realpath.
      for (let i = parts.length - 1; i > 0; i--) {
        const ancestor = parts.slice(0, i).join(sep) || sep
        try {
          const realAncestor = realpathSync(ancestor)
          const tail = parts.slice(i)
          return tail.length > 0 ? resolve(realAncestor, ...tail) : realAncestor
        } catch {
          // keep walking up
        }
      }
      return absPath
    }
  }

  private isWithinRoot(resolved: string): boolean {
    const r = fold(resolved)
    for (const root of this.roots) {
      const b = fold(root)
      if (r === b || r.startsWith(b + sep)) {
        return true
      }
    }
    return false
  }

  private isProtected(resolved: string): boolean {
    const r = fold(resolved)
    return this.protectedPaths.some((base) => {
      const b = fold(base)
      return r === b || r.startsWith(b + sep)
    })
  }

  /**
   * Detect device files and special filesystem entries. These should never be
   * read/written by the agent regardless of whether they're under a granted root.
   */
  private isDeviceOrSpecial(resolved: string): boolean {
    try {
      const stat = statSync(resolved)
      // Block: character devices, block devices, FIFOs (named pipes), sockets
      if (stat.isCharacterDevice() || stat.isBlockDevice() || stat.isFIFO() || stat.isSocket()) {
        return true
      }
    } catch {
      // File doesn't exist yet (being created) — that's fine, it's not a device.
    }
    return false
  }

  /** Check if the final filename component matches known credential patterns. */
  private isSensitiveFilename(resolved: string): boolean {
    const parts = resolved.split(sep)
    const filename = parts[parts.length - 1]
    if (!filename) return false
    return SENSITIVE_FILENAME_PATTERNS.some((re) => re.test(filename))
  }

  private deny(p: string, reason: string): never {
    log.warn('denied', reason, p)
    throw new Error(`PathValidator: ${reason}: ${p}`)
  }
}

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
import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, resolve, sep, normalize } from 'node:path'
import { homedir } from 'node:os'
import { createLogger } from '@shared/logger'
import { dataDir } from '../core/paths'

const log = createLogger('security:path')

/** Maximum path length (Linux PATH_MAX is 4096). */
const MAX_PATH_LENGTH = 4096

/** Maximum number of granted roots to prevent resource exhaustion. */
const MAX_ROOTS = 32

/** Symlink hops followed while resolving a not-yet-existing path (mirrors the
 *  kernel's MAXSYMLINKS of 40) before the path is refused as a loop. */
const MAX_SYMLINK_HOPS = 40

/** Absolute POSIX system locations no operation may ever touch. */
const PROTECTED_ABSOLUTE_POSIX: readonly string[] = [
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
 * Absolute system locations no operation may ever touch, resolved for the
 * current platform. On Windows these are the OS + program-install roots (from
 * the standard environment variables, with hardcoded fallbacks); on posix, the
 * fixed list above. A resolved path on one platform never matches the other's
 * roots (a Windows `C:\…` path never starts with `/etc`), so this fork is about
 * correctness on Windows, not just noise reduction.
 */
function protectedAbsolute(): string[] {
  if (process.platform !== 'win32') return [...PROTECTED_ABSOLUTE_POSIX]
  const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files'
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  const programData = process.env.ProgramData || 'C:\\ProgramData'
  return [sysRoot, programFiles, programFilesX86, programData]
}

/**
 * Protected locations relative to the user's home directory. These are
 * credential / key / secret stores that an AI file tool has no legitimate
 * reason to read or write — blocking them prevents secret exfiltration and
 * persistence even though the home directory is a granted root for normal work.
 *
 * NOTE: the app's OWN data directory is intentionally NOT listed here — it is a
 * different absolute path per platform (`~/.config/codexa` vs `%APPDATA%\Codexa`)
 * and is added in the constructor via its RESOLVED location {@link dataDir}.
 */
const PROTECTED_HOME_RELATIVE: readonly string[] = [
  '.ssh',
  '.gnupg',
  '.gpg',
  '.aws',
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

/**
 * Both spellings of a protected location: the lexical path AND its realpath.
 *
 * `validate()` compares REALPATH-resolved candidates, so a lexical-only list is
 * bypassed wherever a protected location is itself reached through a symlink —
 * `/etc` → `/private/etc` on macOS, `/home` → `/var/home` on Fedora Atomic, a
 * symlinked `~/.ssh`. The lexical form is kept too, so nothing that matched
 * before stops matching.
 */
function withRealpath(paths: readonly string[]): string[] {
  const out = new Set<string>()
  for (const p of paths) {
    out.add(p)
    try {
      out.add(realpathSync(p))
    } catch (err) {
      // Missing (or unreadable) protected locations keep their lexical form only.
      log.debug('realpath skipped for protected path', p, err)
    }
  }
  return [...out]
}

export class PathValidator {
  private readonly roots = new Set<string>()
  private readonly protectedPaths: readonly string[]
  private sensitiveFilenameChecks = true

  constructor() {
    const home = homedir()
    this.protectedPaths = withRealpath([
      ...protectedAbsolute(),
      // The app's OWN data dir is a credential store (settings.json holds
      // provider.apiKey / telegram.botToken; it also contains whatsapp-auth and
      // identity/memories). It resolves to ~/.config/codexa on posix and
      // %APPDATA%\Codexa on Windows — block its RESOLVED location, never a
      // hardcoded posix path.
      dataDir(),
      ...PROTECTED_HOME_RELATIVE.map((rel) => resolve(home, rel))
    ])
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
    const real = this.toRealPath(resolve(absPath))
    if (this.roots.has(real)) {
      return
    }
    if (this.roots.size >= MAX_ROOTS) {
      throw new Error(`PathValidator: maximum number of granted roots (${MAX_ROOTS}) reached`)
    }
    this.roots.add(real)
    log.info('granted root', real)
  }

  /** Revoke a previously granted root (safe to call even if the path no longer exists). */
  revokeRoot(root: string): void {
    if (!root || root.includes('\0') || !isAbsolute(root)) return
    const resolved = resolve(root)
    let removed = this.roots.delete(resolved)
    try {
      const real = this.toRealPath(resolved)
      if (this.roots.delete(real)) removed = true
    } catch (err) {
      // Directory may already be gone or unresolvable; lexical removal above still applies.
      log.debug('realpath skipped during revokeRoot', resolved, err)
    }
    if (removed) {
      log.info('revoked root', resolved)
    }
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
   *
   * A DANGLING symlink in the tail is followed, not re-attached verbatim:
   * `realpathSync` fails with ENOENT for `root/link` when `link` points at a
   * file that does not exist yet (`~/.ssh/authorized_keys`, `/etc/cron.d/x`),
   * and a write to `root/link` would then CREATE that target through the link.
   * Treating the link name as an ordinary not-yet-existing file is exactly the
   * symlink game this resolver exists to defeat.
   */
  private toRealPath(absPath: string, hops = 0): string {
    try {
      return realpathSync(absPath)
    } catch (err) {
      // Only "this path does not exist (yet)" may fall through to the ancestor
      // walk. Anything else — EACCES on a parent, ELOOP from a symlink cycle,
      // EIO — means we could NOT determine what the path really points at, so
      // continuing would re-attach the unresolved tail to a higher ancestor and
      // skip symlink resolution of the very component that failed.
      //
      // For `validate()` this is defence in depth: `isDeviceOrSpecial` re-stats
      // the result and already fails closed on a non-ENOENT errno, so such a path
      // was rejected — but for the wrong stated reason, and only because a LATER
      // check happened to re-encounter the same error. Resolving "unknown" into a
      // concrete-looking path and relying on a downstream check to notice is the
      // fragile part.
      //
      // For `grantRoot()` it was a genuine fail-open with no backstop: an
      // unresolvable root was stored UNRESOLVED, so every later containment check
      // compared against a path whose real target was never established —
      // precisely what this module's docstring promises it does not do ("granted
      // roots are realpath-resolved so symlink games can't smuggle a path inside
      // a root that actually points elsewhere").
      assertResolvable(absPath, err)

      log.debug(`realpath failed for ${absPath}; walking up to the nearest existing ancestor:`, err)
      const parts = absPath.split(sep)
      // Walk up until we find an existing ancestor we can realpath.
      for (let i = parts.length - 1; i > 0; i--) {
        // `parts[0]` is '' on posix (→ '/') and the drive ('C:') on Windows; a bare
        // drive letter means "the CURRENT directory on that drive", so the root
        // ancestor is always rebuilt with its separator.
        const ancestor = i === 1 ? `${parts[0] ?? ''}${sep}` : parts.slice(0, i).join(sep)
        let realAncestor: string
        try {
          realAncestor = realpathSync(ancestor)
        } catch (ancestorErr) {
          // A non-existent ancestor is expected — keep walking up. But the same
          // fail-open rule applies: an ancestor we cannot resolve for any OTHER
          // reason must stop the walk, not be stepped over.
          assertResolvable(ancestor, ancestorErr)
          continue
        }
        const tail = parts.slice(i)
        if (tail.length === 0) return realAncestor
        // The first tail component is the one realpath could not resolve. If it
        // exists as a symlink it is DANGLING: follow it to wherever it points and
        // resolve that instead, so the protected/root checks judge the real target.
        const first = resolve(realAncestor, tail[0] ?? '')
        let isLink = false
        try {
          isLink = lstatSync(first).isSymbolicLink()
        } catch (lstatErr) {
          assertResolvable(first, lstatErr)
        }
        if (isLink) {
          if (hops >= MAX_SYMLINK_HOPS) this.deny(absPath, 'too many levels of symbolic links')
          let target: string
          try {
            target = readlinkSync(first)
          } catch (linkErr) {
            assertResolvable(first, linkErr)
            this.deny(absPath, 'symbolic link could not be read')
          }
          const followed = resolve(dirname(first), target)
          return this.toRealPath(resolve(followed, ...tail.slice(1)), hops + 1)
        }
        return resolve(realAncestor, ...tail)
      }
      // Unreachable in practice ('/' always resolves). Reaching it would mean we
      // resolved nothing at all, so refuse rather than hand back an unresolved
      // path for the root/protected checks to reason about.
      this.deny(absPath, 'path could not be resolved to a real location')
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
    } catch (err) {
      // ENOENT is the legitimate case: the file doesn't exist yet (it's being
      // created), so it cannot be a device. EVERY OTHER errno — EACCES on the
      // parent, ELOOP from a symlink cycle, EIO — meant we could not determine
      // what this path IS, and returning `false` here made an UNDETERMINABLE
      // path indistinguishable from a proven-safe one: a security check that
      // FAILED OPEN. Treat "unknown" as unsafe instead.
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT') {
        log.warn(`could not determine the file type of ${resolved} (${code ?? 'unknown'}) — treating it as unsafe`)
        return true
      }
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

/**
 * Errnos that mean "this path does not exist as given" — the legitimate case for
 * a file about to be created:
 *   • ENOENT  — a component is missing.
 *   • ENOTDIR — a prefix component exists but is not a directory.
 *
 * Every other errno means the resolution FAILED rather than came back empty, so
 * the path's real target is unknown and it must not be treated as resolvable.
 */
const NONEXISTENT_ERRNOS: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR'])

/** Rethrow unless `err` merely means the path does not exist yet. */
function assertResolvable(p: string, err: unknown): void {
  const code = (err as NodeJS.ErrnoException)?.code
  if (code !== undefined && NONEXISTENT_ERRNOS.has(code)) return
  log.warn(`denied: could not resolve ${p} (${code ?? 'unknown error'}) — treating it as unsafe`)
  throw new Error(`PathValidator: path could not be resolved (${code ?? 'unknown error'}): ${p}`)
}

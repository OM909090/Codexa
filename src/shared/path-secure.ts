/**
 * Server-only filesystem security helpers. Imports `node:path` + `node:fs`, so
 * this module MUST NOT be imported from the renderer (Vite can't bundle node
 * builtins for the browser — use `path-utils.ts` for renderer-safe helpers).
 *
 * Used by: ShellTools (safeCwd), FileTools (safePath), FileService (safePath),
 * registerHandlers (safeCwd), SettingsStore/MCPRegistry/SkillStore
 * (safeWriteFileSync). The security allowlists (PROTECTED_PATHS,
 * isUnderProtectedPath, tokenizeSafeCommand) live in path-utils.ts and are
 * re-imported here.
 */
import { resolve, isAbsolute, basename, dirname } from 'node:path'
import { realpathSync, writeFileSync, renameSync, mkdirSync, chmodSync, existsSync, unlinkSync } from 'node:fs'
import { isUnderProtectedPath, isUnderSensitiveDir } from './path-utils'

/** Resolve a path string to an absolute form (no symlink expansion). */
export function resolveAbs(base: string, p: string): string {
  const abs = isAbsolute(p) ? p : resolve(base, p)
  return resolve(abs)
}

/** Realpath of a path; null if it doesn't exist. */
export function safeReal(p: string): string | null {
  try { return realpathSync(p) } catch { return null }
}

/**
 * Canonicalize `p` as far as the filesystem currently exists. This catches
 * symlink escapes even for new files under an existing symlinked parent.
 */
function realpathWithMissingTail(p: string): string {
  let current = resolve(p)
  const tail: string[] = []
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) return resolve(p)
    tail.unshift(basename(current))
    current = parent
  }
  const realBase = realpathSync(current)
  return resolve(realBase, ...tail)
}

/** True iff `child` is `parent` or lives under it. */
export function isInside(parent: string, child: string): boolean {
  const p = resolve(parent)
  const c = resolve(child)
  return p === c || c.startsWith(p + '/')
}

// Interpreters that must not be executed with a target under /tmp. An agent
// staging a script in /tmp then executing it is an arbitrary-code-execution
// vector even though run_command itself uses argv-form (no shell).
const TMP_INTERPRETERS = new Set([
  'bash', 'sh', 'zsh', 'dash', 'ksh', 'csh', 'fish',
  'python', 'python2', 'python3', 'perl', 'ruby', 'node', 'nodejs',
  'php', 'lua', 'tcl', 'awk', 'sed',
  'bash.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe',
])

/**
 * True iff `bin` is an interpreter that must not execute a user-supplied
 * target (e.g., a script staged in /tmp).
 */
export function isTmpInterpreter(bin: string): boolean {
  const base = basename(bin)
  return TMP_INTERPRETERS.has(base)
}

/**
 * Validate a working directory for shell tools and the terminal.
 * Returns the resolved path on success, or null on rejection.
 *
 * Absolute paths outside projectRoot are rejected (no silent fallback to
 * projectRoot). /tmp is rejected too — agents can only operate inside the
 * project trust boundary.
 */
export function safeCwd(projectRoot: string, requested?: string): string | null {
  if (!requested || requested === '.' || requested === '') return projectRoot || '/'
  const base = projectRoot || '/'
  const candidate = resolveAbs(base, requested)
  if (!isAbsolute(candidate)) return null
  const realBase = realpathWithMissingTail(base)
  const realCandidate = realpathWithMissingTail(candidate)
  if (isUnderSensitiveDir(candidate) || isUnderSensitiveDir(realCandidate)) return null
  if (isInside(realBase, realCandidate)) return realCandidate
  // V12: reject paths outside projectRoot. Previously this either allowed /tmp
  // blanket (arbitrary-exec hazard) or silently redirected to projectRoot
  // (security control bypassed via silent mis-direction).
  if (isUnderProtectedPath(candidate)) return null
  if (isUnderSensitiveDir(candidate)) return null
  return null
}

/**
 * Validate a target file path. Returns the canonical absolute path on success,
 * null on rejection. Paths under a protected dir are allowed only when they
 * also live under one of `grantedRoots` (e.g. from `openProject`) or under
 * `projectRoot` itself.
 */
export function safePath(
  projectRoot: string,
  requested: string,
  grantedRoots: Iterable<string> = []
): string | null {
  if (!requested) return null
  const resolved = resolveAbs(projectRoot, requested)
  if (!isAbsolute(resolved)) return null
  const realProjectRoot = realpathWithMissingTail(projectRoot)
  const realResolved = realpathWithMissingTail(resolved)
  if (isUnderSensitiveDir(resolved) || isUnderSensitiveDir(realResolved)) return null

  if (isInside(realProjectRoot, realResolved)) return realResolved

  for (const root of grantedRoots) {
    const realRoot = realpathWithMissingTail(root)
    if (isInside(realRoot, realResolved)) {
      return realResolved
    }
  }

  // V12: reject paths outside projectRoot + grantedRoots. The previous blanket
  // /tmp allow was an arbitrary-code-execution hazard (agent could stage
  // scripts in /tmp and execute them via run_command).
  if (isUnderProtectedPath(resolved)) return null
  return null
}

/**
 * Atomic write: write to "<path>.tmp", then rename to "<path>".
 * The rename is atomic on POSIX (same filesystem) so a crash mid-write leaves
 * the previous file intact. After a successful rename, chmod 0600 so secrets
 * in `settings.json` aren't world-readable (H-11). Used by SettingsStore and
 * MCPRegistry (M-19). Throws on error — caller decides what to do.
 */
export function safeWriteFileSync(filePath: string, contents: string, mode = 0o600): void {
  const dir = resolve(filePath, '..')
  if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmp, contents, 'utf-8')
  try {
    renameSync(tmp, filePath)
  } catch (err) {
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw err
  }
  try { chmodSync(filePath, mode) } catch { /* ignore — Windows / non-POSIX */ }
}

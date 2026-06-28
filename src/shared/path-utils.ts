/**
 * Pure-JS path + string helpers. Deliberately has NO `node:fs` / `node:path`
 * imports so this module is safe to bundle for the renderer (Vite externalizes
 * node builtins for the browser — importing them here breaks `npm run build`).
 *
 * Server-only security helpers that need node (safeCwd, safePath,
 * safeWriteFileSync, resolveAbs, safeReal, isInside) live in `path-secure.ts`.
 */

export function basename(path: string): string {
  return path.split('/').pop() ?? path
}

export function extname(path: string): string {
  const base = basename(path)
  const idx = base.lastIndexOf('.')
  return idx >= 0 ? base.slice(idx) : ''
}

export function dirname(path: string): string {
  return path.split('/').slice(0, -1).join('/') || '/'
}

export function relative(root: string, path: string): string {
  if (path.startsWith(root)) return path.slice(root.length + 1)
  return path
}

/**
 * Filesystem paths the agent must NEVER touch, even via the project allowlist.
 * Anything that would compromise the OS, expose credentials, or break the
 * user's other apps. Pure constant — shared with the server-only path-secure.ts.
 */
export const PROTECTED_PATHS: ReadonlySet<string> = new Set([
  '/', '/boot', '/dev', '/etc', '/home', '/lib', '/lib64',
  '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var', '/bin',
  '/tmp', '/opt', '/snap'
])

/** True iff `resolved` is a protected root or lives under one. Pure string ops. */
export function isUnderProtectedPath(resolved: string): boolean {
  for (const root of PROTECTED_PATHS) {
    if (resolved === root) return true
    if (resolved.startsWith(root + '/')) return true
  }
  return false
}

/** Sensitive dotfile directories the agent must never touch. */
const SENSITIVE_DIRS = ['.ssh', '.gnupg', '.aws', '.config', '.env']

export function isUnderSensitiveDir(resolved: string): boolean {
  const basename = resolved.split('/').pop() ?? ''
  if (SENSITIVE_DIRS.some(d => basename === d)) return true
  return SENSITIVE_DIRS.some(d => resolved.includes('/' + d + '/'))
}

/**
 * Conservative command tokenizer: extracts a flat argv (no shell) and rejects
 * any input that uses shell metacharacters beyond simple whitespace. Pure
 * regex — no node deps. Used by ShellTools (C-2).
 *
 * Accepted operators: && || ; | > < ` $ ( ) and { }. We refuse all of them.
 * The output is just whitespace-split tokens with quoted strings preserved.
 *
 * Returns null if the input contains anything that would require a shell.
 */
export function tokenizeSafeCommand(input: string): string[] | null {
  if (typeof input !== 'string') return null
  // Reject any shell metacharacter outright. The agent can call run_command
  // multiple times for pipelines.
  if (/[\\`$(){}|;&<>!*?\n\r]/.test(input)) return null
  const out: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(input)) !== null) {
    out.push(m[1] ?? m[2] ?? m[3] ?? '')
  }
  // V6: Reject tokens containing non-ASCII characters (Unicode homoglyphs)
  if (!out.every(t => /^[\x20-\x7e]+$/.test(t))) return null
  return out.length > 0 ? out : null
}

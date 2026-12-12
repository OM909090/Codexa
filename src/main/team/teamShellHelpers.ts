/**
 * Pure team utility functions and sandboxed shell/git execution helpers
 * extracted from TeamService (BUG-213).
 */
import { execFile } from 'node:child_process'
import { renameSync, writeFileSync } from 'node:fs'
import { access, mkdir, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { normalizeOwnershipPath } from '@shared/fileOwnership'
import { swallow } from '@shared/swallow'
import { buildSandboxedCommand } from '../security/commandSandbox'
import { scrubSecretEnv } from '../security/EnvScrubber'

export function slug(raw: string, max = 32): string {
  return (
    (raw ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, max)
      .replace(/-+$/g, '') || 'agent'
  )
}

/** Normalize an ownership pattern; null when it escapes the root. */
export function cleanPattern(raw: string): string | null {
  const t = String(raw ?? '').trim().replace(/\\/g, '/')
  if (!t || t.startsWith('/') || /^[A-Za-z]:\//.test(t)) return null
  if (t === '*' || t === '**') return '**'
  const n = normalizeOwnershipPath(t)
  if (!n || n.split('/').includes('..')) return null
  return t.endsWith('/**') || t.endsWith('/*') ? `${n.replace(/\/\*\*?$/, '')}/**` : n
}

/** The literal prefix of a pattern (`src/api/**` → `src/api`, `*` → ''). */
export function patternPrefix(p: string): string {
  if (p === '*' || p === '**') return ''
  return p.replace(/\/\*\*?$/, '')
}

export function patternsOverlap(a: string, b: string): boolean {
  const pa = patternPrefix(a)
  const pb = patternPrefix(b)
  if (pa === '' || pb === '') return true
  return pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`)
}

export function describeCall(name: string, input: Record<string, unknown>): string {
  const target =
    (typeof input.path === 'string' && input.path) ||
    (typeof input.command === 'string' && input.command) ||
    (typeof input.query === 'string' && input.query) ||
    (typeof input.pattern === 'string' && input.pattern) ||
    ''
  const short = target.replace(/\s+/g, ' ').slice(0, 72)
  return short ? `${name.replace(/_/g, ' ')} · ${short}` : name.replace(/_/g, ' ')
}

export function atomicWrite(file: string, body: string): void {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, body, 'utf8')
  renameSync(tmp, file)
}

export async function atomicWriteAsync(file: string, body: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(tmp, body, 'utf8')
  await rename(tmp, file)
}

export async function ensureDirAsync(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
}

export async function pathExistsAsync(p: string): Promise<boolean> {
  try {
    await access(p)
    return true
  } catch (err) {
    swallow(err, 'team.path_access')
    return false
  }
}

export function runGit(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, maxBuffer: 4 * 1024 * 1024, timeout: 60_000 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? '') || (err ? err.message : '')
      })
    })
  })
}

/**
 * Run a verification shell command in `cwd` inside the OS command sandbox
 * (`bwrap` when available) with a scrubbed environment (`scrubSecretEnv`) so
 * provider API keys, bot tokens, and credential stores are never exposed.
 */
export function buildVerifyShellInvocation(
  cwd: string,
  command: string,
  platform: NodeJS.Platform = process.platform
): { cmd: string; args: string[]; env: NodeJS.ProcessEnv } {
  const shell = platform === 'win32' ? 'cmd.exe' : '/bin/sh'
  const shellArgs = platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command]
  const sandboxed = buildSandboxedCommand({ shell, args: shellArgs, cwd })
  const env = scrubSecretEnv(process.env)
  return sandboxed
    ? { cmd: sandboxed.command, args: sandboxed.args, env }
    : { cmd: shell, args: shellArgs, env }
}

export function runShellCommand(
  cwd: string,
  command: string,
  timeoutMs: number
): Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const { cmd, args, env } = buildVerifyShellInvocation(cwd, command)
    execFile(cmd, args, { cwd, env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { killed?: boolean }) | null
      const timedOut = Boolean(e && (e.code === 'ETIMEDOUT' || e.killed))
      const code = e && typeof e.code === 'number' ? e.code : null
      resolve({
        ok: !err,
        exitCode: code,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        timedOut
      })
    })
  })
}

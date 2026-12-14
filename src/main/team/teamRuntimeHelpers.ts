import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { buildSandboxedCommand } from '../security/commandSandbox'
import { scrubSecretEnv } from '../security/EnvScrubber'

/**
 * Atomic file write using a unique per-write temporary filename so concurrent
 * writers in the same process never clobber each other's temp file (BUG-179).
 */
export function atomicWrite(file: string, body: string): void {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, body, 'utf8')
    renameSync(tmp, file)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch (cleanupErr) {
      void cleanupErr
    }
    throw err
  }
}

/** Async recursive directory creation for use inside async TeamService methods (BUG-207). */
export async function ensureDirAsync(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
}

/** Run git with a scrubbed environment so API keys/tokens never leak to git hooks. */
export function runGit(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, env: scrubSecretEnv(process.env), maxBuffer: 4 * 1024 * 1024, timeout: 60_000 },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? '') || (err ? err.message : '')
        })
      }
    )
  })
}

export interface VerifyInvocation {
  executable: string
  args: string[]
  env: NodeJS.ProcessEnv
  sandboxed: boolean
}

/**
 * Build a sandboxed + env-scrubbed invocation for a team member's `verify_command`
 * (BUG-169). Always strips secret env vars via `scrubSecretEnv`, and wraps with
 * `bwrap` (`buildSandboxedCommand`) whenever OS sandboxing is available.
 */
export function buildVerifyCommandInvocation(
  cwd: string,
  command: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): VerifyInvocation {
  const env = scrubSecretEnv(baseEnv)
  const shell = platform === 'win32' ? 'cmd.exe' : '/bin/sh'
  const shellArgs = platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command]
  const wrapped = platform === 'linux' ? buildSandboxedCommand({ shell, args: shellArgs, cwd }) : null
  if (wrapped) {
    return { executable: wrapped.command, args: wrapped.args, env, sandboxed: true }
  }
  return { executable: shell, args: shellArgs, env, sandboxed: false }
}

/**
 * Run a verification shell command inside `cwd` with scrubbed env and OS sandbox
 * wrapping when available (BUG-169).
 */
export function runShellCommand(
  cwd: string,
  command: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const inv = buildVerifyCommandInvocation(cwd, command)
  return new Promise((resolve) => {
    execFile(
      inv.executable,
      inv.args,
      { cwd, env: inv.env, signal, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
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
      }
    )
  })
}

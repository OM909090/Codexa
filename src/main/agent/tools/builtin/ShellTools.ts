import { execFile, type ExecFileOptionsWithStringEncoding } from 'node:child_process'
import { swallow } from '@shared/swallow'
import path from 'node:path'
import type { OperationalLimits } from '@shared/settings'
import type { WorkspaceId } from '@shared/types'
import type { ToolResult } from '../../../contracts'
import type { Tool } from '../../types'
import { scrubSecretEnv } from '../../../security/EnvScrubber'

/** Node's error code when captured output exceeds `maxBuffer`. */
const MAXBUFFER_CODE = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'

/** Grace period between SIGTERM and SIGKILL when tearing down a command tree. */
const KILL_GRACE_MS = 2_000

/**
 * Defense-in-depth deny-scan: `run_command` runs an arbitrary model-chosen
 * shell string, which bypasses the PathValidator firewall that the file tools
 * enforce. Env secrets are already scrubbed, but the FILESYSTEM isn't — so a
 * prompt-injected model could `cat ~/.ssh/id_rsa` or read the app's own
 * credential stores. Block command strings that reference those protected
 * paths. Narrow by design (real credential stores only) so normal
 * builds/installs/tests are unaffected; bypassable in theory, but it raises the
 * bar and matches the file tools' protected-path posture.
 */
const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\.ssh\b/i,
  /\bid_(?:rsa|ed25519|ecdsa|dsa)\b/i,
  /\.aws\/(?:credentials|config)\b/i,
  /\.gnupg\b/i,
  /\.config\/codexa\b/i,
  /whatsapp-auth\b/i,
  // Additional well-known credential stores / secret files. Kept narrow to
  // items rarely named literally by legit builds/installs/tests, so normal
  // work is unaffected while the obvious exfil targets are blocked.
  /\/etc\/shadow\b/i,
  /\.git-credentials\b/i,
  /\.pgpass\b/i,
  /\.kube\/config\b/i,
  /\bkubeconfig\b/i,
  /\.docker\/config\.json\b/i
]

/**
 * Shell execution tool jailed to `root` as its working directory. Uses
 * `execFile` with a shell so common command strings work. Runtime and captured
 * output are bounded by CONFIGURABLE limits (bugfix.md §2.3/§2.4): the timeout
 * defaults to a generous 10 minutes so routine builds/installs/tests finish,
 * and output over the cap is returned TRUNCATED (not discarded) rather than
 * failing an otherwise-successful command. Destructive by nature.
 *
 * `run_command` is marked `longRunning` so `ToolRegistry` does not also wrap it
 * in its short outer timeout — abort still propagates via the AbortSignal.
 */
export function createShellTools(
  getRoot: (ws?: WorkspaceId) => string,
  getLimits: () => OperationalLimits,
  isFullAccess?: (ws: WorkspaceId) => boolean
): Tool[] {
  const runCommand: Tool = {
    name: 'run_command',
    description:
      'Run a shell command in the workspace directory and capture its combined stdout/stderr. WHEN: building, ' +
      'installing dependencies, running tests/linters, git, or any CLI step — the main way to act on the ' +
      'project beyond file edits. Uses the system shell with a generous timeout for long builds; output over ' +
      'the size limit is TRUNCATED (not discarded), and a non-zero exit is reported with its code rather than ' +
      'throwing. RETURNS: the captured output, with a "[stderr]" section when there is any and an "[error] …" ' +
      'line describing a non-zero exit / timeout / abort. Runs relative to the workspace root.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp', 'studio'],
    destructive: true,
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The full shell command line to execute, e.g. "npm test" or "git status".' }
      },
      required: ['command']
    },
    run(input, signal): Promise<ToolResult> {
      const command = typeof input.command === 'string' ? input.command.trim() : ''
      if (!command) {
        return Promise.resolve({ text: 'Provide `command` — a non-empty shell command line to run, e.g. "npm test".', isError: true })
      }
      // Credential deny-scan applies in the default (jailed) mode only; in
      // Full-Access mode the command runs unrestricted.
      //
      // Note that Full Access is NOT only the composer toggle: `isFullAccess` in
      // createBackend also returns true unconditionally for the telegram and
      // whatsapp workspaces, so this scan is permanently off on the two remote
      // surfaces. That is the documented intent there ("no path/credential
      // firewall … by design"), but it means the deny-scan protects the two
      // LOCAL workspaces and not the two REMOTE ones — the reverse of what
      // "defense in depth" above implies. Revisit together, not one side alone.
      const ws = input.__workspace
      const full = typeof ws === 'string' && isFullAccess ? isFullAccess(ws as WorkspaceId) : false
      if (!full && CREDENTIAL_PATTERNS.some((re) => re.test(command))) {
        return Promise.resolve({
          text: 'Refused: this command references a protected credential path (ssh keys, cloud credentials, or Codexa config/auth). Turn on "Full access" in the composer to allow it, or handle secrets directly.',
          isError: true
        })
      }

      const limits = getLimits()
      // Resolved fresh each call, scoped to the CALLING workspace's data root
      // (or the open project for code), so each workspace's commands run in its
      // own folder — not the process's original home and not another workspace's.
      const cwd = path.resolve(getRoot(typeof ws === 'string' ? (ws as WorkspaceId) : undefined))
      const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh'
      const args = process.platform === 'win32' ? ['/c', command] : ['-c', command]

      return new Promise<ToolResult>((resolve) => {
        // Spawn in its own process group (detached) so a timeout/abort can kill
        // the ENTIRE tree (`sh -c` plus every child it spawned — e.g. a build
        // that forks compilers). Node's built-in `timeout`/AbortSignal only
        // signal the direct child, orphaning grandchildren that keep running.
        const detached = process.platform !== 'win32'
        let settled = false
        let timedOut = false
        let killTimer: NodeJS.Timeout | null = null

        const child = execFile(
          shell,
          args,
          // `detached` passes through to the underlying spawn (for the process
          // group) but isn't in execFile's option typings — cast to include it.
          {
            cwd,
            encoding: 'utf8',
            maxBuffer: limits.commandOutputBytes,
            windowsHide: true,
            detached,
            // Scrub secret-shaped vars (API keys, tokens, cloud creds) from the
            // child's environment. `run_command` runs arbitrary model-chosen
            // commands, so — like the MCP stdio, desktop, and voice children —
            // it must not inherit the parent's exported secrets, or a
            // prompt-injected model could exfiltrate them with a bare `env` /
            // `printenv`. Non-secret vars (PATH, HOME, locale, toolchain
            // config) pass through so builds/installs/tests keep working.
            env: scrubSecretEnv(process.env)
          } as ExecFileOptionsWithStringEncoding,
          (err, stdout, stderr) => {
            if (killTimer) { clearTimeout(killTimer); killTimer = null }
            if (settled) return
            settled = true
            const out = String(stdout ?? '')
            const errOut = String(stderr ?? '')
            const parts: string[] = []
            if (out) parts.push(out.trimEnd())
            if (errOut) parts.push(`[stderr]\n${errOut.trimEnd()}`)

            if (err) {
              // Output overflow is NOT a command failure: return what we
              // captured with a clear marker instead of discarding it.
              const code = (err as NodeJS.ErrnoException).code
              if (code === MAXBUFFER_CODE) {
                parts.push('[output truncated]')
                resolve({ text: parts.join('\n\n') || '[output truncated]' })
                return
              }

              const rawCode = (err as NodeJS.ErrnoException).code
              const exitCode = typeof rawCode === 'number' ? rawCode : undefined
              const reason = timedOut
                ? `command timed out after ${limits.commandTimeoutMs}ms (process tree killed)`
                : signal?.aborted
                  ? 'command aborted (process tree killed)'
                  : `command exited${exitCode !== undefined ? ` with code ${exitCode}` : ''}: ${err.message}`
              parts.push(`[error] ${reason}`)
              resolve({ text: parts.join('\n\n') || reason, isError: true })
              return
            }

            resolve({ text: parts.join('\n\n') || '(no output)' })
          }
        )

        // Kill the whole process group (negative pid) with a SIGTERM→SIGKILL
        // grace window; on Windows fall back to killing the child directly.
        const killTree = (): void => {
          const pid = child.pid
          if (pid === undefined) return
          try {
            if (detached) process.kill(-pid, 'SIGTERM')
            else child.kill('SIGTERM')
          } catch (err) {
            // ESRCH ("already gone") is the expected case. Any other errno means
            // the process group survived the kill, which is how a runaway shell
            // outlives its tool call.
            swallow(err, 'shell.kill_failed', { signal: 'SIGTERM' })
          }
          killTimer = setTimeout(() => {
            try {
              if (detached) process.kill(-pid, 'SIGKILL')
              else child.kill('SIGKILL')
            } catch (err) {
              swallow(err, 'shell.kill_failed', { signal: 'SIGKILL' })
            }
          }, KILL_GRACE_MS)
        }

        const timer = setTimeout(() => { timedOut = true; killTree() }, limits.commandTimeoutMs)
        const onAbort = (): void => killTree()
        if (signal) {
          if (signal.aborted) killTree()
          else signal.addEventListener('abort', onAbort, { once: true })
        }
        child.on('exit', () => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
        })

        child.on('error', (err) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (killTimer) { clearTimeout(killTimer); killTimer = null }
          // 'exit' won't fire on a spawn failure (ENOENT), so remove the abort
          // listener here too — otherwise it leaks on the task's AbortSignal.
          signal?.removeEventListener('abort', onAbort)
          resolve({ text: `failed to spawn command: ${err.message}`, isError: true })
        })
      })
    }
  }

  return [runCommand]
}

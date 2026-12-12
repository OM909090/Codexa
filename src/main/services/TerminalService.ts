import { spawn } from 'node:child_process'
import { swallow } from '@shared/swallow'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { createLogger } from '@shared/logger'
import { IPC } from '@shared/ipc'
import type { IEventBus, ITerminalService } from '../contracts'

const log = createLogger('services:terminal')

/** Pick a default interactive shell across Windows, macOS, and Linux. */
export function pickShell(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === 'win32') {
    return env.COMSPEC?.trim() || 'powershell.exe'
  }
  const preferred = env.SHELL?.trim()
  if (preferred && existsSync(preferred)) return preferred
  if (platform === 'darwin' && existsSync('/bin/zsh')) return '/bin/zsh'
  if (existsSync('/bin/bash')) return '/bin/bash'
  return '/bin/sh'
}

/** Build fallback PTY/shell spawn command + args across Linux, macOS BSD `script`, and Windows. */
export function buildFallbackTerminalCommand(
  shell: string,
  platform: NodeJS.Platform = process.platform,
  hasScript: boolean = HAS_SCRIPT
): { cmd: string; args: string[]; detached: boolean; label: string } {
  if (platform === 'win32') {
    return { cmd: shell, args: [], detached: false, label: 'piped-win32' }
  }
  if (hasScript) {
    if (platform === 'darwin') {
      // BSD `script` on macOS: `script -q /dev/null <command>` (no GNU -c flag).
      return { cmd: 'script', args: ['-q', '/dev/null', shell], detached: true, label: 'pty(bsd-script)' }
    }
    // util-linux `script` on Linux: `script -qfc <shell> /dev/null`.
    return { cmd: 'script', args: ['-qfc', shell, '/dev/null'], detached: true, label: 'pty(script)' }
  }
  return { cmd: shell, args: ['-i'], detached: true, label: 'piped' }
}

/** Upper bound on concurrent PTYs, so a renderer bug (or a loop that keeps
 *  calling terminal:create) can't spawn unbounded shell processes. */
const MAX_TERMINALS = 24

/** Maximum input write size per call (bytes). Prevents sending huge payloads. */
const MAX_INPUT_BYTES = 65_536 // 64 KiB

/** Maximum output buffer held per terminal before old data is dropped. */
const MAX_OUTPUT_BUFFER = 5_242_880 // 5 MiB

/** Idle timeout: kill terminals with no activity for this duration. */
const IDLE_TIMEOUT_MS = 30 * 60_000 // 30 minutes

/** Rate limit: max input writes per second per terminal. */
const MAX_INPUT_RATE = 100
const INPUT_RATE_WINDOW_MS = 1_000

/** Resolve a requested cwd to an existing DIRECTORY, falling back to os.homedir()
 *  so a file path or absent path never causes ENOTDIR/ENOENT spawn failures. */
export function safeCwd(cwd: string | undefined): string {
  const home = homedir() || process.cwd()
  if (!cwd || typeof cwd !== 'string') return home
  try {
    return statSync(cwd).isDirectory() ? cwd : home
  } catch (err) {
    log.debug('safeCwd fallback to home', { cwd, err: err instanceof Error ? err.message : String(err) })
    return home
  }
}

const HAS_SCRIPT = process.platform !== 'win32' && (existsSync('/usr/bin/script') || existsSync('/bin/script'))

/**
 * Optional node-pty. When installed it gives a real, resizable PTY (proper
 * reflow for vim/htop/less). It's a native module that may be absent, so we
 * load it defensively and fall back to OS-appropriate `script` or piped shell.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let nodePty: any = null
try {
  nodePty = createRequire(__filename)('node-pty')
} catch (err) {
  log.debug('node-pty optional module unavailable; using fallback PTY', err instanceof Error ? err.message : String(err))
  nodePty = null
}

/** A uniform handle over either a node-pty process or a child_process. */
interface Term {
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
}

/** Metadata tracked per terminal for security/resource management. */
interface TermMeta {
  term: Term
  createdAt: number
  lastActivityAt: number
  inputCount: number
  inputWindowStart: number
  outputBytes: number
  /** Start of the current 1s output-rate window. */
  outputWindowStart: number
  /** True while output is being dropped this window (flood protection). */
  throttled: boolean
  /**
   * `webContents.id` of the window that CREATED this terminal.
   *
   * Terminals had no owner. `terminal:input` took an id and wrote to whatever PTY
   * it named, and `terminal:data` was BROADCAST to every window — so any window,
   * or any script running inside one, could both drive and read every other
   * window's shell. These shells intentionally inherit the user's full
   * environment (they belong to the human, so `scrubSecretEnv` is deliberately
   * NOT applied), which makes an unowned `terminal:input` a direct path from a
   * renderer-side scripting bug to arbitrary command execution with the user's
   * credentials.
   *
   * `undefined` marks a terminal created outside an IPC call (none today), which
   * is treated as owned by nobody and therefore driveable by nobody.
   */
  ownerId: number | undefined
}

/**
 * Terminal sessions backed by a real PTY.
 *
 * Prefers `node-pty` (true PTY with a controllable window size). If it isn't
 * installed we allocate a pseudo-terminal with util-linux `script`
 * (`script -qfc <shell> /dev/null`) — proper prompts/echo/colour, but a fixed
 * 80-column size since a pipe has no window size to resize. Last resort is a
 * piped interactive shell.
 *
 * Hardening:
 *   - Input size limits per write call.
 *   - Per-terminal input rate limiting.
 *   - Idle session cleanup (30-min timeout).
 *   - Output buffer tracking (OOM prevention).
 *   - Concurrent terminal cap.
 */
export class TerminalService implements ITerminalService {
  private readonly procs = new Map<string, TermMeta>()
  private idleTimer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly bus: IEventBus) {
    // Start idle cleanup sweep.
    this.idleTimer = setInterval(() => this.cleanupIdle(), 60_000)
    if (this.idleTimer.unref) this.idleTimer.unref()
  }

  /**
   * `webContents.id` of the window that owns `id`, or undefined.
   *
   * Read by the renderer fanout to deliver `terminal:data` POINT-TO-POINT instead
   * of broadcasting a live shell's output to every window.
   */
  ownerOf(id: string): number | undefined {
    return this.procs.get(id)?.ownerId
  }

  /**
   * True when `ownerId` may drive terminal `id`.
   *
   * Fails CLOSED: an unknown terminal, an ownerless terminal, or a caller with no
   * identity is refused. Denials are logged — a mismatch is not a routine
   * condition, it means a window asked for a PTY that is not its own.
   */
  private mayControl(id: string, ownerId: number | undefined, op: string): boolean {
    const meta = this.procs.get(id)
    if (!meta) return false
    if (meta.ownerId === undefined || ownerId === undefined || meta.ownerId !== ownerId) {
      log.warn(`refused terminal:${op} — window ${String(ownerId)} does not own terminal ${id}`)
      return false
    }
    return true
  }

  create(cwd?: string, ownerId?: number): { id: string } {
    // Cap concurrent PTYs so a runaway renderer can't spawn unbounded shells.
    if (this.procs.size >= MAX_TERMINALS) {
      log.warn(`terminal cap reached (${MAX_TERMINALS}); refusing new PTY`)
      // Report the refusal as an ERROR rather than emitting data for a fabricated
      // id: the previous shape returned a live-looking terminal id with a notice
      // written into it, so the renderer opened a tab bound to a PTY that does not
      // exist and every later input silently vanished.
      throw new Error(`Cannot open another terminal: the limit of ${MAX_TERMINALS} concurrent sessions is reached. Close one first.`)
    }
    const id = randomUUID()
    const shell = pickShell()
    const dir = safeCwd(cwd)
    const env = { ...process.env, TERM: 'xterm-256color' }
    const emit = (data: string): void => {
      const meta = this.procs.get(id)
      if (meta) {
        const now = Date.now()
        meta.lastActivityAt = now
        // Rolling 1s output-rate budget: a runaway process that floods output
        // (e.g. `yes`, a tight log loop) is THROTTLED — the prior code only
        // reset a counter and kept forwarding everything, so the advertised
        // cap did nothing. Over the per-second cap we drop the rest of the
        // window's data and emit a single notice.
        if (now - meta.outputWindowStart > 1_000) {
          meta.outputWindowStart = now
          meta.outputBytes = 0
          meta.throttled = false
        }
        meta.outputBytes += data.length
        if (meta.outputBytes > MAX_OUTPUT_BUFFER) {
          if (!meta.throttled) {
            meta.throttled = true
            this.bus.emit(IPC.terminalData, { id, data: '\r\n[output throttled: too much data too fast]\r\n' })
          }
          return
        }
      }
      this.bus.emit(IPC.terminalData, { id, data })
    }

    const now = Date.now()
    const baseMeta: Omit<TermMeta, 'term'> = {
      createdAt: now,
      lastActivityAt: now,
      inputCount: 0,
      inputWindowStart: now,
      outputBytes: 0,
      outputWindowStart: now,
      throttled: false,
      ownerId
    }

    if (nodePty) {
      try {
        const pty = nodePty.spawn(shell, [], {
          name: 'xterm-256color',
          cols: 80,
          rows: 24,
          cwd: dir,
          env
        })
        pty.onData((data: string) => emit(data))
        pty.onExit(({ exitCode, signal }: { exitCode: number; signal?: number }) => {
          // Emit BEFORE deleting from `this.procs` so `ownerOf(id)` resolves the
          // owning window and delivers the exit banner instead of dropping it.
          emit(`\r\n[process exited: ${exitCode ?? signal ?? 0}]\r\n`)
          this.procs.delete(id)
        })
        const term: Term = {
          write: (d) => pty.write(d),
          resize: (cols, rows) => {
            try {
              pty.resize(cols, rows)
            } catch (err) {
              swallow(err, 'terminal.resize_failed', { id })
            }
          },
          // A kill that fails leaves an orphaned shell process behind — the exact
          // zombie accumulation the renderer-crash handler exists to prevent.
          kill: () => {
            try {
              pty.kill()
            } catch (err) {
              swallow(err, 'terminal.kill_failed', { id, impl: 'node-pty' }, 'warn')
            }
          }
        }
        this.procs.set(id, { ...baseMeta, term })
        log.info('created terminal', id, 'node-pty', shell)
        return { id }
      } catch (err) {
        log.warn('node-pty spawn failed, falling back to script:', err)
      }
    }

    // `detached` makes the POSIX shell a process-group leader so kill() can
    // signal the WHOLE tree (grandchildren like a running build), not just the leader.
    const fb = buildFallbackTerminalCommand(shell)
    const proc = spawn(fb.cmd, fb.args, {
      cwd: dir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: fb.detached,
      ...(process.platform === 'win32' ? { windowsHide: true } : {})
    })

    proc.stdout.setEncoding('utf8')
    proc.stderr.setEncoding('utf8')
    proc.stdout.on('data', (data: string) => emit(data))
    proc.stderr.on('data', (data: string) => emit(data))

    proc.on('error', (err) => {
      log.error('terminal process error', id, err)
      emit(`\r\n[terminal error: ${err.message}]\r\n`)
      this.procs.delete(id)
    })
    proc.on('exit', (code, signal) => {
      // Emit BEFORE deleting so `ownerOf(id)` can route the exit banner.
      emit(`\r\n[process exited: ${code ?? signal ?? 0}]\r\n`)
      this.procs.delete(id)
    })

    const term: Term = {
      write: (d) => proc.stdin.write(d),
      // A piped `script` PTY has no controllable window size (needs node-pty).
      resize: () => undefined,
      // Kill the whole process group (grandchildren included), escalating to
      // SIGKILL after a grace period; fall back to a direct kill if the group
      // signal fails (e.g. process already gone / no group).
      kill: () => {
        const pid = proc.pid
        if (pid === undefined) {
          try {
            proc.kill()
          } catch (err) {
            swallow(err, 'terminal.kill_failed', { impl: 'script', step: 'no_pid' }, 'warn')
          }
          return
        }
        try {
          process.kill(-pid, 'SIGTERM')
        } catch (groupErr) {
          // The group signal failed (no process group, or already gone) — fall back
          // to the child directly. Only the INNER failure is unrecoverable.
          swallow(groupErr, 'terminal.kill_failed', { impl: 'script', step: 'group_sigterm' })
          try {
            proc.kill('SIGTERM')
          } catch (err) {
            swallow(err, 'terminal.kill_failed', { impl: 'script', step: 'child_sigterm' }, 'warn')
          }
        }
        const t = setTimeout(() => {
          try {
            process.kill(-pid, 'SIGKILL')
          } catch (err) {
            swallow(err, 'terminal.kill_failed', { impl: 'script', step: 'group_sigkill' })
          }
        }, 2_000)
        if (t.unref) t.unref()
      }
    }
    this.procs.set(id, { ...baseMeta, term })
    log.info('created terminal', id, HAS_SCRIPT ? 'pty(script)' : 'piped', shell)
    return { id }
  }

  input(id: string, data: string, ownerId?: number): void {
    if (!this.mayControl(id, ownerId, 'input')) return
    const meta = this.procs.get(id)
    if (!meta) return

    // --- Hardening: input size limit ---
    if (data.length > MAX_INPUT_BYTES) {
      log.warn('terminal input too large, truncating', id, data.length)
      data = data.slice(0, MAX_INPUT_BYTES)
    }

    // --- Hardening: input rate limiting ---
    const now = Date.now()
    if (now - meta.inputWindowStart > INPUT_RATE_WINDOW_MS) {
      meta.inputCount = 0
      meta.inputWindowStart = now
    }
    meta.inputCount++
    if (meta.inputCount > MAX_INPUT_RATE) {
      log.warn('terminal input rate exceeded', id)
      return // Drop the input
    }

    meta.lastActivityAt = now
    meta.term.write(data)
  }

  resize(id: string, cols: number, rows: number, ownerId?: number): void {
    if (!this.mayControl(id, ownerId, 'resize')) return
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) return
    // Bound dimensions to reasonable values.
    const safeCols = Math.min(Math.floor(cols), 500)
    const safeRows = Math.min(Math.floor(rows), 200)
    const meta = this.procs.get(id)
    if (meta) {
      meta.lastActivityAt = Date.now()
      meta.term.resize(safeCols, safeRows)
    }
  }

  kill(id: string, ownerId?: number): void {
    if (!this.mayControl(id, ownerId, 'kill')) return
    const meta = this.procs.get(id)
    if (!meta) return
    meta.term.kill()
    this.procs.delete(id)
    log.info('killed terminal', id)
  }

  /**
   * Kill every terminal owned by one window. Called when that window goes away:
   * an owned PTY whose owner is gone can never be driven or read again, so leaving
   * it running is a leaked shell process holding the user's environment until the
   * 30-minute idle sweep notices.
   */
  killOwnedBy(ownerId: number): void {
    for (const [id, meta] of [...this.procs]) {
      if (meta.ownerId !== ownerId) continue
      try {
        meta.term.kill()
      } catch (err) {
        swallow(err, 'terminal.kill_failed', { id, reason: 'owner_gone' }, 'warn')
      }
      this.procs.delete(id)
      log.info('killed terminal (owner window closed)', id)
    }
  }

  killAll(): void {
    for (const [id, meta] of this.procs) {
      meta.term.kill()
      log.info('killed terminal', id)
    }
    this.procs.clear()
  }

  /** Stop the idle cleanup timer (call during app shutdown). */
  dispose(): void {
    if (this.idleTimer) {
      clearInterval(this.idleTimer)
      this.idleTimer = null
    }
    this.killAll()
  }

  /** Number of active terminals (diagnostics). */
  get count(): number {
    return this.procs.size
  }

  /** Kill terminals that have been idle longer than the timeout. */
  private cleanupIdle(): void {
    const now = Date.now()
    for (const [id, meta] of this.procs) {
      if (now - meta.lastActivityAt > IDLE_TIMEOUT_MS) {
        log.info('killing idle terminal', id, `idle=${Math.round((now - meta.lastActivityAt) / 1000)}s`)
        meta.term.kill()
        this.procs.delete(id)
        this.bus.emit(IPC.terminalData, { id, data: '\r\n[terminal closed: idle timeout]\r\n' })
      }
    }
  }
}

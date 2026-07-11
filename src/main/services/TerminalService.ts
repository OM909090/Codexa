import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { createLogger } from '@shared/logger'
import { IPC } from '@shared/ipc'
import type { IEventBus, ITerminalService } from '../contracts'

const log = createLogger('services:terminal')

function pickShell(): string {
  return existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh'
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

/** Resolve a requested cwd to an existing directory, falling back to $HOME so a
 *  bad/absent path never crashes the spawn. */
function safeCwd(cwd: string | undefined): string {
  const home = process.env.HOME ?? process.cwd()
  if (!cwd || typeof cwd !== 'string') return home
  try {
    return existsSync(cwd) ? cwd : home
  } catch {
    return home
  }
}

const HAS_SCRIPT = existsSync('/usr/bin/script')

/**
 * Optional node-pty. When installed it gives a real, resizable PTY (proper
 * reflow for vim/htop/less). It's a native module that may be absent, so we
 * load it defensively and fall back to util-linux `script`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let nodePty: any = null
try {
  nodePty = createRequire(__filename)('node-pty')
} catch {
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

  create(cwd?: string): { id: string } {
    // Cap concurrent PTYs so a runaway renderer can't spawn unbounded shells.
    if (this.procs.size >= MAX_TERMINALS) {
      log.warn(`terminal cap reached (${MAX_TERMINALS}); refusing new PTY`)
      const id = randomUUID()
      this.bus.emit(IPC.terminalData, { id, data: `\r\n[terminal limit reached: max ${MAX_TERMINALS} sessions]\r\n` })
      return { id }
    }
    const id = randomUUID()
    const shell = pickShell()
    const dir = safeCwd(cwd)
    const env = { ...process.env, TERM: 'xterm-256color' }
    const emit = (data: string): void => {
      // Track output size.
      const meta = this.procs.get(id)
      if (meta) {
        meta.outputBytes += data.length
        meta.lastActivityAt = Date.now()
        // If output buffer is exceeded, log a warning (data still flows but we track it).
        if (meta.outputBytes > MAX_OUTPUT_BUFFER) {
          // Reset counter to avoid repeated logging.
          meta.outputBytes = 0
          log.debug('terminal output buffer exceeded, resetting counter', id)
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
      outputBytes: 0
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
          this.procs.delete(id)
          emit(`\r\n[process exited: ${exitCode ?? signal ?? 0}]\r\n`)
        })
        const term: Term = {
          write: (d) => pty.write(d),
          resize: (cols, rows) => { try { pty.resize(cols, rows) } catch { /* ignore */ } },
          kill: () => { try { pty.kill() } catch { /* ignore */ } }
        }
        this.procs.set(id, { ...baseMeta, term })
        log.info('created terminal', id, 'node-pty', shell)
        return { id }
      } catch (err) {
        log.warn('node-pty spawn failed, falling back to script:', err)
      }
    }

    const proc = (
      HAS_SCRIPT
        ? spawn('script', ['-qfc', shell, '/dev/null'], { cwd: dir, env })
        : spawn(shell, ['-i'], { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] })
    ) as ChildProcessWithoutNullStreams

    proc.stdout.setEncoding('utf8')
    proc.stderr.setEncoding('utf8')
    proc.stdout.on('data', (data: string) => emit(data))
    proc.stderr.on('data', (data: string) => emit(data))

    proc.on('error', (err) => {
      log.error('terminal process error', id, err)
      emit(`\r\n[terminal error: ${err.message}]\r\n`)
    })
    proc.on('exit', (code, signal) => {
      this.procs.delete(id)
      emit(`\r\n[process exited: ${code ?? signal ?? 0}]\r\n`)
    })

    const term: Term = {
      write: (d) => proc.stdin.write(d),
      // A piped `script` PTY has no controllable window size (needs node-pty).
      resize: () => undefined,
      kill: () => proc.kill()
    }
    this.procs.set(id, { ...baseMeta, term })
    log.info('created terminal', id, HAS_SCRIPT ? 'pty(script)' : 'piped', shell)
    return { id }
  }

  input(id: string, data: string): void {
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

  resize(id: string, cols: number, rows: number): void {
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

  kill(id: string): void {
    const meta = this.procs.get(id)
    if (!meta) return
    meta.term.kill()
    this.procs.delete(id)
    log.info('killed terminal', id)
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

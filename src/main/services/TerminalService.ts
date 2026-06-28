import { spawn, type ChildProcess } from 'node:child_process'
import { homedir } from 'node:os'
import type { BrowserWindow } from 'electron'
import { IPC } from '@shared/ipc'

interface PTYHandle {
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
}

interface TerminalSession {
  process: ChildProcess | null
  cwd: string
  isPty: boolean
  pty?: PTYHandle
  workspaceId?: string
  lastInputAt: number
  idleTimer: ReturnType<typeof setTimeout> | null
}

const IDLE_TIMEOUT_MS = 30 * 60 * 1000

export class TerminalService {
  private sessions = new Map<string, TerminalSession>()
  private mainWindow: BrowserWindow | null = null
  private ptyAvailable = false

  constructor() {
    this.checkPty()
  }

  static sanitizedEnv(): NodeJS.ProcessEnv {
    const allow = new Set([
      'PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LANGUAGE',
      'TERM', 'COLORTERM',
      'USER', 'LOGNAME', 'SHELL', 'PWD', 'OLDPWD',
      'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP',
      'DISPLAY', 'WAYLAND_DISPLAY',
      'TMPDIR', 'TZ'
    ])
    const out: NodeJS.ProcessEnv = {}
    for (const k of allow) {
      const v = process.env[k]
      if (v !== undefined) out[k] = v
    }
    out.PS1 = '$ '
    out.TERM = out.TERM ?? 'xterm-256color'
    return out
  }

  private checkPty(): void {
    try {
      require('node-pty')
      this.ptyAvailable = true
    } catch {
      this.ptyAvailable = false
    }
  }

  setMainWindow(win: BrowserWindow | null): void {
    this.mainWindow = win
  }

  getStatus(): { mode: 'pty' | 'shell'; interactive: boolean } {
    return { mode: this.ptyAvailable ? 'pty' : 'shell', interactive: this.ptyAvailable }
  }

  private send(id: string, data: string): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(IPC.terminalOutput, { id, data })
    }
  }

  create(id: string, cwd?: string, workspaceId?: string): { success: boolean; error?: string } {
    if (this.sessions.has(id)) return { success: true }
    const workingDir = cwd || homedir()

    if (this.ptyAvailable) {
      try {
        return this.createPty(id, workingDir, workspaceId)
      } catch {
        this.ptyAvailable = false
      }
    }

    return this.createShell(id, workingDir, workspaceId)
  }

  private createPty(id: string, cwd: string, workspaceId?: string): { success: boolean; error?: string } {
    const pty = require('node-pty')
    const shell = process.env.SHELL || '/bin/bash'
    const term = pty.spawn(shell, [], {
      name: 'xterm-256color',
      cols: 80, rows: 24, cwd, env: TerminalService.sanitizedEnv()
    })
    term.onData((data: string) => this.send(id, data))
    this.sessions.set(id, { process: null, cwd, isPty: true, pty: term, workspaceId, lastInputAt: Date.now(), idleTimer: null })
    this.scheduleIdle(id)
    return { success: true }
  }

  private createShell(id: string, cwd: string, workspaceId?: string): { success: boolean; error?: string } {
    const shell = process.env.SHELL || '/bin/bash'
    let child: ChildProcess
    try {
      child = spawn(shell, ['-i'], {
        cwd,
        env: TerminalService.sanitizedEnv(),
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch (e) {
      return { success: false, error: `Failed to spawn shell: ${(e as Error).message}` }
    }

    this.sessions.set(id, { process: child, cwd, isPty: false, workspaceId, lastInputAt: Date.now(), idleTimer: null })
    this.scheduleIdle(id)

    child.stdout?.on('data', (data: Buffer) => this.send(id, data.toString()))
    child.stderr?.on('data', (data: Buffer) => this.send(id, data.toString()))
    child.on('error', (err) => {
      console.error(`[terminal] Shell process error for "${id}":`, err)
      this.send(id, `\r\n[shell error: ${err.message}]\r\n`)
      this.kill(id)
    })
    child.on('exit', () => {
      this.send(id, '\r\n[process exited]\r\n')
      this.kill(id)
    })

    return { success: true }
  }

  private scheduleIdle(id: string): void {
    const session = this.sessions.get(id)
    if (!session) return
    if (session.idleTimer) clearTimeout(session.idleTimer)
    session.idleTimer = setTimeout(() => {
      const s = this.sessions.get(id)
      if (!s) return
      console.log(`[terminal] Killing idle session "${id}" (no input for ${IDLE_TIMEOUT_MS / 60000}m)`)
      this.kill(id)
    }, IDLE_TIMEOUT_MS)
  }

  input(id: string, data: string): void {
    const session = this.sessions.get(id)
    if (!session) return

    session.lastInputAt = Date.now()
    this.scheduleIdle(id)

    if (session.isPty) {
      session.pty?.write(data)
    } else {
      session.process?.stdin?.write(data)
    }
  }

  resize(id: string, cols: number, rows: number): void {
    const session = this.sessions.get(id)
    if (!session) return
    if (session.isPty) {
      session.pty?.resize(cols, rows)
    }
  }

  kill(id: string): void {
    const session = this.sessions.get(id)
    if (!session) return
    if (session.idleTimer) clearTimeout(session.idleTimer)
    session.idleTimer = null
    if (session.isPty) {
      session.pty?.kill()
    } else {
      session.process?.kill('SIGTERM')
    }
    this.sessions.delete(id)
  }

  killAll(): void {
    for (const id of [...this.sessions.keys()]) this.kill(id)
  }

  isPtyMode(): boolean {
    return this.ptyAvailable
  }
}

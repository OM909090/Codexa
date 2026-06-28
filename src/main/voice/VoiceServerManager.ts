import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createLogger } from '@shared/logger'

const log = createLogger('voice-servers')

const TTS_PORT = 8880
const STT_PORT = 8881

interface ServerProc {
  process: ChildProcess | null
  starting: boolean
  ready: boolean
  failedReason: string | null
}

/**
 * Manages lifecycle of both Python voice servers (TTS + STT).
 * Starts on first voice use, stays warm for the session, stops on app quit.
 *
 * Readiness is detected via HTTP health-check polling (not stdout parsing),
 * which is more reliable than watching process output.
 */
export class VoiceServerManager {
  private tts: ServerProc = this.freshServer()
  private stt: ServerProc = this.freshServer()
  private authToken = randomUUID()

  /** Prevents concurrent ensureRunning calls from spawning duplicates. */
  private runningPromise: Promise<{ tts: boolean; stt: boolean }> | null = null

  private freshServer(): ServerProc {
    return { process: null, starting: false, ready: false, failedReason: null }
  }

  /** Resolve the Python interpreter that can run the servers. */
  private resolvePython(): string {
    const cmd = process.env.KOKORO_PYTHON
    if (cmd && existsSync(cmd) && (cmd.includes('python') || cmd.endsWith('python3'))) {
      return cmd
    }
    const appRoot = resolve(__dirname, '../..')
    const candidates = [
      join(appRoot, '.venv-kokoro', 'bin', 'python'),
      join(appRoot, '.venv', 'bin', 'python'),
      join(appRoot, '.venv', 'bin', 'python3'),
    ]
    for (const c of candidates) {
      if (existsSync(c)) return c
    }
    return 'python3'
  }

  /** Kill any existing process on our ports before starting fresh. */
  private async clearStalePorts(): Promise<void> {
    for (const port of [TTS_PORT, STT_PORT]) {
      try {
        const result = execFileSync('ss', ['-tlnp', `sport = :${port}`], { encoding: 'utf8', timeout: 3000 })
        const pids = [...result.matchAll(/pid=(\d+)/g)].map((m) => m[1]).filter(Boolean) as string[]
        for (const pid of pids) {
          try { process.kill(parseInt(pid), 'SIGTERM'); log.info(`Killed stale process ${pid} on port ${port}`) } catch { /* */ }
        }
      } catch { /* no stale process or ss not available */ }
    }
    // Small wait for processes to die
    await new Promise((r) => setTimeout(r, 500))
  }

  /** Start both servers if not already running. Called on first voice use. */
  async ensureRunning(): Promise<{ tts: boolean; stt: boolean }> {
    // Already running and ready
    if (this.tts.ready && this.stt.ready) {
      return { tts: true, stt: true }
    }

    // If a startup is already in flight, wait for it
    if (this.runningPromise) {
      return this.runningPromise
    }

    this.runningPromise = this.doStart()
    try {
      return await this.runningPromise
    } finally {
      this.runningPromise = null
    }
  }

  private async doStart(): Promise<{ tts: boolean; stt: boolean }> {
    const pythonCmd = this.resolvePython()
    log.info(`Starting voice servers (python: ${pythonCmd})...`)

    // Clear stale processes before starting fresh
    await this.clearStalePorts()

    const ttsP = this.startServer('tts', pythonCmd, join(__dirname, '../../tts_server.py'), TTS_PORT)
    const sttP = this.startServer('stt', pythonCmd, join(__dirname, '../../stt_server.py'), STT_PORT)

    const [ttsReady, sttReady] = await Promise.all([ttsP, sttP])
    log.info(`Voice servers ready — TTS: ${ttsReady}, STT: ${sttReady}`)
    return { tts: ttsReady, stt: sttReady }
  }

  private async startServer(
    name: string,
    pythonCmd: string,
    scriptPath: string,
    port: number,
  ): Promise<boolean> {
    const srv = name === 'tts' ? this.tts : this.stt

    // Already ready
    if (srv.ready) return true

    // Already starting — wait for the process to come up, then health-check
    if (srv.starting) {
      return this.waitForHealth(name, port, name === 'stt' ? 120_000 : 60_000)
    }

    srv.starting = true
    srv.failedReason = null

    log.info(`Starting ${name.toUpperCase()} server: ${scriptPath}`)

    try {
      const token = this.authToken
      srv.process = spawn(pythonCmd, [scriptPath], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH || '',
          HOME: process.env.HOME || '',
          PYTHONUNBUFFERED: '1',
          PYTHONPATH: process.env.PYTHONPATH || '',
            KOKORO_PYTHON: process.env.KOKORO_PYTHON || '',
            TOKEN: token,
            LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH || '',
          },
      })
    } catch (err) {
      log.error(`Failed to spawn ${name} server:`, err)
      srv.failedReason = `spawn failed: ${(err as Error).message}`
      srv.starting = false
      return false
    }

    // Log stdout (model loading messages, etc.)
    srv.process.stdout?.on('data', (data: Buffer) => {
      const msg = data.toString().trim()
      if (msg) log.info(`${name} stdout: ${msg}`)
    })

    // Log stderr (uvicorn output, errors) — also capture failure reasons
    srv.process.stderr?.on('data', (data: Buffer) => {
      const text = data.toString().trim()
      if (text) log.error(`${name} stderr: ${text}`)
      if (text.includes('ModuleNotFoundError')) {
        const m = text.match(/No module named '([^']+)'/)
        srv.failedReason = m
          ? `missing Python module: ${m[1]}`
          : 'missing Python module'
      }
    })

    srv.process.on('exit', (code) => {
      log.info(`${name.toUpperCase()} server exited with code ${code}`)
      if (code !== 0 && code !== null && !srv.ready) {
        srv.failedReason = `${name} server exited with code ${code} before becoming ready`
      }
      srv.process = null
      srv.ready = false
      srv.starting = false
    })

    srv.process.on('error', (err) => {
      log.error(`${name.toUpperCase()} server error:`, err)
      srv.failedReason = `spawn error: ${err.message}`
      srv.process = null
      srv.ready = false
      srv.starting = false
    })

    // Poll health endpoint until ready or timeout
    // STT model (small.en) can take 60-120s to download + load on first run
    const timeoutMs = name === 'stt' ? 120_000 : 60_000
    const ready = await this.waitForHealth(name, port, timeoutMs)
    srv.ready = ready
    srv.starting = false
    return ready
  }

  /** Poll the server's /health endpoint until it responds or timeout. */
  private async waitForHealth(name: string, port: number, timeoutMs: number): Promise<boolean> {
    const url = `http://127.0.0.1:${port}/health`
    const deadline = Date.now() + timeoutMs
    const interval = 500

    while (Date.now() < deadline) {
      const srv = name === 'tts' ? this.tts : this.stt
      // If the process exited, stop waiting
      if (!srv.process && !srv.ready) {
        log.warn(`${name} server process exited before becoming ready: ${srv.failedReason}`)
        return false
      }
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(2000) })
        if (res.ok) {
          log.info(`${name.toUpperCase()} server healthy at ${url}`)
          return true
        }
      } catch {
        // Not ready yet — keep polling
      }
      await new Promise((r) => setTimeout(r, interval))
    }

    log.warn(`${name} health check timed out after ${timeoutMs}ms`)
    return false
  }

  isTtsReady(): boolean { return this.tts.ready }
  isSttReady(): boolean { return this.stt.ready }
  getTtsFailureReason(): string | null { return this.tts.failedReason }
  getSttFailureReason(): string | null { return this.stt.failedReason }

  /** Get the auth token for WebSocket connections. Available immediately after construction. */
  getAuthToken(): string {
    return this.authToken
  }

  /** Stop both servers. Called on app quit. */
  stopAll(): void {
    for (const [name, srv] of [['tts', this.tts], ['stt', this.stt]] as const) {
      if (srv.process) {
        log.info(`Stopping ${name.toUpperCase()} server...`)
        try { srv.process.kill('SIGTERM') } catch { /* */ }
        srv.process = null
        srv.ready = false
        srv.starting = false
      }
    }
  }
}

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { writeFile, readFile, rm, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import crypto from 'node:crypto'
import { createLogger } from '@shared/logger'
import type { VoiceOption } from '@shared/types'
import type { TTSPlugin, SynthParams, SynthAudio } from '../runtime/types'
import { python, voiceEnv } from './pythonRuntime'

/**
 * Base class for TTS plugins backed by a PERSISTENT Python worker.
 *
 * The worker loads its model ONCE and then answers newline-delimited JSON synth
 * requests over stdin/stdout, writing a WAV to a temp path and replying with a
 * status line. Loading the model per utterance (seconds of latency) is what the
 * persistent design avoids — that is what makes live, sentence-by-sentence
 * speech feel instant.
 *
 * Subclasses supply only the model-specific bits: the worker script, the synth
 * request payload, the voice catalog, and timeouts. Everything else — spawning,
 * readiness, request/response correlation, timeouts, restart-on-crash, graceful
 * disposal, and the WAV→Buffer read — lives here.
 */
export abstract class PythonWorkerPlugin implements TTSPlugin {
  abstract readonly id: string
  abstract readonly label: string

  /** The Python source the worker runs (must emit `{"ready":true}` then reply
   *  to each request with `{"id","ok","out"}` / `{"id","ok":false,"error"}`). */
  protected abstract workerScript(): string
  /** Build the JSON request written to the worker's stdin for one synth. */
  protected abstract buildRequest(id: string, text: string, params: SynthParams, out: string): Record<string, unknown>
  /** Max time to wait for the model to load on first use (heavy models = more). */
  protected readonly readyTimeoutMs: number = 60_000
  /** Per-request synth timeout. */
  protected readonly synthTimeoutMs: number = 20_000
  /** Extra environment for the worker (e.g. a model id). */
  protected envExtra(): NodeJS.ProcessEnv {
    return {}
  }

  abstract listVoices(): VoiceOption[]
  abstract defaultVoice(): string

  private readonly log = createLogger(`voice:${this.constructor.name}`)
  private proc: ChildProcessWithoutNullStreams | null = null
  private readyPromise: Promise<boolean> | null = null
  private readonly pending = new Map<string, { resolve: (p: string | null) => void; timer: NodeJS.Timeout }>()
  private stdoutBuf = ''
  private stderrTail = ''
  private unavailable = false
  private dir: string | null = null

  async initialize(): Promise<boolean> {
    if (this.unavailable) return false
    return this.ensureReady()
  }

  async generate(text: string, params: SynthParams, signal: AbortSignal): Promise<SynthAudio | null> {
    if (this.unavailable || signal.aborted) return null
    const ready = await this.ensureReady()
    if (!ready || !this.proc || !this.dir) return null

    const id = crypto.randomUUID()
    const out = join(this.dir, `${id}.wav`)
    const payload = JSON.stringify(this.buildRequest(id, text, params, out)) + '\n'

    const wavPath = await new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.log.warn('synth timed out; restarting worker')
        this.kill()
        resolve(null)
      }, this.synthTimeoutMs)
      const onAbort = (): void => {
        if (!this.pending.delete(id)) return
        clearTimeout(timer)
        resolve(null)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        resolve: (p) => {
          signal.removeEventListener('abort', onAbort)
          resolve(p)
        },
        timer
      })
      try {
        this.proc?.stdin.write(payload)
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        signal.removeEventListener('abort', onAbort)
        this.log.warn('failed to write synth request:', (err as Error).message)
        resolve(null)
      }
    })

    if (!wavPath || signal.aborted) {
      if (wavPath) await rm(wavPath, { force: true }).catch(() => undefined)
      return null
    }
    try {
      const wav = await readFile(wavPath)
      return { wav, sampleRate: 24_000 }
    } catch (err) {
      this.log.warn('could not read synthesized wav:', (err as Error).message)
      return null
    } finally {
      await rm(wavPath, { force: true }).catch(() => undefined)
    }
  }

  stop(): void {
    // Fail every in-flight request; the worker keeps its loaded model.
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer)
      p.resolve(null)
      this.pending.delete(id)
    }
  }

  async unload(): Promise<void> {
    const proc = this.proc
    if (proc) {
      try {
        proc.stdin.write(JSON.stringify({ cmd: 'quit' }) + '\n')
      } catch {
        /* ignore */
      }
      try {
        proc.kill()
      } catch {
        /* ignore */
      }
    }
    this.proc = null
    this.readyPromise = null
    this.rejectAll()
    if (this.dir) {
      await rm(this.dir, { recursive: true, force: true }).catch(() => undefined)
      this.dir = null
    }
  }

  // ── worker lifecycle ──────────────────────────────────────────────────────
  private ensureReady(): Promise<boolean> {
    if (this.readyPromise) return this.readyPromise
    this.readyPromise = this.spawn()
    return this.readyPromise
  }

  private async spawn(): Promise<boolean> {
    const py = await python()
    if (!py) {
      this.unavailable = true
      return false
    }
    try {
      if (!this.dir) this.dir = await mkdtemp(join(tmpdir(), `codexa-${this.id}-`))
      const scriptPath = join(this.dir, 'worker.py')
      await writeFile(scriptPath, this.workerScript(), 'utf8')
      const proc = spawn(py, ['-u', scriptPath], { env: { ...voiceEnv(), ...this.envExtra() } })
      this.proc = proc
      return await this.awaitReady(proc)
    } catch (err) {
      this.log.warn('could not start worker:', (err as Error).message)
      this.unavailable = true
      return false
    }
  }

  private awaitReady(proc: ChildProcessWithoutNullStreams): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false
      let readyTimer: NodeJS.Timeout | null = null
      const done = (ready: boolean, latch = true): void => {
        if (settled) return
        settled = true
        if (readyTimer) {
          clearTimeout(readyTimer)
          readyTimer = null
        }
        if (!ready && latch) this.unavailable = true
        resolve(ready)
      }

      // An async stdin error (EPIPE after the worker dies) is not covered by the
      // synchronous try/catch around write() and would otherwise crash the main
      // process — swallow it here.
      proc.stdin.on('error', (err) => this.log.warn('worker stdin error:', err.message))

      proc.stdout.setEncoding('utf8')
      proc.stdout.on('data', (chunk: string) => {
        this.stdoutBuf += chunk
        let nl: number
        while ((nl = this.stdoutBuf.indexOf('\n')) >= 0) {
          const line = this.stdoutBuf.slice(0, nl).trim()
          this.stdoutBuf = this.stdoutBuf.slice(nl + 1)
          if (line) this.onLine(line, done)
        }
        // Worker replies are short one-line JSON. A newline-less flood would
        // otherwise grow this buffer without bound — discard it.
        if (this.stdoutBuf.length > 1024 * 1024) {
          this.log.warn('worker stdout line exceeded 1 MiB without a newline — discarding')
          this.stdoutBuf = ''
        }
      })
      proc.stderr.setEncoding('utf8')
      proc.stderr.on('data', (chunk: string) => {
        this.stderrTail = (this.stderrTail + chunk).slice(-4_000)
      })
      proc.on('error', (err) => {
        this.log.warn('worker spawn error:', err.message)
        done(false)
        this.rejectAll()
      })
      proc.on('exit', (code) => {
        // Ignore the exit of a worker we've already replaced (kill() nulls
        // this.proc): otherwise this stale handler would reject the NEW
        // worker's pending requests and reset its readyPromise.
        if (this.proc !== proc) return
        if (!settled && code !== 0) {
          this.log.warn(`worker unavailable (exit ${code}). Details:\n${this.stderrTail.trim() || '(no output)'}`)
        }
        this.proc = null
        done(false)
        this.rejectAll()
        // Allow a future spawn only if we never became ready (transient crash).
        if (settled && !this.unavailable) this.readyPromise = null
      })

      readyTimer = setTimeout(() => {
        this.log.warn('worker ready timed out; killing worker')
        try {
          proc.kill('SIGKILL')
        } catch {
          /* ignore */
        }
        // A ready-TIMEOUT isn't proof the engine is unusable (a slow first-run
        // model download can exceed it) — don't latch `unavailable`; allow a
        // later initialize() to respawn and retry.
        this.readyPromise = null
        done(false, false)
      }, this.readyTimeoutMs)
    })
  }

  private onLine(line: string, ready: (ok: boolean) => void): void {
    let msg: { ready?: boolean; id?: string; ok?: boolean; out?: string; error?: string }
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (msg.ready) {
      this.log.info(`${this.id} worker ready`)
      ready(true)
      return
    }
    if (!msg.id) return
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    clearTimeout(p.timer)
    if (msg.ok && msg.out) p.resolve(msg.out)
    else {
      if (msg.error && msg.error !== 'no-speakable' && msg.error !== 'empty text') {
        this.log.warn(`${this.id} synth failed:`, msg.error)
      }
      p.resolve(null)
    }
  }

  private rejectAll(): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.resolve(null)
    }
    this.pending.clear()
  }

  private kill(): void {
    const proc = this.proc
    this.proc = null
    this.readyPromise = null
    this.rejectAll()
    if (proc) {
      // Detach listeners BEFORE killing so the old worker's async exit/error
      // can't fire against the replacement worker.
      try { proc.stdout?.removeAllListeners(); proc.stderr?.removeAllListeners(); proc.removeAllListeners() } catch { /* ignore */ }
      try {
        proc.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    }
  }
}

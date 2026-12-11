import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { swallow } from '@shared/swallow'
import { writeFile, readFile, rm, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import crypto from 'node:crypto'
import { createLogger } from '@shared/logger'
import type { VoiceOption } from '@shared/types'
import type { TTSPlugin, SynthParams, SynthAudio } from '../runtime/types'
import { prosodyFor } from '../runtime/EmotionAnalyzer'
import { python, voiceEnv } from './pythonRuntime'

/**
 * The throwaway utterance used to force a full model load. Short (so warm-up is
 * quick) but genuinely pronounceable — a punctuation-only string is rejected by
 * every worker's `no-speakable` guard and would warm nothing.
 */
const WARMUP_TEXT = 'Ready.'
/** Consecutive malformed stdout lines before treating the worker stream as desynced. */
export const MAX_MALFORMED_STDOUT_LINES = 5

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

  /**
   * Optional hook: inspect the worker's `{"ready":true, …}` line.
   *
   * Exists so an engine can report what it actually has rather than the app
   * guessing. An engine whose speaker set depends on the checkpoint that was
   * downloaded would drift from a hardcoded list, so the worker can enumerate
   * what it really has and hand it over here.
   */
  protected onReady(_msg: Record<string, unknown>): void {
    /* engines that need nothing from the ready line ignore it */
  }

  abstract listVoices(): VoiceOption[]
  abstract defaultVoice(): string

  private readonly log = createLogger(`voice:${this.constructor.name}`)
  private proc: ChildProcessWithoutNullStreams | null = null
  private readyPromise: Promise<boolean> | null = null
  private readonly pending = new Map<string, { resolve: (p: string | null) => void; timer: NodeJS.Timeout }>()
  private stdoutBuf = ''
  private stderrTail = ''
  private malformedLines = 0
  private unavailable = false
  private dir: string | null = null
  private idleTimer: NodeJS.Timeout | null = null
  private readonly idleTimeoutMs: number = 180_000

  private armIdleTimer(): void {
    this.clearIdleTimer()
    if (this.pending.size === 0 && this.proc) {
      this.idleTimer = setTimeout(() => {
        this.log.info(`${this.id} idle timeout reached — unloading worker to free resources`)
        void this.unload()
      }, this.idleTimeoutMs)
      this.idleTimer.unref?.()
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  async initialize(): Promise<boolean> {
    if (this.unavailable) return false
    return this.ensureReady()
  }

  /**
   * Fully load the model by performing ONE real, throwaway synthesis.
   *
   * A worker's `{"ready":true}` line only proves the interpreter imported its
   * dependencies. Kokoro (and any engine that builds its graph lazily) then does
   * the actual multi-second model construction inside the FIRST synth request —
   * which is why the first spoken sentence of a session used to arrive 3–15 s
   * after the user stopped talking, as unexplained silence.
   *
   * Driving a genuine `generate()` here is deliberate: it exercises the exact
   * path a real utterance takes (pipeline construction → inference → WAV write),
   * so nothing heavy is left to discover later. Uniform across every worker-based
   * engine with no per-engine Python changes. Idempotent — a second call hits an
   * already-loaded model and returns in milliseconds.
   */
  async warmup(signal: AbortSignal): Promise<boolean> {
    if (this.unavailable || signal.aborted) return false
    const startedAt = Date.now()
    if (!(await this.ensureReady())) return false
    try {
      const audio = await this.generate(
        WARMUP_TEXT,
        { voice: this.defaultVoice(), speed: 1, noise: 0.667, emotion: 'neutral', prosody: prosodyFor('neutral') },
        signal
      )
      const ms = Date.now() - startedAt
      if (audio) this.log.info(`${this.id} warm in ${ms}ms — first spoken sentence will not pay the model load`)
      else this.log.warn(`${this.id} warmup produced no audio after ${ms}ms`)
      this.armIdleTimer()
      return audio !== null
    } catch (err) {
      // Warmup is an optimization: a failure must never break voice, but it must
      // be visible, because the symptom otherwise is just "the first reply is slow".
      this.log.warn(`${this.id} warmup failed (first utterance will pay the model load):`, err)
      this.armIdleTimer()
      return false
    }
  }

  async generate(text: string, params: SynthParams, signal: AbortSignal): Promise<SynthAudio | null> {
    if (this.unavailable || signal.aborted) return null
    this.clearIdleTimer()
    const ready = await this.ensureReady()
    if (!ready || !this.proc || !this.dir) {
      this.armIdleTimer()
      return null
    }

    const id = crypto.randomUUID()
    const out = join(this.dir, `${id}.wav`)
    const payload = JSON.stringify(this.buildRequest(id, text, params, out)) + '\n'

    try {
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
        // Clean up `out`, the path we ASKED the worker to write, not just the path it
        // told us about. An abort or a synth timeout resolves `wavPath` as null while
        // the worker may already have produced (or be about to produce) the file — so
        // keying cleanup on `wavPath` leaked one WAV per cancelled utterance into the
        // temp dir, forever. `out` is deterministic, so it is always removable.
        await rm(out, { force: true }).catch((err) => swallow(err, 'voice.tts_clip_cleanup_failed', { engine: this.id }))
        if (wavPath && wavPath !== out) {
          await rm(wavPath, { force: true }).catch((err) =>
            swallow(err, 'voice.tts_clip_cleanup_failed', { engine: this.id })
          )
        }
        return null
      }
      try {
        const wav = await readFile(wavPath)
        return { wav, sampleRate: 24_000 }
      } catch (err) {
        this.log.warn('could not read synthesized wav:', (err as Error).message)
        return null
      } finally {
        await rm(wavPath, { force: true }).catch((err) =>
          swallow(err, 'voice.tts_clip_cleanup_failed', { engine: this.id })
        )
      }
    } finally {
      this.armIdleTimer()
    }
  }

  stop(): void {
    this.clearIdleTimer()
    // Fail every in-flight request; the worker keeps its loaded model.
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer)
      p.resolve(null)
      this.pending.delete(id)
    }
    this.armIdleTimer()
  }

  async unload(): Promise<void> {
    this.clearIdleTimer()
    const proc = this.proc
    if (proc) {
      try {
        proc.stdin.write(JSON.stringify({ cmd: 'quit' }) + '\n')
      } catch (err) {
        swallow(err, 'voice.tts_worker_quit_write_failed', { engine: this.id })
      }
      try {
        proc.kill()
      } catch (err) {
        swallow(err, 'voice.tts_worker_kill_failed', { engine: this.id })
      }
    }
    this.proc = null
    this.readyPromise = null
    this.rejectAll()
    if (this.dir) {
      await rm(this.dir, { recursive: true, force: true }).catch((err) =>
        swallow(err, 'voice.tts_workdir_cleanup_failed', { engine: this.id })
      )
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
      // RESET the line buffer for the new worker. It is an instance field shared
      // across respawns, so a partial line left by the previous worker (killed
      // mid-write on a crash or a timeout) was prepended to the new worker's first
      // output — corrupting its `ready` line into something unparseable. The plugin
      // then waited out the full ready timeout and reported voice as unavailable,
      // for 60–90 seconds, because of a few stale bytes.
      this.stdoutBuf = ''
      this.malformedLines = 0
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
        } catch (err) {
          swallow(err, 'voice.tts_worker_ready_timeout_kill_failed', { engine: this.id })
        }
        // A ready-TIMEOUT isn't proof the engine is unusable (a slow first-run
        // model download can exceed it) — don't latch `unavailable`; allow a
        // later initialize() to respawn and retry.
        this.readyPromise = null
        done(false, false)
      }, this.readyTimeoutMs)
    })
  }

  protected onLine(line: string, ready: (ok: boolean) => void): void {
    let msg: { ready?: boolean; id?: string; ok?: boolean; out?: string; error?: string }
    try {
      const parsed: unknown = JSON.parse(line)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('non-object JSON payload')
      }
      msg = parsed as typeof msg
    } catch (err) {
      this.malformedLines += 1
      this.log.warn(
        `${this.id} malformed stdout line (${this.malformedLines}/${MAX_MALFORMED_STDOUT_LINES}): ${line.slice(0, 120)}`
      )
      swallow(err, 'voice.tts_worker_stdout_malformed', {
        engine: this.id,
        count: this.malformedLines
      })
      if (this.malformedLines >= MAX_MALFORMED_STDOUT_LINES) {
        this.log.warn(`${this.id} stdout stream desynced after ${this.malformedLines} malformed lines — failing fast`)
        ready(false)
        this.kill()
      }
      return
    }
    this.malformedLines = 0
    if (msg.ready) {
      this.log.info(`${this.id} worker ready`)
      try {
        this.onReady(msg as Record<string, unknown>)
      } catch (err) {
        // A bad ready payload must not stop the worker from being usable.
        this.log.warn(`${this.id} onReady hook threw:`, err)
      }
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
    this.armIdleTimer()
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
    // Discard whatever partial line the dying worker left behind, so it cannot be
    // prepended to the next worker's first output. Cleared on spawn as well —
    // both ends, because a kill without a respawn should not leave state either.
    this.stdoutBuf = ''
    this.malformedLines = 0
    this.rejectAll()
    if (proc) {
      // Detach listeners BEFORE killing so the old worker's async exit/error
      // can't fire against the replacement worker.
      try {
        proc.stdout?.removeAllListeners()
        proc.stderr?.removeAllListeners()
        proc.removeAllListeners()
      } catch (err) {
        swallow(err, 'voice.tts_worker_listener_cleanup_failed', { engine: this.id })
      }
      try {
        proc.kill('SIGKILL')
      } catch (err) {
        swallow(err, 'voice.tts_worker_force_kill_failed', { engine: this.id })
      }
    }
  }
}

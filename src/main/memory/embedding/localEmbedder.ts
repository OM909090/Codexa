import { spawn } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import crypto from 'node:crypto'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { python, voiceEnv } from '../../voice/plugins/pythonRuntime'
import { PARENT_WATCHDOG } from '../../voice/plugins/workerPrelude'

const log = createLogger('memory:embedder')

/** Default LOCAL embedding model — small, ONNX, no torch, ~130 MB, 384-dim.
 *  Overridable via CODEXA_EMBED_MODEL. fastembed downloads it once, then runs
 *  fully offline. NEVER a cloud/provider model. */
export const DEFAULT_EMBED_MODEL = process.env.CODEXA_EMBED_MODEL || 'BAAI/bge-small-en-v1.5'

/**
 * Who is waiting on an embedding.
 *
 *  - `interactive` — a user turn is blocked on it (query embedding for recall).
 *    Always dispatched before background work and never starved by it.
 *  - `background`  — indexing (knowledge fabric backfill, vector-cache fills,
 *    the LightRAG bridge). Runs whenever nothing interactive is waiting.
 */
export type EmbedPriority = 'interactive' | 'background'

export interface EmbedRequestOptions {
  priority?: EmbedPriority
  /** Abort a request that has not produced vectors yet. A QUEUED request is
   *  dropped without ever reaching the worker; an in-flight one resolves null
   *  for this caller (the worker finishes the sub-batch and moves on). */
  signal?: AbortSignal
}

export type EmbedderState = 'idle' | 'starting' | 'ready' | 'cooldown' | 'unavailable' | 'disposed'

/** Point-in-time health of the embedder, for diagnostics and the Knowledge UI. */
export interface EmbedderStatus {
  state: EmbedderState
  model: string
  /** Vector dimension reported by the loaded model (0 until it has loaded). */
  dim: number
  /** Texts waiting in the queues (not yet sent to the worker). */
  queuedTexts: number
  /** Jobs waiting, per priority. */
  queued: { interactive: number; background: number }
  busy: boolean
  consecutiveFailures: number
  restarts: number
  completedJobs: number
  failedJobs: number
  lastError?: string
  /** Epoch ms when a cooldown / unavailability window ends (auto-recovery). */
  retryAt?: number
}

// ── tuning ──────────────────────────────────────────────────────────────────

/** Longest text handed to the model. bge-small reads at most 512 tokens
 *  (≈2 000 English chars); anything longer is truncated by the model anyway, so
 *  cutting it here only saves pipe bandwidth and tokenizer work. */
export const MAX_TEXT_CHARS = 2_400
/** Texts per worker request, by priority. Small batches keep every request
 *  short, which is what lets an interactive query jump in between them. */
const BATCH_SIZE: Record<EmbedPriority, number> = { interactive: 16, background: 16 }
/** Per-request deadline = base + per-text allowance, capped. Started when the
 *  request is WRITTEN to the worker, never while it waits in the queue. */
const REQUEST_BASE_TIMEOUT_MS = 20_000
const REQUEST_PER_TEXT_MS = 1_000
const REQUEST_MAX_TIMEOUT_MS = 120_000
/** Model load / first-run download budget. */
const READY_TIMEOUT_MS = 180_000
/** How many times one job may be re-dispatched after a timeout/crash. */
const MAX_JOB_ATTEMPTS = 4
/** Consecutive failures that open the circuit breaker. */
const BREAKER_THRESHOLD = 3
const BASE_COOLDOWN_MS = 30_000
const MAX_COOLDOWN_MS = 10 * 60_000
/** Restart spacing between (non-breaker) failures: 1s, 2s, 4s … */
const RESTART_BASE_MS = 1_000
/** When the environment cannot run the model at all (fastembed not installed,
 *  no python, model will not load) re-probe after this long instead of latching
 *  the embedder dead for the whole process — so `npm run setup:embeddings`
 *  takes effect without restarting the app. */
const UNAVAILABLE_REPROBE_MS = 5 * 60_000
/** Queue bounds. Background work beyond this is refused (the caller retries on
 *  its next pass); interactive work is bounded separately. */
const MAX_BACKGROUND_QUEUED_TEXTS = 4_000
const MAX_INTERACTIVE_QUEUED_JOBS = 64

/**
 * Native thread-pool cap for the embed worker — ONE core by default.
 *
 * The embedder is mostly a BULK BACKGROUND job, so per-batch latency matters far
 * less than core saturation, which freezes the UI on the machine the user is
 * typing into. Both OpenMP/BLAS and ONNX Runtime's intra-op pool are capped (the
 * latter does NOT honor OMP_NUM_THREADS, so it is passed to fastembed as
 * `threads=`). Raise via CODEXA_EMBED_THREADS on a machine with cores to spare.
 */
export function clampEmbedThreads(raw: unknown): number {
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 1) return 1
  return Math.max(1, Math.min(16, Math.floor(n)))
}
const EMBED_THREADS = clampEmbedThreads(process.env.CODEXA_EMBED_THREADS)

/**
 * The Python worker: loads a fastembed model ONCE, then answers newline-
 * delimited JSON requests `{id, texts}` with `{id, ok, vectors:[[float]]}`.
 * Exits 3 if fastembed isn't installed, 4 if the model can't load, 5 if the
 * probe embed fails. A daemon watchdog hard-exits the worker if the parent
 * (Electron main) dies, so a model process can never orphan.
 */
const EMBED_WORKER_SCRIPT = `
import sys, json, os
${PARENT_WATCHDOG}
try:
    os.nice(19)
except Exception:
    pass
def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\\n"); sys.stdout.flush()
def main():
    try:
        import onnxruntime as _ort
        _orig_ort_session = _ort.InferenceSession
        def _no_spin_ort_session(*args, **kwargs):
            so = kwargs.get("sess_options")
            if so is None:
                so = _ort.SessionOptions()
                kwargs["sess_options"] = so
            try:
                so.add_session_config_entry("session.intra_op.allow_spinning", "0")
                so.add_session_config_entry("session.inter_op.allow_spinning", "0")
            except Exception:
                pass
            return _orig_ort_session(*args, **kwargs)
        _ort.InferenceSession = _no_spin_ort_session
    except Exception:
        pass
    try:
        from fastembed import TextEmbedding
    except Exception as e:
        sys.stderr.write("import-failed: " + repr(e) + "\\n"); sys.stderr.flush(); sys.exit(3)
    model_name = os.environ.get("CODEXA_EMBED_MODEL", "BAAI/bge-small-en-v1.5")
    try:
        threads = max(1, int(os.environ.get("CODEXA_EMBED_THREADS", "1") or 1))
    except Exception:
        threads = 1
    try:
        model = TextEmbedding(model_name=model_name, threads=threads)
    except Exception as e:
        sys.stderr.write("model-failed: " + repr(e) + "\\n"); sys.stderr.flush(); sys.exit(4)
    try:
        probe = list(model.embed(["probe"]))
        dim = int(len(probe[0])) if probe else 0
    except Exception as e:
        sys.stderr.write("probe-failed: " + repr(e) + "\\n"); sys.stderr.flush(); sys.exit(5)
    emit({"ready": True, "dim": dim, "model": model_name})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as e:
            sys.stderr.write("malformed-json-input: " + repr(e) + "\\n"); sys.stderr.flush()
            continue
        if req.get("cmd") == "quit":
            break
        rid = req.get("id")
        texts = req.get("texts") or []
        try:
            vecs = [list(map(float, v)) for v in model.embed(texts, batch_size=max(1, len(texts)))]
            emit({"id": rid, "ok": True, "vectors": vecs})
        except Exception as e:
            emit({"id": rid, "ok": False, "error": repr(e)})
if __name__ == "__main__":
    main()
`

// ── worker seam (injectable for tests) ──────────────────────────────────────

/** The running worker process, as the embedder sees it. */
export interface EmbedWorker {
  /** Write one request line. Returns false when the pipe is already gone. */
  send(line: string): boolean
  /** Hard-kill the process (idempotent). */
  kill(): void
}

export interface EmbedWorkerCallbacks {
  /** One complete stdout line (no trailing newline). */
  onLine(line: string): void
  /** The process ended. `code` is null when it was killed by a signal. */
  onExit(code: number | null, stderrTail: string): void
}

export type SpawnResult =
  | { ok: true; worker: EmbedWorker }
  | { ok: false; reason: string; permanent: boolean }

export type EmbedWorkerFactory = ((callbacks: EmbedWorkerCallbacks) => Promise<SpawnResult>) & {
  /** Release factory-owned resources (e.g. the temp script dir) at shutdown. */
  dispose?: () => void
}

export interface LocalEmbedderOptions {
  model?: string
  factory?: EmbedWorkerFactory
  now?: () => number
}

// ── internals ───────────────────────────────────────────────────────────────

interface Job {
  id: string
  texts: string[]
  priority: EmbedPriority
  /** Vectors produced so far (a job is served in sub-batches). */
  results: Float32Array[]
  /** Current sub-batch size; halved after every timeout. */
  batch: number
  attempts: number
  settled: boolean
  resolve: (v: Float32Array[] | null) => void
  detach?: () => void
}

interface InFlight {
  job: Job
  requestId: string
  count: number
  timer: ReturnType<typeof setTimeout>
  timeoutMs: number
  generation: number
}

/** Exit codes the worker script uses for "this machine cannot run the model". */
const PERMANENT_EXIT: Record<number, string> = {
  3: 'fastembed is not installed (run: npm run setup:embeddings)',
  4: 'the embedding model failed to load',
  5: 'the embedding model failed its probe'
}

/** Truncate one input to what the model can actually read. Pure. */
export function prepareEmbedText(text: string): string {
  const t = typeof text === 'string' ? text : String(text ?? '')
  return t.length > MAX_TEXT_CHARS ? t.slice(0, MAX_TEXT_CHARS) : t
}

/** Per-request deadline for a sub-batch of `n` texts. Pure. */
export function requestTimeoutMs(n: number): number {
  return Math.min(REQUEST_MAX_TIMEOUT_MS, REQUEST_BASE_TIMEOUT_MS + REQUEST_PER_TEXT_MS * Math.max(1, n))
}

/**
 * Persistent LOCAL embedding worker with a proper request scheduler.
 *
 * What the old version got wrong, and why "semantic recall" collapsed as soon as
 * there was real knowledge to index:
 *   1. Every request's 30 s timer started when it was QUEUED, while the worker
 *      answers strictly one request at a time — so a backlog of background
 *      batches timed out while merely waiting, each timeout killed the worker,
 *      and `rejectAll()` then failed EVERY pending request (including the query
 *      embedding the user's turn was blocked on). The respawn paid a cold model
 *      load and the cycle repeated.
 *   2. Background indexing and interactive queries shared one FIFO, so a user
 *      turn could wait behind hundreds of backfill texts.
 *   3. One failure latched `unavailable` for the life of the process.
 *
 * Now: one request in flight at a time, deadlines start at DISPATCH and scale
 * with batch size, interactive work always goes first (a background job yields
 * between sub-batches), a timed-out batch is split and retried instead of
 * dropped, a crash re-queues instead of rejecting, repeated failures open a
 * circuit breaker that recovers on its own, and "cannot run here" is re-probed
 * periodically. Every failure still degrades to `null` — callers fall back to
 * lexical retrieval and the chat is never affected.
 */
export class LocalEmbedder {
  readonly model: string
  private readonly factory: EmbedWorkerFactory
  private readonly now: () => number

  private worker: EmbedWorker | null = null
  private phase: 'down' | 'starting' | 'ready' = 'down'
  /** Bumped on every spawn/kill so late events from a dead worker are ignored. */
  private generation = 0
  private readyTimer: ReturnType<typeof setTimeout> | null = null
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private inFlight: InFlight | null = null
  private readonly queues: Record<EmbedPriority, Job[]> = { interactive: [], background: [] }
  private dim = 0
  private disposed = false

  // breaker / health
  private consecutiveFailures = 0
  private cooldownMs = 0
  private cooldownUntil = 0
  private unavailableUntil = 0
  private restartAt = 0
  private lastError: string | undefined
  private starts = 0
  private completedJobs = 0
  private failedJobs = 0

  constructor(opts: LocalEmbedderOptions = {}) {
    this.model = opts.model ?? DEFAULT_EMBED_MODEL
    this.now = opts.now ?? Date.now
    this.factory = opts.factory ?? pythonWorkerFactory(this.model)
  }

  /** Vector dimension reported by the loaded model (0 until loaded). */
  get dimension(): number {
    return this.dim
  }

  /** True while the embedder is refusing work (breaker open / cannot run here). */
  isUnavailable(): boolean {
    const t = this.now()
    return this.disposed || this.unavailableUntil > t || this.cooldownUntil > t
  }

  /** True only when the environment itself cannot run the model (not a transient
   *  breaker trip). This is what the "install the model" diagnostic keys off. */
  isPermanentlyUnavailable(): boolean {
    return this.unavailableUntil > this.now()
  }

  status(): EmbedderStatus {
    const t = this.now()
    let state: EmbedderState
    if (this.disposed) state = 'disposed'
    else if (this.unavailableUntil > t) state = 'unavailable'
    else if (this.cooldownUntil > t) state = 'cooldown'
    else if (this.phase === 'starting') state = 'starting'
    else if (this.phase === 'ready') state = 'ready'
    else state = 'idle'
    const retryAt = this.unavailableUntil > t ? this.unavailableUntil : this.cooldownUntil > t ? this.cooldownUntil : undefined
    return {
      state,
      model: this.model,
      dim: this.dim,
      queuedTexts: this.queuedTexts(),
      queued: { interactive: this.queues.interactive.length, background: this.queues.background.length },
      busy: this.inFlight !== null,
      consecutiveFailures: this.consecutiveFailures,
      restarts: Math.max(0, this.starts - 1),
      completedJobs: this.completedJobs,
      failedJobs: this.failedJobs,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(retryAt ? { retryAt } : {})
    }
  }

  /** Start the worker ahead of the first request (boot warm-up). Best-effort. */
  warm(): void {
    if (this.disposed || this.isUnavailable()) return
    if (this.phase === 'down' && !this.worker) void this.start()
  }

  /** Embed `texts` → one Float32 vector each, or null if unavailable/failed. */
  embed(texts: string[], opts: EmbedRequestOptions = {}): Promise<Float32Array[] | null> {
    if (texts.length === 0) return Promise.resolve([])
    if (this.disposed || this.isUnavailable()) return Promise.resolve(null)
    if (opts.signal?.aborted) return Promise.resolve(null)
    const priority: EmbedPriority = opts.priority ?? 'background'

    if (priority === 'background' && this.queuedTexts() + texts.length > MAX_BACKGROUND_QUEUED_TEXTS) {
      log.debug('background embed refused: queue full', { queued: this.queuedTexts(), incoming: texts.length })
      return Promise.resolve(null)
    }
    if (priority === 'interactive' && this.queues.interactive.length >= MAX_INTERACTIVE_QUEUED_JOBS) {
      return Promise.resolve(null)
    }

    return new Promise<Float32Array[] | null>((resolve) => {
      const job: Job = {
        id: crypto.randomUUID(),
        texts: texts.map(prepareEmbedText),
        priority,
        results: [],
        batch: BATCH_SIZE[priority],
        attempts: 0,
        settled: false,
        resolve
      }
      const signal = opts.signal
      if (signal) {
        const onAbort = (): void => this.abortJob(job)
        signal.addEventListener('abort', onAbort, { once: true })
        job.detach = () => signal.removeEventListener('abort', onAbort)
      }
      this.queues[priority].push(job)
      this.pump()
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearTimers()
    const inf = this.inFlight
    this.inFlight = null
    if (inf) {
      clearTimeout(inf.timer)
      this.settle(inf.job, null)
    }
    this.failAllQueued()
    const w = this.worker
    this.worker = null
    this.generation++
    if (w) {
      try {
        w.send(JSON.stringify({ cmd: 'quit' }) + '\n')
      } catch (err) {
        swallow(err, 'embedder.teardown_failed', { step: 'quit_write' })
      }
      try {
        w.kill()
      } catch (err) {
        swallow(err, 'embedder.teardown_failed', { step: 'kill' })
      }
    }
    try {
      this.factory.dispose?.()
    } catch (err) {
      swallow(err, 'embedder.teardown_failed', { step: 'factory_dispose' })
    }
  }

  // ── scheduling ────────────────────────────────────────────────────────────

  private queuedTexts(): number {
    let n = 0
    for (const q of [this.queues.interactive, this.queues.background]) {
      for (const j of q) n += j.texts.length - j.results.length
    }
    return n
  }

  private nextJob(): Job | undefined {
    return this.queues.interactive.shift() ?? this.queues.background.shift()
  }

  private hasQueued(): boolean {
    return this.queues.interactive.length > 0 || this.queues.background.length > 0
  }

  /** Drive the state machine: dispatch, start the worker, or wait. */
  private pump(): void {
    if (this.disposed || this.inFlight) return
    if (!this.hasQueued()) return
    if (this.isUnavailable()) {
      this.failAllQueued()
      return
    }
    if (this.phase === 'ready' && this.worker) {
      const job = this.nextJob()
      if (job) this.dispatch(job)
      return
    }
    if (this.phase === 'starting') return // `ready` will pump
    // phase === 'down'
    const wait = this.restartAt - this.now()
    if (wait > 0) {
      if (!this.restartTimer) {
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null
          this.pump()
        }, wait)
        this.restartTimer.unref?.()
      }
      return
    }
    void this.start()
  }

  private dispatch(job: Job): void {
    const worker = this.worker
    if (!worker) {
      this.queues[job.priority].unshift(job)
      return
    }
    const offset = job.results.length
    const slice = job.texts.slice(offset, offset + Math.max(1, job.batch))
    const requestId = crypto.randomUUID()
    const timeoutMs = requestTimeoutMs(slice.length)
    const generation = this.generation
    const timer = setTimeout(() => this.onRequestTimeout(generation, requestId), timeoutMs)
    timer.unref?.()
    this.inFlight = { job, requestId, count: slice.length, timer, timeoutMs, generation }
    const ok = worker.send(JSON.stringify({ id: requestId, texts: slice }) + '\n')
    if (!ok) {
      clearTimeout(timer)
      this.inFlight = null
      this.onWorkerLost('failed to write to the embed worker', null)
      // The job never reached the worker; put it back untouched.
      this.requeue(job, false)
      this.pump()
    }
  }

  private onLine(generation: number, line: string): void {
    if (generation !== this.generation) return
    let msg: { ready?: boolean; dim?: number; model?: string; id?: string; ok?: boolean; vectors?: number[][]; error?: string }
    try {
      msg = JSON.parse(line)
    } catch (err) {
      log.warn('embedder emitted malformed JSON protocol line', { preview: line.slice(0, 160), err })
      const inf = this.inFlight
      if (inf) {
        clearTimeout(inf.timer)
        this.inFlight = null
        this.lastError = 'embedder emitted malformed JSON protocol line'
        this.requeue(inf.job, true)
        this.pump()
      }
      return
    }
    if (msg.ready) {
      if (this.readyTimer) clearTimeout(this.readyTimer)
      this.readyTimer = null
      this.phase = 'ready'
      this.dim = typeof msg.dim === 'number' ? msg.dim : 0
      log.info(`embedder ready (model=${msg.model ?? this.model}, dim=${this.dim})`)
      this.pump()
      return
    }
    const inf = this.inFlight
    if (!inf || !msg.id || msg.id !== inf.requestId) return
    clearTimeout(inf.timer)
    this.inFlight = null
    const job = inf.job

    const vectors = msg.ok && Array.isArray(msg.vectors) ? msg.vectors : null
    if (!vectors || vectors.length !== inf.count) {
      // A Python-side exception (memory pressure on a batch, a pathological
      // input). Not a dead worker: retry smaller, and give up on the job only
      // once it cannot be split any further.
      const why = msg.error ? `embed failed: ${msg.error}` : 'embed returned the wrong number of vectors'
      log.warn(why)
      this.lastError = why
      if (job.batch > 1 && job.attempts < MAX_JOB_ATTEMPTS) this.requeue(job, true)
      else this.settle(job, null)
      this.pump()
      return
    }

    for (const v of vectors) job.results.push(Float32Array.from(v))
    this.noteSuccess()
    if (job.results.length >= job.texts.length) {
      this.settle(job, job.results)
    } else if (job.settled) {
      // Aborted mid-way: drop the rest.
    } else if (job.priority === 'background' && this.queues.interactive.length > 0) {
      // YIELD: an interactive request is waiting. Park the rest of this
      // background job at the head of its queue and serve the query first.
      this.queues.background.unshift(job)
    } else {
      this.queues[job.priority].unshift(job)
    }
    this.pump()
  }

  private onRequestTimeout(generation: number, requestId: string): void {
    const inf = this.inFlight
    if (!inf || inf.generation !== generation || inf.requestId !== requestId) return
    this.inFlight = null
    log.warn(`embed of ${inf.count} text(s) timed out after ${Math.round(inf.timeoutMs / 1000)}s; restarting worker`)
    // The worker is wedged on this batch — kill it (late output is ignored via
    // the generation bump). Every OTHER queued job stays queued.
    this.killWorker()
    this.phase = 'down'
    this.requeue(inf.job, true)
    this.noteFailure('embed timed out', false)
    this.pump()
  }

  /** Put a job back at the head of its queue, optionally halving its batch. */
  private requeue(job: Job, afterFailure: boolean): void {
    if (job.settled) return
    if (afterFailure) {
      job.attempts++
      if (job.attempts > MAX_JOB_ATTEMPTS) {
        this.settle(job, null)
        return
      }
      job.batch = Math.max(1, Math.floor(job.batch / 2))
    }
    this.queues[job.priority].unshift(job)
  }

  private abortJob(job: Job): void {
    if (job.settled) return
    for (const q of [this.queues.interactive, this.queues.background]) {
      const i = q.indexOf(job)
      if (i >= 0) q.splice(i, 1)
    }
    // An in-flight job keeps its slot until the worker answers (the worker cannot
    // be interrupted mid-batch); its result is simply discarded.
    this.settle(job, null)
  }

  private settle(job: Job, value: Float32Array[] | null): void {
    if (job.settled) return
    job.settled = true
    job.detach?.()
    if (value) this.completedJobs++
    else this.failedJobs++
    try {
      job.resolve(value)
    } catch (err) {
      swallow(err, 'embedder.resolve_failed')
    }
  }

  private failAllQueued(): void {
    for (const p of ['interactive', 'background'] as const) {
      const q = this.queues[p]
      this.queues[p] = []
      for (const job of q) this.settle(job, null)
    }
  }

  // ── lifecycle ───────────────────────────────────────────────────────────

  private async start(): Promise<void> {
    if (this.disposed || this.phase !== 'down' || this.worker) return
    this.phase = 'starting'
    this.starts++
    const generation = ++this.generation
    let res: SpawnResult
    try {
      res = await this.factory({
        onLine: (line) => this.onLine(generation, line),
        onExit: (code, tail) => this.onExit(generation, code, tail)
      })
    } catch (err) {
      res = { ok: false, reason: err instanceof Error ? err.message : String(err), permanent: false }
    }
    if (generation !== this.generation || this.disposed) {
      if (res.ok) res.worker.kill()
      return
    }
    if (!res.ok) {
      this.phase = 'down'
      log.warn(`could not start embedder: ${res.reason}`)
      this.noteFailure(res.reason, res.permanent)
      this.pump()
      return
    }
    this.worker = res.worker
    this.readyTimer = setTimeout(() => {
      this.readyTimer = null
      if (generation !== this.generation || this.phase !== 'starting') return
      log.warn('embedder model load timed out; killing worker')
      this.killWorker()
      this.phase = 'down'
      // A slow first-run download is not proof the machine can't run the model.
      this.noteFailure('model load timed out', false)
      this.pump()
    }, READY_TIMEOUT_MS)
    this.readyTimer.unref?.()
  }

  private onExit(generation: number, code: number | null, stderrTail: string): void {
    if (generation !== this.generation) return
    const permanentReason = code !== null ? PERMANENT_EXIT[code] : undefined
    const detail = stderrTail.trim().split('\n').slice(-3).join(' | ')
    if (permanentReason) {
      log.warn(`embedder unavailable: ${permanentReason}${detail ? ` (${detail})` : ''}`)
    } else {
      log.warn(`embed worker exited (code ${code ?? 'signal'})${detail ? `: ${detail}` : ''}`)
    }
    this.onWorkerLost(permanentReason ?? `embed worker exited (code ${code ?? 'signal'})`, permanentReason ? true : false)
    this.pump()
  }

  /** The worker is gone: re-queue the in-flight job and record the failure. */
  private onWorkerLost(reason: string, permanent: boolean | null): void {
    if (this.readyTimer) clearTimeout(this.readyTimer)
    this.readyTimer = null
    this.worker = null
    this.phase = 'down'
    this.generation++
    const inf = this.inFlight
    this.inFlight = null
    if (inf) {
      clearTimeout(inf.timer)
      this.requeue(inf.job, true)
    }
    this.noteFailure(reason, permanent === true)
  }

  private killWorker(): void {
    const w = this.worker
    this.worker = null
    this.generation++
    if (this.readyTimer) clearTimeout(this.readyTimer)
    this.readyTimer = null
    if (w) {
      try {
        w.kill()
      } catch (err) {
        swallow(err, 'embedder.teardown_failed', { step: 'kill' })
      }
    }
  }

  private noteFailure(reason: string, permanent: boolean): void {
    this.lastError = reason
    const t = this.now()
    if (permanent) {
      this.unavailableUntil = t + UNAVAILABLE_REPROBE_MS
      this.failAllQueued()
      return
    }
    this.consecutiveFailures++
    if (this.consecutiveFailures >= BREAKER_THRESHOLD) {
      this.cooldownMs = Math.min(MAX_COOLDOWN_MS, this.cooldownMs > 0 ? this.cooldownMs * 2 : BASE_COOLDOWN_MS)
      this.cooldownUntil = t + this.cooldownMs
      // Half-open after the cooldown: the next request restarts the worker, and
      // the counter stays at the threshold so one more failure re-opens it.
      this.consecutiveFailures = BREAKER_THRESHOLD - 1
      log.warn(`embedder paused for ${Math.round(this.cooldownMs / 1000)}s after repeated failures (${reason}); recall uses the lexical fallback meanwhile`)
      this.failAllQueued()
      return
    }
    this.restartAt = t + RESTART_BASE_MS * 2 ** Math.max(0, this.consecutiveFailures - 1)
  }

  private noteSuccess(): void {
    if (this.consecutiveFailures > 0 || this.cooldownMs > 0 || this.unavailableUntil > 0) {
      log.info('embedder recovered')
    }
    this.consecutiveFailures = 0
    this.cooldownMs = 0
    this.cooldownUntil = 0
    this.unavailableUntil = 0
    this.restartAt = 0
    this.lastError = undefined
  }

  private clearTimers(): void {
    if (this.readyTimer) clearTimeout(this.readyTimer)
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.readyTimer = null
    this.restartTimer = null
  }
}

// ── default worker: the fastembed Python process ─────────────────────────────

function pythonWorkerFactory(model: string): EmbedWorkerFactory {
  let dir: string | null = null
  const factory: EmbedWorkerFactory = async (cb) => {
    const py = await python()
    if (!py) return { ok: false, reason: 'no python interpreter (run: npm run setup:embeddings)', permanent: true }
    try {
      if (!dir) dir = await mkdtemp(join(tmpdir(), 'codexa-embed-'))
      const scriptPath = join(dir, 'embed_worker.py')
      await writeFile(scriptPath, EMBED_WORKER_SCRIPT, 'utf8')
      const threads = String(EMBED_THREADS)
      const proc = spawn(py, ['-u', scriptPath], {
        env: {
          ...voiceEnv(),
          CODEXA_EMBED_MODEL: model,
          CODEXA_EMBED_THREADS: threads,
          OMP_NUM_THREADS: threads,
          MKL_NUM_THREADS: threads,
          OPENBLAS_NUM_THREADS: threads,
          NUMEXPR_NUM_THREADS: threads
        }
      })
      let stdoutBuf = ''
      let stderrTail = ''
      let exited = false
      proc.stdin.on('error', (err) => log.debug('embedder stdin error:', err.message))
      proc.stdout.setEncoding('utf8')
      proc.stdout.on('data', (chunk: string) => {
        stdoutBuf += chunk
        let nl: number
        while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, nl).trim()
          stdoutBuf = stdoutBuf.slice(nl + 1)
          if (line) cb.onLine(line)
        }
        if (stdoutBuf.length > 48 * 1024 * 1024) {
          log.warn('embedder stdout line exceeded 48 MiB without newline — discarding')
          stdoutBuf = ''
        }
      })
      proc.stderr.setEncoding('utf8')
      proc.stderr.on('data', (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-4_000)
      })
      const finish = (code: number | null): void => {
        if (exited) return
        exited = true
        cb.onExit(code, stderrTail)
      }
      proc.on('error', (err) => {
        stderrTail = `${stderrTail}\nspawn error: ${err.message}`.slice(-4_000)
        finish(-1)
      })
      proc.on('exit', (code) => finish(code))
      const worker: EmbedWorker = {
        send(line: string): boolean {
          if (exited || !proc.stdin.writable) return false
          try {
            proc.stdin.write(line)
            return true
          } catch (err) {
            void err
            return false
          }
        },
        kill(): void {
          try {
            proc.stdout.removeAllListeners('data')
            proc.kill('SIGKILL')
          } catch (err) {
            swallow(err, 'embedder.teardown_failed', { step: 'sigkill' })
          }
        }
      }
      return { ok: true, worker }
    } catch (err) {
      return { ok: false, reason: `could not spawn the embed worker: ${(err as Error).message}`, permanent: false }
    }
  }
  factory.dispose = () => {
    const d = dir
    dir = null
    if (d) void rm(d, { recursive: true, force: true }).catch((err) => swallow(err, 'embedder.tempdir_cleanup_failed', { dir: d }))
  }
  return factory
}

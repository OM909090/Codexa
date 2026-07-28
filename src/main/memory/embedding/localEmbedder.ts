import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import crypto from 'node:crypto'
import { createLogger } from '@shared/logger'
import { python, voiceEnv } from '../../voice/plugins/pythonRuntime'
import { PARENT_WATCHDOG } from '../../voice/plugins/workerPrelude'
import { swallow } from '@shared/swallow'

const log = createLogger('memory:embedder')

/** Default LOCAL embedding model — small, ONNX, no torch, ~130 MB, 384-dim.
 *  Overridable via CODEXA_EMBED_MODEL. fastembed downloads it once, then runs
 *  fully offline. NEVER a cloud/provider model. */
export const DEFAULT_EMBED_MODEL = process.env.CODEXA_EMBED_MODEL || 'BAAI/bge-small-en-v1.5'

/** Per-embed-request timeout. The first request also covers a cold model load,
 *  so readiness has its own (larger) budget below. */
const EMBED_TIMEOUT_MS = 30_000
/** Model load / first-run download budget. */
const READY_TIMEOUT_MS = 180_000

/**
 * The Python worker: loads a fastembed model ONCE, then answers newline-
 * delimited JSON requests `{id, texts}` with `{id, ok, vectors:[[float]]}`.
 * Exits 3 if fastembed isn't installed, 4 if the model can't load, 5 if the
 * probe embed fails — each latches the embedder UNAVAILABLE so the app silently
 * falls back to lexical recall. A daemon watchdog hard-exits the worker if the
 * parent (Electron main) dies, so a model process can never orphan.
 */
const EMBED_WORKER_SCRIPT = `
import sys, json, os
${PARENT_WATCHDOG}
def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\\n"); sys.stdout.flush()
def main():
    try:
        from fastembed import TextEmbedding
    except Exception as e:
        sys.stderr.write("import-failed: " + repr(e) + "\\n"); sys.stderr.flush(); sys.exit(3)
    model_name = os.environ.get("CODEXA_EMBED_MODEL", "BAAI/bge-small-en-v1.5")
    try:
        model = TextEmbedding(model_name=model_name)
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
        except Exception:
            continue
        if req.get("cmd") == "quit":
            break
        rid = req.get("id")
        texts = req.get("texts") or []
        try:
            vecs = [list(map(float, v)) for v in model.embed(texts)]
            emit({"id": rid, "ok": True, "vectors": vecs})
        except Exception as e:
            emit({"id": rid, "ok": False, "error": repr(e)})
if __name__ == "__main__":
    main()
`

interface Pending {
  resolve: (v: Float32Array[] | null) => void
  timer: NodeJS.Timeout
}

/**
 * Persistent local embedding worker. Lazily spawns the Python model process on
 * first {@link embed}; every failure mode degrades to `null` (never throws) so
 * the caller falls back to lexical retrieval and the chat is never affected.
 */
export class LocalEmbedder {
  readonly model = DEFAULT_EMBED_MODEL
  private proc: ChildProcessWithoutNullStreams | null = null
  private readyPromise: Promise<boolean> | null = null
  private readonly pending = new Map<string, Pending>()
  private stdoutBuf = ''
  private stderrTail = ''
  private unavailable = false
  private dim = 0
  private dir: string | null = null

  /** True once a model has loaded and reported ready. */
  get dimension(): number {
    return this.dim
  }

  /** Embed `texts` → one Float32 vector each, or null if unavailable/failed. */
  async embed(texts: string[]): Promise<Float32Array[] | null> {
    if (this.unavailable || texts.length === 0) return texts.length === 0 ? [] : null
    const ready = await this.ensureReady()
    if (!ready || !this.proc) return null
    const id = crypto.randomUUID()
    const payload = JSON.stringify({ id, texts }) + '\n'
    return new Promise<Float32Array[] | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        log.warn('embed timed out; restarting worker')
        this.kill()
        resolve(null)
      }, EMBED_TIMEOUT_MS)
      this.pending.set(id, { resolve, timer })
      try {
        this.proc?.stdin.write(payload)
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        log.warn('failed to write embed request:', (err as Error).message)
        resolve(null)
      }
    })
  }

  dispose(): void {
    const proc = this.proc
    if (proc) {
      // Teardown of a worker that is already dying. Counted under ONE context so
      // a worker that never shuts down cleanly is visible as a number.
      try {
        proc.stdin.write(JSON.stringify({ cmd: 'quit' }) + '\n')
      } catch (err) {
        swallow(err, 'embedder.teardown_failed', { step: 'quit_write' })
      }
      try {
        proc.kill()
      } catch (err) {
        swallow(err, 'embedder.teardown_failed', { step: 'kill' })
      }
    }
    this.proc = null
    this.readyPromise = null
    this.rejectAll()
    if (this.dir) {
      const dir = this.dir
      void rm(dir, { recursive: true, force: true }).catch((err) =>
        swallow(err, 'embedder.tempdir_cleanup_failed', { dir })
      )
      this.dir = null
    }
  }

  // ── lifecycle ───────────────────────────────────────────────────────────────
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
      if (!this.dir) this.dir = await mkdtemp(join(tmpdir(), 'codexa-embed-'))
      const scriptPath = join(this.dir, 'embed_worker.py')
      await writeFile(scriptPath, EMBED_WORKER_SCRIPT, 'utf8')
      const proc = spawn(py, ['-u', scriptPath], {
        env: { ...voiceEnv(), CODEXA_EMBED_MODEL: this.model }
      })
      this.proc = proc
      return await this.awaitReady(proc)
    } catch (err) {
      log.warn('could not start embedder:', (err as Error).message)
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
        if (readyTimer) clearTimeout(readyTimer)
        if (!ready && latch) this.unavailable = true
        resolve(ready)
      }

      proc.stdin.on('error', (err) => log.warn('embedder stdin error:', err.message))
      proc.stdout.setEncoding('utf8')
      proc.stdout.on('data', (chunk: string) => {
        this.stdoutBuf += chunk
        let nl: number
        while ((nl = this.stdoutBuf.indexOf('\n')) >= 0) {
          const line = this.stdoutBuf.slice(0, nl).trim()
          this.stdoutBuf = this.stdoutBuf.slice(nl + 1)
          if (line) this.onLine(line, done)
        }
        // Vector responses are larger than voice status lines; cap generously.
        if (this.stdoutBuf.length > 48 * 1024 * 1024) {
          log.warn('embedder stdout line exceeded 48 MiB without newline — discarding')
          this.stdoutBuf = ''
        }
      })
      proc.stderr.setEncoding('utf8')
      proc.stderr.on('data', (chunk: string) => {
        this.stderrTail = (this.stderrTail + chunk).slice(-4_000)
      })
      proc.on('error', (err) => {
        log.warn('embedder spawn error:', err.message)
        done(false)
        this.rejectAll()
      })
      proc.on('exit', (code) => {
        if (this.proc !== proc) return
        if (!settled && code !== 0) {
          log.warn(`embedder unavailable (exit ${code}). Details:\n${this.stderrTail.trim() || '(no output)'}`)
        }
        this.proc = null
        done(false)
        this.rejectAll()
        if (settled && !this.unavailable) this.readyPromise = null
      })

      readyTimer = setTimeout(() => {
        log.warn('embedder ready timed out; killing worker')
        try {
          proc.kill('SIGKILL')
        } catch (err) {
          swallow(err, 'embedder.teardown_failed', { step: 'ready_timeout_sigkill' })
        }
        // A slow first-run download shouldn't permanently latch: allow retry.
        this.readyPromise = null
        done(false, false)
      }, READY_TIMEOUT_MS)
    })
  }

  private onLine(line: string, ready: (ok: boolean) => void): void {
    let msg: { ready?: boolean; dim?: number; model?: string; id?: string; ok?: boolean; vectors?: number[][]; error?: string }
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (msg.ready) {
      this.dim = typeof msg.dim === 'number' ? msg.dim : 0
      log.info(`embedder ready (model=${msg.model ?? this.model}, dim=${this.dim})`)
      ready(true)
      return
    }
    if (!msg.id) return
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    clearTimeout(p.timer)
    if (msg.ok && Array.isArray(msg.vectors)) {
      p.resolve(msg.vectors.map((v) => Float32Array.from(v)))
    } else {
      if (msg.error) log.warn('embed failed:', msg.error)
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
      try {
        proc.stdout?.removeAllListeners()
        proc.stderr?.removeAllListeners()
        proc.removeAllListeners()
      } catch (err) {
        swallow(err, 'embedder.teardown_failed', { step: 'listener_cleanup' })
      }
      try {
        proc.kill('SIGKILL')
      } catch (err) {
        swallow(err, 'embedder.teardown_failed', { step: 'reset_sigkill' })
      }
    }
  }
}

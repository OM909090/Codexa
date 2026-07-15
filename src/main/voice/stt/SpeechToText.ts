import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { writeFile, readFile, rm, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import crypto from 'node:crypto'
import { createLogger } from '@shared/logger'
import { python, voiceEnv } from '../plugins/pythonRuntime'
import { PARENT_WATCHDOG } from '../plugins/workerPrelude'

const log = createLogger('voice:stt')

/**
 * Speech-to-Text — the runtime's ear. Local + offline, PERSISTENT.
 *
 * The old design spawned a fresh Python that reloaded the whole Whisper model
 * on EVERY captured utterance. In continuous-listen mode the VAD emits a segment
 * whenever there's ambient sound, so that meant many concurrent heavyweight
 * model loads — pegging the CPU to 100%, blowing the transcription timeout, and
 * starving the TTS workers. This version loads the model ONCE in a persistent
 * worker and answers each request over stdin/stdout, exactly like the TTS
 * plugins. A parent-death watchdog guarantees the worker can never outlive the
 * app. If the worker is unavailable (python missing) it falls back to the
 * whisper.cpp / OpenAI CLI once.
 */

const STT_WORKER_SCRIPT = `
import sys, json
${PARENT_WATCHDOG}
def emit(o):
    sys.stdout.write(json.dumps(o) + "\\n"); sys.stdout.flush()
def main():
    try:
        from faster_whisper import WhisperModel
    except Exception as e:
        sys.stderr.write("import-failed: " + repr(e) + "\\n"); sys.stderr.flush(); sys.exit(3)
    cache = {}
    def model(name):
        m = cache.get(name)
        if m is None:
            # Cap CPU threads: CTranslate2 defaults to ALL cores, so a single
            # transcription would peg the whole machine — brutal in continuous
            # listening where clips arrive back-to-back. 4 threads keeps base.en
            # comfortably real-time while leaving headroom for the UI + TTS.
            m = WhisperModel(name or "base.en", device="cpu", compute_type="int8", cpu_threads=4, num_workers=1)
            cache[name] = m
        return m
    emit({"ready": True})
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
        try:
            m = model(req.get("model"))
            if req.get("cmd") == "warmup":
                emit({"id": rid, "ok": True, "text": ""})
                continue
            # Reject non-speech AT THE MODEL, not by pattern-matching output text.
            #  • vad_filter: Silero VAD strips silence/non-speech BEFORE decoding,
            #    so silent clips yield empty text (nothing to hallucinate from).
            #  • no_speech/log_prob thresholds: Whisper's own "this is silence"
            #    signal drops low-confidence non-speech segments.
            #  • condition_on_previous_text=False: no context carry-over, so it
            #    can't loop/repeat a hallucinated phrase.
            # vad_filter needs onnxruntime (a faster-whisper dep); if it's ever
            # unavailable, retry once without it rather than failing the request.
            def run(use_vad):
                kw = dict(beam_size=1, condition_on_previous_text=False,
                          no_speech_threshold=0.6, log_prob_threshold=-1.0)
                if use_vad:
                    kw["vad_filter"] = True
                    kw["vad_parameters"] = dict(min_silence_duration_ms=500)
                return m.transcribe(req["wav"], **kw)
            try:
                segs, _ = run(True)
            except Exception:
                segs, _ = run(False)
            parts = []
            for s in segs:
                # Drop segments the model itself flags as silence/non-speech
                # (high no-speech probability AND low average log-prob).
                if getattr(s, "no_speech_prob", 0.0) >= 0.6 and getattr(s, "avg_logprob", 0.0) < -1.0:
                    continue
                parts.append(s.text)
            text = "".join(parts).strip()
            emit({"id": rid, "ok": True, "text": text})
        except Exception as e:
            emit({"id": rid, "ok": False, "error": repr(e)})
if __name__ == "__main__":
    main()
`

/** Persistent faster-whisper worker: loads the model once, transcribes on demand. */
class WhisperWorker {
  private proc: ChildProcessWithoutNullStreams | null = null
  private readyPromise: Promise<boolean> | null = null
  private readonly pending = new Map<string, { resolve: (t: string | null) => void; timer: NodeJS.Timeout }>()
  private stdoutBuf = ''
  private stderrTail = ''
  private unavailable = false
  private dir: string | null = null

  /** Transcribe a 16 kHz mono WAV → text, or null when the worker is unavailable. */
  async transcribe(wav: string, model: string, timeoutMs = 60_000): Promise<string | null> {
    if (this.unavailable) return null
    if (!(await this.ensureReady()) || !this.proc) return null
    const id = crypto.randomUUID()
    const payload = JSON.stringify({ id, wav, model: model || 'base.en' }) + '\n'
    return new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        log.warn('whisper transcribe timed out; restarting worker')
        this.kill()
        resolve(null)
      }, timeoutMs)
      this.pending.set(id, { resolve, timer })
      try {
        this.proc?.stdin.write(payload)
      } catch {
        clearTimeout(timer)
        this.pending.delete(id)
        resolve(null)
      }
    })
  }

  /** Load the selected model before the user's first utterance. The worker's
   * initial `ready` only means Python imported faster-whisper; model weights are
   * otherwise loaded lazily by the first real transcription, causing a long
   * and avoidable first-response stall. */
  async warmup(model: string, timeoutMs = 90_000): Promise<boolean> {
    if (this.unavailable) return false
    if (!(await this.ensureReady()) || !this.proc) return false
    const id = crypto.randomUUID()
    const payload = JSON.stringify({ id, cmd: 'warmup', model: model || 'base.en' }) + '\n'
    const result = await new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        resolve(null)
      }, timeoutMs)
      this.pending.set(id, { resolve, timer })
      try {
        this.proc?.stdin.write(payload)
      } catch {
        clearTimeout(timer)
        this.pending.delete(id)
        resolve(null)
      }
    })
    return result !== null
  }

  async dispose(): Promise<void> {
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
      if (!this.dir) this.dir = await mkdtemp(join(tmpdir(), 'codexa-whisper-'))
      const scriptPath = join(this.dir, 'stt_worker.py')
      await writeFile(scriptPath, STT_WORKER_SCRIPT, 'utf8')
      const proc = spawn(py, ['-u', scriptPath], { env: voiceEnv() })
      this.proc = proc
      return await this.awaitReady(proc)
    } catch (err) {
      log.warn('could not start whisper worker:', (err as Error).message)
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
      // Swallow async stdin errors (EPIPE) that the sync write() try/catch misses.
      proc.stdin.on('error', (err) => log.warn('whisper worker stdin error:', err.message))
      proc.stdout.setEncoding('utf8')
      proc.stdout.on('data', (chunk: string) => {
        this.stdoutBuf += chunk
        let nl: number
        while ((nl = this.stdoutBuf.indexOf('\n')) >= 0) {
          const line = this.stdoutBuf.slice(0, nl).trim()
          this.stdoutBuf = this.stdoutBuf.slice(nl + 1)
          if (line) this.onLine(line, done)
        }
        // Transcription replies are short one-line JSON. Cap the buffer so a
        // newline-less flood can't grow it without bound.
        if (this.stdoutBuf.length > 1024 * 1024) {
          log.warn('whisper worker stdout line exceeded 1 MiB without a newline — discarding')
          this.stdoutBuf = ''
        }
      })
      proc.stderr.setEncoding('utf8')
      proc.stderr.on('data', (chunk: string) => {
        this.stderrTail = (this.stderrTail + chunk).slice(-4_000)
      })
      proc.on('error', (err) => {
        log.warn('whisper worker spawn error:', err.message)
        done(false)
        this.rejectAll()
      })
      proc.on('exit', (code) => {
        // Ignore the exit of a worker we've already replaced (kill() nulls
        // this.proc): a stale handler would otherwise reject the NEW worker's
        // pending transcriptions and reset its readyPromise.
        if (this.proc !== proc) return
        if (!settled && code !== 0) {
          log.warn(`whisper worker unavailable (exit ${code}). Details:\n${this.stderrTail.trim() || '(no output)'}`)
        }
        this.proc = null
        done(false)
        this.rejectAll()
        if (settled && !this.unavailable) this.readyPromise = null
      })
      // Model load can be slow on a cold start, but if it never reports ready we
      // must kill it; otherwise a half-initialized Python process can keep RAM/CPU
      // and the mic/STT path remains wedged until app restart.
      readyTimer = setTimeout(() => {
        log.warn('whisper worker ready timed out; killing worker')
        try {
          proc.kill('SIGKILL')
        } catch {
          /* ignore */
        }
        // Don't latch unavailable on a timeout (slow first-run model download);
        // allow a later call to respawn and retry.
        this.readyPromise = null
        done(false, false)
      }, 90_000)
    })
  }

  private onLine(line: string, ready: (ok: boolean) => void): void {
    let msg: { ready?: boolean; id?: string; ok?: boolean; text?: string; error?: string }
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (msg.ready) {
      log.info('whisper worker ready')
      ready(true)
      return
    }
    if (!msg.id) return
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    clearTimeout(p.timer)
    if (msg.ok) p.resolve(msg.text ?? '')
    else {
      if (msg.error) log.warn('whisper transcribe failed:', msg.error)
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

let worker: WhisperWorker | null = null
function getWorker(): WhisperWorker {
  if (!worker) worker = new WhisperWorker()
  return worker
}

/** Transcribe base64 audio (webm/wav) → text. Empty string = no speech heard. */
export async function transcribe(audioBase64: string, model: string, timeoutMs = 60_000): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'codexa-voice-'))
  const webm = join(dir, 'in.webm')
  const wav = join(dir, 'in.wav')
  try {
    await writeFile(webm, Buffer.from(audioBase64, 'base64'))
    // Normalize to 16 kHz mono WAV (what whisper expects). Cheap + one-shot.
    await exec('ffmpeg', ['-y', '-i', webm, '-ar', '16000', '-ac', '1', wav])
    return await transcribeWavIn(wav, dir, 'out', model, timeoutMs)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** Transcribe an existing 16 kHz mono WAV (e.g. from the wake worker). */
export async function transcribeWav(wavPath: string, model: string, timeoutMs = 60_000): Promise<string> {
  const worker = getWorker()
  const viaWorker = await worker.transcribe(wavPath, model, timeoutMs)
  if (viaWorker !== null) return viaWorker
  // Worker unavailable (python/faster-whisper missing) → CLI fallback, once.
  const dir = await mkdtemp(join(tmpdir(), 'codexa-stt-'))
  try {
    return await cliFallback(wavPath, dir, 'wake-out', model, Math.max(timeoutMs, 120_000))
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** Preload faster-whisper + the selected model off the user's critical path. */
export async function warmupStt(model: string, timeoutMs = 90_000): Promise<boolean> {
  return getWorker().warmup(model, timeoutMs)
}

/** Release the persistent whisper worker (shutdown). */
export async function disposeStt(): Promise<void> {
  await worker?.dispose()
  worker = null
}

/** Prefer the persistent worker; fall back to the whisper CLIs only if it's down. */
async function transcribeWavIn(wav: string, dir: string, outStem: string, model: string, timeoutMs: number): Promise<string> {
  const viaWorker = await getWorker().transcribe(wav, model, timeoutMs)
  if (viaWorker !== null) return viaWorker
  return cliFallback(wav, dir, outStem, model, Math.max(timeoutMs, 120_000))
}

/** whisper.cpp (`whisper-cli`) / OpenAI (`whisper`) CLI fallback — one attempt. */
async function cliFallback(wav: string, dir: string, outStem: string, model: string, timeoutMs: number): Promise<string> {
  const m = model || 'base.en'
  const candidates: Array<{ cmd: string; args: string[] }> = [
    { cmd: 'whisper-cli', args: ['-m', m, '-f', wav, '-nt', '-otxt', '-of', join(dir, outStem)] },
    { cmd: 'whisper', args: [wav, '--model', m, '--output_format', 'txt', '--output_dir', dir, '--fp16', 'False'] }
  ]
  let lastErr: unknown = null
  for (const c of candidates) {
    try {
      const out = await exec(c.cmd, c.args, timeoutMs)
      let text = out.trim()
      try {
        text = (await readFile(join(dir, `${outStem}.txt`), 'utf8')).trim() || text
      } catch {
        /* use stdout */
      }
      return text
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr ?? new Error('no whisper available')
}

function exec(cmd: string, args: string[], timeout = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 32 * 1024 * 1024, env: voiceEnv() }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr?.toString().trim() || err.message))
      else resolve(String(stdout ?? ''))
    })
  })
}

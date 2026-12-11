import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { swallow } from '@shared/swallow'
import { report } from '../core/ErrorReporter'
import { writeFile, mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { createLogger } from '@shared/logger'
import { scrubSecretEnv } from '../security/EnvScrubber'
import { venvPython, augmentedPath } from '../core/paths'

const log = createLogger('voice:wake')

/**
 * Fully-OFFLINE "Hey Jarvis" wake word + hands-free capture.
 *
 * A persistent Python worker (in the dedicated Codexa voice venv) does it all
 * locally — no cloud, no API, no limits:
 *   • openWakeWord (bundled `hey_jarvis` ONNX model) listens continuously to the
 *     default mic via sounddevice/PortAudio;
 *   • on detection it emits `wake`, then records until a short trailing silence
 *     (energy VAD) or a max duration, writes a 16 kHz mono WAV, and emits
 *     `utterance` with that path;
 *   • the main process transcribes the WAV with the SAME local faster-whisper
 *     used elsewhere and routes it to the agent.
 *
 * Degrades gracefully: if the venv/packages/mic are unavailable it logs once and
 * stays disabled — the app never hard-depends on it (push-to-talk still works).
 */
export interface WakeWordHandlers {
  /** Fired the instant the wake word is detected (arm the UI). */
  onWake: () => void
  /** Fired with a path to a captured 16 kHz mono WAV of the command utterance. */
  onUtterance: (wavPath: string) => void
}

/** Prefix marking structured JSON event lines emitted by the wake-word worker. */
export const WAKE_EVENT_SENTINEL = '@@WA_EVT@@'

export interface WakeWordEvent {
  event: string
  wav?: string
  score?: number
}

/**
 * Parse one stdout line from the wake-word Python worker.
 *
 * Accepts sentinel-prefixed frames (`@@WA_EVT@@{...}`) and falls back to bare
 * JSON objects for backwards compatibility, while logging and rejecting noisy
 * non-JSON library stdout or malformed frames.
 */
export function parseWakeWordLine(line: string): WakeWordEvent | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  const hasSentinel = trimmed.startsWith(WAKE_EVENT_SENTINEL)
  const payload = hasSentinel ? trimmed.slice(WAKE_EVENT_SENTINEL.length).trim() : trimmed
  if (!payload.startsWith('{')) {
    log.debug('wake worker non-event stdout noise ignored:', trimmed.slice(0, 120))
    return null
  }
  try {
    const parsed: unknown = JSON.parse(payload)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      log.warn('wake worker emitted non-object JSON frame:', trimmed.slice(0, 120))
      return null
    }
    const rec = parsed as Record<string, unknown>
    if (typeof rec.event !== 'string' || !rec.event) {
      log.warn('wake worker frame missing string event field:', trimmed.slice(0, 120))
      return null
    }
    const out: WakeWordEvent = { event: rec.event }
    if (typeof rec.wav === 'string') out.wav = rec.wav
    if (typeof rec.score === 'number' && Number.isFinite(rec.score)) out.score = rec.score
    return out
  } catch (err) {
    log.warn(
      `wake worker malformed ${hasSentinel ? 'sentinel ' : ''}JSON line (${(err as Error).message}): ${trimmed.slice(0, 120)}`
    )
    return null
  }
}

const WORKER_SCRIPT = String.raw`
import sys, os, json, time, tempfile, uuid, queue, threading
def emit(o):
    sys.stdout.write("@@WA_EVT@@" + json.dumps(o) + "\n"); sys.stdout.flush()
def err(msg):
    sys.stderr.write(str(msg) + "\n"); sys.stderr.flush()

# Die with the parent. Electron holds our stdin; when the app exits (even via
# SIGKILL/crash, where no cleanup runs on the parent side), stdin hits EOF. This
# daemon thread blocks on it and hard-exits the moment that happens, so the
# always-listening mic worker can NEVER outlive the app as an orphan. The main
# loop below never reads stdin, so there's no reader conflict.
def _exit_with_parent():
    try:
        for _ in sys.stdin:
            pass
    except Exception:
        pass
    os._exit(0)
threading.Thread(target=_exit_with_parent, daemon=True).start()

# Lower priority and cap ONNX Runtime to 1 thread with spin-waiting disabled.
# openWakeWord runs 3 ONNX models every 80ms continuously; default ORT spawns
# an all-core thread pool and spin-waits longer than 80ms between frames,
# keeping every CPU core hot even when the room is silent.
try:
    os.nice(10)
except Exception:
    pass
try:
    import onnxruntime as _ort
    _orig_ort_session = _ort.InferenceSession
    def _capped_ort_session(*args, **kwargs):
        so = kwargs.get("sess_options")
        if so is None:
            so = _ort.SessionOptions()
            kwargs["sess_options"] = so
        so.intra_op_num_threads = 1
        so.inter_op_num_threads = 1
        try:
            so.add_session_config_entry("session.intra_op.allow_spinning", "0")
            so.add_session_config_entry("session.inter_op.allow_spinning", "0")
        except Exception:
            pass
        return _orig_ort_session(*args, **kwargs)
    _ort.InferenceSession = _capped_ort_session
except Exception:
    pass

try:
    import numpy as np
    import sounddevice as sd
    import soundfile as sf
    import openwakeword
    from openwakeword.model import Model
except Exception as e:
    err("import-failed: " + repr(e)); sys.exit(3)

SR = 16000
CHUNK = 1280               # 80 ms @ 16 kHz — openWakeWord's expected frame
THRESHOLD = float(os.environ.get("CODEXA_WAKE_THRESHOLD", "0.5"))
SILENCE_MS = int(os.environ.get("CODEXA_WAKE_SILENCE_MS", "900"))
MAX_UTTER_MS = int(os.environ.get("CODEXA_WAKE_MAX_MS", "12000"))
# RMS energy threshold (int16) that counts a frame as speech.
SPEECH_RMS = float(os.environ.get("CODEXA_WAKE_SPEECH_RMS", "500"))

mdir = os.path.join(os.path.dirname(openwakeword.__file__), "resources", "models")
jarvis = os.path.join(mdir, "hey_jarvis_v0.1.onnx")
if not os.path.exists(jarvis):
    err("model-missing: " + jarvis); sys.exit(4)

try:
    oww = Model(wakeword_model_paths=[jarvis])
except Exception as e:
    err("model-load-failed: " + repr(e)); sys.exit(4)

q = queue.Queue()
def cb(indata, frames, tinfo, status):
    q.put(bytes(indata))

def rms(frame_i16):
    if frame_i16.size == 0: return 0.0
    return float(np.sqrt(np.mean(frame_i16.astype(np.float64) ** 2)))

# Silence libasound's noisy native stderr (the benign "Expression 'r' failed in
# pa_linux_alsa.c" lines) so a missing/misconfigured capture device doesn't
# flood the parent log and look like a crash.
try:
    from ctypes import CFUNCTYPE, c_char_p, c_int, cdll
    _ALSA_ERR_H = CFUNCTYPE(None, c_char_p, c_int, c_char_p, c_int, c_char_p)
    def _alsa_silent(*_a):
        pass
    cdll.LoadLibrary("libasound.so.2").snd_lib_error_set_handler(_ALSA_ERR_H(_alsa_silent))
except Exception:
    pass

# Pre-flight: exit CLEANLY (distinct code 6, no ALSA spam) when the machine has
# no capture device at all. This is the common "No such device" case; there's
# nothing to open, so bail before PortAudio tries and errors loudly.
try:
    _has_input = any(d.get("max_input_channels", 0) > 0 for d in sd.query_devices())
except Exception as e:
    err("no-input-device: device query failed (" + repr(e) + ")"); sys.exit(6)
if not _has_input:
    err("no-input-device: no microphone/capture device available"); sys.exit(6)

try:
    stream = sd.RawInputStream(samplerate=SR, blocksize=CHUNK, dtype="int16", channels=1, callback=cb)
    stream.start()
except Exception as e:
    err("mic-open-failed: " + repr(e)); sys.exit(5)

emit({"event": "ready"})

def read_frame():
    data = q.get()
    return np.frombuffer(data, dtype=np.int16)

recording = False
buf = []
started_speech = False
silence_ms = 0
utter_ms = 0

while True:
    try:
        frame = read_frame()
    except Exception:
        continue
    if frame.size == 0:
        continue

    if not recording:
        try:
            scores = oww.predict(frame)
        except Exception as e:
            err("predict-error: " + repr(e)); continue
        score = float(scores.get("hey_jarvis_v0.1", 0.0))
        if score >= THRESHOLD:
            emit({"event": "wake", "score": round(score, 3)})
            recording = True
            buf = [frame]
            started_speech = False
            silence_ms = 0
            utter_ms = 0
            # Reset the model so residual activation doesn't retrigger.
            try: oww.reset()
            except Exception: pass
        continue

    # Recording the command utterance until trailing silence / max length.
    buf.append(frame)
    utter_ms += 80
    if rms(frame) >= SPEECH_RMS:
        started_speech = True
        silence_ms = 0
    else:
        if started_speech:
            silence_ms += 80
    done = (started_speech and silence_ms >= SILENCE_MS) or utter_ms >= MAX_UTTER_MS
    if done:
        recording = False
        audio = np.concatenate(buf) if buf else np.zeros(0, dtype=np.int16)
        buf = []
        if not started_speech or audio.size < SR // 4:
            # Nothing meaningful captured — go back to listening.
            emit({"event": "cancelled"})
            continue
        try:
            # The captured utterance is a RECORDING OF THE USER. It used to be
            # written to the shared temp dir under a predictable, time-derived name
            # with the default umask (world-readable 0644), so any local account
            # could both guess the path and read the audio. Write it into the
            # engine's own mkdtemp directory (0700) under a random name, and chmod
            # 0600, so only this user can read it.
            out_dir = os.environ.get("CODEXA_WAKE_DIR") or tempfile.gettempdir()
            path = os.path.join(out_dir, "utt-%s.wav" % uuid.uuid4().hex)
            sf.write(path, audio, SR)
            try:
                os.chmod(path, 0o600)
            except Exception:
                pass
            emit({"event": "utterance", "wav": path})
        except Exception as e:
            err("write-failed: " + repr(e))
`

export class WakeWordEngine {
  private proc: ChildProcessWithoutNullStreams | null = null
  private stdoutBuf = ''
  private stderrTail = ''
  private starting = false
  private unavailable = false
  private workDir: string | null = null
  /** The desired listening state: start() sets it true, stop() false. It is
   *  checked after the async startup awaits so a stop() that lands mid-startup
   *  (when this.proc is still null and stop() therefore did nothing) is honored
   *  once the worker spawns — otherwise the mic could stay live after the user
   *  disabled wake-word. */
  private want = false

  constructor(private readonly handlers: WakeWordHandlers) {}

  get running(): boolean {
    return this.proc !== null
  }

  /** Start always-listening (idempotent). No-op if already running/unavailable. */
  async start(): Promise<void> {
    if (this.unavailable) return
    this.want = true
    if (this.proc || this.starting) return
    this.starting = true
    try {
      const py = await this.python()
      if (!py) {
        this.markUnavailable('no Codexa voice venv (run scripts/setup-voice.sh)')
        return
      }
      this.workDir = await mkdtemp(join(tmpdir(), 'codexa-wake-'))
      const scriptPath = join(this.workDir, 'wake_worker.py')
      await writeFile(scriptPath, WORKER_SCRIPT, 'utf8')
      this.spawnWorker(py, scriptPath)
      // If a stop() landed anywhere during the async startup above, this.proc
      // was still null when it ran, so it did nothing — honor the stop now so a
      // just-spawned mic process can't linger after the user disabled wake-word.
      if (!this.want) await this.stop()
    } catch (err) {
      this.markUnavailable((err as Error).message)
    } finally {
      this.starting = false
    }
  }

  /** Stop always-listening and release the mic. SIGTERM first, then SIGKILL if
   *  the worker (or its PortAudio stream) doesn't exit promptly — so quitting
   *  never leaves a live mic process behind. */
  async stop(): Promise<void> {
    this.want = false
    const proc = this.proc
    this.proc = null
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      try { proc.kill('SIGTERM') } catch (err) { swallow(err, 'voice.wakeword_sigterm_failed') }
      // Escalate if it's still alive shortly after (bounded so a wedged
      // PortAudio close can't keep the mic held).
      const pid = proc.pid
      const timer = setTimeout(() => {
        try {
          if (pid && proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
        } catch (err) { swallow(err, 'voice.wakeword_sigkill_failed') }
      }, 1_500)
      // This timer is a safety net, not awaited work — don't keep the process
      // alive for it at shutdown.
      if (typeof timer.unref === 'function') timer.unref()
    }
    if (this.workDir) {
      await rm(this.workDir, { recursive: true, force: true }).catch((err) =>
        swallow(err, 'voice.wakeword_workdir_cleanup_failed')
      )
      this.workDir = null
    }
  }

  async dispose(): Promise<void> {
    await this.stop()
  }

  private spawnWorker(py: string, scriptPath: string): void {
    // `CODEXA_WAKE_DIR` points the worker at our own mkdtemp directory (mode 0700)
    // so captured utterances are not written into the world-readable shared temp
    // dir. `stop()`/`dispose()` removes this directory, which also sweeps any clip
    // the consumer did not get to delete.
    const proc = spawn(py, ['-u', scriptPath], {
      env: {
        ...voiceEnv(),
        OMP_NUM_THREADS: '1',
        OPENBLAS_NUM_THREADS: '1',
        MKL_NUM_THREADS: '1',
        NUMEXPR_NUM_THREADS: '1',
        VECLIB_MAXIMUM_THREADS: '1',
        ...(this.workDir ? { CODEXA_WAKE_DIR: this.workDir } : {})
      }
    })
    this.proc = proc

    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk: string) => {
      this.stdoutBuf += chunk
      let nl: number
      while ((nl = this.stdoutBuf.indexOf('\n')) >= 0) {
        const line = this.stdoutBuf.slice(0, nl).trim()
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1)
        if (line) this.onLine(line)
      }
      // The worker only ever emits short one-line JSON events. If a malformed
      // (or hostile) stream sends a huge blob with no newline, drop it so the
      // buffer can't grow without bound.
      if (this.stdoutBuf.length > 64 * 1024) {
        log.warn('wake worker stdout line exceeded 64 KiB without a newline — discarding')
        this.stdoutBuf = ''
      }
    })
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4_000)
    })
    proc.on('error', (err) => {
      log.warn('wake worker spawn error:', err.message)
      this.proc = null
    })
    proc.on('exit', (code) => {
      if (code && code !== 0) {
        // Codes 5/6 are the benign "no usable microphone" case (no capture
        // device, or PortAudio couldn't open it). Log a single concise line
        // instead of the ALSA/PortAudio stderr dump so it never looks like a
        // crash. Other non-zero exits (missing pkg, model load) keep the detail.
        if (code === 5 || code === 6) {
          log.info('wake word off: no usable microphone/capture device (push-to-talk + island mic still work)')
        } else {
          log.warn(`wake worker exited (code ${code}). Details:\n${this.stderrTail.trim() || '(no output)'}`)
        }
        if (this.proc === proc) {
          // Code 5 = PortAudio couldn't OPEN the mic. That's often transient
          // (device busy, another app holding it, hot-plug races), so DON'T
          // permanently disable — just clear the proc and let a later start()
          // (e.g. next island entry) retry. Code 6 (no capture device at all)
          // and other errors (missing package, model load) are treated as
          // permanently unavailable so we don't spin respawning.
          if (code === 5) {
            log.info('wake word: mic open failed — will retry on next start')
            this.proc = null
          } else {
            this.markUnavailable(`worker exit ${code}`, code === 6)
          }
        }
      }
      if (this.proc === proc) this.proc = null
    })
  }

  private onLine(line: string): void {
    const msg = parseWakeWordLine(line)
    if (!msg) return
    switch (msg.event) {
      case 'ready':
        log.info('wake word listening ("Hey Jarvis", offline)')
        break
      case 'wake':
        log.info('wake word detected', msg.score ?? '')
        // A throwing handler means the wake word FIRED but nothing happened —
        // indistinguishable from the model never triggering, so the user
        // reasonably concludes the wake word is broken. Reported rather than
        // logged so it reaches the diagnostics drawer.
        try {
          this.handlers.onWake()
        } catch (err) {
          report({
            code: 'voice.wake_handler_failed',
            source: 'voice',
            severity: 'warning',
            userMessage: 'The wake word was detected but the assistant did not start listening.',
            error: err,
            recoverable: true
          })
        }
        break
      case 'utterance':
        if (msg.wav) {
          try {
            this.handlers.onUtterance(msg.wav)
          } catch (err) {
            // Worse than the above: the utterance was captured and is now
            // DISCARDED, so the user spoke and was silently ignored.
            report({
              code: 'voice.wake_utterance_failed',
              source: 'voice',
              severity: 'warning',
              userMessage: 'A wake-word utterance was captured but could not be processed.',
              error: err,
              recoverable: true
            })
          }
        }
        break
      default:
        break
    }
  }

  private markUnavailable(reason: string, quiet = false): void {
    if (!this.unavailable && !quiet) log.warn('wake word unavailable:', reason)
    this.unavailable = true
    this.proc = null
  }

  private cachedPython: string | null | undefined
  private async python(): Promise<string | null> {
    if (this.cachedPython !== undefined) return this.cachedPython
    const venvPy = venvPython()
    const candidates = [venvPy, process.env.CODEXA_PYTHON].filter(Boolean) as string[]
    for (const cmd of candidates) {
      if (cmd === venvPy && !existsSync(venvPy)) continue
      try {
        await probe(cmd)
        this.cachedPython = cmd
        return cmd
      } catch (err) {
        swallow(err, 'voice.wakeword_python_probe_failed', { cmd })
      }
    }
    this.cachedPython = null
    return null
  }
}

function probe(cmd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, ['--version'], { timeout: 5_000, env: voiceEnv() }, (err) => (err ? reject(err) : resolve()))
  })
}

/** Thin GUI-launch PATH augmentation + quiet HF telemetry (mirrors the voice
 *  runtime's shared `voiceEnv`). Kept local so the wake worker has no coupling
 *  to the TTS plugin layer. Scrubs secret-shaped env vars before handing them
 *  to this always-listening, long-running Python process (openwakeword +
 *  sounddevice + any of their transitive deps) — same rationale as
 *  `pythonRuntime.ts`'s `voiceEnv`, duplicated here for that reason. */
function voiceEnv(): NodeJS.ProcessEnv {
  const extra = ['/usr/local/bin', '/opt/homebrew/bin', join(homedir(), '.local', 'bin')]
  const merged = augmentedPath(extra)
  return {
    ...scrubSecretEnv(process.env),
    PATH: merged,
    HF_HUB_DISABLE_TELEMETRY: '1',
    HF_HUB_DISABLE_PROGRESS_BARS: '1',
    TOKENIZERS_PARALLELISM: 'false'
  }
}

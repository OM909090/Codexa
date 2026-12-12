import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { swallow } from '@shared/swallow'
import { writeFile, readFile, rm, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import crypto from 'node:crypto'
import { createLogger } from '@shared/logger'
import { python, voiceEnv } from '../plugins/pythonRuntime'
import { PARENT_WATCHDOG } from '../plugins/workerPrelude'
import { readErrorTextCapped, readResponseCapped, validateSecureEndpoint } from '../../security/SafeFetch'
import { redactSecretsInText } from '../../security/EnvScrubber'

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
    # Silero VAD runs inside onnxruntime; cap its thread pool and disable
    # spin-waiting so idle/continuous-listen clips don't peg CPU cores.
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
        from faster_whisper import WhisperModel
    except Exception as e:
        sys.stderr.write("import-failed: " + repr(e) + "\\n"); sys.stderr.flush(); sys.exit(3)
    cache = {}
    def model(name):
        m = cache.get(name)
        if m is None:
            # Cap CPU threads: CTranslate2 defaults to ALL cores, so a single
            # transcription would peg the whole machine — brutal in continuous
            # listening where clips arrive back-to-back. 4 threads keeps the base model
            # comfortably real-time while leaving headroom for the UI + TTS.
            m = WhisperModel(name or "base", device="cpu", compute_type="int8", cpu_threads=4, num_workers=1)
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
            # language is deliberately NOT pinned: a multilingual checkpoint
            # detects it per clip, which is the only thing that works for a
            # speaker who switches language mid-conversation.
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
            # Segment-level transcription (timed captions): return
            # each speech segment with its start/end so callers can build timed
            # caption cues. faster-whisper decodes any media (mp4/mp3/wav) itself.
            if req.get("cmd") == "segments":
                try:
                    segs, _ = run(True)
                except Exception:
                    segs, _ = run(False)
                out = []
                for s in segs:
                    if getattr(s, "no_speech_prob", 0.0) >= 0.6 and getattr(s, "avg_logprob", 0.0) < -1.0:
                        continue
                    txt = (s.text or "").strip()
                    if not txt:
                        continue
                    out.append({"start": float(getattr(s, "start", 0.0) or 0.0), "end": float(getattr(s, "end", 0.0) or 0.0), "text": txt})
                emit({"id": rid, "ok": True, "segments": out})
                continue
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

/**
 * Fallback model when none is configured — MULTILINGUAL on purpose.
 *
 * Whisper ships two families: `<size>.en` (English-only) and `<size>`
 * (multilingual, 99 languages). They are the same size and speed tier, so the
 * suffix is a language commitment rather than a performance one. The default has
 * to be the multilingual one because the TTS side derives its language from the
 * SCRIPT of the text it is handed: an English-only ear turns Hindi speech into
 * English-shaped text, which then routes to the English frontend, so the whole
 * conversation collapses into English no matter which voice is selected.
 */
export const DEFAULT_STT_MODEL = 'base'

/**
 * The ONLY checkpoint names permitted to reach the Python worker.
 *
 * `WhisperModel(name)` in faster-whisper accepts either a bundled size alias
 * (`base`, `small.en`, …) OR a Hugging Face repository id, which it resolves with
 * `snapshot_download`. That second behaviour is the vulnerability: the model name
 * was threaded all the way from `video_auto_caption`'s `model` argument — an
 * AGENT-controlled tool input — down into `WhisperModel(...)`, with no
 * validation anywhere on the path.
 *
 * A model repository is not passive data. Loading one deserializes tensors, and a
 * repo containing a legacy `.bin` (torch pickle) or a custom `modeling_*.py`
 * executes code in the worker process during load. So a prompt-injected agent
 * calling `video_auto_caption(model: "attacker/whisper-base")` was arbitrary code
 * execution reached through a captioning tool.
 *
 * An allow-list is the right shape here because the legitimate value space is
 * tiny and fixed — these are the checkpoints the setup script actually installs.
 */
const ALLOWED_STT_MODELS: ReadonlySet<string> = new Set([
  'tiny',
  'tiny.en',
  'base',
  'base.en',
  'small',
  'small.en',
  'medium',
  'medium.en',
  'large-v2',
  'large-v3',
  'distil-small.en',
  'distil-medium.en',
  'distil-large-v3'
])

/** Every allowed checkpoint name, for the settings UI and for error messages. */
export const STT_MODEL_CHOICES: readonly string[] = [...ALLOWED_STT_MODELS]

/**
 * Resolve an untrusted model name to an allow-listed checkpoint.
 *
 * Falls back to {@link DEFAULT_STT_MODEL} for anything unrecognized rather than
 * throwing: captioning is a best-effort convenience, and failing the whole render
 * because a model name was wrong is worse than transcribing with the default.
 * The substitution is LOGGED so it is never silent.
 */
export function resolveSttModel(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : ''
  if (!name) return DEFAULT_STT_MODEL
  if (ALLOWED_STT_MODELS.has(name)) return name
  log.warn(
    `ignoring speech-to-text model "${name.slice(0, 64)}": not one of ${STT_MODEL_CHOICES.join(', ')} — ` +
      `using "${DEFAULT_STT_MODEL}". A model name is a Hugging Face repo id to faster-whisper, and loading an ` +
      'arbitrary repo executes code, so only the known checkpoints are accepted.'
  )
  return DEFAULT_STT_MODEL
}

/** True for Whisper's English-only checkpoints (`base.en`, `small.en`, …). */
export function isEnglishOnlyModel(model: string): boolean {
  return /\.en$/.test((model || DEFAULT_STT_MODEL).trim())
}

/**
 * Why a given voice cannot be understood by a given STT model, or null when the
 * pair is coherent.
 *
 * This exists because the failure is otherwise invisible and misattributed. A
 * Hindi voice paired with an English-only model produces a working-looking
 * system that simply never speaks Hindi — the user blames the voice, when the
 * ear is what cannot hear them. `voiceLang` is the voice's own declared language
 * ({@link VoiceOption.lang}), so this stays engine-neutral: any engine that
 * declares a non-English voice gets the same check for free.
 */
export function sttLanguageMismatch(model: string, voiceLang: string | undefined): string | null {
  if (!voiceLang || !isEnglishOnlyModel(model)) return null
  // "American English" / "British English" are the English variants; anything
  // else is a language this checkpoint physically cannot transcribe.
  if (/english/i.test(voiceLang)) return null
  return (
    `Speech-to-text is set to "${model}", which is English-only, but the selected voice is ${voiceLang}. ` +
    `${voiceLang} you speak will be transcribed as English, so replies will come back in English.`
  )
}

/** Remote (Kaggle) STT server config — the SAME server block cloud TTS uses. */
export interface CloudSttConfig {
  endpoint: string
  token: string
}

/**
 * Transcribe one clip on the remote GPU server's `/transcribe` endpoint.
 *
 * This is the cloud counterpart of {@link transcribe}, used when the user picks
 * `voice.sttSource: 'cloud'`. It mirrors the cloud TTS plugin's transport
 * contract: the endpoint's trailing slash is trimmed, the bearer token is sent,
 * and the request is hard-capped with an AbortSignal so a dead tunnel can never
 * wedge the voice loop.
 *
 * Returns the transcript on success, or `null` on ANY failure (unset endpoint,
 * network error, non-200, malformed body) — the caller falls back to the local
 * Whisper worker for that clip, so a flaky server degrades latency/quality
 * without ever killing the conversation. Language is intentionally NOT pinned
 * (the server auto-detects per clip, matching the local worker) so a speaker who
 * switches language mid-conversation is transcribed correctly.
 */
/**
 * Extract transcribed text from standard cloud STT response formats.
 *
 * Supports:
 * - Direct string / raw text
 * - `body.text`, `body.transcription`, `body.transcript`, `body.result`, `body.output`
 * - `body.data.text`, `body.data.transcript`, `body.data.transcription`, etc.
 * - `body.result.text`, `body.output.text`, etc.
 * - `body.segments` (array of objects with `.text` or array of strings)
 *
 * Returns the extracted text (empty string `""` is a valid transcription of silence/no speech),
 * or `null` if the response body is not recognizable as a valid STT payload.
 */
export function extractTranscript(body: unknown): string | null {
  if (typeof body === 'string') {
    return body.trim()
  }
  if (!body || typeof body !== 'object') {
    return null
  }
  const rec = body as Record<string, unknown>

  // Direct string fields
  for (const key of ['text', 'transcription', 'transcript', 'result', 'output']) {
    const val = rec[key]
    if (typeof val === 'string') return val.trim()
  }

  // Nested in data, result, or output (when they are objects rather than strings)
  for (const parentKey of ['data', 'result', 'output']) {
    const parent = rec[parentKey]
    if (parent && typeof parent === 'object' && !Array.isArray(parent)) {
      const nested = parent as Record<string, unknown>
      for (const key of ['text', 'transcription', 'transcript', 'result', 'output']) {
        const val = nested[key]
        if (typeof val === 'string') return val.trim()
      }
    }
  }

  // Segments array
  if (Array.isArray(rec.segments)) {
    const parts = rec.segments
      .map((s) => {
        if (typeof s === 'string') return s.trim()
        if (s && typeof s === 'object') {
          const sRec = s as Record<string, unknown>
          if (typeof sRec.text === 'string') return sRec.text.trim()
          if (typeof sRec.transcript === 'string') return sRec.transcript.trim()
          if (typeof sRec.transcription === 'string') return sRec.transcription.trim()
        }
        return ''
      })
      .filter((p) => p.length > 0)
    return parts.join(' ').trim()
  }

  return null
}

export async function transcribeCloud(
  audioBase64: string,
  cfg: CloudSttConfig,
  opts?: { timeoutMs?: number; language?: string }
): Promise<string | null> {
  const endpoint = validateSecureEndpoint(cfg.endpoint ?? '')
  if (!endpoint || !audioBase64) return null
  const token = (cfg.token ?? '').trim()
  const timeoutMs = opts?.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 30_000
  // Only PIN a language when the caller asks; the default (omitted) lets the
  // server auto-detect per clip, which is the only thing that works for a
  // speaker who switches language mid-conversation. The server accepts it, so
  // forwarding it is free when a caller does want a pin.
  const language = opts?.language?.trim()
  const startedAt = Date.now()
  log.info('cloud STT start', { timeoutMs })
  try {
    const res = await fetch(`${endpoint}/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: JSON.stringify({ audio_base64: audioBase64, ...(language ? { language } : {}) }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (!res.ok) {
      const reason = await readErrorTextCapped(res, 4096)
      log.warn(`cloud STT failed: HTTP ${res.status}${reason ? ` — ${reason.slice(0, 200)}` : ''}`)
      return null
    }
    let rawText: string | null = null
    if (res.body || typeof res.arrayBuffer === 'function') {
      try {
        rawText = (await readResponseCapped(res, 2 * 1024 * 1024)).toString('utf8')
      } catch (err) {
        swallow(err, 'voice.stt_cloud_read_capped_failed')
        rawText = null
      }
    } else {
      rawText = await res.text().catch((err) => {
        swallow(err, 'voice.stt_cloud_read_text_failed')
        return null
      })
    }
    if (rawText === null) {
      log.warn('cloud STT failed: unable to read response body')
      return null
    }
    let body: unknown = null
    try {
      body = JSON.parse(rawText)
    } catch (err) {
      // If not valid JSON, treat raw text as transcript if HTTP 200
      swallow(err, 'voice.stt_cloud_json_parse_fallback')
      body = rawText
    }
    const text = extractTranscript(body)
    if (text === null) {
      const rawPreview = typeof body === 'string' ? body.slice(0, 160) : JSON.stringify(body).slice(0, 160)
      log.warn('cloud STT returned unrecognized response body', {
        body: redactSecretsInText(rawPreview)
      })
      return null
    }
    log.info('cloud STT done', { ms: Date.now() - startedAt, chars: text.length })
    return text
  } catch (err) {
    // An abort (timeout) is expected when the tunnel is slow/dead — log at info.
    if ((err as Error).name !== 'AbortError') {
      log.warn('cloud STT request error:', (err as Error).message)
    } else {
      log.info('cloud STT timed out', { ms: Date.now() - startedAt, timeoutMs })
    }
    return null
  }
}

// ─── STT source dispatch — the "adapt to any possibilities" seam ─────────────
//
// The source choice (local vs cloud) plus the "the remote fell over, use local
// for THIS clip" fallback used to be written out by hand, IDENTICALLY, in both
// VoiceEngine.transcribeClip and DictationService.finalTranscribe. Adding a
// third source (OpenAI, Deepgram, a self-hosted server) meant editing every
// caller. This registry inverts that: a provider registers once here, every
// caller reaches it through `transcribeWithSource`, and `local` is always the
// guaranteed floor beneath whatever a provider can't do.

/** Everything a provider needs to transcribe one clip. */
export interface SttCallOptions {
  /** faster-whisper checkpoint id for the local path (and any model-aware provider). */
  model: string
  /** Per-clip timeout. */
  timeoutMs: number
  /** Remote server config, when the chosen provider is a remote one. */
  cloud?: CloudSttConfig
  /** Pin the spoken language (ISO code); omitted = auto-detect per clip. */
  language?: string
}

/**
 * A pluggable speech-to-text source.
 *
 * Returns the transcript, or `null` to mean "I could not handle this clip —
 * fall back to local". Only the built-in local worker is the true floor (it
 * THROWS on hard failure so a caller can surface a real "STT unavailable"
 * notice); every remote provider returns `null` instead, so a dead endpoint
 * degrades to local rather than killing the voice loop.
 */
export type SttProvider = (audioBase64: string, opts: SttCallOptions) => Promise<string | null>

const sttProviders = new Map<string, SttProvider>()

/** Register (or replace) a remote STT provider under a `voice.sttSource` id.
 *  `local` is implicit and cannot be overridden — it is the fallback floor. */
export function registerSttProvider(id: string, provider: SttProvider): void {
  if (id === 'local') {
    log.warn('refusing to override the built-in local STT provider')
    return
  }
  sttProviders.set(id, provider)
}

/** Source ids that currently resolve to a provider (`local` is always present). */
export function sttProviderIds(): string[] {
  return ['local', ...sttProviders.keys()]
}

// Built-in remote provider: the shared Kaggle `/transcribe` server. Registered
// at module load so `cloud` works out of the box; a null (unconfigured or
// unreachable) result makes `transcribeWithSource` fall back to local.
registerSttProvider('cloud', (audioBase64, opts) =>
  transcribeCloud(
    audioBase64,
    { endpoint: opts.cloud?.endpoint ?? '', token: opts.cloud?.token ?? '' },
    { timeoutMs: opts.timeoutMs, ...(opts.language ? { language: opts.language } : {}) }
  )
)

/**
 * Transcribe one clip via the user's chosen source, with a guaranteed local
 * fallback.
 *
 * `local` (and any unknown/unregistered source, fail-safe) goes straight to the
 * in-process worker. A registered remote provider is tried first; if it returns
 * `null` the SAME clip falls back to local, so a flaky remote costs latency, not
 * the turn. This is the single dispatch both VoiceEngine and DictationService
 * call, so their STT behaviour can never drift apart again.
 */
export async function transcribeWithSource(
  source: string,
  audioBase64: string,
  opts: SttCallOptions
): Promise<string> {
  if (!audioBase64) return ''
  const startedAt = Date.now()
  const provider = source && source !== 'local' ? sttProviders.get(source) : undefined
  if (provider) {
    log.info('STT start', { source, model: opts.model, bytes: audioBase64.length })
    const viaProvider = await Promise.resolve(provider(audioBase64, opts)).catch((err) => {
      log.warn(`STT provider "${source}" threw error:`, (err as Error).message)
      return null
    })
    // A provider returns string (including "" for silence/no-speech) on success,
    // or null on failure (unavailable, network error, timeout, unparseable).
    // An empty string from a successful HTTP 200 call is legitimate silence/VAD-filtered
    // audio and must NOT trigger a slow duplicate local worker transcription.
    // Only null indicates provider failure that needs fallback to local.
    if (viaProvider !== null) {
      const clean = viaProvider.trim()
      log.info('STT done', { source, ms: Date.now() - startedAt, chars: clean.length })
      return clean
    }
    log.warn(
      `STT source "${source}" returned no text (unavailable) — falling back to local for this clip`
    )
  } else if (source && source !== 'local') {
    // A configured-but-unregistered source is a misconfiguration, not a reason
    // to go silent: name it once and transcribe locally so voice still works.
    log.warn(`unknown STT source "${source}" — using the local worker`)
  } else {
    log.info('STT start', { source: 'local', model: opts.model, bytes: audioBase64.length })
  }
  const text = await transcribe(audioBase64, resolveSttModel(opts.model), opts.timeoutMs)
  log.info('STT done', { source: 'local', ms: Date.now() - startedAt, chars: text.length })
  return text
}

/** Persistent faster-whisper worker: loads the model once, transcribes on demand. */
class WhisperWorker {
  private proc: ChildProcessWithoutNullStreams | null = null
  private readyPromise: Promise<boolean> | null = null
  private readonly pending = new Map<string, { resolve: (t: string | null) => void; timer: NodeJS.Timeout }>()
  private readonly segPending = new Map<
    string,
    { resolve: (s: Array<{ start: number; end: number; text: string }> | null) => void; timer: NodeJS.Timeout }
  >()
  private stdoutBuf = ''
  private stderrTail = ''
  private unavailable = false
  private dir: string | null = null
  private idleTimer: NodeJS.Timeout | null = null
  private readonly idleTimeoutMs: number = 180_000

  private armIdleTimer(): void {
    this.clearIdleTimer()
    if (this.pending.size === 0 && this.segPending.size === 0 && this.proc) {
      this.idleTimer = setTimeout(() => {
        log.info('whisper worker idle timeout reached — disposing process to free resources')
        void this.dispose()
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

  /** Transcribe a 16 kHz mono WAV → text, or null when the worker is unavailable. */
  async transcribe(wav: string, model: string, timeoutMs = 60_000): Promise<string | null> {
    if (this.unavailable) return null
    this.clearIdleTimer()
    if (!(await this.ensureReady()) || !this.proc) return null
    const id = crypto.randomUUID()
    const payload = JSON.stringify({ id, wav, model: resolveSttModel(model) }) + '\n'
    return new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.armIdleTimer()
        log.warn('whisper transcribe timed out; restarting worker')
        this.kill()
        resolve(null)
      }, timeoutMs)
      this.pending.set(id, { resolve, timer })
      try {
        this.proc?.stdin.write(payload)
      } catch (err) {
        swallow(err, 'voice.stt_worker_stdin_write_failed')
        clearTimeout(timer)
        this.pending.delete(id)
        this.armIdleTimer()
        resolve(null)
      }
    })
  }

  /** Transcribe a media file → segment cues [{start,end,text}], or null when the
   * worker is unavailable. faster-whisper decodes the media itself, so `media`
   * can be any video/audio file (not only a 16 kHz wav). */
  async transcribeSegments(
    media: string,
    model: string,
    timeoutMs = 5 * 60_000
  ): Promise<Array<{ start: number; end: number; text: string }> | null> {
    if (this.unavailable) return null
    this.clearIdleTimer()
    if (!(await this.ensureReady()) || !this.proc) return null
    const id = crypto.randomUUID()
    const payload = JSON.stringify({ id, cmd: 'segments', wav: media, model: resolveSttModel(model) }) + '\n'
    return new Promise<Array<{ start: number; end: number; text: string }> | null>((resolve) => {
      const timer = setTimeout(() => {
        this.segPending.delete(id)
        this.armIdleTimer()
        log.warn('whisper segments timed out; restarting worker')
        this.kill()
        resolve(null)
      }, timeoutMs)
      this.segPending.set(id, { resolve, timer })
      try {
        this.proc?.stdin.write(payload)
      } catch (err) {
        swallow(err, 'voice.stt_worker_segments_write_failed')
        clearTimeout(timer)
        this.segPending.delete(id)
        this.armIdleTimer()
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
    this.clearIdleTimer()
    if (!(await this.ensureReady()) || !this.proc) return false
    const id = crypto.randomUUID()
    const payload = JSON.stringify({ id, cmd: 'warmup', model: resolveSttModel(model) }) + '\n'
    const result = await new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.armIdleTimer()
        resolve(null)
      }, timeoutMs)
      this.pending.set(id, { resolve, timer })
      try {
        this.proc?.stdin.write(payload)
      } catch (err) {
        swallow(err, 'voice.stt_worker_warmup_write_failed')
        clearTimeout(timer)
        this.pending.delete(id)
        this.armIdleTimer()
        resolve(null)
      }
    })
    this.armIdleTimer()
    return result !== null
  }

  async dispose(): Promise<void> {
    this.clearIdleTimer()
    const proc = this.proc
    if (proc) {
      try {
        proc.stdin.write(JSON.stringify({ cmd: 'quit' }) + '\n')
      } catch (err) {
        swallow(err, 'voice.stt_worker_quit_write_failed')
      }
      try {
        proc.kill()
      } catch (err) {
        swallow(err, 'voice.stt_worker_kill_failed')
      }
    }
    this.proc = null
    this.readyPromise = null
    this.rejectAll()
    if (this.dir) {
      await rm(this.dir, { recursive: true, force: true }).catch((err) =>
        swallow(err, 'voice.stt_workdir_cleanup_failed')
      )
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
      // RESET the shared line buffer (same bug as PythonWorkerPlugin): a partial
      // line from a worker killed mid-write got prepended to the new worker's
      // first output, corrupting its `ready` line — so speech recognition sat dead
      // through the whole ready timeout for the sake of a few stale bytes.
      this.stdoutBuf = ''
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
        } catch (err) {
          swallow(err, 'voice.stt_worker_ready_timeout_kill_failed')
        }
        // Don't latch unavailable on a timeout (slow first-run model download);
        // allow a later call to respawn and retry.
        this.readyPromise = null
        done(false, false)
      }, 90_000)
    })
  }

  private onLine(line: string, ready: (ok: boolean) => void): void {
    let msg: {
      ready?: boolean
      id?: string
      ok?: boolean
      text?: string
      error?: string
      segments?: Array<{ start: number; end: number; text: string }>
    }
    try {
      const parsed: unknown = JSON.parse(line)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        swallow(new Error('non-object JSON line from whisper worker'), 'voice.stt_worker_stdout_malformed', {
          preview: line.slice(0, 120)
        })
        return
      }
      msg = parsed
    } catch (err) {
      swallow(err, 'voice.stt_worker_stdout_parse_failed', { preview: line.slice(0, 120) })
      return
    }
    if (msg.ready) {
      log.info('whisper worker ready')
      ready(true)
      return
    }
    if (!msg.id) return
    // Segment-level replies (auto-captions) resolve their own pending map.
    const seg = this.segPending.get(msg.id)
    if (seg) {
      this.segPending.delete(msg.id)
      clearTimeout(seg.timer)
      if (msg.ok && Array.isArray(msg.segments)) seg.resolve(msg.segments)
      else {
        if (msg.error) log.warn('whisper segments failed:', msg.error)
        seg.resolve(null)
      }
      this.armIdleTimer()
      return
    }
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    clearTimeout(p.timer)
    if (msg.ok) p.resolve(msg.text ?? '')
    else {
      if (msg.error) log.warn('whisper transcribe failed:', msg.error)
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
    for (const [, s] of this.segPending) {
      clearTimeout(s.timer)
      s.resolve(null)
    }
    this.segPending.clear()
  }

  private kill(): void {
    const proc = this.proc
    this.proc = null
    this.readyPromise = null
    // Discard the dying worker's partial line so it cannot corrupt the next
    // worker's `ready` handshake.
    this.stdoutBuf = ''
    this.rejectAll()
    if (proc) {
      // Detach listeners BEFORE killing so the old worker's async exit/error
      // can't fire against the replacement worker.
      try {
        proc.stdout?.removeAllListeners()
        proc.stderr?.removeAllListeners()
        proc.removeAllListeners()
      } catch (err) {
        swallow(err, 'voice.stt_worker_listener_cleanup_failed')
      }
      try {
        proc.kill('SIGKILL')
      } catch (err) {
        swallow(err, 'voice.stt_worker_force_kill_failed')
      }
    }
  }
}

let worker: WhisperWorker | null = null
function getWorker(): WhisperWorker {
  if (!worker) worker = new WhisperWorker()
  return worker
}

/** What the whisper worker consumes without any conversion at all. */
const WHISPER_RATE = 16_000
const WHISPER_CHANNELS = 1
const WHISPER_BITS = 16

/**
 * Is this payload ALREADY exactly what the model wants — 16 kHz mono 16-bit PCM
 * in a RIFF/WAVE container?
 *
 * The renderer now captures raw PCM through an `AudioWorklet` and encodes this
 * header itself, so the answer is normally yes and the ffmpeg spawn below is
 * skipped entirely. Validated rather than assumed: anything else (a WebM clip
 * from an older build, a resampled fallback, a foreign sample rate) still goes
 * through the converter, so this is a fast path and not a new requirement.
 */
export function wavIsWhisperReady(buf: Buffer): boolean {
  // 44 bytes is the minimum canonical header; a shorter buffer can't be a WAV.
  if (buf.length < 44) return false
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return false
  if (buf.toString('ascii', 12, 16) !== 'fmt ') return false
  return (
    buf.readUInt16LE(20) === 1 && // audioFormat: uncompressed PCM
    buf.readUInt16LE(22) === WHISPER_CHANNELS &&
    buf.readUInt32LE(24) === WHISPER_RATE &&
    buf.readUInt16LE(34) === WHISPER_BITS
  )
}

/**
 * Recently-transcribed audio, keyed by content, plus any transcription still in
 * flight for that same content.
 *
 * This exists because the SAME utterance is deliberately submitted twice. The
 * renderer sends it as soon as speech stops, so recognition overlaps the endpoint
 * window, and again when that window expires. Whisper is deterministic here
 * (greedy decode, no context carry-over), so identical bytes have an identical
 * transcript: the second submission joins the first request instead of starting a
 * second full pass. Without the in-flight half, the two would simply race and
 * both would run — the overlap has to be shared, not just remembered.
 *
 * Bounded to a handful of entries: it only ever needs to span one utterance's
 * offset/final pair, and each value is a short string.
 */
export const MAX_TRANSCRIPT_CACHE = 8
export const TRANSCRIPT_CACHE_TTL_MS = 60_000
interface TranscriptCacheEntry {
  text: string
  storedAt: number
}
const transcriptCache = new Map<string, TranscriptCacheEntry>()
const inFlight = new Map<string, Promise<string>>()

export function pruneExpiredTranscripts(now = Date.now()): void {
  for (const [k, entry] of transcriptCache) {
    if (now - entry.storedAt >= TRANSCRIPT_CACHE_TTL_MS) {
      transcriptCache.delete(k)
    }
  }
}

export function getCachedTranscript(key: string, now = Date.now()): string | undefined {
  const entry = transcriptCache.get(key)
  if (!entry) return undefined
  if (now - entry.storedAt >= TRANSCRIPT_CACHE_TTL_MS) {
    transcriptCache.delete(key)
    return undefined
  }
  // Refresh LRU recency on hit.
  transcriptCache.delete(key)
  transcriptCache.set(key, entry)
  return entry.text
}

export function rememberTranscript(key: string, text: string, now = Date.now()): void {
  pruneExpiredTranscripts(now)
  if (transcriptCache.has(key)) transcriptCache.delete(key)
  transcriptCache.set(key, { text, storedAt: now })
  while (transcriptCache.size > MAX_TRANSCRIPT_CACHE) {
    const oldest = transcriptCache.keys().next().value
    if (oldest === undefined) break
    transcriptCache.delete(oldest)
  }
}

export function clearTranscriptCache(): void {
  transcriptCache.clear()
}

export function getTranscriptCacheSize(): number {
  return transcriptCache.size
}

/** Transcribe base64 audio (16 kHz mono WAV, or anything ffmpeg can read) → text.
 *  Empty string = no speech heard. */
export function transcribe(audioBase64: string, model: string, timeoutMs = 60_000): Promise<string> {
  const bytes = Buffer.from(audioBase64, 'base64')
  // Key on the audio + model: the same clip under a different model is a
  // different transcription.
  const key = `${resolveSttModel(model)}|${crypto.createHash('sha256').update(bytes).digest('base64')}`
  const cached = getCachedTranscript(key)
  if (cached !== undefined) return Promise.resolve(cached)
  const running = inFlight.get(key)
  if (running) return running

  const work = runTranscription(bytes, model, timeoutMs)
    .then((text) => {
      rememberTranscript(key, text)
      return text
    })
    .finally(() => {
      // Only successes are remembered; a failure must be retryable, so clearing
      // the in-flight entry regardless is what makes the next attempt real work.
      inFlight.delete(key)
    })
  inFlight.set(key, work)
  return work
}

/** Decode to a WAV on disk (converting only if we have to) and transcribe it. */
async function runTranscription(bytes: Buffer, model: string, timeoutMs: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'codexa-voice-'))
  const wav = join(dir, 'in.wav')
  try {
    if (wavIsWhisperReady(bytes)) {
      // The hot path: no encoder, no decoder, no ffmpeg process — the bytes the
      // microphone produced go straight to the model.
      await writeFile(wav, bytes)
    } else {
      const source = join(dir, 'in.src')
      await writeFile(source, bytes)
      // Normalize to 16 kHz mono WAV (what whisper expects). Cheap + one-shot.
      await exec('ffmpeg', ['-y', '-i', source, '-ar', String(WHISPER_RATE), '-ac', String(WHISPER_CHANNELS), wav])
    }
    return await transcribeWavIn(wav, dir, 'out', model, timeoutMs)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch((err) =>
      log.debug(`could not remove a transcription temp dir: ${(err as Error).message}`)
    )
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
    await rm(dir, { recursive: true, force: true }).catch((err) =>
      swallow(err, 'voice.stt_tempdir_cleanup_failed')
    )
  }
}

/** Preload faster-whisper + the selected model off the user's critical path. */
export async function warmupStt(model: string, timeoutMs = 90_000): Promise<boolean> {
  return getWorker().warmup(model, timeoutMs)
}

/**
 * Transcribe a media file → segment cues `[{start,end,text}]` via the local
 * Whisper worker (timed captions). Returns null when the worker is
 * unavailable — there is no CLI fallback because segment timings need
 * faster-whisper's structured output, and the callers degrade to a clear notice.
 */
export async function transcribeSegments(
  media: string,
  model: string,
  timeoutMs = 5 * 60_000
): Promise<Array<{ start: number; end: number; text: string }> | null> {
  return getWorker().transcribeSegments(media, model, timeoutMs)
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
  const m = resolveSttModel(model)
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
      } catch (err) {
        swallow(err, 'voice.stt_cli_output_file_fallback')
      }
      return text
    } catch (err) {
      lastErr = err
    }
  }
  // Always throw a real Error — the voice engine's catch reads `.message` to
  // build the user-facing "speech-to-text unavailable" notice.
  if (lastErr) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
  throw new Error('no whisper available')
}

function exec(cmd: string, args: string[], timeout = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 32 * 1024 * 1024, env: voiceEnv() }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr?.toString().trim() || err.message))
      else resolve(String(stdout ?? ''))
    })
  })
}

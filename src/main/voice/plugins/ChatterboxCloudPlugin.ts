import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import type { VoiceSettings } from '@shared/settings'
import type { VoiceOption, CloudTtsProbe, CloudTtsModel, CloudServerConfigPatch } from '@shared/types'
import type { TTSPlugin, SynthParams, SynthAudio } from '../runtime/types'
import { hasDevanagari } from './scriptRouting'
import {
  cancelResponseBody,
  readErrorTextCapped,
  readResponseCapped,
  validateSecureEndpoint
} from '../../security/SafeFetch'

/**
 * ChatterboxCloudPlugin — the one REMOTE TTS engine, wrapped as an ordinary
 * {@link TTSPlugin} so the runtime treats it exactly like a local model.
 *
 * Chatterbox is a ~0.5B expressive multilingual model that is too heavy for the
 * live island on CPU, so it runs on a free Kaggle T4 GPU behind a cloudflared
 * tunnel and we talk to it over HTTP. When the user selects this engine it drives
 * EVERYTHING (island real-time + non-realtime), same as any local engine — there
 * is no forced split. All connection + synthesis controls live in
 * `settings.voice.cloud`, read fresh on every call through an injected getter so
 * a settings change (new tunnel URL/token, different model) takes effect with no
 * restart.
 *
 * Design notes that matter:
 *  - `generate()` always requests `format: "wav"`. The runtime reads each clip's
 *    real length from its RIFF header to gate the microphone (mic-gate / drain
 *    backstop); an opus clip would report 0 ms and wedge that timing. Transport
 *    is a single small WAV over the tunnel — measured ~0.4–0.5 s, well under the
 *    "no 2 s of travel" bar — so wav here is the right call even though the server
 *    can also emit opus.
 *  - Emotion is NOT mapped from a hardcoded client-side table. The agent writes
 *    inline numeric directives — `(0.8)` or `(exag=0.8,cfg=0.3)` — and the SERVER
 *    parses them per sentence (`directives: true`). The configured
 *    `exaggeration` / `cfgWeight` are just the defaults when no directive is
 *    present. This keeps the expressive channel author-driven, not table-driven.
 *  - Devanagari text is routed to Hindi automatically; everything else uses the
 *    configured default language.
 */

/** The `settings.voice.cloud` sub-object. */
export type CloudConfig = VoiceSettings['cloud']
/** Injected accessor so the plugin always reads the CURRENT cloud config. */
export type CloudConfigGetter = () => CloudConfig

export const CHATTERBOX_CLOUD_ID = 'chatterbox-cloud'
export const CHATTERBOX_CLOUD_LABEL = 'Chatterbox — cloud (expressive, multilingual)'

/** The built-in speaker every model exposes; always selectable even before a probe. */
const BUILTIN_VOICE = 'default'
/**
 * Per-request synth ceiling for a SHORT line, plus the per-character allowance
 * that scales it for longer ones.
 *
 * WHY THIS IS LENGTH-SCALED: the budget was a flat 30 s for every line, but
 * generation time scales with the text. A ~10-word sentence is comfortably
 * inside 30 s; a 240-char unit from a long reply (the SentenceSplitter's soft
 * cap) is not, so a long agent reply timed out line after line and the cloud
 * voice went silent for the whole answer while short replies spoke fine. The
 * extra per-character headroom is what a long line actually needs, still bounded
 * so a dead server can never hang the speaker indefinitely.
 */
const SYNTH_TIMEOUT_MS = 30_000
/** Extra budget per character of the line (≈0.5 s/char, generous for a tunnel). */
const SYNTH_TIMEOUT_PER_CHAR_MS = 500
/** Hard ceiling so a pathological line cannot stretch the wait without bound. */
const SYNTH_TIMEOUT_MAX_MS = 180_000

/** The ceiling for one line, scaled to its length. */
function synthTimeoutFor(charCount: number): number {
  const chars = Number.isFinite(charCount) && charCount > 0 ? charCount : 0
  return Math.min(SYNTH_TIMEOUT_MAX_MS, SYNTH_TIMEOUT_MS + chars * SYNTH_TIMEOUT_PER_CHAR_MS)
}
/** Health / catalog probes are cheap; keep Settings responsive. */
const PROBE_TIMEOUT_MS = 10_000
/** Initialization / cold-start timeout: allow remote GPU containers / tunnels to wake up. */
const INIT_TIMEOUT_MS = 15_000

/** Maximum audio payload accepted from a remote TTS endpoint (32 MiB). */
const MAX_SYNTH_RESPONSE_BYTES = 32 * 1024 * 1024
/** Maximum JSON metadata response size accepted from probe endpoints (2 MiB). */
const MAX_PROBE_RESPONSE_BYTES = 2 * 1024 * 1024

/** Normalize + validate a user-configured cloud TTS base URL (HTTPS required for non-loopback). */
export function normalizeEndpoint(raw: string): string {
  return validateSecureEndpoint(raw) ?? ''
}

async function readJsonCapped(res: Response, context: string): Promise<Record<string, unknown>> {
  try {
    if (res.body || typeof res.arrayBuffer === 'function') {
      const buf = await readResponseCapped(res, MAX_PROBE_RESPONSE_BYTES)
      const parsed: unknown = JSON.parse(buf.toString('utf8'))
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    }
    const parsed: unknown = await res.json()
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch (err) {
    swallow(err, context)
    return {}
  }
}

export interface ParsedAudio {
  wav: Buffer
  sampleRate?: number
}

/**
 * Parse an audio response from the cloud TTS server.
 *
 * Flexible parsing supports:
 * - Direct binary WAV array buffer (starts with 'RIFF')
 * - JSON responses: `{ audio_base64: "...", wav: "...", audio: "...", sample_rate: 24000 }`
 *   or nested under `{ data: { ... } }`
 * - Base64 data URLs: `data:audio/wav;base64,...`
 * - Plain raw base64 string
 */
export function parseAudioResponse(rawBuf: Buffer): ParsedAudio | null {
  if (rawBuf.length === 0) return null

  // 1. Direct binary WAV
  if (rawBuf.length >= 4 && rawBuf.toString('ascii', 0, 4) === 'RIFF') {
    let sampleRate: number | undefined
    if (rawBuf.length >= 28) {
      const r = rawBuf.readUInt32LE(24)
      if (r >= 8000 && r <= 96000) sampleRate = r
    }
    return { wav: rawBuf, sampleRate }
  }

  // 2. Text / JSON / Base64 / Data URL
  const text = rawBuf.toString('utf8').trim()
  if (!text) return null

  let base64Candidate: string | null = null
  let jsonRate: number | undefined

  if (text.startsWith('{') || text.startsWith('[') || text.startsWith('"')) {
    try {
      const json: unknown = JSON.parse(text)
      if (typeof json === 'string') {
        base64Candidate = json
      } else if (json && typeof json === 'object') {
        const obj = json as Record<string, unknown>
        for (const k of ['audio_base64', 'audioBase64', 'wav', 'audio', 'audio_data', 'audioData']) {
          if (typeof obj[k] === 'string') {
            base64Candidate = obj[k]
            break
          }
        }
        if (!base64Candidate && obj.data && typeof obj.data === 'object') {
          const d = obj.data as Record<string, unknown>
          for (const k of ['audio_base64', 'audioBase64', 'wav', 'audio', 'audio_data', 'audioData']) {
            if (typeof d[k] === 'string') {
              base64Candidate = d[k]
              break
            }
          }
        }
        const sr = Number(obj.sample_rate ?? obj.sampleRate ?? obj.rate)
        if (Number.isFinite(sr) && sr > 0) jsonRate = sr
      }
    } catch (err) {
      swallow(err, 'voice.cloud_tts_audio_json_parse_fallback')
    }
  }

  if (!base64Candidate) {
    base64Candidate = text
  }

  // Strip data URL scheme if present (e.g. data:audio/wav;base64,....)
  const dataUrlPrefix = /^data:audio\/[^;]+;base64,/i
  if (dataUrlPrefix.test(base64Candidate)) {
    base64Candidate = base64Candidate.replace(dataUrlPrefix, '').trim()
  }

  // Try decoding base64
  try {
    const decoded = Buffer.from(base64Candidate, 'base64')
    if (decoded.length >= 4 && decoded.toString('ascii', 0, 4) === 'RIFF') {
      let sampleRate: number | undefined
      if (decoded.length >= 28) {
        const r = decoded.readUInt32LE(24)
        if (r >= 8000 && r <= 96000) sampleRate = r
      }
      return { wav: decoded, sampleRate: sampleRate ?? jsonRate }
    }
  } catch (err) {
    swallow(err, 'voice.cloud_tts_base64_decode_failed')
  }

  return null
}

export class ChatterboxCloudPlugin implements TTSPlugin {
  readonly id = CHATTERBOX_CLOUD_ID
  readonly label = CHATTERBOX_CLOUD_LABEL

  private readonly log = createLogger('voice:chatterbox-cloud')
  /** In-flight fetch controllers, so {@link stop} can abort them all. */
  private readonly inflight = new Set<AbortController>()
  /** Voices learned from the last live probe; falls back to the configured voice. */
  private serverVoices: VoiceOption[] | null = null

  constructor(private readonly getConfig: CloudConfigGetter) {}

  // ── config helpers ──────────────────────────────────────────────────────
  private cfg(): CloudConfig {
    return this.getConfig()
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const token = this.cfg().token?.trim()
    return {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(extra ?? {})
    }
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────
  /**
   * Reachable + authenticated? Returns false when no endpoint is configured or the
   * server can't be reached — the runtime surfaces that as a voice notice rather
   * than silently swapping engines. A reachable-but-still-loading server returns
   * true (it will be ready shortly; `generate` handles a transient 503 by returning
   * null for that one clip).
   */
  async initialize(): Promise<boolean> {
    const endpoint = normalizeEndpoint(this.cfg().endpoint)
    if (!endpoint) return false
    try {
      const res = await fetch(`${endpoint}/health`, {
        headers: this.headers(),
        redirect: 'error',
        signal: AbortSignal.timeout(INIT_TIMEOUT_MS)
      })
      await cancelResponseBody(res, 'chatterbox:/health')
      if (res.ok) return true
      // HTTP 503 means the server is reachable and running, but still cold-starting or loading models.
      // Return true so runtime doesn't falsely report engine as uninstalled during cold starts.
      if (res.status === 503) {
        this.log.info('cloud server reachable (cold starting/loading models)')
        return true
      }
      // If /health returned 404, probe /voices as fallback for servers without /health
      if (res.status === 404) {
        try {
          const vres = await fetch(`${endpoint}/voices`, {
            headers: this.headers(),
            redirect: 'error',
            signal: AbortSignal.timeout(INIT_TIMEOUT_MS)
          })
          await cancelResponseBody(vres, 'chatterbox:/voices')
          if (vres.ok || vres.status === 503) return true
        } catch (err) {
          swallow(err, 'voice.cloud_tts_voices_fallback_failed')
        }
      }
      this.log.warn(`health check failed: HTTP ${res.status}`)
      return false
    } catch (err) {
      this.log.warn('cloud server unreachable:', (err as Error).message)
      return false
    }
  }

  /** Best-effort readiness check off the critical path. A remote model is loaded
   *  server-side, so warm-up is just a cheap health ping — never a network synth. */
  async warmup(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false
    return this.initialize()
  }

  async generate(text: string, params: SynthParams, signal: AbortSignal): Promise<SynthAudio | null> {
    if (signal.aborted) return null
    const c = this.cfg()
    const endpoint = normalizeEndpoint(c.endpoint)
    if (!endpoint) return null

    // Script-driven language routing: Devanagari → Hindi, else the configured
    // default. Matches how the local Kokoro path chooses its frontend.
    const language = hasDevanagari(text) ? 'hi' : (c.language || 'en').trim() || 'en'
    const voice = (params.voice || '').trim() || (c.voice || BUILTIN_VOICE).trim() || BUILTIN_VOICE

    const preferredFormat = (c as { format?: string }).format === 'opus' ? 'opus' : 'wav'
    const body = JSON.stringify({
      text,
      model: (c.model || '').trim() || undefined,
      language,
      voice,
      exaggeration: c.exaggeration,
      cfg_weight: c.cfgWeight,
      // Negotiate requested format (defaults to WAV so the runtime can read clip duration directly from RIFF headers;
      // callers with Opus decoding enabled may opt into 'opus' for lower tunnel bandwidth).
      format: preferredFormat,
      // The server parses the agent's inline (…) numeric directives per sentence.
      directives: true
    })

    const ctrl = new AbortController()
    this.inflight.add(ctrl)
    const onAbort = (): void => ctrl.abort()
    signal.addEventListener('abort', onAbort, { once: true })
    // Distinguish OUR timeout from the caller's barge-in/stop. Both surface as an
    // AbortError, but only the former is a failure worth reporting — and it was
    // previously swallowed as "expected", which is why a long line that timed out
    // produced no log line at all and read to the owner as total silence.
    let timedOut = false
    const budget = synthTimeoutFor(text.length)
    const timer = setTimeout(() => {
      timedOut = true
      ctrl.abort()
    }, budget)
    timer.unref?.()
    const startedAt = Date.now()

    try {
      const res = await fetch(`${endpoint}/synth`, {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body,
        redirect: 'error',
        signal: ctrl.signal
      })
      if (!res.ok) {
        // Read a short capped reason (503 while loading, 4xx bad params) for the log; never throw.
        const reason = await readErrorTextCapped(res, 4096)
        this.log.warn(`synth failed: HTTP ${res.status}${reason ? ` — ${reason.slice(0, 200)}` : ''}`)
        return null
      }
      const rawBuf = await readResponseCapped(res, MAX_SYNTH_RESPONSE_BYTES)
      if (rawBuf.length === 0) {
        this.log.warn('synth returned empty audio')
        return null
      }
      const parsed = parseAudioResponse(rawBuf)
      if (!parsed) {
        const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
        const preview = rawBuf.subarray(0, 160).toString('utf8').replace(/\s+/g, ' ').trim()
        this.log.warn(
          `synth returned non-WAV bytes (content-type: ${contentType || 'missing'}; ` +
            `magic: ${rawBuf.length >= 4 ? rawBuf.toString('ascii', 0, 4) : '(empty)'}; ${rawBuf.length} bytes): ${preview.slice(0, 160)}`
        )
        return null
      }
      const headerRate = Number(res.headers.get('x-sample-rate'))
      const sampleRate = Number.isFinite(headerRate) && headerRate > 0
        ? headerRate
        : parsed.sampleRate ?? 24_000
      this.log.info('synth ok', { ms: Date.now() - startedAt, bytes: parsed.wav.length, sampleRate })
      return { wav: parsed.wav, sampleRate }
    } catch (err) {
      // A barge-in / stop is genuinely expected and stays quiet. A TIMEOUT is
      // not: it means the server was too slow for this line, which is exactly
      // what made long replies go silent without a trace. Name it, with the
      // budget and the line length, so the cause is diagnosable from the log.
      if (timedOut) {
        this.log.warn(
          `synth timed out after ${Math.round(budget / 1000)}s for a ${text.length}-char line ` +
            '(raise it or shorten the line; the server was still generating)'
        )
      } else if ((err as Error).name !== 'AbortError') {
        this.log.warn('synth request error:', (err as Error).message)
      }
      return null
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      this.inflight.delete(ctrl)
    }
  }

  /** Cancel every in-flight request without forgetting the endpoint/catalog. */
  stop(): void {
    for (const ctrl of this.inflight) {
      try {
        ctrl.abort()
      } catch (err) {
        swallow(err, 'voice.cloud_tts_abort_failed')
      }
    }
    this.inflight.clear()
  }

  /** Nothing persistent to release (no process/socket kept open) — just cancel. */
  async unload(): Promise<void> {
    this.stop()
    this.serverVoices = null
  }

  listVoices(): VoiceOption[] {
    if (this.serverVoices && this.serverVoices.length > 0) return this.serverVoices
    // Static fallback before any live probe: the configured voice + the always-present
    // built-in speaker, so Settings renders something selectable immediately.
    const configured = (this.cfg().voice || '').trim()
    const out: VoiceOption[] = [{ id: BUILTIN_VOICE, label: 'Default (server voice)' }]
    if (configured && configured !== BUILTIN_VOICE) out.unshift({ id: configured, label: configured })
    return out
  }

  defaultVoice(): string {
    return (this.cfg().voice || '').trim() || BUILTIN_VOICE
  }

  /**
   * Live catalog for the Settings UI — the "auto fetch and show in settings"
   * path. Fetches `/health` (server defaults + models) and `/voices` (voices +
   * languages), caches the voices so {@link listVoices} reflects reality, and
   * returns a structured {@link CloudTtsProbe}. Never throws: an unreachable or
   * unauthorized server comes back as `{ ok: false, error }` for the UI to show.
   */
  async probe(): Promise<CloudTtsProbe> {
    const endpoint = normalizeEndpoint(this.cfg().endpoint)
    if (!endpoint) {
      return { ok: false, ready: false, error: 'No server endpoint set.', models: [], voices: [] }
    }
    try {
      const health = await fetch(`${endpoint}/health`, {
        headers: this.headers(),
        redirect: 'error',
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
      })
      if (!health.ok && health.status !== 503) {
        await cancelResponseBody(health, 'chatterbox:probe:/health')
        const reason =
          health.status === 401 || health.status === 403
            ? 'Authentication failed — check the bearer token.'
            : `Server returned HTTP ${health.status}.`
        return { ok: false, ready: false, error: reason, models: [], voices: [] }
      }
      const h = await readJsonCapped(health, 'voice.cloud_tts_health_json_failed')
      const models = parseModels(h.models)
      const defaults = (h.defaults as Record<string, unknown>) ?? undefined
      const detail =
        typeof h.detail === 'string'
          ? h.detail
          : health.status === 503
            ? 'Server is starting up and loading models...'
            : undefined
      const ready = health.ok && h.ready === true

      // Voices come from /voices (with language labels); tolerate its absence.
      let voices: VoiceOption[] = []
      let languages: Record<string, string> | undefined
      try {
        const vres = await fetch(`${endpoint}/voices`, {
          headers: this.headers(),
          redirect: 'error',
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
        })
        if (vres.ok) {
          const vj = await readJsonCapped(vres, 'voice.cloud_tts_voices_json_failed')
          voices = parseVoices(vj.voices)
          if (vj.languages && typeof vj.languages === 'object') {
            languages = vj.languages as Record<string, string>
          }
        } else {
          await cancelResponseBody(vres, 'chatterbox:probe:/voices')
        }
      } catch (err) {
        swallow(err, 'voice.cloud_tts_voices_fetch_failed')
      }
      if (voices.length === 0) voices = [{ id: BUILTIN_VOICE, label: 'Default (server voice)' }]
      this.serverVoices = voices

      return { ok: true, ready, detail, models, voices, defaults, languages }
    } catch (err) {
      return {
        ok: false,
        ready: false,
        error: `Could not reach the server: ${(err as Error).message}`,
        models: [],
        voices: []
      }
    }
  }

  /**
   * Push a runtime-defaults change to the server (POST /config) — the path that
   * lets Settings SWITCH the active model, which the server loads on switch
   * (synthing against an unloaded model 503s). Uses the longer synth timeout
   * because a model load can take several seconds. Returns a fresh probe so the
   * UI re-renders from what the server now reports. Never throws.
   */
  async applyServerConfig(patch: CloudServerConfigPatch): Promise<CloudTtsProbe> {
    const endpoint = normalizeEndpoint(this.cfg().endpoint)
    if (!endpoint) {
      return { ok: false, ready: false, error: 'No server endpoint set.', models: [], voices: [] }
    }
    const body: Record<string, unknown> = {}
    if (patch.model !== undefined) body.model = patch.model
    if (patch.voice !== undefined) body.voice = patch.voice
    if (patch.language !== undefined) body.language = patch.language
    if (patch.exaggeration !== undefined) body.exaggeration = patch.exaggeration
    if (patch.cfgWeight !== undefined) body.cfg_weight = patch.cfgWeight
    try {
      const res = await fetch(`${endpoint}/config`, {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(SYNTH_TIMEOUT_MS)
      })
      if (!res.ok) {
        const reason = await readErrorTextCapped(res, 4096)
        return {
          ok: false,
          ready: false,
          error: `Server rejected the change: HTTP ${res.status}${reason ? ` — ${reason.slice(0, 200)}` : ''}`,
          models: [],
          voices: []
        }
      }
      await cancelResponseBody(res, 'chatterbox:/config')
    } catch (err) {
      return { ok: false, ready: false, error: `Could not apply: ${(err as Error).message}`, models: [], voices: [] }
    }
    return this.probe()
  }
}

/** Coerce the server's `models` payload into the shared {@link CloudTtsModel} shape. */
function parseModels(raw: unknown): CloudTtsModel[] {
  if (!Array.isArray(raw)) return []
  const out: CloudTtsModel[] = []
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue
    const rec = m as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id : ''
    if (!id) continue
    // `languages` may be a { code: label } map or a list of codes.
    let languages: string[] = []
    if (Array.isArray(rec.languages)) {
      languages = rec.languages.filter((x): x is string => typeof x === 'string')
    } else if (rec.languages && typeof rec.languages === 'object') {
      languages = Object.keys(rec.languages)
    }
    out.push({
      id,
      label: typeof rec.label === 'string' ? rec.label : id,
      loaded: rec.loaded === true,
      languages,
      error: typeof rec.error === 'string' ? rec.error : null
    })
  }
  return out
}

/** Coerce the server's `voices` payload into {@link VoiceOption}s for the UI. */
function parseVoices(raw: unknown): VoiceOption[] {
  if (!Array.isArray(raw)) return []
  const out: VoiceOption[] = []
  for (const v of raw) {
    if (!v || typeof v !== 'object') continue
    const rec = v as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id : ''
    if (!id) continue
    out.push({ id, label: typeof rec.label === 'string' && rec.label ? rec.label : id })
  }
  return out
}

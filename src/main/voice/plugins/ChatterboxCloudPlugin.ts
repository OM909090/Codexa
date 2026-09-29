import { createLogger } from '@shared/logger'
import type { VoiceSettings } from '@shared/settings'
import type { VoiceOption, CloudTtsProbe, CloudTtsModel, CloudServerConfigPatch } from '@shared/types'
import type { TTSPlugin, SynthParams, SynthAudio } from '../runtime/types'
import { hasDevanagari } from './scriptRouting'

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
/** Per-request synth ceiling. Generous for a long sentence over a tunnel, but
 *  bounded so a dead server never hangs the speaker. The runtime also passes its
 *  own abort signal, which we honor. */
const SYNTH_TIMEOUT_MS = 30_000
/** Health / catalog probes are cheap; fail fast so Settings stays responsive. */
const PROBE_TIMEOUT_MS = 8_000

/** Trim a trailing slash so `${base}/synth` never doubles up. */
function normalizeEndpoint(raw: string): string {
  return (raw ?? '').trim().replace(/\/+$/, '')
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
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
      })
      if (!res.ok) {
        this.log.warn(`health check failed: HTTP ${res.status}`)
        return false
      }
      return true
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

    const body = JSON.stringify({
      text,
      model: (c.model || '').trim() || undefined,
      language,
      voice,
      exaggeration: c.exaggeration,
      cfg_weight: c.cfgWeight,
      // WAV so the runtime can read the clip length from the RIFF header.
      format: 'wav',
      // The server parses the agent's inline (…) numeric directives per sentence.
      directives: true
    })

    const ctrl = new AbortController()
    this.inflight.add(ctrl)
    const onAbort = (): void => ctrl.abort()
    signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => ctrl.abort(), SYNTH_TIMEOUT_MS)

    try {
      const res = await fetch(`${endpoint}/synth`, {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body,
        signal: ctrl.signal
      })
      if (!res.ok) {
        // Read a short reason (503 while loading, 4xx bad params) for the log; never throw.
        const reason = await res.text().catch(() => '')
        this.log.warn(`synth failed: HTTP ${res.status}${reason ? ` — ${reason.slice(0, 200)}` : ''}`)
        return null
      }
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length === 0) {
        this.log.warn('synth returned empty audio')
        return null
      }
      const headerRate = Number(res.headers.get('x-sample-rate'))
      const sampleRate = Number.isFinite(headerRate) && headerRate > 0 ? headerRate : 24_000
      return { wav: buf, sampleRate }
    } catch (err) {
      // An abort (barge-in, stop, or timeout) is expected — stay quiet.
      if ((err as Error).name !== 'AbortError') {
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
      } catch {
        /* already settled */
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
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
      })
      if (!health.ok) {
        const reason =
          health.status === 401 || health.status === 403
            ? 'Authentication failed — check the bearer token.'
            : `Server returned HTTP ${health.status}.`
        return { ok: false, ready: false, error: reason, models: [], voices: [] }
      }
      const h = (await health.json().catch(() => ({}))) as Record<string, unknown>
      const models = parseModels(h.models)
      const defaults = (h.defaults as Record<string, unknown>) ?? undefined
      const detail = typeof h.detail === 'string' ? h.detail : undefined
      const ready = h.ready === true

      // Voices come from /voices (with language labels); tolerate its absence.
      let voices: VoiceOption[] = []
      let languages: Record<string, string> | undefined
      try {
        const vres = await fetch(`${endpoint}/voices`, {
          headers: this.headers(),
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
        })
        if (vres.ok) {
          const vj = (await vres.json().catch(() => ({}))) as Record<string, unknown>
          voices = parseVoices(vj.voices)
          if (vj.languages && typeof vj.languages === 'object') {
            languages = vj.languages as Record<string, string>
          }
        }
      } catch {
        /* /voices is best-effort; the built-in voice still works without it */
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
        signal: AbortSignal.timeout(SYNTH_TIMEOUT_MS)
      })
      if (!res.ok) {
        const reason = await res.text().catch(() => '')
        return {
          ok: false,
          ready: false,
          error: `Server rejected the change: HTTP ${res.status}${reason ? ` — ${reason.slice(0, 200)}` : ''}`,
          models: [],
          voices: []
        }
      }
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
      languages = Object.keys(rec.languages as Record<string, unknown>)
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

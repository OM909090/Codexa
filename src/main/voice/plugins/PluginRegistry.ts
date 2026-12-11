import { createLogger } from '@shared/logger'
import type { VoiceOption, VoiceEngineInfo, CloudTtsProbe, CloudServerConfigPatch } from '@shared/types'
import type { TTSPlugin } from '../runtime/types'
import { python, exec } from './pythonRuntime'
import { KokoroPlugin, listKokoroVoices } from './KokoroPlugin'
import { PiperPlugin, listPiperVoices } from './PiperPlugin'
import { KittenPlugin, KITTEN_VOICES } from './KittenPlugin'
import {
  ChatterboxCloudPlugin,
  CHATTERBOX_CLOUD_ID,
  CHATTERBOX_CLOUD_LABEL,
  type CloudConfigGetter
} from './ChatterboxCloudPlugin'

const log = createLogger('voice:registry')

/**
 * The plugin registry — the single place the runtime asks "give me the engine
 * for id X" and Settings asks "what's installed?".
 *
 * Every engine is lazily instantiated and cached, so the model process is only
 * spawned when first used. Discovery is a CHEAP python probe (no torch import)
 * so the Settings page loads fast; the result is cached per session.
 *
 * ── One engine, one row ─────────────────────────────────────────────────────
 * Engines are declared ONCE as {@link EngineDescriptor}s. Previously the same
 * engine had to be added in three unrelated places — a factory map, an `if` chain
 * in `listVoices`, and a hand-written block in `describe()` — so a new model meant
 * three edits that could silently disagree with each other (an engine that
 * synthesized but showed no voices, or listed voices it could not speak). A
 * single descriptor makes adding a model one file plus one row, which is the
 * property that matters if agents are going to gain voices over time.
 *
 * ── Local vs remote availability ────────────────────────────────────────────
 * A LOCAL engine proves it is installed via a cheap python `probeModule` import
 * check. A REMOTE engine (Chatterbox-cloud) has no python module — it proves
 * itself with an async HTTP health check ({@link EngineDescriptor.available}).
 * `describe()` uses whichever the descriptor declares, so both kinds coexist.
 */

interface EngineDescriptor {
  readonly id: string
  /** Human label for Settings. */
  readonly label: string
  /** The python module whose presence proves a LOCAL engine is installed. Omit
   *  for engines that self-report availability via {@link available}. */
  readonly probeModule?: string
  /** What to tell the user when the engine is unavailable. */
  readonly missing: string
  /** Construct the plugin (lazy — no process spawns / network hits until first use). */
  readonly create: () => TTSPlugin
  /** Voices to show in Settings, without spawning the model process. */
  readonly voices: () => VoiceOption[]
  /** Optional per-voice availability annotation (Kokoro's G2P language packs). */
  readonly annotate?: (voices: VoiceOption[], probe: EngineProbe) => VoiceOption[]
  /** Extra note surfaced in Settings even when the engine IS available. */
  readonly note?: string
  /**
   * Custom async availability check that OVERRIDES the python `probeModule`
   * lookup (used by the remote engine's HTTP health probe). Resolves true when
   * the engine can actually synthesize right now. Must never throw.
   */
  readonly available?: () => Promise<boolean>
}

/**
 * Cheap availability probe (no heavy torch import). Reports which LOCAL engines
 * are importable AND which Kokoro languages can actually synthesize.
 */
const ENGINE_PROBE_SCRIPT =
  'import importlib.util as u, json\n' +
  'def has(m):\n try:\n  return u.find_spec(m) is not None\n except Exception:\n  return False\n' +
  "espeak = has('espeakng_loader')\n" +
  "engines = {k: has(k) for k in ['kokoro','piper','kittentts']}\n" +
  "ja = has('fugashi') and has('pyopenjtalk')\n" +
  "zh = has('jieba') and has('pypinyin')\n" +
  "en = has('misaki') or espeak\n" +
  "langs = {'a': en, 'b': en, 'e': espeak, 'f': espeak, 'h': espeak, 'i': espeak, 'p': espeak, 'j': ja, 'z': zh}\n" +
  "print(json.dumps({'engines': engines, 'kokoroLangs': langs}))"

/** Install hints for Kokoro languages that need an optional G2P pack. */
const KOKORO_LANG_INSTALL: Record<string, string> = {
  j: 'Japanese pack — run: pip install "misaki[ja]"',
  z: 'Chinese pack — run: pip install "misaki[zh]"'
}

interface EngineProbe {
  engines: Record<string, boolean>
  kokoroLangs: Record<string, boolean>
}
const EMPTY_PROBE: EngineProbe = {
  engines: { kokoro: false, piper: false, kittentts: false },
  kokoroLangs: {}
}

/** Annotate a Kokoro voice with language availability (needs a G2P pack?). */
function annotateKokoroAvailability(voices: VoiceOption[], probe: EngineProbe): VoiceOption[] {
  return voices.map((v) => {
    const code = v.id.charAt(0)
    if (probe.kokoroLangs[code] === false) {
      return { ...v, available: false, install: KOKORO_LANG_INSTALL[code] ?? `Language pack for "${v.lang ?? code}"` }
    }
    return v
  })
}

/**
 * The LOCAL TTS engines the app knows about. Order is the order Settings shows
 * them; the remote engine (if configured) is appended after these.
 */
const LOCAL_ENGINES: readonly EngineDescriptor[] = [
  {
    id: 'kokoro',
    label: 'Kokoro — neural, multilingual (Hindi + English)',
    probeModule: 'kokoro',
    missing: 'kokoro not installed in the voice venv (run npm run setup:voice)',
    create: () => new KokoroPlugin(),
    voices: listKokoroVoices,
    annotate: annotateKokoroAvailability,
    note:
      'Speaks Hindi and English in a SINGLE voice — Devanagari is routed to the ' +
      'Hindi frontend and Latin to the English one, with the same speaker across ' +
      'both. Measured at ~0.6× realtime on CPU, so it keeps up with conversation.'
  },
  {
    id: 'piper',
    label: 'Piper — neural',
    probeModule: 'piper',
    missing: 'piper-tts not installed',
    create: () => new PiperPlugin(),
    voices: listPiperVoices
  },
  {
    id: 'kitten',
    label: 'KittenTTS — tiny, fastest',
    probeModule: 'kittentts',
    missing: 'kittentts not installed',
    create: () => new KittenPlugin(),
    voices: () => KITTEN_VOICES
  }
]

/**
 * Instantiate a plugin for a LOCAL engine id, with no registry instance.
 *
 * The one-off voiceover path (`synthToFile`) needs an engine it can construct,
 * warm and unload on its own, outside any registry — it is a self-contained
 * call with no registry and no cloud config getter. Reading the SAME descriptor
 * table the registry uses keeps engine ids in one place: a fallback configured as
 * `piper` resolves to Piper here and to Piper there, and neither path carries a
 * second id→plugin mapping that could drift.
 *
 * Returns null for the remote engine and for any id this build does not know,
 * rather than substituting a different model.
 */
export function createLocalPlugin(engineId: string): TTSPlugin | null {
  return LOCAL_ENGINES.find((e) => e.id === engineId)?.create() ?? null
}

export class PluginRegistry {
  private readonly plugins = new Map<string, TTSPlugin>()
  private readonly descriptors: EngineDescriptor[]
  private readonly byId: Map<string, EngineDescriptor>
  private probeCache: EngineProbe | null = null

  /**
   * @param cloudConfig Accessor for `settings.voice.cloud`. When provided, the
   *   remote Chatterbox-cloud engine is registered and driven from it; when
   *   omitted (e.g. a standalone/one-off use like the speech tools' local
   *   voiceover), only the local engines exist.
   */
  constructor(private readonly cloudConfig?: CloudConfigGetter) {
    this.descriptors = [...LOCAL_ENGINES]
    if (cloudConfig) {
      this.descriptors.push({
        id: CHATTERBOX_CLOUD_ID,
        label: CHATTERBOX_CLOUD_LABEL,
        missing: 'No cloud TTS server configured or reachable (Settings › Voice › Cloud server).',
        create: () => new ChatterboxCloudPlugin(cloudConfig),
        // Live voices come from the plugin instance after a probe; the plugin's own
        // fallback (configured voice + built-in) renders before any probe runs.
        voices: () => [],
        // Catalog availability is a CHEAP "is an endpoint configured?" check — never
        // a network call — so opening Settings never stalls on a remote health probe
        // when the server is down. The Settings panel's Connect action reports real
        // reachability, and the plugin's initialize() still does the true health
        // check when the runtime actually needs to speak. We also touch the (lazy,
        // network-free) plugin instance so listVoices() delegates to it — that's
        // where discovered voices (post-probe) and the built-in fallback live.
        available: async () => {
          const configured = !!(cloudConfig().endpoint || '').trim()
          if (configured) this.get(CHATTERBOX_CLOUD_ID)
          return configured
        },
        note:
          'Remote GPU engine (Kaggle + cloudflared). Selecting it wires ALL voice — ' +
          'live island and everything else — to the server. Set the endpoint, token, ' +
          'model, voice, and parameters below, then Connect.'
      })
    }
    this.byId = new Map(this.descriptors.map((e) => [e.id, e]))
  }

  /** Every declared engine id, in Settings order. */
  get engineIds(): readonly string[] {
    return this.descriptors.map((e) => e.id)
  }

  /** True when `engineId` is an engine this build knows about. */
  knows(engineId: string): boolean {
    return this.byId.has(engineId)
  }

  /**
   * Get (or lazily create) the plugin for an engine id.
   *
   * Returns null for an id this build does not know, rather than quietly
   * substituting a different engine. Silently swapping in another model was
   * worse than failing: the user asked for a specific voice — in this app's case
   * possibly the only one that speaks their language — and got a different voice
   * with no indication anything had gone wrong. The caller reports it instead.
   */
  get(engineId: string): TTSPlugin | null {
    const descriptor = this.byId.get(engineId)
    if (!descriptor) return null
    let plugin = this.plugins.get(engineId)
    if (!plugin) {
      plugin = descriptor.create()
      this.plugins.set(engineId, plugin)
    }
    return plugin
  }

  /** Default voice id for an engine (used when nothing is selected yet). */
  defaultVoiceForEngine(engineId: string): string {
    const p = this.get(engineId)
    return p ? p.defaultVoice() : ''
  }

  /**
   * Selectable voices for an engine, WITHOUT spawning its model process.
   *
   * Prefers a live plugin when one already exists, because an engine that has
   * run knows its real catalogue (an engine can enumerate the voices in the
   * checkpoint it actually downloaded, or the voices a remote server reported);
   * otherwise falls back to the descriptor's static list so Settings renders
   * instantly on a cold start.
   */
  listVoices(engineId: string): VoiceOption[] {
    const live = this.plugins.get(engineId)
    if (live) return live.listVoices()
    return this.byId.get(engineId)?.voices() ?? []
  }

  /** Force the next {@link describe} to re-probe (after an install). */
  refresh(): void {
    this.probeCache = null
  }

  /**
   * Runtime discovery of installed engines + their real voices — the single
   * source the Settings UI is built from. Local engines the machine lacks report
   * `available:false`; the remote engine reports availability from an HTTP health
   * check. Voices are enumerated from what's actually present.
   */
  async describe(): Promise<VoiceEngineInfo[]> {
    const probe = await this.probe()
    return Promise.all(
      this.descriptors.map(async (e) => {
        const available = e.available
          ? await e.available().catch(() => false)
          : probe.engines[e.probeModule ?? ''] === true
        const voices = available ? (e.annotate ? e.annotate(this.listVoices(e.id), probe) : this.listVoices(e.id)) : []
        return {
          id: e.id,
          label: e.label,
          available,
          error: available ? e.note : e.missing,
          voices
        }
      })
    )
  }

  /**
   * Live catalog from the remote cloud server (models/voices/defaults) for the
   * Settings "Connect" action. No-op — `{ ok:false }` — when no cloud engine is
   * registered. Never throws.
   */
  async probeCloud(): Promise<CloudTtsProbe> {
    if (!this.cloudConfig) {
      return { ok: false, ready: false, error: 'Cloud engine is not available in this context.', models: [], voices: [] }
    }
    return this.cloudPlugin().probe()
  }

  /**
   * Push a runtime-defaults change (e.g. switch the active model) to the remote
   * server and return a fresh catalog. No-op when no cloud engine is registered.
   */
  async applyCloud(patch: CloudServerConfigPatch): Promise<CloudTtsProbe> {
    if (!this.cloudConfig) {
      return { ok: false, ready: false, error: 'Cloud engine is not available in this context.', models: [], voices: [] }
    }
    return this.cloudPlugin().applyServerConfig(patch)
  }

  /** Release every spawned model process (shutdown / engine swap). */
  async disposeAll(): Promise<void> {
    await Promise.all(
      [...this.plugins.values()].map((p) =>
        p.unload().catch((err) => log.warn(`unloading ${p.id} failed:`, err))
      )
    )
    this.plugins.clear()
  }

  /** The (lazily created) remote plugin instance — only called when a cloud
   *  config getter was provided, so the cast is safe. */
  private cloudPlugin(): ChatterboxCloudPlugin {
    return this.get(CHATTERBOX_CLOUD_ID) as ChatterboxCloudPlugin
  }

  private async probe(): Promise<EngineProbe> {
    if (this.probeCache) return this.probeCache
    const py = await python()
    if (!py) {
      this.probeCache = EMPTY_PROBE
      return this.probeCache
    }
    try {
      const out = await exec(py, ['-c', ENGINE_PROBE_SCRIPT], 15_000)
      const parsed = parseEngineProbeOutput(out)
      if (!parsed) {
        log.warn('engine probe produced no valid JSON payload:', out.trim().slice(0, 200))
        this.probeCache = EMPTY_PROBE
      } else {
        this.probeCache = parsed
      }
    } catch (err) {
      log.warn('engine probe failed:', (err as Error).message)
      this.probeCache = EMPTY_PROBE
    }
    return this.probeCache ?? EMPTY_PROBE
  }
}

/**
 * Extract the last valid {@link EngineProbe} JSON line from subprocess stdout,
 * ignoring any preceding Python deprecation warnings or library banners.
 */
export function parseEngineProbeOutput(raw: string): EngineProbe | null {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line || !line.startsWith('{')) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const rec = parsed as Record<string, unknown>
      if (!rec.engines || typeof rec.engines !== 'object' || Array.isArray(rec.engines)) continue
      const engines = rec.engines as Partial<EngineProbe['engines']>
      const kokoroLangs =
        rec.kokoroLangs && typeof rec.kokoroLangs === 'object' && !Array.isArray(rec.kokoroLangs)
          ? (rec.kokoroLangs as Record<string, boolean>)
          : {}
      return {
        engines: {
          kokoro: Boolean(engines.kokoro),
          kittentts: Boolean(engines.kittentts),
          piper: Boolean(engines.piper)
        },
        kokoroLangs
      }
    } catch (err) {
      // Continue scanning upward in case trailing non-JSON output appeared after JSON.
      log.debug('skipping non-JSON engine probe line:', (err as Error).message)
    }
  }
  return null
}

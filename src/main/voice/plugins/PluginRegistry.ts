import { createLogger } from '@shared/logger'
import type { VoiceOption, VoiceEngineInfo } from '@shared/types'
import type { TTSPlugin } from '../runtime/types'
import { python, exec } from './pythonRuntime'
import { KokoroPlugin, listKokoroVoices } from './KokoroPlugin'
import { PiperPlugin, listPiperVoices } from './PiperPlugin'
import { KittenPlugin, KITTEN_VOICES } from './KittenPlugin'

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
 * Engines are declared ONCE in {@link ENGINES}. Previously the same engine had
 * to be added in three unrelated places — a factory map, an `if` chain in
 * `listVoices`, and a hand-written block in `describe()` — so a new model meant
 * three edits that could silently disagree with each other (an engine that
 * synthesized but showed no voices, or listed voices it could not speak). A
 * single descriptor makes adding a model one file plus one row, which is the
 * property that matters if agents are going to gain voices over time.
 */

interface EngineDescriptor {
  readonly id: string
  /** Human label for Settings. */
  readonly label: string
  /** The python module whose presence proves the engine is installed. */
  readonly probeModule: string
  /** What to tell the user when that module is missing. */
  readonly missing: string
  /** Construct the plugin (lazy — no process spawns until first use). */
  readonly create: () => TTSPlugin
  /** Voices to show in Settings, without spawning the model process. */
  readonly voices: () => VoiceOption[]
  /** Optional per-voice availability annotation (Kokoro's G2P language packs). */
  readonly annotate?: (voices: VoiceOption[], probe: EngineProbe) => VoiceOption[]
  /** Extra note surfaced in Settings even when the engine IS available. */
  readonly note?: string
}

/**
 * Cheap availability probe (no heavy torch import). Reports which engines are
 * importable AND which Kokoro languages can actually synthesize.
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
 * Every TTS engine the app knows about. Order is the order Settings shows them.
 */
const ENGINES: readonly EngineDescriptor[] = [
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

const BY_ID = new Map(ENGINES.map((e) => [e.id, e]))

export class PluginRegistry {
  private readonly plugins = new Map<string, TTSPlugin>()
  private probeCache: EngineProbe | null = null

  /** Every declared engine id, in Settings order. */
  get engineIds(): readonly string[] {
    return ENGINES.map((e) => e.id)
  }

  /** True when `engineId` is an engine this build knows about. */
  knows(engineId: string): boolean {
    return BY_ID.has(engineId)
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
    const descriptor = BY_ID.get(engineId)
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
   * checkpoint it actually downloaded); otherwise falls back to the descriptor's
   * static list so Settings renders instantly on a cold start.
   */
  listVoices(engineId: string): VoiceOption[] {
    const live = this.plugins.get(engineId)
    if (live) return live.listVoices()
    return BY_ID.get(engineId)?.voices() ?? []
  }

  /** Force the next {@link describe} to re-probe (after an install). */
  refresh(): void {
    this.probeCache = null
  }

  /**
   * Runtime discovery of installed engines + their real voices — the single
   * source the Settings UI is built from. Engines the machine lacks report
   * `available:false`; voices are enumerated from what's actually present.
   */
  async describe(): Promise<VoiceEngineInfo[]> {
    const probe = await this.probe()
    return ENGINES.map((e) => {
      const available = probe.engines[e.probeModule] === true
      const voices = available ? (e.annotate ? e.annotate(this.listVoices(e.id), probe) : this.listVoices(e.id)) : []
      return {
        id: e.id,
        label: e.label,
        available,
        error: available ? e.note : e.missing,
        voices
      }
    })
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

  private async probe(): Promise<EngineProbe> {
    if (this.probeCache) return this.probeCache
    const py = await python()
    if (!py) {
      this.probeCache = EMPTY_PROBE
      return this.probeCache
    }
    try {
      const out = await exec(py, ['-c', ENGINE_PROBE_SCRIPT], 15_000)
      const parsed = JSON.parse(out.trim()) as EngineProbe
      this.probeCache = { engines: parsed.engines ?? EMPTY_PROBE.engines, kokoroLangs: parsed.kokoroLangs ?? {} }
    } catch (err) {
      log.warn('engine probe failed:', (err as Error).message)
      this.probeCache = EMPTY_PROBE
    }
    return this.probeCache ?? EMPTY_PROBE
  }
}

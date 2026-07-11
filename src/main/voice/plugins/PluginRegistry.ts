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
 */

/**
 * Cheap availability probe (no heavy torch import). Reports which engines are
 * importable AND which Kokoro languages can actually synthesize.
 */
const ENGINE_PROBE_SCRIPT =
  'import importlib.util as u, json\n' +
  'def has(m):\n return u.find_spec(m) is not None\n' +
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
const EMPTY_PROBE: EngineProbe = { engines: { kokoro: false, piper: false, kittentts: false }, kokoroLangs: {} }

/** Annotate a Kokoro voice with language availability (needs a G2P pack?). */
function annotateKokoroAvailability(voices: VoiceOption[], langs: Record<string, boolean>): VoiceOption[] {
  return voices.map((v) => {
    const code = v.id.charAt(0)
    if (langs[code] === false) {
      return { ...v, available: false, install: KOKORO_LANG_INSTALL[code] ?? `Language pack for "${v.lang ?? code}"` }
    }
    return v
  })
}

export class PluginRegistry {
  private readonly plugins = new Map<string, TTSPlugin>()
  private probeCache: EngineProbe | null = null

  /** Factories keep the plugin classes lazy — no process spawns until used. */
  private readonly factories: Record<string, () => TTSPlugin> = {
    kokoro: () => new KokoroPlugin(),
    piper: () => new PiperPlugin(),
    kitten: () => new KittenPlugin()
  }

  /** The always-installable last-resort engine. */
  readonly fallbackId = 'kitten'

  /**
   * Get (or lazily create) the plugin for an engine id. An UNKNOWN id resolves
   * to the always-installable fallback engine ({@link fallbackId}) rather than
   * null — a mistyped/removed engine still yields a working voice instead of
   * silence. Returns null only in the impossible case that even the fallback
   * factory is missing.
   */
  get(engineId: string): TTSPlugin | null {
    const id = this.factories[engineId] ? engineId : this.fallbackId
    let plugin = this.plugins.get(id)
    if (!plugin) {
      const factory = this.factories[id]
      if (!factory) return null
      plugin = factory()
      this.plugins.set(id, plugin)
    }
    return plugin
  }

  /** The fallback plugin (KittenTTS) used when the chosen engine is unavailable. */
  fallback(): TTSPlugin | null {
    return this.get(this.fallbackId)
  }

  /** Default voice id for an engine (used when nothing is selected yet). */
  defaultVoiceForEngine(engineId: string): string {
    const p = this.get(engineId)
    return p ? p.defaultVoice() : ''
  }

  /** Selectable voices for the active engine (for Settings' quick list). */
  listVoices(engineId: string): VoiceOption[] {
    if (engineId === 'kokoro') return listKokoroVoices()
    if (engineId === 'piper') return listPiperVoices()
    return KITTEN_VOICES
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
    const e = probe.engines
    return [
      {
        id: 'kokoro',
        label: 'Kokoro — neural, multilingual (best)',
        available: !!e.kokoro,
        error: e.kokoro ? undefined : 'kokoro not installed in the voice venv (run npm run setup:voice)',
        voices: e.kokoro ? annotateKokoroAvailability(listKokoroVoices(), probe.kokoroLangs) : []
      },
      {
        id: 'piper',
        label: 'Piper — neural',
        available: !!e.piper,
        error: e.piper ? undefined : 'piper-tts not installed',
        voices: e.piper ? listPiperVoices() : []
      },
      {
        id: 'kitten',
        label: 'KittenTTS — tiny fallback',
        available: !!e.kittentts,
        error: e.kittentts ? undefined : 'kittentts not installed',
        voices: e.kittentts ? KITTEN_VOICES : []
      }
    ]
  }

  /** Release every spawned model process (shutdown / engine swap). */
  async disposeAll(): Promise<void> {
    await Promise.all([...this.plugins.values()].map((p) => p.unload().catch(() => undefined)))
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

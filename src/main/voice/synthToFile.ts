import { writeFile } from 'node:fs/promises'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { DEFAULT_KOKORO_VOICE, KokoroPlugin } from './plugins/KokoroPlugin'
import { ChatterboxCloudPlugin, CHATTERBOX_CLOUD_ID, type CloudConfig } from './plugins/ChatterboxCloudPlugin'
import { prosodyFor } from './runtime/EmotionAnalyzer'
import type { SynthParams, TTSPlugin } from './runtime/types'

const log = createLogger('voice:synth-file')

/** Outcome of a one-off synthesis: the engine used, or a human reason it failed. */
export interface SynthToFileResult {
  ok: boolean
  engine?: string
  reason?: string
}

/**
 * One-off text-to-speech synthesis to a WAV file, used by the speech tools to
 * generate a voiceover TRACK (vs. live sentence-by-sentence speech). It spawns
 * the chosen engine, synthesizes the whole line, writes the WAV, then unloads —
 * a heavy but fully self-contained call.
 *
 * Engine selection follows the app's Voice setting: when the user has selected
 * the cloud engine (`engine === 'chatterbox-cloud'`) and a server endpoint is
 * configured, the voiceover is generated on the remote GPU; otherwise it uses
 * the local, FREE Kokoro engine (the historical default, and the safe fallback).
 * Both implement the same {@link TTSPlugin} contract, so the lifecycle here is
 * identical either way.
 *
 * Degrades gracefully: returns `{ ok: false, reason }` when the chosen engine
 * isn't available, so the caller can fall back to attaching an existing
 * audio file. Never throws.
 */
export async function synthesizeToFile(
  text: string,
  outPath: string,
  opts: {
    voice?: string
    speed?: number
    /** Engine id to use ('chatterbox-cloud' or a local engine). Defaults to Kokoro. */
    engine?: string
    /** Cloud server config, required when `engine === 'chatterbox-cloud'`. */
    cloud?: CloudConfig
  } = {}
): Promise<SynthToFileResult> {
  const clean = (text ?? '').trim()
  if (!clean) return { ok: false, reason: 'No text to synthesize.' }

  const useCloud = opts.engine === CHATTERBOX_CLOUD_ID && !!opts.cloud?.endpoint?.trim()
  const cloud = opts.cloud
  const plugin: TTSPlugin = useCloud
    ? new ChatterboxCloudPlugin(() => cloud as CloudConfig)
    : new KokoroPlugin()
  const controller = new AbortController()
  try {
    const ready = await plugin.initialize()
    if (!ready) {
      return {
        ok: false,
        reason: useCloud
          ? 'Cloud TTS server is unreachable. Check the endpoint and token in Settings › Voice.'
          : 'Local TTS (Kokoro) is not installed. Run scripts/setup-voice.sh to enable free voiceover.'
      }
    }
    const fallbackVoice = useCloud ? (cloud?.voice || 'default') : DEFAULT_KOKORO_VOICE
    const voice = (opts.voice || '').trim() || fallbackVoice
    const speed = opts.speed && opts.speed > 0 ? opts.speed : 1
    const params: SynthParams = { voice, speed, noise: 0.667, emotion: 'neutral', prosody: prosodyFor('neutral') }
    const audio = await plugin.generate(clean, params, controller.signal)
    if (!audio) {
      return {
        ok: false,
        reason: useCloud
          ? 'Cloud TTS produced no audio (server busy, model still loading, or the text was unpronounceable).'
          : 'TTS produced no audio (text may be unpronounceable, or synthesis timed out — keep voiceovers to a few sentences).'
      }
    }
    await writeFile(outPath, audio.wav)
    return { ok: true, engine: plugin.id }
  } catch (err) {
    log.warn('synthesizeToFile failed', err)
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  } finally {
    await plugin.unload().catch((e) => swallow(e, 'voice.synth_file_unload_failed', {}))
  }
}

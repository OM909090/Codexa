import { writeFile } from 'node:fs/promises'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { DEFAULT_KOKORO_VOICE, KokoroPlugin } from './plugins/KokoroPlugin'
import { prosodyFor } from './runtime/EmotionAnalyzer'
import type { SynthParams } from './runtime/types'

const log = createLogger('voice:synth-file')

/** Outcome of a one-off synthesis: the engine used, or a human reason it failed. */
export interface SynthToFileResult {
  ok: boolean
  engine?: string
  reason?: string
}

/**
 * One-off text-to-speech synthesis to a WAV file using the local, FREE Kokoro
 * engine — the same neural TTS that powers the assistant's voice. Spawns the
 * model, synthesizes the whole line, writes the WAV, then unloads; a heavy but
 * fully self-contained call, which is exactly what generating a voiceover TRACK
 * (vs. live sentence-by-sentence speech) wants.
 *
 * Degrades gracefully: returns `{ ok: false, reason }` when the voice runtime
 * isn't installed, so the Content Studio can fall back to attaching an existing
 * audio file. Never throws.
 */
export async function synthesizeToFile(
  text: string,
  outPath: string,
  opts: { voice?: string; speed?: number } = {}
): Promise<SynthToFileResult> {
  const clean = (text ?? '').trim()
  if (!clean) return { ok: false, reason: 'No text to synthesize.' }

  const plugin = new KokoroPlugin()
  const controller = new AbortController()
  try {
    const ready = await plugin.initialize()
    if (!ready) {
      return {
        ok: false,
        reason: 'Local TTS (Kokoro) is not installed. Run scripts/setup-voice.sh to enable free voiceover.'
      }
    }
    const voice = (opts.voice || '').trim() || DEFAULT_KOKORO_VOICE
    const speed = opts.speed && opts.speed > 0 ? opts.speed : 1
    const params: SynthParams = { voice, speed, noise: 0.667, emotion: 'neutral', prosody: prosodyFor('neutral') }
    const audio = await plugin.generate(clean, params, controller.signal)
    if (!audio) {
      return { ok: false, reason: 'TTS produced no audio (text may be unpronounceable, or synthesis timed out — keep voiceovers to a few sentences).' }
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

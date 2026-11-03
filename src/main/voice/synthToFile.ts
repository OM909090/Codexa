import { writeFile } from 'node:fs/promises'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { DEFAULT_KOKORO_VOICE, KokoroPlugin } from './plugins/KokoroPlugin'
import { ChatterboxCloudPlugin, CHATTERBOX_CLOUD_ID, type CloudConfig } from './plugins/ChatterboxCloudPlugin'
import { createLocalPlugin } from './plugins/PluginRegistry'
import { resolveTtsFallback } from './ttsFallback'
import { prosodyFor } from './runtime/EmotionAnalyzer'
import type { SynthParams, TTSPlugin } from './runtime/types'

const log = createLogger('voice:synth-file')

/** Outcome of a one-off synthesis: the engine used, or a human reason it failed. */
export interface SynthToFileResult {
  ok: boolean
  engine?: string
  reason?: string
}

/** One engine's attempt at the line: the WAV it made, or why it could not. */
type Attempt = { wav: Buffer } | { reason: string }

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
 * The remote engine gets the same outage behaviour as live speech: if the user
 * configured `voice.ttsFallbackEngine` and the server cannot produce the line,
 * that engine synthesizes it instead. {@link resolveTtsFallback} makes the
 * decision identically to the live path, so a voiceover is never written from a
 * dead tunnel while the assistant is quietly speaking from a local one.
 *
 * Degrades gracefully: returns `{ ok: false, reason }` when no engine could
 * speak, so the caller can fall back to attaching an existing audio file. Never
 * throws.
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
  } = {},
  /** Optional second options bag — accepted so callers may pass engine/cloud
   *  selection separately from voice/speed (e.g. the speech tools forward the
   *  configured engine this way). */
  engineOpts: {
    engine?: string
    cloud?: CloudConfig
    /** `voice.ttsFallbackEngine` — used only when the primary is the remote engine. */
    fallbackEngine?: string
    /** That fallback engine's own voice id, from the same per-engine map. */
    fallbackVoice?: string
  } = {}
): Promise<SynthToFileResult> {
  const clean = (text ?? '').trim()
  if (!clean) return { ok: false, reason: 'No text to synthesize.' }

  const engine = engineOpts.engine ?? opts.engine
  const cloudCfg = engineOpts.cloud ?? opts.cloud
  const useCloud = engine === CHATTERBOX_CLOUD_ID && !!cloudCfg?.endpoint?.trim()
  const cloud = cloudCfg
  const primaryId = useCloud ? CHATTERBOX_CLOUD_ID : 'kokoro'
  // Gated on the primary actually being the remote engine: when no endpoint is
  // configured this call is already local Kokoro, so there is nothing to fall
  // back FROM.
  const fallbackId = resolveTtsFallback(primaryId, engineOpts.fallbackEngine)
  const startedAt = Date.now()
  log.info('synth start', { engine: primaryId, chars: clean.length, fallback: fallbackId || 'none' })

  const speed = opts.speed && opts.speed > 0 ? opts.speed : 1
  const params: SynthParams = {
    voice: (opts.voice || '').trim(),
    speed,
    noise: 0.667,
    emotion: 'neutral',
    prosody: prosodyFor('neutral')
  }

  const primary = useCloud ? new ChatterboxCloudPlugin(() => cloud as CloudConfig) : new KokoroPlugin()
  const primaryVoice = useCloud ? cloud?.voice || 'default' : DEFAULT_KOKORO_VOICE
  const result = await attempt(primary, clean, { ...params, voice: params.voice.trim() || primaryVoice }, {
    unavailable: useCloud
      ? 'Cloud TTS server is unreachable. Check the endpoint and token in Settings › Voice.'
      : 'Local TTS (Kokoro) is not installed. Run scripts/setup-voice.sh to enable free voiceover.',
    noAudio: useCloud
      ? 'Cloud TTS produced no audio (server busy, model still loading, or the text was unpronounceable).'
      : 'TTS produced no audio (text may be unpronounceable, or synthesis timed out — keep voiceovers to a few sentences).'
  })

  // The primary spoke: nothing else is loaded, spawned or paid for.
  if ('wav' in result) return await writeClip(result.wav, primaryId, outPath, startedAt)

  if (fallbackId) {
    const fallback = createLocalPlugin(fallbackId)
    if (fallback) {
      log.warn(`synth falling back to "${fallbackId}" — the remote engine failed: ${result.reason}`)
      // The substitute speaks in its OWN voice, never the remote engine's.
      const retry = await attempt(
        fallback,
        clean,
        { ...params, voice: (engineOpts.fallbackVoice || '').trim() },
        {
          unavailable: `Fallback engine "${fallbackId}" is not installed. Run scripts/setup-voice.sh.`,
          noAudio: `Fallback engine "${fallbackId}" produced no audio.`
        }
      )
      if ('wav' in retry) return await writeClip(retry.wav, fallbackId, outPath, startedAt)
      return { ok: false, reason: `${result.reason} Fallback engine "${fallbackId}" failed too: ${retry.reason}` }
    }
    log.warn(`synth fallback engine "${fallbackId}" is not a known local engine — staying silent`)
  }
  return { ok: false, reason: result.reason }
}

/**
 * Run one engine over the line. Always unloads it, and never throws — a failure
 * comes back as a reason the caller can show or act on.
 */
async function attempt(
  plugin: TTSPlugin,
  text: string,
  params: SynthParams,
  ctx: { unavailable: string; noAudio: string }
): Promise<Attempt> {
  const controller = new AbortController()
  try {
    if (!(await plugin.initialize())) {
      log.warn('synth init failed', { engine: plugin.id })
      return { reason: ctx.unavailable }
    }
    const audio = await plugin.generate(text, params, controller.signal)
    if (!audio) {
      log.warn('synth produced no audio', { engine: plugin.id, chars: text.length })
      return { reason: ctx.noAudio }
    }
    return { wav: audio.wav }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    log.warn('synthesizeToFile failed', { engine: plugin.id, reason })
    return { reason }
  } finally {
    await plugin.unload().catch((e) => swallow(e, 'voice.synth_file_unload_failed', {}))
  }
}

async function writeClip(wav: Buffer, engineId: string, outPath: string, startedAt: number): Promise<SynthToFileResult> {
  const magic = wav.length >= 4 ? wav.toString('ascii', 0, 4) : ''
  if (magic !== 'RIFF') {
    log.warn('synth payload is not a WAV', { engine: engineId, magic: magic || '(empty)', bytes: wav.length })
    return {
      ok: false,
      reason: 'The TTS engine returned a corrupted file (not a WAV). Try again, or switch the voice engine in Settings › Voice.'
    }
  }
  await writeFile(outPath, wav)
  log.info('synth done', { engine: engineId, ms: Date.now() - startedAt, bytes: wav.length })
  return { ok: true, engine: engineId }
}
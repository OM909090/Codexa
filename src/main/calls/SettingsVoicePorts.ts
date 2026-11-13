import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLogger } from '@shared/logger'
import { transcribeWithSource, DEFAULT_STT_MODEL } from '../voice/stt/SpeechToText'
import { synthesizeToFile } from '../voice/synthToFile'
import { resolveTtsFallback } from '../voice/ttsFallback'
import type { IConfigService } from '../contracts'
import type { AgentPort, SttPort, TtsPort } from './CallVoiceSession'

const log = createLogger('calls:voice')

/**
 * Voice ports for calls that follow the SETTINGS — they do not choose an engine.
 *
 * A call is not a separate voice product. If Om picks ElevenLabs for TTS and a
 * remote Whisper for STT in Settings, a call must use exactly those, including
 * the same fallback chain and the same per-engine voice map. Re-reading
 * `config.get().voice` on every utterance is what makes that true: a settings
 * change lands mid-call without tearing anything down.
 *
 * This is why these ports delegate instead of spawning their own models. An
 * earlier version of this file ran its own faster-whisper and kokoro workers,
 * which meant a call silently ignored the configured engine — the exact bug this
 * file exists to prevent. The desktop pipeline (`synthesizeToFile` /
 * `transcribeWithSource`) is the single place engine selection lives; there is now
 * only one.
 */

/** Wrap raw PCM in a WAV header: every STT backend wants a container, not samples. */
function pcmToWav(pcm: Buffer, rate: number): Buffer {
  const head = Buffer.alloc(44)
  head.write('RIFF', 0, 'ascii')
  head.writeUInt32LE(36 + pcm.length, 4)
  head.write('WAVEfmt ', 8, 'ascii')
  head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20) // PCM
  head.writeUInt16LE(1, 22) // mono
  head.writeUInt32LE(rate, 24)
  head.writeUInt32LE(rate * 2, 28) // byte rate
  head.writeUInt16LE(2, 32) // block align
  head.writeUInt16LE(16, 34) // bits per sample
  head.write('data', 36, 'ascii')
  head.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([head, pcm])
}

/** The configured voice for one engine, from `settings.voice.voices`. */
function voiceFor(config: IConfigService, engine: string): string | undefined {
  const v = config.get().voice
  const map = v.voices as Record<string, unknown> | undefined
  return map?.[engine] as string | undefined
}

/** STT through the configured source — local worker or any registered provider. */
export class SettingsStt implements SttPort {
  constructor(private readonly config: IConfigService) {}
  async transcribe(pcm: Buffer, rate = 16_000): Promise<string> {
    if (!pcm.length) return ''
    const v = this.config.get().voice
    // An empty transcript is a FAILED transcription, not silence — the call
    // session treats "" as "no speech" and keeps the floor with the owner.
    // A backend that THROWS (unreachable provider, missing binary) is the same
    // failure and must never surface as anything the session could act on.
    try {
      return (
        (await transcribeWithSource(v.sttSource, pcmToWav(pcm, rate).toString('base64'), {
          model: v.sttModel || DEFAULT_STT_MODEL,
          timeoutMs: v.sttTimeoutMs,
          cloud: { endpoint: v.cloud?.endpoint ?? '', token: v.cloud?.token ?? '' }
        })) ?? ''
      )
    } catch (err) {
      log.warn(`call STT failed (${v.sttSource}):`, err instanceof Error ? err.message : err)
      return ''
    }
  }
}

/** TTS through the configured engine, writing to a temp file and returning bytes. */
export class SettingsTts implements TtsPort {
  private seq = 0
  private dir: string | null = null

  constructor(private readonly config: IConfigService) {}

  async synthesize(text: string): Promise<Buffer | null> {
    const clean = (text ?? '').trim()
    if (!clean) return null
    const v = this.config.get().voice
    const fallbackEngine = resolveTtsFallback(v.engine, v.ttsFallbackEngine)
    this.dir ??= await mkdtemp(join(tmpdir(), 'codexa-call-tts-'))
    const path = join(this.dir, `turn-${++this.seq}.wav`)
    const res = await synthesizeToFile(
      clean,
      path,
      { voice: voiceFor(this.config, v.engine), speed: v.rate },
      {
        engine: v.engine,
        cloud: v.cloud,
        fallbackEngine,
        fallbackVoice: voiceFor(this.config, fallbackEngine)
      }
    )
    if (!res.ok) {
      // Report the engine's own reason; falling back to silence would make the
      // agent look broken rather than the engine misconfigured.
      log.warn(`call TTS failed (${v.engine}): ${res.reason}`)
      return null
    }
    return readFile(path)
  }

  async dispose(): Promise<void> {
    if (this.dir) await rm(this.dir, { recursive: true, force: true })
    this.dir = null
  }
}

/**
 * An agent adapter around Codexa's own turn machinery.
 *
 * The call does NOT get a second agent: it borrows the runtime the desktop uses,
 * with an AbortSignal so a barge-in stops a slow generation rather than talking
 * over the owner — the difference between a conversation and an interruption loop.
 */
export class RuntimeAgent implements AgentPort {
  constructor(private readonly turn: (text: string, signal: AbortSignal) => Promise<string>) {}
  async respond(transcript: string, signal: AbortSignal): Promise<string> {
    if (signal.aborted) return ''
    const reply = await this.turn(transcript, signal)
    return signal.aborted ? '' : reply
  }
}

/** Voice ports for a call, following the owner's settings. */
export function createSettingsVoicePorts(config: IConfigService): {
  stt: SettingsStt
  tts: SettingsTts
  dispose(): Promise<void>
} {
  const stt = new SettingsStt(config)
  const tts = new SettingsTts(config)
  return { stt, tts, dispose: async () => void (await tts.dispose()) }
}

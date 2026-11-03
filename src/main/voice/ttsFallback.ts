import { createLogger } from '@shared/logger'
import { CHATTERBOX_CLOUD_ID } from './plugins/ChatterboxCloudPlugin'

const log = createLogger('voice:tts-fallback')

/**
 * TTS FALLBACK RESOLUTION — the missing half of the cloud story.
 *
 * Speech-to-text has had a fallback since the cloud server was wired: an
 * unreachable or empty `/transcribe` response hands the SAME clip to the local
 * Whisper worker, so a dead tunnel costs latency and never the turn
 * (`transcribeWithSource` in `stt/SpeechToText.ts`). Text-to-speech never got the
 * equivalent. `VoiceRuntime.synthWith` refused to substitute ANY engine, and
 * deliberately so: a silent swap speaks in a voice the user never picked, and
 * with only Kokoro speaking Hindi the swap read Devanagari as gibberish. A
 * failure surfaced as a notice and real silence, which is at least diagnosable.
 *
 * What makes substitution safe here is that the substitute is CHOSEN rather than
 * inferred. The user picks it from the same discovered engine catalog they pick
 * the primary from, so "Kokoro speaks this language" is knowledge they supplied
 * rather than a guess the app made. This module is that choice, reduced to a
 * pure function so both TTS call sites (live speech and the one-off voiceover
 * tool) reach the identical decision.
 */

/** The stored "no substitute" value. Distinct from an unset/blank field. */
export const NO_TTS_FALLBACK = 'none'

/**
 * Resolve the engine that should speak when `primaryEngine` fails, or `''` when
 * there is no applicable substitute.
 *
 * Returns `''` — meaning "stay silent, exactly as before" — when:
 *  - nothing is configured, or it is the explicit {@link NO_TTS_FALLBACK};
 *  - the primary is NOT the remote engine. This mirrors STT exactly: the local
 *    worker is the floor BENEATH a remote source, not a mesh under every source.
 *    Substituting Kokoro for a user's Piper would swap voices they never asked
 *    to give up, which is the failure mode this whole feature exists to avoid.
 *  - the substitute IS the primary. A cloud engine cannot fall back to itself,
 *    and retrying it in a loop would double the latency of a dead server.
 */
export function resolveTtsFallback(primaryEngine: string, configured: string | undefined | null): string {
  const primary = (primaryEngine ?? '').trim()
  if (primary !== CHATTERBOX_CLOUD_ID) return ''
  const fallback = (configured ?? '').trim()
  if (!fallback || fallback === NO_TTS_FALLBACK) return ''
  if (fallback === primary) {
    log.warn(`fallback engine "${fallback}" is the selected engine — falling back to silence instead`)
    return ''
  }
  return fallback
}
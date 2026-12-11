import path from 'node:path'
import { readFile, stat } from 'node:fs/promises'
import type { VoiceSettings } from '@shared/settings'
import type { WorkspaceId } from '@shared/types'
import { isMasterConversation } from '@shared/waMaster'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import type { ToolResult } from '../../../contracts'
import type { PathValidator } from '../../../security/PathValidator'
import type { Tool } from '../../types'
import type { IIngestionCoordinator } from '../../../knowledge/IngestionCoordinator'
import { DEFAULT_STT_MODEL } from '../../../voice/stt/SpeechToText'
import { synthesizeToFile } from '../../../voice/synthToFile'
import { resolveTtsFallback } from '../../../voice/ttsFallback'
import { perUserSubdir } from '../workspaceRoots'
import { isInsideRoot } from './FileTools'

const log = createLogger('tools:speech')

/**
 * Structured audio log line for STT/TTS generations (local + cloud). Emitted
 * through the shared logger (name + duration + size ONLY — never audio bytes
 * or text), so a corrupted or slow generation is diagnosable from the log
 * instead of silent. The voice runtime emits its own lines; these cover the
 * agent tool path (`transcribe_audio` / `synthesize_speech`), which previously
 * logged nothing at all.
 */
function logAudioEvent(kind: 'stt' | 'stt-done' | 'stt-error' | 'tts' | 'tts-done' | 'tts-error', fields: Record<string, unknown>): void {
  try {
    log.info(`audio ${kind}`, fields)
  } catch (err) {
    /* logging must never fail the tool call */
    swallow(err, 'speech.log_audio_event_failed', { kind }, 'debug')
  }
}

/** Cap on an audio file we will read + transcribe (a few minutes of speech). */
const MAX_AUDIO_BYTES = 25 * 1024 * 1024
const MAX_TTS_CHARS = 4000

/**
 * Stored `ukg_assets` caption for a WhatsApp media file, looked up by the
 * message id embedded in the stored filename (`<msgId>_<name>`, the name the
 * bridge saves inbound media under). A real caption is a previous turn's
 * transcript of this exact voice note — returning it instead of re-running
 * Whisper is the caption-first path. Placeholder captions (`[…]`) are not
 * transcripts and never count. Returns undefined when there is no ingestion
 * service, no message id in the name, or no stored caption.
 */
function storedWhatsAppCaption(
  ingestion: IIngestionCoordinator | undefined,
  fileName: string
): string | undefined {
  if (!ingestion || typeof ingestion.getAssetByMessageId !== 'function') return undefined
  const first = fileName.split('_')[0] ?? ''
  if (first.length < 4 || first === 'voice') return undefined
  try {
    const asset = ingestion.getAssetByMessageId(first)
    const caption = typeof asset?.caption === 'string' ? asset.caption.trim() : ''
    if (!caption || caption.startsWith('[')) return undefined
    return caption
  } catch (err) {
    swallow(err, 'speech.stored_caption_lookup_failed', { fileName }, 'debug')
    return undefined
  }
}

/**
 * Codexa's built-in LOCAL speech tools, offered to EVERY workspace + sub-agents.
 *
 * The runtime already runs a local Whisper STT worker and a local Kokoro TTS
 * engine (the same ones the voice mode uses) — but until now
 * an AGENT had no way to reach them, so it could neither read an audio file nor
 * speak. These two tools expose exactly that, jailed to the workspace root:
 *   • `transcribe_audio` — turn a voice note / audio file into text (local
 *     Whisper; the same path that transcribes inbound WhatsApp/Telegram voice).
 *   • `synthesize_speech` — turn text into a spoken WAV file (local Kokoro) the
 *     agent can then SEND (whatsapp_send_media / telegram_send_media / send_file)
 *     to reply by voice in any channel.
 *
 * Both run fully offline and never leave the machine. They degrade gracefully:
 * if the local engine isn't installed the tool returns a clear, actionable
 * error rather than throwing.
 */
export function createSpeechTools(deps: {
  getRoot: (ws?: WorkspaceId) => string
  paths?: PathValidator
  voice: () => VoiceSettings
  ingestion?: IIngestionCoordinator | (() => IIngestionCoordinator | undefined)
}): Tool[] {
  const { getRoot, paths, voice, ingestion } = deps
  const getIngestion = () => (typeof ingestion === 'function' ? ingestion() : ingestion)

  /** Resolve a user-supplied path against the workspace root and run it through
   *  the PathValidator firewall (realpath + protected-path blocklist). */
  const resolveInside = (input: Record<string, unknown>, p: string): string => {
    const ws = typeof input.__workspace === 'string' ? (input.__workspace as WorkspaceId) : undefined
    const convId = typeof input.__conversationId === 'string' ? input.__conversationId : undefined
    const scopeKey = typeof input.__scope === 'string' ? input.__scope : ''
    const isOwnerWa =
      ws === 'whatsapp' &&
      (isMasterConversation(convId) ||
        scopeKey === 'whatsapp#wa-master' ||
        scopeKey.endsWith('#wa-master') ||
        input.__ownerRelay === true)
    const isIsolatedWaContact = ws === 'whatsapp' && !isOwnerWa
    const sub = perUserSubdir(ws, convId)
    const rootBase = getRoot(ws)
    const base = sub ? path.join(rootBase, sub) : rootBase
    const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(base, p)
    const validated = paths ? paths.validate(abs) : abs
    if (isIsolatedWaContact) {
      if (!sub || !isInsideRoot(base, validated)) {
        throw new Error(`Path "${p}" is outside this chat's folder.`)
      }
    }
    return validated
  }

  const transcribeAudio: Tool = {
    name: 'transcribe_audio',
    description:
      'Transcribe an audio file to text using the built-in LOCAL speech-to-text (Whisper) — fully offline. ' +
      'Use it to read a voice note, recording, or any audio/video file you have a path to (a file you saved, ' +
      'downloaded, or that was attached). Pass `path` (relative to your workspace, or absolute). Returns the ' +
      'transcript, or a clear error if local STT is not installed.',
    workspaces: 'all',
    destructive: false,
    parallelSafe: true,
    timeoutMs: 5 * 60_000,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the audio (or video) file to transcribe.' }
      },
      required: ['path']
    },
    async run(input): Promise<ToolResult> {
      const raw = typeof input.path === 'string' ? input.path.trim() : ''
      if (!raw) return { text: 'Provide `path` — the audio file to transcribe.', isError: true }
      let abs: string
      try {
        abs = resolveInside(input, raw)
      } catch (err) {
        swallow(err, 'speech.resolve_input_path_failed', { raw }, 'warn')
        return { text: `Path is outside your workspace or not allowed: ${raw}`, isError: true }
      }
      let sizeBytes = 0
      try {
        const info = await stat(abs)
        if (!info.isFile()) return { text: `Not a file: ${raw}`, isError: true }
        if (info.size > MAX_AUDIO_BYTES) {
          return { text: `Audio file is too large to transcribe (max ${Math.round(MAX_AUDIO_BYTES / 1024 / 1024)}MB).`, isError: true }
        }
        sizeBytes = info.size
      } catch (err) {
        swallow(err, 'speech.stat_audio_failed', { abs }, 'warn')
        const code = (err as NodeJS.ErrnoException)?.code
        return {
          text: code === 'ENOENT' ? `File not found: ${raw}` : `Could not inspect audio file "${raw}": ${err instanceof Error ? err.message : String(err)}`,
          isError: true
        }
      }
      // CAPTION-FIRST (WhatsApp voice notes only): the bridge already
      // transcribed this note on arrival and stored the transcript as the
      // asset caption — return the stored text instead of re-running Whisper
      // on the same bytes. Other workspaces have no `asset:wa:` rows, so
      // they transcribe as today.
      if (input.__workspace === 'whatsapp') {
        const stored = storedWhatsAppCaption(getIngestion(), path.basename(abs))
        if (stored) return { text: stored }
      }
      try {
        const v = voice()
        const startedAt = Date.now()
        logAudioEvent('stt', { source: v.sttSource, model: v.sttModel, bytes: sizeBytes, file: raw })
        // Read ONCE. This used to `readFile` the whole clip twice — once purely to
        // log its length (which `stat` already told us) and again to base64 it —
        // so a 25 MB upload was read 50 MB and held as a ~33 MB string twice per
        // call. The size for the log now comes from the `stat` above.
        const b64 = (await readFile(abs)).toString('base64')
        const { transcribeWithSource } = await import('../../../voice/stt/SpeechToText')
        const text = (
          await transcribeWithSource(v.sttSource || 'local', b64, {
            model: v.sttModel || DEFAULT_STT_MODEL,
            timeoutMs: v.sttTimeoutMs,
            cloud: v.cloud?.endpoint ? { endpoint: v.cloud.endpoint, token: v.cloud.token } : undefined
          })
        ).trim()
        logAudioEvent('stt-done', {
          source: v.sttSource,
          ms: Date.now() - startedAt,
          chars: text.length,
          file: raw
        })
        if (!text) return { text: '(no speech detected in the audio)' }

        // Archive audio transcript & register asset (§8, E3; §9.3)
        const ingestionSvc = getIngestion()
        if (ingestionSvc) {
          try {
            const assetId = ingestionSvc.registerAsset({
              filename: path.basename(abs),
              mime: 'audio/wav',
              sizeBytes,
              storageRef: abs,
              workspace: (input.__workspace as string) || 'assistant',
              transcriptRef: abs,
              extractionStatus: 'completed'
            })
            ingestionSvc.ingest({
              eventId: `voice:transcribe:${assetId}`,
              workspace: (input.__workspace as string) || 'assistant',
              sessionId: (input.__sessionId as string) || undefined,
              sourceChannel: 'voice',
              sourceType: 'audio_transcript',
              content: `Audio transcription (${path.basename(abs)}):\n${text}`,
              contentRef: abs,
              timestamp: Date.now()
            })
          } catch (err) {
            swallow(err, 'speech.ingest_transcript_failed', { file: raw }, 'warn')
          }
        }

        return { text }
      } catch (err) {
        logAudioEvent('stt-error', { error: err instanceof Error ? err.message : String(err), file: raw })
        return {
          text:
            'Local speech-to-text is unavailable (ffmpeg or faster-whisper not installed). ' +
            `Run scripts/setup-voice.sh to enable it. (${err instanceof Error ? err.message : String(err)})`,
          isError: true
        }
      }
    }
  }

  const synthesizeSpeech: Tool = {
    name: 'synthesize_speech',
    description:
      'Speak TEXT into an audio file using the built-in LOCAL text-to-speech (Kokoro) — fully offline and free. ' +
      'Use it when you want to reply BY VOICE: synthesize the line, then SEND the returned file with ' +
      'whatsapp_send_media / telegram_send_media / send_file. Pass `text` (a sentence or few), optional `voice`, ' +
      'and optional `filename`. Returns the saved WAV path, or a clear error if local TTS is not installed.',
    workspaces: 'all',
    destructive: false,
    timeoutMs: 3 * 60_000,
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The line(s) to speak aloud (keep to a few sentences).' },
        voice: { type: 'string', description: 'Optional voice id (defaults to the built-in Kokoro voice).' },
        filename: { type: 'string', description: 'Optional output filename (e.g. "reply.wav"); auto-named if omitted.' }
      },
      required: ['text']
    },
    async run(input): Promise<ToolResult> {
      const raw = typeof input.text === 'string' ? input.text.trim() : ''
      if (!raw) return { text: 'Provide `text` — the line to speak.', isError: true }
      const text = raw.length > MAX_TTS_CHARS ? raw.slice(0, MAX_TTS_CHARS) : raw
      const voiceId = typeof input.voice === 'string' && input.voice.trim() ? input.voice.trim() : undefined
      const named = typeof input.filename === 'string' && input.filename.trim() ? input.filename.trim() : ''
      // Keep the output a single .wav basename inside the workspace (never a path).
      const safeName = (named ? path.basename(named) : `speech-${Date.now()}.wav`).replace(/[^A-Za-z0-9._-]/g, '_')
      const filename = /\.wav$/i.test(safeName) ? safeName : `${safeName}.wav`
      let out: string
      try {
        out = resolveInside(input, filename)
      } catch (err) {
        swallow(err, 'speech.resolve_output_path_failed', { filename }, 'warn')
        return { text: `Output path is outside your workspace or not allowed: ${filename}`, isError: true }
      }
      // Honor the configured engine: cloud TTS when the user selected it (and
      // configured an endpoint), local Kokoro otherwise. The tool previously
      // never forwarded the cloud config, so `engine: 'chatterbox-cloud'` in
      // Settings had no effect on agent voice replies.
      //
      // The configured FALLBACK engine rides along too, so a voiceover track
      // degrades exactly like live speech when the cloud server is down instead
      // of failing while the assistant is still talking.
      const v = voice()
      const useCloud = v.engine === 'chatterbox-cloud' && !!v.cloud?.endpoint?.trim()
      const fallbackEngine = resolveTtsFallback(useCloud ? 'chatterbox-cloud' : 'kokoro', v.ttsFallbackEngine)
      const startedAt = Date.now()
      logAudioEvent('tts', { engine: useCloud ? 'chatterbox-cloud' : 'kokoro', chars: text.length, file: filename })
      const res = await synthesizeToFile(
        text,
        out,
        voiceId ? { voice: voiceId } : {},
        useCloud
          ? {
              engine: 'chatterbox-cloud',
              cloud: v.cloud,
              fallbackEngine,
              // Each engine keeps its own voice; the substitute never reuses the
              // remote engine's voice id, which it has never heard of.
              fallbackVoice: fallbackEngine ? v.voices[fallbackEngine] || '' : ''
            }
          : {}
      )
      if (!res.ok) {
        logAudioEvent('tts-error', { engine: res.engine ?? (useCloud ? 'chatterbox-cloud' : 'kokoro'), error: res.reason ?? 'unknown', file: filename })
        return { text: res.reason || 'Speech synthesis failed.', isError: true }
      }
      // Validate the WAV before reporting success: a non-RIFF payload (e.g. a
      // JSON error body saved as .wav when the cloud server misbehaves) plays
      // as corruption. Catch it here with a clear reason instead of shipping a
      // broken file to the chat.
      try {
        const bytes = await readFile(out)
        const magic = bytes.length >= 4 ? bytes.toString('ascii', 0, 4) : ''
        if (magic !== 'RIFF') {
          logAudioEvent('tts-error', { engine: res.engine, error: `non-RIFF payload (${magic || 'empty'})`, bytes: bytes.length, file: filename })
          return {
            text: `Speech synthesis returned a corrupted file (not a WAV — the TTS server may have sent an error page). Not saved. Try again, or switch the voice engine in Settings › Voice.`,
            isError: true
          }
        }
        logAudioEvent('tts-done', { engine: res.engine, ms: Date.now() - startedAt, bytes: bytes.length, file: filename })

        // Register synthesized audio asset (§8, E3; §9.3)
        const ttsIngestion = getIngestion()
        if (ttsIngestion) {
          try {
            ttsIngestion.registerAsset({
              filename,
              mime: 'audio/wav',
              sizeBytes: bytes.length,
              storageRef: out,
              workspace: (input.__workspace as string) || 'assistant',
              extractionStatus: 'completed'
            })
          } catch (err) {
            swallow(err, 'speech.register_tts_asset_failed', { filename }, 'warn')
          }
        }
      } catch (err) {
        logAudioEvent('tts-error', { engine: res.engine, error: err instanceof Error ? err.message : String(err), file: filename })
        return { text: `Speech synthesis failed to write the file: ${err instanceof Error ? err.message : String(err)}`, isError: true }
      }
      return { text: `Saved spoken audio to ${out} (engine: ${res.engine ?? 'local'}). Send it with a media tool to reply by voice.` }
    }
  }

  return [transcribeAudio, synthesizeSpeech]
}

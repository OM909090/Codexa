import path from 'node:path'
import { readFile, stat } from 'node:fs/promises'
import type { VoiceSettings } from '@shared/settings'
import type { WorkspaceId } from '@shared/types'
import type { ToolResult } from '../../../contracts'
import type { PathValidator } from '../../../security/PathValidator'
import type { Tool } from '../../types'
import { transcribe, DEFAULT_STT_MODEL } from '../../../voice/stt/SpeechToText'
import { synthesizeToFile } from '../../../voice/synthToFile'

/** Cap on an audio file we will read + transcribe (a few minutes of speech). */
const MAX_AUDIO_BYTES = 25 * 1024 * 1024
const MAX_TTS_CHARS = 4000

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
}): Tool[] {
  const { getRoot, paths, voice } = deps

  /** Resolve a user-supplied path against the workspace root and run it through
   *  the PathValidator firewall (realpath + protected-path blocklist). */
  const resolveInside = (input: Record<string, unknown>, p: string): string => {
    const ws = typeof input.__workspace === 'string' ? (input.__workspace as WorkspaceId) : undefined
    const base = getRoot(ws)
    const abs = path.isAbsolute(p) ? p : path.join(base, p)
    return paths ? paths.validate(abs) : abs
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
      } catch {
        return { text: `Path is outside your workspace or not allowed: ${raw}`, isError: true }
      }
      try {
        const info = await stat(abs)
        if (!info.isFile()) return { text: `Not a file: ${raw}`, isError: true }
        if (info.size > MAX_AUDIO_BYTES) {
          return { text: `Audio file is too large to transcribe (max ${Math.round(MAX_AUDIO_BYTES / 1024 / 1024)}MB).`, isError: true }
        }
      } catch {
        return { text: `File not found: ${raw}`, isError: true }
      }
      try {
        const v = voice()
        const b64 = (await readFile(abs)).toString('base64')
        const text = (await transcribe(b64, v.sttModel || DEFAULT_STT_MODEL, v.sttTimeoutMs)).trim()
        if (!text) return { text: '(no speech detected in the audio)' }
        return { text }
      } catch (err) {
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
      } catch {
        return { text: `Output path is outside your workspace or not allowed: ${filename}`, isError: true }
      }
      const res = await synthesizeToFile(text, out, voiceId ? { voice: voiceId } : {})
      if (!res.ok) return { text: res.reason || 'Speech synthesis failed.', isError: true }
      return { text: `Saved spoken audio to ${out} (engine: ${res.engine ?? 'local'}). Send it with a media tool to reply by voice.` }
    }
  }

  return [transcribeAudio, synthesizeSpeech]
}

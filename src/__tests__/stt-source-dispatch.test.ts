/**
 * STT source dispatch — cloud vs local fallback.
 *
 * Rules:
 *  1. Remote provider success with text: returns the transcribed text.
 *  2. Remote provider success with silence/no-speech (empty string or whitespace):
 *     returns empty string "" without triggering duplicate local fallback.
 *  3. Remote provider failure (returns null or throws): falls back to local worker.
 *  4. Cloud STT extracts text from flexible response formats (text, transcription,
 *     transcript, result, output, data.text, segments, raw string).
 */
import { describe, it, expect, vi } from 'vitest'
import {
  transcribeWithSource,
  registerSttProvider,
  extractTranscript,
  transcribeCloud
} from '../main/voice/stt/SpeechToText'

const WAV = 'UklGRiQAAABXQVZF'
const opts = { model: 'base', timeoutMs: 5_000, cloud: { endpoint: 'http://127.0.0.1:1', token: '' } } as never

/** Resolve, or capture the throw. Never returns '' on its own when throwing. */
async function resolvedOrThrew(p: Promise<string>): Promise<string | 'THREW'> {
  try {
    return await p
  } catch {
    return 'THREW'
  }
}

describe('STT source dispatch — cloud return handling', () => {
  it('passes a legitimate empty remote transcript straight through without local fallback', async () => {
    registerSttProvider('t-empty', () => Promise.resolve(''))
    const out = await resolvedOrThrew(transcribeWithSource('t-empty', WAV, opts))
    // A successful 200 call that yielded no speech (silence/VAD filtered) returns '' directly
    expect(out).toBe('')
  })

  it('treats whitespace-only remote output as empty speech and returns "" directly', async () => {
    registerSttProvider('t-blank', () => Promise.resolve('   \n '))
    const out = await resolvedOrThrew(transcribeWithSource('t-blank', WAV, opts))
    expect(out).toBe('')
  })

  it('still returns a non-empty remote transcript unchanged', async () => {
    registerSttProvider('t-ok', () => Promise.resolve('hello from the cloud'))
    const out = await resolvedOrThrew(transcribeWithSource('t-ok', WAV, opts))
    expect(out).toBe('hello from the cloud')
  })

  it('falls back when the remote provider signals unavailable (null)', async () => {
    registerSttProvider('t-down', () => Promise.resolve(null))
    const out = await resolvedOrThrew(transcribeWithSource('t-down', WAV, opts))
    // A null provider result indicates failure, so it falls back to local (which throws in test env)
    expect(out).toBe('THREW')
  })

  it('falls back when the remote provider throws an error', async () => {
    registerSttProvider('t-throw', () => Promise.reject(new Error('network disconnect')))
    const out = await resolvedOrThrew(transcribeWithSource('t-throw', WAV, opts))
    expect(out).toBe('THREW')
  })

  it('an unknown source degrades to local rather than going silent', async () => {
    const out = await resolvedOrThrew(transcribeWithSource('t-does-not-exist', WAV, opts))
    expect(out).toBe('THREW')
  })
})

describe('extractTranscript — flexible cloud STT formats', () => {
  it('extracts from body.text', () => {
    expect(extractTranscript({ text: 'hello text' })).toBe('hello text')
  })

  it('extracts from body.transcription', () => {
    expect(extractTranscript({ transcription: 'hello transcription' })).toBe('hello transcription')
  })

  it('extracts from body.transcript', () => {
    expect(extractTranscript({ transcript: 'hello transcript' })).toBe('hello transcript')
  })

  it('extracts from body.result', () => {
    expect(extractTranscript({ result: 'hello result' })).toBe('hello result')
  })

  it('extracts from body.output', () => {
    expect(extractTranscript({ output: 'hello output' })).toBe('hello output')
  })

  it('extracts from nested data object', () => {
    expect(extractTranscript({ data: { text: 'hello data text' } })).toBe('hello data text')
    expect(extractTranscript({ data: { transcript: 'hello data transcript' } })).toBe('hello data transcript')
    expect(extractTranscript({ data: { transcription: 'hello data transcription' } })).toBe('hello data transcription')
  })

  it('extracts from nested result object', () => {
    expect(extractTranscript({ result: { text: 'hello nested result' } })).toBe('hello nested result')
  })

  it('joins segments array of objects or strings', () => {
    expect(extractTranscript({ segments: [{ text: 'hello' }, { text: 'world' }] })).toBe('hello world')
    expect(extractTranscript({ segments: ['hello', 'world'] })).toBe('hello world')
    expect(extractTranscript({ segments: [{ transcript: 'hello' }, { transcript: 'there' }] })).toBe('hello there')
  })

  it('handles raw string input', () => {
    expect(extractTranscript('  raw transcribed string  ')).toBe('raw transcribed string')
  })

  it('handles empty text correctly', () => {
    expect(extractTranscript({ text: '' })).toBe('')
    expect(extractTranscript({ transcription: '   ' })).toBe('')
    expect(extractTranscript('')).toBe('')
  })

  it('returns null for unrecognized bodies or error responses', () => {
    expect(extractTranscript({ error: 'something broke' })).toBeNull()
    expect(extractTranscript({})).toBeNull()
    expect(extractTranscript(null)).toBeNull()
    expect(extractTranscript(123)).toBeNull()
  })
})

describe('transcribeCloud — end-to-end cloud HTTP response handling', () => {
  it('returns transcript when cloud server returns JSON transcription', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ transcription: 'cloud transcribed message' }), { status: 200 })
    )
    const res = await transcribeCloud(WAV, { endpoint: 'https://cloud-gpu.local', token: 'test-tok' })
    expect(res).toBe('cloud transcribed message')
    fetchSpy.mockRestore()
  })

  it('returns empty string when cloud server returns empty text with 200 OK', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ text: '' }), { status: 200 })
    )
    const res = await transcribeCloud(WAV, { endpoint: 'https://cloud-gpu.local', token: 'test-tok' })
    expect(res).toBe('')
    fetchSpy.mockRestore()
  })

  it('returns transcript when cloud server returns raw plain text with 200 OK', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('raw transcription text', { status: 200 })
    )
    const res = await transcribeCloud(WAV, { endpoint: 'https://cloud-gpu.local', token: 'test-tok' })
    expect(res).toBe('raw transcription text')
    fetchSpy.mockRestore()
  })

  it('returns null on HTTP 500 error', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('Internal server error', { status: 500 })
    )
    const res = await transcribeCloud(WAV, { endpoint: 'https://cloud-gpu.local', token: 'test-tok' })
    expect(res).toBeNull()
    fetchSpy.mockRestore()
  })

  it('returns null on network failure', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('Connection refused'))
    const res = await transcribeCloud(WAV, { endpoint: 'https://cloud-gpu.local', token: 'test-tok' })
    expect(res).toBeNull()
    fetchSpy.mockRestore()
  })
})
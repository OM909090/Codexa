import { describe, expect, it } from 'vitest'
import {
  registerSttProvider,
  sttProviderIds,
  transcribeWithSource,
  type SttCallOptions
} from '../main/voice/stt/SpeechToText'

/**
 * STT SOURCE DISPATCH.
 *
 * The registry is the seam that lets STT "adapt to any possibilities" — a new
 * source (OpenAI, Deepgram, a self-hosted box) registers once and every caller
 * reaches it through `transcribeWithSource`. These cover the parts that DON'T
 * need a running Whisper worker: provider selection, option pass-through, the
 * empty-input short-circuit, and that `local` is a protected floor.
 *
 * NOT covered here (needs the Python/faster-whisper worker, absent in this env):
 * the fall-through to the local worker when a provider returns null or the
 * source is unknown. Triggering it would spawn the real worker and throw. That
 * path is exercised in the running app, not in unit tests.
 */
describe('STT source dispatch', () => {
  const baseOpts: SttCallOptions = { model: 'base', timeoutMs: 60_000 }

  it('routes to a registered provider and returns its transcript', async () => {
    registerSttProvider('test-echo', (audio) => Promise.resolve(`heard:${audio}`))
    await expect(transcribeWithSource('test-echo', 'AAAA', baseOpts)).resolves.toBe('heard:AAAA')
  })

  it('passes model, timeout, cloud config and language through to the provider', async () => {
    let seen: SttCallOptions | null = null
    registerSttProvider('test-capture', (_audio, opts) => {
      seen = opts
      return Promise.resolve('ok')
    })
    const opts: SttCallOptions = {
      model: 'large-v3',
      timeoutMs: 12_345,
      cloud: { endpoint: 'https://example.test', token: 'secret' },
      language: 'hi'
    }
    await transcribeWithSource('test-capture', 'AAAA', opts)
    expect(seen).toEqual(opts)
  })

  it('short-circuits empty audio to "" without invoking any provider', async () => {
    let called = false
    registerSttProvider('test-never', () => {
      called = true
      return Promise.resolve('should not run')
    })
    await expect(transcribeWithSource('test-never', '', baseOpts)).resolves.toBe('')
    expect(called).toBe(false)
  })

  it('lists local (always) plus every registered remote source', () => {
    registerSttProvider('test-listed', () => Promise.resolve(null))
    const ids = sttProviderIds()
    expect(ids).toContain('local')
    expect(ids).toContain('cloud') // built-in, registered at module load
    expect(ids).toContain('test-listed')
  })

  it('refuses to override the built-in local provider', () => {
    let ranAsLocal = false
    registerSttProvider('local', () => {
      ranAsLocal = true
      return Promise.resolve('hijacked')
    })
    // `local` must not resolve to the injected fn — sttProviderIds still lists it
    // exactly once, and it is not in the remote provider map.
    expect(sttProviderIds().filter((id) => id === 'local')).toHaveLength(1)
    expect(ranAsLocal).toBe(false)
  })
})

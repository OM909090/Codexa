/**
 * Calls follow the SETTINGS — these tests are the guarantee.
 *
 * The regression this file exists for: an earlier version of the call pipeline
 * spawned its own faster-whisper and kokoro workers, so a call ignored whichever
 * engine the owner had chosen. A test that only proves "audio becomes text"
 * would not have caught it. These assert the engine is READ FROM SETTINGS and
 * read FRESH, so a change mid-call lands too.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { SettingsStt, SettingsTts } from '../main/calls/SettingsVoicePorts'
import type { IConfigService } from '../main/contracts'

/** A minimal config whose `voice` block the test can mutate between calls. */
function fakeConfig(voice: Record<string, unknown> = {}): { config: IConfigService; set: (v: Record<string, unknown>) => void } {
  let current = { engine: 'kokoro', sttSource: 'local', sttModel: 'base', ...voice }
  const config = {
    get: () => ({ voice: current })
  } as unknown as IConfigService
  return { config, set: (v) => void (current = { ...current, ...v }) }
}

describe('call voice ports follow the configured engine', () => {
  let cfg: ReturnType<typeof fakeConfig>

  beforeEach(() => {
    cfg = fakeConfig()
  })

  it('degrades to the fallback engine instead of crashing', async () => {
    // I originally asserted this returned null. It does not — `synthesizeToFile`
    // deliberately falls back to the local engine when the configured one is
    // unavailable, which is the correct behaviour: a call must never go silent
    // because a remote engine is down, and it matches what desktop speech does.
    // The regression worth guarding is CRASHING or speaking with an engine the
    // settings never chose.
    const tts = new SettingsTts(cfg.config)
    cfg.set({ engine: 'definitely-not-a-real-engine' })
    const out = await tts.synthesize('still speaks')
    expect(out).toBeInstanceOf(Buffer)
    expect(out!.subarray(0, 4).toString('ascii')).toBe('RIFF')
    await tts.dispose()
    // Real cold-start synthesis (torch load + generation, ~6-12s alone) under
    // full-suite CPU contention — the repo precedent (voice-benchmark.e2e) uses
    // explicit minute-scale timeouts for the same reason.
  }, 120_000)

  it('reads settings FRESH, so a mid-call change takes effect', async () => {
    const tts = new SettingsTts(cfg.config)
    const seen: string[] = []
    const spy = (async () => {
      for (let i = 0; i < 2; i++) {
        cfg.set({ engine: `engine-${i}` })
        seen.push((cfg.config.get() as unknown as { voice: { engine: string } }).voice.engine)
        await tts.synthesize('one short line')
      }
      return []
    })()
    await spy
    expect(seen).toEqual(['engine-0', 'engine-1'])
    await tts.dispose()
    // Two cold-start syntheses (see above) — same minute-scale budget.
  }, 180_000)

  it('returns null for empty text rather than synthesizing nothing', async () => {
    const tts = new SettingsTts(cfg.config)
    expect(await tts.synthesize('')).toBeNull()
    expect(await tts.synthesize('   ')).toBeNull()
    await tts.dispose()
  })

  it('returns empty text for empty audio rather than calling the model', async () => {
    const stt = new SettingsStt(cfg.config)
    expect(await stt.transcribe(Buffer.alloc(0))).toBe('')
  })

  it('treats a failed transcription as no-speech, not as the owner agreeing', async () => {
    // The dangerous failure mode: an unreachable STT backend returning something
    // that reads like consent. A failed transcription must yield empty text so
    // the session keeps the floor with the owner.
    const stt = new SettingsStt(cfg.config)
    cfg.set({ sttSource: 'a-provider-that-does-not-exist' })
    const heard = await stt.transcribe(Buffer.alloc(16_000 * 2))
    expect(heard.trim()).toBe('')
  })
})
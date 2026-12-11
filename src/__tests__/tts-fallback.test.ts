/**
 * TTS FALLBACK — the half of the cloud story that STT had and speech did not.
 *
 * THE GAP: `transcribeWithSource` has always tried the cloud `/transcribe` and,
 * on an unreachable or empty answer, run the SAME clip through the local Whisper
 * worker — so a dead tunnel costs latency and never the turn. Text-to-speech had
 * no equivalent. `VoiceRuntime.synthWith` refused to substitute any engine at
 * all, and deliberately: a silent swap speaks in a voice the user never picked,
 * and with only Kokoro speaking Hindi the swap read Devanagari as gibberish.
 *
 * THE FIX: substitution becomes opt-in. The user picks the substitute from the
 * same discovered catalog they pick the engine from, which turns the objection
 * above inside out — the fallback is now supplied knowledge rather than a guess
 * the app made. It mirrors the STT dispatch in every respect that matters: it
 * applies only to the REMOTE engine, only to the line that failed, and it is
 * never silent.
 *
 * These tests pin the decision function (pure, no runtime), the runtime's
 * behaviour on both sides of the cloud/fallback matrix, and the two properties
 * that are easy to get wrong: no latching (the primary is retried every line) and
 * no cross-engine cache poisoning (a clip spoken by the substitute must never be
 * served as though the recovered primary had spoken it).
 */
import { describe, it, expect, vi } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { VoiceRuntime } from '../main/voice/runtime/VoiceRuntime'
import { resolveTtsFallback, NO_TTS_FALLBACK } from '../main/voice/ttsFallback'
import {
  CHATTERBOX_CLOUD_ID,
  ChatterboxCloudPlugin,
  parseAudioResponse,
  type CloudConfig
} from '../main/voice/plugins/ChatterboxCloudPlugin'
import type { PluginRegistry } from '../main/voice/plugins/PluginRegistry'
import type { RuntimeHooks, SpeakOptions, SynthParams, TTSPlugin } from '../main/voice/runtime/types'
import type { ClipStore } from '../main/voice/runtime/ClipStore'
import type { VoiceOption } from '@shared/types'

// ── the decision ──────────────────────────────────────────────────────────────

describe('resolveTtsFallback — when a substitute applies', () => {
  it('substitutes a configured engine when the REMOTE engine is selected', () => {
    expect(resolveTtsFallback(CHATTERBOX_CLOUD_ID, 'kokoro')).toBe('kokoro')
    expect(resolveTtsFallback(CHATTERBOX_CLOUD_ID, 'piper')).toBe('piper')
    expect(resolveTtsFallback(CHATTERBOX_CLOUD_ID, 'kitten')).toBe('kitten')
  })

  it('substitutes nothing when none is chosen — today’s behaviour, unchanged', () => {
    // The default. Without this, upgrading would silently start speaking in a
    // voice nobody chose, which is the exact failure the gate exists to prevent.
    expect(resolveTtsFallback(CHATTERBOX_CLOUD_ID, NO_TTS_FALLBACK)).toBe('')
    expect(resolveTtsFallback(CHATTERBOX_CLOUD_ID, undefined)).toBe('')
    expect(resolveTtsFallback(CHATTERBOX_CLOUD_ID, null)).toBe('')
    expect(resolveTtsFallback(CHATTERBOX_CLOUD_ID, '   ')).toBe('')
  })

  it('never substitutes for a LOCAL engine, however it is configured', () => {
    // The STT mirror: `local` is the FLOOR beneath a remote source, not a mesh
    // under every source. Swapping Piper for Kokoro would give up a voice the
    // user never agreed to lose.
    for (const primary of ['kokoro', 'piper', 'kitten', 'xtts']) {
      expect(resolveTtsFallback(primary, 'kokoro'), `${primary} must not substitute`).toBe('')
    }
  })

  it('refuses to let the remote engine fall back to itself', () => {
    // A cloud→cloud "fallback" is just a retry in a loop: it doubles the latency
    // of a dead server and still returns nothing.
    expect(resolveTtsFallback(CHATTERBOX_CLOUD_ID, CHATTERBOX_CLOUD_ID)).toBe('')
  })

  it('tolerates the whitespace a hand-edited settings file leaves behind', () => {
    expect(resolveTtsFallback(CHATTERBOX_CLOUD_ID, '  kokoro  ')).toBe('kokoro')
    expect(resolveTtsFallback(`  ${CHATTERBOX_CLOUD_ID}  `, 'kokoro')).toBe('kokoro')
  })
})

// ── the runtime ───────────────────────────────────────────────────────────────

/** A 16-bit mono WAV stub whose data length is `ms` of 24 kHz audio. */
function wav(ms: number): Buffer {
  const byteRate = 24_000 * 2
  const data = Math.max(1, Math.round((byteRate * ms) / 1000))
  const b = Buffer.alloc(44 + data)
  b.write('RIFF', 0, 'ascii')
  b.writeUInt32LE(36 + data, 4)
  b.write('WAVE', 8, 'ascii')
  b.write('fmt ', 12, 'ascii')
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(24_000, 24)
  b.writeUInt32LE(byteRate, 28)
  b.writeUInt16LE(2, 32)
  b.writeUInt16LE(16, 34)
  b.write('data', 36, 'ascii')
  b.writeUInt32LE(data, 40)
  return b
}

/** An engine that speaks while healthy, recording every call it receives. */
class FakeEngine implements TTSPlugin {
  readonly id: string
  readonly label: string
  /** Params it was actually asked to synthesize. */
  calls: SynthParams[] = []
  /** `initialize()` probes — what the runtime counts as "tried this engine". An
   *  unreachable server fails HERE, so generate() is never reached. */
  attempts = 0
  /** Flipped to model the server going down and coming back. */
  healthy = true
  constructor(id: string) {
    this.id = id
    this.label = id
  }
  initialize(): Promise<boolean> {
    this.attempts++
    return Promise.resolve(this.healthy)
  }
  generate(_text: string, params: SynthParams): Promise<{ wav: Buffer; sampleRate: number } | null> {
    this.calls.push(params)
    return Promise.resolve(this.healthy ? { wav: wav(400), sampleRate: 24_000 } : null)
  }
  stop(): void {}
  unload(): Promise<void> {
    return Promise.resolve()
  }
  listVoices(): VoiceOption[] {
    return [{ id: `${this.id}-v`, label: this.id }]
  }
  defaultVoice(): string {
    return `${this.id}-default`
  }
}

/** An engine that is installed but unreachable — the outage being simulated. */
function down(id: string): FakeEngine {
  const e = new FakeEngine(id)
  e.healthy = false
  return e
}

/** Only `get`/`disposeAll` are ever called on a registry by the runtime. */
function fakeRegistry(engines: Record<string, FakeEngine>): PluginRegistry {
  return {
    get: (id: string) => engines[id] ?? null,
    disposeAll: () => Promise.resolve()
  } as unknown as PluginRegistry
}

const memoryStore: ClipStore = {
  read: () => Promise.resolve(undefined),
  write: () => Promise.resolve()
}

function harness(engines: Record<string, FakeEngine>) {
  const bus = new EventBus()
  const clips: string[] = []
  bus.on('voice:audio', (...args) => {
    const url = args[0]
    if (typeof url === 'string') clips.push(url)
  })
  const notices: string[] = []
  const fallbacks: Array<[string, string]> = []
  const hooks: RuntimeHooks = {
    onSynthUnavailable: (detail) => notices.push(detail),
    onFallbackEngine: (primary, fallback) => fallbacks.push([primary, fallback])
  }
  const runtime = new VoiceRuntime(bus, fakeRegistry(engines), hooks, memoryStore)
  return { runtime, bus, clips, notices, fallbacks }
}

const OPTS = (engine: string, fallbackEngine?: string, fallbackVoice?: string): SpeakOptions => ({
  engine,
  voice: `${engine}-voice`,
  speed: 1,
  noise: 0.667,
  ...(fallbackEngine ? { fallbackEngine, fallbackVoice: fallbackVoice ?? `${fallbackEngine}-voice` } : {})
})

/** speak() is fire-and-forget; the pump is the thing being observed. */
async function settle(runtime: VoiceRuntime): Promise<void> {
  for (let i = 0; i < 500 && runtime.busy(); i++) await new Promise((r) => setTimeout(r, 1))
}

describe('VoiceRuntime — a configured fallback speaks when the cloud engine cannot', () => {
  it('substitutes the chosen engine and says so', async () => {
    const cloud = down(CHATTERBOX_CLOUD_ID)
    const kokoro = new FakeEngine('kokoro')
    const h = harness({ [CHATTERBOX_CLOUD_ID]: cloud, kokoro })

    h.runtime.speak('The build finished.', OPTS(CHATTERBOX_CLOUD_ID, 'kokoro'))
    await settle(h.runtime)

    expect(cloud.attempts).toBe(1)
    expect(kokoro.calls).toHaveLength(1)
    expect(h.clips).toHaveLength(1)
    // The swap is announced — an unannounced voice swap is the failure mode this
    // whole feature exists to make impossible.
    expect(h.fallbacks).toEqual([[CHATTERBOX_CLOUD_ID, 'kokoro']])
    // …and it is NOT reported as an outage, because the line was spoken.
    expect(h.notices).toEqual([])
  })

  it('speaks in the FALLBACK engine’s own voice, never the primary’s voice id', async () => {
    // Kokoro validates its voice id and would quietly fall back to its own
    // default; the point is that it is never handed a Chatterbox voice it has
    // never heard of, and never left to guess because the setting was blank.
    const cloud = down(CHATTERBOX_CLOUD_ID)
    const kokoro = new FakeEngine('kokoro')
    const h = harness({ [CHATTERBOX_CLOUD_ID]: cloud, kokoro })

    h.runtime.speak('Testing.', OPTS(CHATTERBOX_CLOUD_ID, 'kokoro', 'af_heart'))
    await settle(h.runtime)

    expect(kokoro.calls[0]?.voice).toBe('af_heart')
  })

  it('leaves the substitute to pick its own default when no voice is mapped for it', async () => {
    // Each plugin validates its own voice ids and falls back to its default, so
    // an unmapped engine id must reach it BLANK — not the primary's voice id.
    const cloud = down(CHATTERBOX_CLOUD_ID)
    const kokoro = new FakeEngine('kokoro')
    const h = harness({ [CHATTERBOX_CLOUD_ID]: cloud, kokoro })

    h.runtime.speak('Testing.', {
      engine: CHATTERBOX_CLOUD_ID,
      voice: `${CHATTERBOX_CLOUD_ID}-voice`,
      speed: 1,
      noise: 0.667,
      fallbackEngine: 'kokoro'
    })
    await settle(h.runtime)

    expect(kokoro.calls[0]?.voice).toBe('')
  })

  it('reports silence — no substitute — when the user has not chosen one', async () => {
    const cloud = down(CHATTERBOX_CLOUD_ID)
    const kokoro = new FakeEngine('kokoro')
    const h = harness({ [CHATTERBOX_CLOUD_ID]: cloud, kokoro })

    h.runtime.speak('Anyone there?', OPTS(CHATTERBOX_CLOUD_ID))
    await settle(h.runtime)

    expect(kokoro.attempts).toBe(0)
    expect(h.clips).toHaveLength(0)
    expect(h.fallbacks).toEqual([])
    expect(h.notices).toHaveLength(1)
  })

  it('never substitutes for a LOCAL engine, even when one is configured', async () => {
    const piper = down('piper')
    const kokoro = new FakeEngine('kokoro')
    const h = harness({ piper, kokoro })

    h.runtime.speak('Still there?', OPTS('piper', 'kokoro'))
    await settle(h.runtime)

    expect(piper.attempts).toBe(1)
    expect(kokoro.attempts).toBe(0)
    expect(h.clips).toHaveLength(0)
    expect(h.notices).toHaveLength(1)
  })

  it('reports silence when the substitute fails too — naming both', async () => {
    const cloud = down(CHATTERBOX_CLOUD_ID)
    const kokoro = down('kokoro')
    const h = harness({ [CHATTERBOX_CLOUD_ID]: cloud, kokoro })

    h.runtime.speak('Anybody?', OPTS(CHATTERBOX_CLOUD_ID, 'kokoro'))
    await settle(h.runtime)

    expect(h.notices[0]).toContain(CHATTERBOX_CLOUD_ID)
    expect(h.notices[0]).toContain('kokoro')
    expect(h.notices[0]).toContain('cloud voice engine "chatterbox-cloud" is unreachable or not ready — check Settings › Voice cloud endpoint and token.')
    expect(h.notices[0]).not.toContain('voice engine "chatterbox-cloud" is not installed — run npm run setup:voice')
    expect(h.notices[0]).toContain('voice engine "kokoro" is not installed — run npm run setup:voice')
  })

  it('never loads the substitute while the cloud engine is healthy', async () => {
    const cloud = new FakeEngine(CHATTERBOX_CLOUD_ID)
    const kokoro = new FakeEngine('kokoro')
    const h = harness({ [CHATTERBOX_CLOUD_ID]: cloud, kokoro })

    h.runtime.speak('All good.', OPTS(CHATTERBOX_CLOUD_ID, 'kokoro'))
    await settle(h.runtime)

    expect(cloud.attempts).toBe(1)
    expect(kokoro.calls).toHaveLength(0)
    expect(h.clips).toHaveLength(1)
  })

  it('RETRIES the cloud engine on the next line — no latch to clear', async () => {
    // The chosen behaviour: per-line, so a server that comes back is picked up
    // on the next sentence. A session latch would need an explicit reset and
    // would keep speaking in the substitute long after the tunnel was restored.
    const cloud = down(CHATTERBOX_CLOUD_ID)
    const kokoro = new FakeEngine('kokoro')
    const h = harness({ [CHATTERBOX_CLOUD_ID]: cloud, kokoro })
    const opts = OPTS(CHATTERBOX_CLOUD_ID, 'kokoro')

    h.runtime.speak('First line.', opts)
    await settle(h.runtime)
    cloud.healthy = true
    h.runtime.speak('Second line.', opts)
    await settle(h.runtime)

    expect(cloud.attempts).toBe(2)
    expect(kokoro.calls).toHaveLength(1) // only the line that actually failed
    // The notice is session-latched: the swap was already explained once.
    expect(h.fallbacks).toHaveLength(1)
  })
})

describe('VoiceRuntime — a clip is cached under the engine that MADE it', () => {
  it('does not replay a substitute’s clip as though the recovered primary spoke it', async () => {
    // The subtle one. Keying the cache on the SELECTED engine would store the
    // fallback's audio under chatterbox-cloud, so the moment the server came back
    // every repeated line would keep playing Kokoro — while the engine, the
    // health check and the UI all reported the cloud engine working.
    const cloud = down(CHATTERBOX_CLOUD_ID)
    const kokoro = new FakeEngine('kokoro')
    const h = harness({ [CHATTERBOX_CLOUD_ID]: cloud, kokoro })
    const opts = OPTS(CHATTERBOX_CLOUD_ID, 'kokoro')
    const line = 'Good morning.'

    h.runtime.speak(line, opts)
    await settle(h.runtime)
    expect(kokoro.calls).toHaveLength(1)

    cloud.healthy = true
    h.runtime.speak(line, opts)
    await settle(h.runtime)

    // The line is spoken again — by the engine that is now healthy, not replayed
    // from the substitute's cached audio.
    expect(cloud.attempts).toBe(2)
    expect(kokoro.calls).toHaveLength(1)
  })

  it('still replays a line the selected engine itself produced', async () => {
    // The cache is not neutered by the fix — a healthy engine’s own clip is
    // still a cache hit, which is the whole point of the tier.
    const cloud = new FakeEngine(CHATTERBOX_CLOUD_ID)
    const kokoro = new FakeEngine('kokoro')
    const h = harness({ [CHATTERBOX_CLOUD_ID]: cloud, kokoro })
    const opts = OPTS(CHATTERBOX_CLOUD_ID, 'kokoro')

    h.runtime.speak('Good morning.', opts)
    await settle(h.runtime)
    h.runtime.speak('Good morning.', opts)
    await settle(h.runtime)

    expect(cloud.attempts).toBe(1)
    expect(h.clips).toHaveLength(2)
  })
})

describe('ChatterboxCloudPlugin — flexible audio response parsing and cold-start resilience', () => {
  const sampleWav = wav(200)
  const base64Wav = sampleWav.toString('base64')

  it('parses binary WAV buffer directly', () => {
    const parsed = parseAudioResponse(sampleWav)
    expect(parsed).not.toBeNull()
    expect(parsed?.wav.equals(sampleWav)).toBe(true)
    expect(parsed?.sampleRate).toBe(24_000)
  })

  it('parses JSON with audio_base64 and sample_rate', () => {
    const jsonBuf = Buffer.from(JSON.stringify({ audio_base64: base64Wav, sample_rate: 24_000 }))
    const parsed = parseAudioResponse(jsonBuf)
    expect(parsed).not.toBeNull()
    expect(parsed?.wav.equals(sampleWav)).toBe(true)
    expect(parsed?.sampleRate).toBe(24_000)
  })

  it('parses JSON with wav field containing data URL', () => {
    const jsonBuf = Buffer.from(JSON.stringify({ wav: `data:audio/wav;base64,${base64Wav}` }))
    const parsed = parseAudioResponse(jsonBuf)
    expect(parsed).not.toBeNull()
    expect(parsed?.wav.equals(sampleWav)).toBe(true)
  })

  it('parses JSON with audio field', () => {
    const jsonBuf = Buffer.from(JSON.stringify({ audio: base64Wav }))
    const parsed = parseAudioResponse(jsonBuf)
    expect(parsed).not.toBeNull()
    expect(parsed?.wav.equals(sampleWav)).toBe(true)
  })

  it('parses JSON with nested data.audio_base64', () => {
    const jsonBuf = Buffer.from(JSON.stringify({ data: { audio_base64: base64Wav } }))
    const parsed = parseAudioResponse(jsonBuf)
    expect(parsed).not.toBeNull()
    expect(parsed?.wav.equals(sampleWav)).toBe(true)
  })

  it('parses raw data URL string', () => {
    const dataUrlBuf = Buffer.from(`data:audio/wav;base64,${base64Wav}`)
    const parsed = parseAudioResponse(dataUrlBuf)
    expect(parsed).not.toBeNull()
    expect(parsed?.wav.equals(sampleWav)).toBe(true)
  })

  it('parses raw base64 string', () => {
    const b64Buf = Buffer.from(base64Wav)
    const parsed = parseAudioResponse(b64Buf)
    expect(parsed).not.toBeNull()
    expect(parsed?.wav.equals(sampleWav)).toBe(true)
  })

  it('returns null on invalid non-WAV JSON', () => {
    const errorBuf = Buffer.from(JSON.stringify({ error: 'Server out of memory' }))
    expect(parseAudioResponse(errorBuf)).toBeNull()
  })

  it('returns null on empty buffer', () => {
    expect(parseAudioResponse(Buffer.alloc(0))).toBeNull()
  })

  const testConfig = (overrides?: Partial<CloudConfig>): CloudConfig => ({
    endpoint: 'https://test-server.local',
    token: 'tok',
    model: 'base',
    voice: 'default',
    exaggeration: 0.5,
    cfgWeight: 0.5,
    language: 'en',
    ...overrides
  })

  it('initialize succeeds on HTTP 503 (model cold-start/loading)', async () => {
    const plugin = new ChatterboxCloudPlugin(() => testConfig())
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('Loading model weights', { status: 503 })
    )
    const ok = await plugin.initialize()
    expect(ok).toBe(true)
    fetchSpy.mockRestore()
  })

  it('initialize succeeds on HTTP 200', async () => {
    const plugin = new ChatterboxCloudPlugin(() => testConfig())
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, ready: true }), { status: 200 })
    )
    const ok = await plugin.initialize()
    expect(ok).toBe(true)
    fetchSpy.mockRestore()
  })

  it('initialize fails on HTTP 401 unauthorized', async () => {
    const plugin = new ChatterboxCloudPlugin(() => testConfig({ token: 'bad-tok' }))
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('Unauthorized', { status: 401 })
    )
    const ok = await plugin.initialize()
    expect(ok).toBe(false)
    fetchSpy.mockRestore()
  })

  it('initialize fails on network error', async () => {
    const plugin = new ChatterboxCloudPlugin(() => testConfig())
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(
      new Error('fetch failed')
    )
    const ok = await plugin.initialize()
    expect(ok).toBe(false)
    fetchSpy.mockRestore()
  })
})
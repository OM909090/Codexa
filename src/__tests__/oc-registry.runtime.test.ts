import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { curatedCapabilities } from '../main/provider/registry.data'
import { buildProfile } from '../main/provider/resolve'
import { ProviderService } from '../main/provider/ProviderService'
import { effectiveBaseURL, OPENCODE_BASE_URL, NVIDIA_BASE_URL } from '@shared/settings'
import type { IConfigService } from '../main/contracts'

describe('9router opencode models', () => {
  it('muse-spark 1M, image+audio+video', () => {
    const c = curatedCapabilities('oc/muse-spark-1.3-contributor-free', 'custom')
    expect(c.contextWindow).toBe(1_048_576)
    expect(c.vision).toBe(true); expect(c.audio).toBe(true); expect(c.video).toBe(true)
  })
  it('longcat 1M w/ image on 2.5', () => {
    expect(curatedCapabilities('oc/longcat-2.5-preview-free', 'custom')).toMatchObject({ contextWindow: 1_000_000, vision: true })
    expect(curatedCapabilities('oc/longcat-2.0-free', 'custom').contextWindow).toBe(1_000_000)
  })
  it('space-bunny 1M', () => {
    expect(curatedCapabilities('oc/space-bunny-free', 'custom')).toMatchObject({ contextWindow: 1_048_576, vision: true, video: true })
  })
  it('mimo free w/ inputs (the gateway serves the 1M variant)', () => {
    expect(curatedCapabilities('oc/mimo-v2.5-free', 'custom')).toMatchObject({ contextWindow: 1_048_576, vision: true, audio: true, video: true })
    expect(curatedCapabilities('oc/mimo-v2-pro-free', 'custom').contextWindow).toBe(1_048_576)
  })
  it('glm/kimi/deepseek/minimax/nemotron', () => {
    expect(curatedCapabilities('oc/glm-5.3-flash', 'custom')).toMatchObject({ contextWindow: 1_000_000, vision: true, video: true })
    expect(curatedCapabilities('oc/glm-5-free', 'custom').contextWindow).toBe(204_800)
    expect(curatedCapabilities('oc/kimi-k3', 'custom').contextWindow).toBe(1_048_576)
    expect(curatedCapabilities('oc/kimi-k2.5-free', 'custom').contextWindow).toBe(262_144)
    expect(curatedCapabilities('oc/deepseek-v4-flash-free', 'custom').contextWindow).toBe(200_000)
    expect(curatedCapabilities('oc/deepseek-v4-flash', 'custom').contextWindow).toBe(1_000_000)
    expect(curatedCapabilities('oc/minimax-m2.5-free', 'custom').contextWindow).toBe(204_800)
    expect(curatedCapabilities('oc/nemotron-3-ultra-free', 'custom').contextWindow).toBe(128_000)
  })
  it('gpt-6 1050k, codex-spark 128k, claude-sonnet-4 1M', () => {
    expect(curatedCapabilities('oc/gpt-6-sol', 'custom').contextWindow).toBe(1_050_000)
    expect(curatedCapabilities('oc/gpt-5.3-codex-spark', 'custom').contextWindow).toBe(128_000)
    expect(curatedCapabilities('oc/claude-sonnet-4', 'custom').contextWindow).toBe(1_000_000)
    expect(curatedCapabilities('oc/gpt-5.4-nano', 'custom').contextWindow).toBe(400_000)
  })
  it('exo + step-5 free families (added 2026-10-10)', () => {
    expect(curatedCapabilities('oc/exo-free', 'custom')).toMatchObject({ contextWindow: 1_048_576, vision: true, reasoning: true })
    // The 9Router gateway runs step-5 on a 128K cap of its own.
    expect(curatedCapabilities('oc/step-5-preview-free', 'custom')).toMatchObject({ contextWindow: 128_000, vision: true, video: true, reasoning: true })
  })
  it('ling-2.6-flash-free is text-only, 262100, no reasoning', () => {
    const c = curatedCapabilities('oc/ling-2.6-flash-free', 'custom')
    expect(c.contextWindow).toBe(262_100)
    // The catalog states "no reasoning mode" for this model, so the registry
    // answers false instead of leaving the field unknown.
    expect(c.reasoning).toBe(false)
    // the other ling-3.x free models carry the gateway's own 128K cap
    expect(curatedCapabilities('oc/ling-3.1-flash-free', 'custom')).toMatchObject({ contextWindow: 128_000, reasoning: true })
  })
  it('grok-code is text-only; grok-build keeps vision', () => {
    // The catalog lists grok-code as text-only, so vision is known-false.
    expect(curatedCapabilities('oc/grok-code', 'custom').vision).toBe(false)
    expect(curatedCapabilities('oc/grok-build-0.1', 'custom')).toMatchObject({ vision: true, contextWindow: 256_000 })
  })
})

/**
 * EXACT catalog rows — the OpenCode catalogs are keyed by MODEL ID, not by a
 * family pattern, so each model reports its own window and its own input
 * modalities. Values are the catalog's own numbers (OpenCode's model registry,
 * cross-checked against the 9Router gateway's mirror).
 */
describe('opencode exact model rows (no family guessing)', () => {
  it('states a model the family patterns never covered', () => {
    // beam-free / cat-jam-free fall through every family row — exact ids catch them.
    expect(curatedCapabilities('beam-free', 'opencode')).toMatchObject({
      contextWindow: 1_048_576,
      reasoning: true,
      vision: false
    })
    expect(curatedCapabilities('cat-jam-free', 'opencode')).toMatchObject({ contextWindow: 1_048_576 })
  })

  it('separates a free sibling from its paid counterpart', () => {
    // glm-5.3-flash is 1M; its -free sibling is 200K (same family pattern).
    expect(curatedCapabilities('glm-5.3-flash', 'opencode').contextWindow).toBe(1_000_000)
    expect(curatedCapabilities('glm-5.3-flash-free', 'opencode').contextWindow).toBe(200_000)
    // minimax-m3 (512K) vs minimax-m3-free (200K) vs minimax-m3.1-flash-free (1M).
    expect(curatedCapabilities('minimax-m3', 'opencode').contextWindow).toBe(512_000)
    expect(curatedCapabilities('minimax-m3-free', 'opencode').contextWindow).toBe(200_000)
    expect(curatedCapabilities('minimax-m3.1-flash-free', 'opencode')).toMatchObject({
      contextWindow: 1_000_000,
      video: true
    })
  })

  it('reports the real modalities instead of the family default', () => {
    // qwen3.8-max takes IMAGES but not video — the family row claimed both.
    expect(curatedCapabilities('qwen3.8-max', 'opencode')).toMatchObject({
      contextWindow: 262_144,
      vision: true,
      video: false
    })
    // mimo-v2-pro-free is text-only; mimo-v2.5-free is image+audio+video.
    expect(curatedCapabilities('mimo-v2-pro-free', 'opencode')).toMatchObject({ vision: false, contextWindow: 1_048_576 })
    expect(curatedCapabilities('mimo-v2.5-free', 'opencode')).toMatchObject({
      vision: true,
      audio: true,
      video: true
    })
    // nemotron-3.5-super-vl-free is a VL model (image) — the 3.5 family row did not exist.
    expect(curatedCapabilities('nemotron-3.5-super-vl-free', 'opencode')).toMatchObject({
      vision: true,
      contextWindow: 1_048_576
    })
  })

  it('uses the catalog window for the frontier models it lists', () => {
    expect(curatedCapabilities('gpt-5.4', 'opencode').contextWindow).toBe(1_050_000)
    expect(curatedCapabilities('gpt-5.6-sol', 'opencode').contextWindow).toBe(1_050_000)
    expect(curatedCapabilities('gpt-5.3-codex-spark', 'opencode')).toMatchObject({ vision: false, contextWindow: 128_000 })
    expect(curatedCapabilities('claude-opus-4-5', 'opencode').contextWindow).toBe(200_000)
    expect(curatedCapabilities('grok-4.7', 'opencode').contextWindow).toBe(500_000)
  })

  it('keeps the "go" tier on ITS OWN catalog (different windows for a few ids)', () => {
    // qwen3.8-max / minimax-m3 are wider on the go tier than on the main one.
    expect(curatedCapabilities('opencode-go/qwen3.8-max', 'custom')).toMatchObject({
      contextWindow: 1_000_000,
      video: true
    })
    expect(curatedCapabilities('opencode-go/minimax-m3', 'custom').contextWindow).toBe(1_000_000)
    expect(curatedCapabilities('qwen3.8-max', 'opencode').contextWindow).toBe(262_144)
    expect(curatedCapabilities('minimax-m3', 'opencode').contextWindow).toBe(512_000)
    // A go-only model.
    expect(curatedCapabilities('opencode-go/hy4-preview', 'custom')).toMatchObject({
      contextWindow: 1_024_000,
      vision: false
    })
  })

  it('serves the exact rows for every routing prefix the catalogs are exposed under', () => {
    // `oc/` is the 9Router gateway's own tier (its caps), the rest are the
    // OpenCode catalog (its windows).
    for (const id of ['opencode/beam-free', 'ocz/beam-free', 'opencode:beam-free']) {
      expect(curatedCapabilities(id, 'custom').contextWindow, id).toBe(1_048_576)
    }
    expect(curatedCapabilities('oc/beam-free', 'custom').contextWindow).toBe(200_000)
    // The bare id is only an OpenCode catalog id on the opencode provider; for a
    // generic custom endpoint it stays with the family tables.
    expect(curatedCapabilities('beam-free', 'custom').contextWindow).toBeUndefined()
  })

  it('uses the SERVING endpoint for a routed id (the gateway caps free models tighter)', () => {
    // The gateway runs the free tier at its own windows — often tighter than
    // the catalog's advertised one. Sizing from the catalog would overflow.
    expect(curatedCapabilities('oc/step-5-preview-free', 'custom').contextWindow).toBe(128_000)
    expect(curatedCapabilities('oc/nemotron-3.5-super-vl-free', 'custom')).toMatchObject({
      contextWindow: 128_000,
      vision: true
    })
    expect(curatedCapabilities('oc/beam-free', 'custom')).toMatchObject({
      contextWindow: 200_000,
      vision: false,
      reasoning: true
    })
    // …while the SAME models on the OpenCode endpoint keep the catalog window.
    expect(curatedCapabilities('step-5-preview-free', 'opencode').contextWindow).toBe(1_000_000)
    expect(curatedCapabilities('beam-free', 'opencode').contextWindow).toBe(1_048_576)
    // The model the owner actually runs.
    expect(curatedCapabilities('oc/minimax-m3.1-flash-free', 'custom')).toMatchObject({
      contextWindow: 1_000_000,
      vision: true,
      video: true,
      reasoning: true
    })
  })

  it('falls back to the catalog row for a gateway model it does not list', () => {
    // grok-code is not in the gateway's free tier, so the catalog row answers.
    expect(curatedCapabilities('oc/grok-code', 'custom')).toMatchObject({
      contextWindow: 256_000,
      vision: false
    })
  })

  it('leaves a model outside the catalogs unknown (never fabricates)', () => {
    expect(curatedCapabilities('jev-1.13', 'opencode').contextWindow).toBeUndefined()
    expect(curatedCapabilities('meta/llama-3.1-8b', 'opencode').contextWindow).toBeUndefined()
    // …except where the gateway itself lists it.
    expect(curatedCapabilities('oc/jev-1.13-free', 'custom')).toMatchObject({
      contextWindow: 200_000,
      vision: false
    })
  })
})

describe('opencode provider type (direct inference endpoint)', () => {
  it('mirrors custom for bare inference ids', () => {
    // The documented endpoint serves BARE ids (no oc/ prefix); the same rows hit.
    expect(curatedCapabilities('muse-spark-1.3-contributor-free', 'opencode')).toMatchObject({
      contextWindow: 1_048_576, vision: true, audio: true, video: true
    })
    expect(curatedCapabilities('space-bunny-free', 'opencode')).toMatchObject({ contextWindow: 1_048_576, vision: true })
    expect(curatedCapabilities('big-pickle', 'opencode')).toMatchObject({ contextWindow: 200_000, reasoning: true })
    expect(curatedCapabilities('longcat-2.5-preview-free', 'opencode')).toMatchObject({ contextWindow: 1_000_000, vision: true })
    expect(curatedCapabilities('exo-free', 'opencode')).toMatchObject({ contextWindow: 1_048_576, reasoning: true })
    expect(curatedCapabilities('mimo-v2.5-free', 'opencode')).toMatchObject({ contextWindow: 200_000, vision: true })
  })

  it('does NOT apply NVIDIA-only open families', () => {
    expect(curatedCapabilities('meta/llama-3.1-8b', 'opencode').contextWindow).toBeUndefined()
    expect(curatedCapabilities('meta/llama-3.1-8b', 'opencode').vision).toBeUndefined()
  })

  it('buildProfile tags bare free ids with registry provenance', () => {
    const p = buildProfile({ id: 'muse-spark-1.3-contributor-free' }, 'opencode')
    expect(p.contextWindow).toMatchObject({ value: 1_048_576, source: 'registry' })
    expect(p.vision).toMatchObject({ value: true, source: 'registry' })
  })

  it('effectiveBaseURL pins nvidia, passes opencode/custom through', () => {
    expect(effectiveBaseURL({ type: 'nvidia', baseURL: 'https://anything.example/v1' })).toBe(NVIDIA_BASE_URL)
    expect(effectiveBaseURL({ type: 'opencode', baseURL: OPENCODE_BASE_URL })).toBe(OPENCODE_BASE_URL)
    expect(effectiveBaseURL({ type: 'opencode', baseURL: 'https://custom.example/v1' })).toBe('https://custom.example/v1')
    expect(OPENCODE_BASE_URL).toBe('https://opencode.ai/inference/v1')
  })
})

/** Bare inference-catalog records (verified shape: no capability metadata). */
const OPENCODE_BARE = [
  { id: 'muse-spark-1.3-contributor-free' },
  { id: 'space-bunny-free' },
  { id: 'big-pickle' }
]

function opencodeConfig(model = ''): IConfigService {
  const settings = {
    provider: { type: 'opencode', baseURL: OPENCODE_BASE_URL, apiKey: '', model },
    limits: { providerMaxConcurrent: 0 }
  }
  return {
    get: () => settings,
    redacted: () => settings,
    save: () => settings,
    lastChange: () => null
  } as unknown as IConfigService
}

describe('opencode keyless discovery (public catalog)', () => {
  let seen: Array<{ url: string; headers: Record<string, string> }>

  beforeEach(() => {
    seen = []
    vi.stubGlobal('fetch', async (url: unknown, init?: { headers?: Record<string, string> }) => {
      seen.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) } })
      return { ok: true, status: 200, json: async () => ({ data: OPENCODE_BARE }) }
    })
  })

  afterEach(() => vi.unstubAllGlobals())

  it('lists bare records WITHOUT a key and enriches them from FRONTIER', async () => {
    const svc = new ProviderService(opencodeConfig())
    const listed = await svc.listModels()
    expect(listed.map((m) => m.id).sort()).toEqual(['big-pickle', 'muse-spark-1.3-contributor-free', 'space-bunny-free'])
    // Registry (not provider) provenance → rendered as an inferred `~` size.
    const spark = listed.find((m) => m.id === 'muse-spark-1.3-contributor-free')!
    expect(spark.contextLength).toBe(1_048_576)
    expect(spark.contextInferred).toBe(true)
    expect(spark.vision).toBe(true)
    // No empty-Bearer: the endpoint rejects `Authorization: Bearer ` as invalid.
    for (const r of seen) expect(r.headers['Authorization']).toBeUndefined()
    expect(seen[0]!.url).toBe(`${OPENCODE_BASE_URL}/models`)
  })

  it('custom/nvidia with an empty key still list nothing (guard preserved)', async () => {
    for (const type of ['custom', 'nvidia'] as const) {
      const settings = {
        provider: { type, baseURL: 'https://example.test/v1', apiKey: '', model: '' },
        limits: { providerMaxConcurrent: 0 }
      }
      const cfg = {
        get: () => settings, redacted: () => settings, save: () => settings, lastChange: () => null
      } as unknown as IConfigService
      await expect(new ProviderService(cfg).listModels()).resolves.toEqual([])
    }
    expect(seen).toEqual([])
  })

  it('stream with an empty key is NOT short-circuited for opencode', async () => {
    const sse =
      'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n' +
      'data: [DONE]\n\n'
    vi.stubGlobal('fetch', async (url: unknown) => {
      if (String(url).includes('/models')) {
        return { ok: true, status: 200, json: async () => ({ data: OPENCODE_BARE }) }
      }
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(sse))
          c.close()
        }
      }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    })
    const svc = new ProviderService(opencodeConfig('muse-spark-1.3-contributor-free'))
    const events = []
    for await (const ev of svc.stream([{ role: 'user', content: 'hi' }], [], AbortSignal.timeout(30_000))) events.push(ev)
    expect(events).toContainEqual({ type: 'text', text: 'hi' })
    expect(events.some((e) => e.type === 'error' && (e as { kind?: string }).kind === 'auth')).toBe(false)
    expect(events[events.length - 1]).toEqual({ type: 'stop' })
  })
})

import { describe, expect, it, vi } from 'vitest'
import { ProviderService } from '../main/provider/ProviderService'
import { ContextAssembler, compactTargetFor } from '../main/agent/context'
import { defaultSettings } from '../shared/settings'
import type { IConfigService } from '../main/contracts'

/**
 * MODEL CONTEXT DETECTION — the window the session budgets against must be the
 * one the PROVIDER reports, on the very first turn.
 *
 * The bug this locks down: `contextWindowFor()` is synchronous and answers from a
 * cache that only `/models` populates. Nothing awaited that discovery before the
 * per-turn context assembly ran, so on a cold start — or right after a provider /
 * endpoint / key change flushed the caches — a 1M-window model was budgeted as if
 * it were the 200K `DEFAULT_CONTEXT_WINDOW`. Every downstream number is a fraction
 * of that window (compaction trigger, carryover target, volatile ceiling), so the
 * whole session ran at a fifth of the real capacity while the UI — which runs its
 * own `listModels()` — displayed the true 1M. Hence "provider says 1M, session
 * says 200K".
 *
 * The fix is `warmModel()`, awaited at the top of `assemble()`. These tests pin
 * both halves of the contract: the window is right on turn one, AND discovery
 * cannot turn into a per-turn `/models` storm.
 */

const MODEL = 'stealth/ox-alpha'

function cfg(model = MODEL): IConfigService {
  const s = defaultSettings()
  const settings = {
    ...s,
    provider: { ...s.provider, type: 'custom', baseURL: 'https://openrouter.ai/api/v1', apiKey: 'k', model }
  }
  return {
    get: () => settings,
    redacted: () => settings,
    save: () => settings,
    lastChange: () => null
  } as unknown as IConfigService
}

/** Stub `/models` advertising a 1M window + image input for {@link MODEL}. */
function stubModelsFetch(): ReturnType<typeof vi.fn> {
  const f = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          data: [{ id: MODEL, context_length: 1_000_000, architecture: { input_modalities: ['text', 'image'] } }]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
  )
  vi.stubGlobal('fetch', f)
  return f
}

const turnInput = {
  workspace: 'code' as const,
  memKey: 'code',
  prompt: 'hello',
  voice: false,
  island: false,
  voiceTurn: false
}

function assembleOnce(svc: ProviderService): ReturnType<ContextAssembler['assemble']> {
  return new ContextAssembler(svc, {}).assemble({ ...turnInput, signal: new AbortController().signal })
}

describe('model context detection', () => {
  it('resolves the id-only synthetic default before discovery, and the reported window after', async () => {
    const svc = new ProviderService(cfg())
    // Cold: no /models yet, so the documented fallbacks apply.
    expect(svc.contextWindowFor()).toBe(200_000)
    expect(svc.modelVision()).toBe('unknown')

    stubModelsFetch()
    await svc.warmModel()

    // Warm: provider-reported context AND modality.
    expect(svc.contextWindowFor()).toBe(1_000_000)
    expect(svc.modelVision()).toBe('yes')
    expect(svc.capabilitiesFor().contextLength).toBe(1_000_000)
  })

  it('budgets the FIRST turn from the real 1M window, not the 200K default', async () => {
    const svc = new ProviderService(cfg())
    stubModelsFetch()
    const ctx = await assembleOnce(svc)
    expect(ctx.contextWindow).toBe(1_000_000)
    // Carryover target derived from the REAL window (was 20_000 off the 200K
    // default). It is 10% of the USABLE capacity (window minus the output reserve
    // and the fitting margin) — the same base the 85% threshold is a fraction of —
    // so it always sits well below the trigger and one cycle reclaims most of it.
    expect(ctx.historyBudget).toBe(compactTargetFor(1_000_000, 0, ctx.contextWindow - ctx.usableContext - 2_000))
    expect(ctx.historyBudget).toBeLessThan(ctx.historyTrigger)
    // …and it is derived from the 1M window, not the 200K default: an order of
    // magnitude above what the default would have produced.
    expect(ctx.historyBudget).toBeGreaterThan(compactTargetFor(200_000, 0, 0))
  })

  it('warms once — discovery is not repeated per turn', async () => {
    const svc = new ProviderService(cfg())
    const f = stubModelsFetch()
    const asm = new ContextAssembler(svc, {})
    await asm.assemble({ ...turnInput, signal: new AbortController().signal })
    const afterFirst = f.mock.calls.length
    expect(afterFirst).toBeGreaterThan(0)
    await asm.assemble({ ...turnInput, signal: new AbortController().signal })
    await asm.assemble({ ...turnInput, signal: new AbortController().signal })
    expect(f.mock.calls.length).toBe(afterFirst)
  })

  it('rate-limits discovery for a model the endpoint never lists (no per-turn storm)', async () => {
    const svc = new ProviderService(cfg('proxy/unlisted-model'))
    const f = stubModelsFetch() // listing does not contain this id
    const asm = new ContextAssembler(svc, {})
    for (let i = 0; i < 3; i++) {
      await asm.assemble({ ...turnInput, signal: new AbortController().signal })
    }
    expect(f.mock.calls.length).toBe(1)
    expect(svc.contextWindowFor()).toBe(200_000) // documented fallback stands
  })

  it('an explicit contextWindow override wins and needs no discovery at all', async () => {
    const s = defaultSettings()
    const settings = {
      ...s,
      provider: {
        ...s.provider,
        type: 'custom',
        baseURL: 'https://openrouter.ai/api/v1',
        apiKey: 'k',
        model: MODEL,
        modelOverrides: { [MODEL]: { contextWindow: 400_000 } }
      }
    }
    const svc = new ProviderService({
      get: () => settings,
      redacted: () => settings,
      save: () => settings,
      lastChange: () => null
    } as unknown as IConfigService)
    const f = stubModelsFetch()
    const ctx = await assembleOnce(svc)
    expect(ctx.contextWindow).toBe(400_000)
    expect(f.mock.calls.length).toBe(0) // nothing to discover
  })

  it('activeModelInfo() always agrees with the window the agent budgets against', async () => {
    const svc = new ProviderService(cfg())
    // Cold: contextLength must still be POPULATED (the default in force) so the UI
    // reports the same number the agent uses instead of substituting its own.
    const cold = svc.activeModelInfo()
    expect(cold).not.toBeNull()
    expect(cold!.id).toBe(MODEL)
    expect(cold!.contextLength).toBe(svc.contextWindowFor())
    expect(cold!.contextInferred).toBe(true) // defaulted, not reported

    stubModelsFetch()
    await svc.warmModel()

    const warm = svc.activeModelInfo()
    expect(warm!.contextLength).toBe(1_000_000)
    expect(warm!.contextLength).toBe(svc.contextWindowFor())
    expect(warm!.vision).toBe(true)
    expect(warm!.contextInferred).toBeUndefined() // provider-reported
  })

  it('activeModelInfo() reflects an explicit override (what the agent actually uses)', () => {
    const s = defaultSettings()
    const settings = {
      ...s,
      provider: {
        ...s.provider,
        type: 'custom',
        baseURL: 'https://openrouter.ai/api/v1',
        apiKey: 'k',
        model: MODEL,
        modelOverrides: { [MODEL]: { contextWindow: 333_000 } }
      }
    }
    const svc = new ProviderService({
      get: () => settings,
      redacted: () => settings,
      save: () => settings,
      lastChange: () => null
    } as unknown as IConfigService)
    expect(svc.activeModelInfo()!.contextLength).toBe(333_000)
    expect(svc.activeModelInfo()!.contextLength).toBe(svc.contextWindowFor())
  })

  it('re-attempts discovery after a provider switch instead of waiting out the retry window', async () => {
    const s = defaultSettings()
    const mutable = {
      ...s,
      provider: { ...s.provider, type: 'custom', baseURL: 'https://openrouter.ai/api/v1', apiKey: 'k', model: MODEL }
    }
    const svc = new ProviderService({
      get: () => mutable,
      redacted: () => mutable,
      save: () => mutable,
      lastChange: () => null
    } as unknown as IConfigService)

    // First provider fails to list → default stands, attempt recorded.
    const failing = vi.fn(async () => new Response('nope', { status: 500 }))
    vi.stubGlobal('fetch', failing)
    await svc.warmModel()
    expect(svc.contextWindowFor()).toBe(200_000)

    // Switching the endpoint must NOT be blocked by the previous retry window.
    mutable.provider = { ...mutable.provider, baseURL: 'https://other.test/api/v1' }
    const ok = stubModelsFetch()
    await svc.warmModel()
    expect(ok.mock.calls.length).toBeGreaterThan(0)
    expect(svc.contextWindowFor()).toBe(1_000_000)
  })
})

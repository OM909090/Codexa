/**
 * Layer 7 — user capability overrides. The TOP precedence layer: a per-model
 * override pinned in settings wins over the curated DB, name/URL heuristics, AND
 * a runtime-learned no-vision flag. This is the escape hatch for when automatic
 * resolution is wrong for a specific model on a specific endpoint.
 */
import { describe, it, expect } from 'vitest'
import { ProviderService } from '../main/provider/ProviderService'
import { defaultSettings, type ProviderSettings } from '../shared/settings'
import type { IConfigService } from '../main/contracts'

function cfg(overrides: Partial<ProviderSettings>): IConfigService {
  const base = defaultSettings()
  const settings = {
    ...base,
    provider: { ...base.provider, type: 'custom' as const, baseURL: 'https://p.test/v1', apiKey: 'k', ...overrides },
    limits: { ...base.limits, providerMaxConcurrent: 0 }
  }
  return {
    get: () => settings,
    redacted: () => settings,
    save: () => settings,
    lastChange: () => null
  } as unknown as IConfigService
}

const CLAUDE = 'kr/claude-opus-4.8-thinking-agentic'

describe('Layer 7 — user capability overrides', () => {
  it('vision override forces a model OFF vision even though the DB says it has vision', () => {
    const svc = new ProviderService(cfg({ model: CLAUDE, modelOverrides: { [CLAUDE]: { vision: false } } }))
    expect(svc.modelVision()).toBe('no')
    expect(svc.capabilitiesFor().vision).toBe(false)
  })

  it('vision override forces a model ON for a bare id the DB knows nothing about', () => {
    const model = 'acme/tera-1'
    const svc = new ProviderService(cfg({ model, modelOverrides: { [model]: { vision: true } } }))
    expect(svc.modelVision()).toBe('yes')
    expect(svc.capabilitiesFor().vision).toBe(true)
  })

  it('preserves unknown vision instead of presenting a custom model as text-only', () => {
    const model = 'acme/unlisted-model'
    const svc = new ProviderService(cfg({ model }))

    expect(svc.modelVision()).toBe('unknown')
    expect(svc.capabilitiesFor().vision).toBe(false)
    expect(svc.capabilitiesFor().visionState).toBe('unknown')
  })

  it('contextWindow override wins over the DB / default (and both accessors agree)', () => {
    const model = 'acme/luna'
    const svc = new ProviderService(cfg({ model, modelOverrides: { [model]: { contextWindow: 48_000 } } }))
    expect(svc.contextWindowFor()).toBe(48_000)
    expect(svc.capabilitiesFor().contextLength).toBe(48_000)
  })

  it('reasoning override toggles reasoning + its effort ladder', () => {
    const model = 'acme/thinker'
    const on = new ProviderService(cfg({ model, modelOverrides: { [model]: { reasoning: true } } }))
    expect(on.capabilitiesFor().reasoning).toBe(true)
    expect(on.capabilitiesFor().efforts).toEqual(['off', 'low', 'medium', 'high'])
    const off = new ProviderService(cfg({ model, modelOverrides: { [model]: { reasoning: false } } }))
    expect(off.capabilitiesFor().reasoning).toBe(false)
    expect(off.capabilitiesFor().efforts).toEqual([])
  })

  it('an override for a DIFFERENT model does not affect the active one', () => {
    const svc = new ProviderService(cfg({ model: CLAUDE, modelOverrides: { 'other/model': { vision: false } } }))
    // CLAUDE keeps its DB vision=true (the override targets a different id).
    expect(svc.capabilitiesFor().vision).toBe(true)
  })

  it('no overrides configured → resolution is unchanged', () => {
    const svc = new ProviderService(cfg({ model: CLAUDE }))
    expect(svc.capabilitiesFor().vision).toBe(true) // FRONTIER DB
  })
})

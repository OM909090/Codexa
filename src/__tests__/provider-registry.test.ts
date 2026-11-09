/**
 * Domain F · §2.25 / Property 18 — Default model comes from the provider registry.
 *
 * Targets the PURE resolver `resolveDefaultModel(models, fallback)` against a
 * FAKE registry (a `ModelInfo[]`), plus the schema-level demotion of the old
 * hardcoded default, so the whole behavior is verifiable headlessly with zero
 * network / provider state.
 *
 * ┌─ Bug condition (C(X)) ──────────────────────────────────────────────────┐
 * │ The DEFAULT model is resolved from a hardcoded string                     │
 * │ (`'anthropic/claude-3.5-sonnet'`, the `settings.ts` schema default),      │
 * │ NOT from the live provider/model registry (`/models`).                     │
 * └────────────────────────────────────────────────────────────────────────┘
 *
 * Property 18 (fix-checking) — for any default-model resolution:
 *   (1) a NON-EMPTY registry derives the default FROM the registry (a real
 *       model id), NEVER a hardcoded string;
 *   (2) an EMPTY / unavailable registry returns the CALLER-supplied fallback
 *       verbatim (production passes '' → "unresolved", surfaced as an actionable
 *       error), so NO hardcoded model id is ever fabricated;
 *   (3) the resolver is PURE + DETERMINISTIC (same input → same output) and
 *       order-independent (a shuffled registry yields the same pick).
 * Plus the schema-level half of the fix: the `provider.model` schema default is
 * the empty "auto/unset" sentinel (registry-derived), and there is NO hardcoded
 * fallback model anywhere in the system.
 *
 * **Validates: Requirements 2.25**  ·  **Property: 18**
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { resolveDefaultModel } from '../main/provider/resolveDefaultModel'
import { ProviderService } from '../main/provider/ProviderService'
import { curatedCapabilities } from '../main/provider/registry.data'
import { buildProfile } from '../main/provider/resolve'
import { defaultSettings } from '../shared/settings'
import type { ModelInfo } from '@shared/ipc'
import type { IConfigService } from '../main/contracts'

/**
 * A sample fallback string. It is NO LONGER a hardcoded default baked into the
 * system — `resolveDefaultModel` returns whatever fallback the CALLER passes,
 * and the production caller passes the EMPTY string (no fabricated model id).
 * Using a real-looking slug here just keeps the "never returns the fallback for
 * a non-empty registry" assertions legible.
 */
const HARDCODED = 'anthropic/claude-3.5-sonnet'

/**
 * A fake provider registry spanning distinct context sizes + a vision entry, so
 * the deterministic pick is unambiguous and assertions read clearly. Mirrors the
 * shape of `subagent-model-select.test.ts` for consistency across the two
 * registry-derived heuristics.
 */
function registry(): ModelInfo[] {
  return [
    { id: 'vendor/small-cheap', name: 'Small', contextLength: 16_000, vision: false },
    { id: 'vendor/mid', name: 'Mid', contextLength: 128_000, vision: false },
    { id: 'vendor/large-strong', name: 'Large', contextLength: 1_000_000, vision: false },
    { id: 'vendor/vision', name: 'Vision', contextLength: 200_000, vision: true }
  ]
}

// ── Property 18 (1) — a non-empty registry derives the default from itself ───
describe('resolveDefaultModel — registry-derived default (Property 18.1)', () => {
  it('picks a model FROM the registry, never the hardcoded fallback', () => {
    const picked = resolveDefaultModel(registry(), HARDCODED)
    const ids = registry().map((m) => m.id)
    expect(ids).toContain(picked)
    expect(picked).not.toBe(HARDCODED)
  })

  it('picks the most context-capable model as the safe general default (deterministic tie-break by id)', () => {
    // The largest known context window is the safe default: a bigger window
    // never hurts correctness, and an explicit user choice always overrides it.
    expect(resolveDefaultModel(registry(), HARDCODED)).toBe('vendor/large-strong')
  })

  it('with NO context metadata, still derives an in-registry id (deterministic id order), not the fallback', () => {
    const noCtx: ModelInfo[] = [
      { id: 'zeta/model', name: 'Zeta' },
      { id: 'alpha/model', name: 'Alpha' },
      { id: 'mid/model', name: 'Mid' }
    ]
    const picked = resolveDefaultModel(noCtx, HARDCODED)
    expect(noCtx.map((m) => m.id)).toContain(picked)
    expect(picked).not.toBe(HARDCODED)
    // Tie-break is a stable id sort so the pick is reproducible with no context.
    expect(picked).toBe('alpha/model')
  })

  it('ignores malformed entries but still resolves from the valid ones', () => {
    const messy = [
      { id: '', name: 'blank' },
      { name: 'no-id' } as unknown as ModelInfo,
      { id: 'real/model', name: 'Real', contextLength: 64_000 }
    ]
    expect(resolveDefaultModel(messy, HARDCODED)).toBe('real/model')
  })
})

// ── Property 18 (2) — empty / unavailable registry → safe hardcoded fallback ─
describe('resolveDefaultModel — safe offline fallback (Property 18.2)', () => {
  it('returns the fallback for an empty registry (offline behavior unchanged)', () => {
    expect(resolveDefaultModel([], HARDCODED)).toBe(HARDCODED)
  })

  it('returns the fallback for a malformed / missing models array', () => {
    expect(resolveDefaultModel(undefined as unknown as ModelInfo[], HARDCODED)).toBe(HARDCODED)
    expect(resolveDefaultModel(null as unknown as ModelInfo[], HARDCODED)).toBe(HARDCODED)
    expect(resolveDefaultModel([{ id: '' }] as ModelInfo[], HARDCODED)).toBe(HARDCODED)
  })

  it('returns the caller-supplied fallback VERBATIM — the resolver bakes in no model id', () => {
    // No hardcoded model lives in the resolver: whatever fallback the caller
    // hands over for an empty registry comes straight back. Production passes ''.
    expect(resolveDefaultModel([], '')).toBe('')
    expect(resolveDefaultModel([], 'x/y')).toBe('x/y')
  })
})

// ── Property 18 (3) — pure, deterministic, order-independent ─────────────────
describe('resolveDefaultModel — pure & deterministic (Property 18.3)', () => {
  it('is deterministic — the same registry yields the same pick', () => {
    expect(resolveDefaultModel(registry(), HARDCODED)).toBe(resolveDefaultModel(registry(), HARDCODED))
  })

  it('is order-independent — a shuffled registry yields the same pick', () => {
    const base = registry()
    const shuffled = [base[3]!, base[0]!, base[2]!, base[1]!]
    expect(resolveDefaultModel(shuffled, HARDCODED)).toBe(resolveDefaultModel(base, HARDCODED))
  })
})

// ── Schema-level half of the fix — the default is registry-derived, not hardcoded
describe('provider.model default is the auto/unset sentinel (Property 18 — schema)', () => {
  it('the settings schema default is the empty "auto" sentinel, NOT a hardcoded model string', () => {
    // This is the core §2.25 demotion: the default no longer names a model —
    // an empty value means "resolve from the registry" (ProviderService does so).
    expect(defaultSettings().provider.model).toBe('')
    expect(defaultSettings().provider.model).not.toBe(HARDCODED)
  })

  it('ProviderService exposes NO hardcoded fallback model (the id is fully removed)', () => {
    // The system no longer carries any hardcoded cross-provider model id — a
    // wrong slug would 404 on NVIDIA NIM and break every workspace. Resolution
    // is registry-derived; an empty registry + no chosen model surfaces an
    // actionable error instead of guessing.
    expect((ProviderService as unknown as Record<string, unknown>).FALLBACK_MODEL).toBeUndefined()
  })
})

// ── Property-based coverage (deterministic mulberry32; fast-check not a dep) ──
// Blankets the input domain for the three Property-18 guarantees. Same seed →
// same sequence, so any failure is reproducible.
function makeRng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A random, well-formed registry of 1–6 models (always valid, distinct ids). */
function randomRegistry(rng: () => number, tag: number): ModelInfo[] {
  const n = 1 + Math.floor(rng() * 6)
  const models: ModelInfo[] = []
  for (let i = 0; i < n; i++) {
    const hasCtx = rng() > 0.2
    models.push({
      id: `m${tag}_${i}/${Math.floor(rng() * 1e6).toString(36)}`,
      name: `M${i}`,
      ...(hasCtx ? { contextLength: 4_000 + Math.floor(rng() * 1_000_000) } : {}),
      vision: rng() > 0.7
    })
  }
  return models
}

describe('resolveDefaultModel — property-based (Property 18)', () => {
  it('P18.1 — a non-empty registry ALWAYS derives an in-registry id, never the fallback', () => {
    const rng = makeRng(0x9d0de1)
    for (let i = 0; i < 250; i++) {
      const models = randomRegistry(rng, i)
      const ids = new Set(models.map((m) => m.id))
      const picked = resolveDefaultModel(models, HARDCODED)
      expect(picked).not.toBe(HARDCODED)
      expect(ids.has(picked)).toBe(true)
    }
  })

  it('P18.2 — an empty registry ALWAYS yields the fallback, for any fallback', () => {
    const rng = makeRng(0xf00fba)
    for (let i = 0; i < 120; i++) {
      const fb = `fb/${Math.floor(rng() * 1e9).toString(36)}`
      expect(resolveDefaultModel([], fb)).toBe(fb)
    }
  })

  it('P18.3 — deterministic + order-independent: same models (any order) → same pick', () => {
    const rng = makeRng(0xc0ffee)
    for (let i = 0; i < 200; i++) {
      const models = randomRegistry(rng, i)
      const reversed = [...models].reverse()
      const a = resolveDefaultModel(models, HARDCODED)
      const b = resolveDefaultModel(models, HARDCODED)
      const c = resolveDefaultModel(reversed, HARDCODED)
      expect(a).toBe(b)
      expect(c).toBe(a)
    }
  })
})

/**
 * Domain F · §2.26/§2.27 / Property 18 — `ProviderService.capabilitiesFor` is the
 * single authoritative capability surface (verify/extend).
 *
 * ┌─ Bug condition (C(X)) ──────────────────────────────────────────────────┐
 * │ Provider capabilities (context length / vision / audio / video /          │
 * │ reasoning / pricing) are read PIECEMEAL rather than from one authoritative │
 * │ registry, and the context window is not guaranteed to agree with the       │
 * │ single `contextWindowFor` source that feeds compaction + auto-select.      │
 * └────────────────────────────────────────────────────────────────────────┘
 *
 * These tests seed the SAME caches production uses — by driving `listModels()`
 * against a stubbed `/models` payload (the real seam that populates
 * `contextLengths`/`visionByModel`/`pricingByModel`/`reasoningByModel`) — then
 * assert the consolidated accessor:
 *   (1) `capabilitiesFor(model).contextLength === contextWindowFor(model)` for
 *       KNOWN and UNKNOWN models (both routed through the one source);
 *   (2) an UNKNOWN model falls back to the 200k default, exactly like
 *       `contextWindowFor`;
 *   (3) vision + pricing are reported straight from the caches;
 *   (4) reasoning PREFERS the registry's reported value over the hardcoded
 *       name-hint, and the hint applies ONLY when the registry is silent.
 *
 * **Validates: Requirements 2.26, 2.27**  ·  **Property: 18**
 *
 * EXPECTED on UNFIXED code: FAILS — `capabilitiesFor` does not exist. After the
 * fix these all PASS (the accessor consolidates the existing caches + routes
 * `contextLength` through `contextWindowFor`).
 */
const DEFAULT_CONTEXT_WINDOW = 200_000

/**
 * A fake `/models` payload spanning every capability axis + the two reasoning
 * edge cases (registry contradicts a name-hint; registry silent so the hint
 * applies). Mirrors the OpenRouter `/models` record shape the parser reads.
 */
const MODELS = [
  {
    id: 'vendor/vision-reasoner',
    context_length: 200_000,
    architecture: { input_modalities: ['text', 'image'] },
    supported_parameters: ['reasoning', 'temperature'],
    pricing: { prompt: '0.000003', completion: '0.000015' }
  },
  {
    id: 'vendor/plain-small',
    context_length: 16_000,
    architecture: { input_modalities: ['text'] },
    supported_parameters: ['temperature'] // reported, no reasoning → registry says FALSE
  },
  {
    // NAME matches a reasoning hint ('gpt-5') but the registry REPORTS no
    // reasoning → the registry value (false) MUST win over the hint (true).
    id: 'openai/gpt-5-nano',
    context_length: 400_000,
    architecture: { input_modalities: ['text'] },
    supported_parameters: ['temperature']
  },
  {
    // Registry SILENT about reasoning (no supported_parameters) but the NAME
    // matches a hint ('claude-opus-4') → capabilitiesFor falls back to the hint.
    id: 'anthropic/claude-opus-4',
    context_length: 200_000,
    architecture: { input_modalities: ['text', 'image'] }
  },
  {
    // Audio-capable model (architecture advertises an audio input modality).
    id: 'vendor/audio-in',
    context_length: 32_000,
    architecture: { input_modalities: ['text', 'audio'] },
    supported_parameters: ['temperature']
  },
  {
    // OpenRouter-style per-model effort metadata: full ladder advertised.
    id: 'vendor/full-effort',
    context_length: 200_000,
    supported_parameters: ['reasoning'],
    reasoning: { supported_efforts: ['max', 'xhigh', 'high', 'medium', 'low', 'none'], default_effort: 'high', mandatory: false }
  },
  {
    // Mandatory reasoning (no 'none' advertised): the control must NOT offer 'off'.
    id: 'vendor/mandatory-max',
    context_length: 200_000,
    supported_parameters: ['reasoning'],
    reasoning: { supported_efforts: ['max', 'xhigh', 'high', 'medium', 'low'], default_effort: 'high', mandatory: true }
  },
  {
    // OpenCode-style effort list (subset ladder).
    id: 'vendor/opencode-effort',
    context_length: 128_000,
    capabilities: { reasoning: { supported: true, effort: ['low', 'medium', 'high'] } }
  },
  {
    // Toggle-only thinking (no levels): no effort control at all.
    id: 'vendor/toggle-only',
    context_length: 128_000,
    capabilities: { reasoning: { supported: true, toggle: true } }
  }
]

/** Minimal `IConfigService` stub: only `provider` (baseURL/apiKey/model) and
 *  `limits.providerMaxConcurrent` are read by `listModels`/the semaphore. */
function stubConfig(model = ''): IConfigService {
  const settings = {
    provider: { baseURL: 'https://example.test/api/v1', apiKey: 'test-key', model },
    limits: { providerMaxConcurrent: 0 }
  }
  return {
    get: () => settings,
    redacted: () => settings,
    save: () => settings,
    lastChange: () => null
  } as unknown as IConfigService
}

describe('ProviderService.capabilitiesFor — single authoritative registry (Property 18 / §2.26, §2.27)', () => {
  let svc: ProviderService

  beforeEach(async () => {
    // Stub the /models fetch and warm the caches through the PRODUCTION seam.
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({ data: MODELS }) }))
    svc = new ProviderService(stubConfig())
    const listed = await svc.listModels()
    // Sanity: the fake registry actually populated the caches.
    expect(listed.map((m) => m.id)).toContain('vendor/vision-reasoner')
  })

  afterEach(() => vi.unstubAllGlobals())

  // ── (1) + (2) contextLength agrees with contextWindowFor, incl. the fallback ─
  it('contextLength ALWAYS equals contextWindowFor for a KNOWN model', () => {
    for (const m of MODELS) {
      expect(svc.capabilitiesFor(m.id).contextLength).toBe(svc.contextWindowFor(m.id))
    }
    expect(svc.capabilitiesFor('vendor/vision-reasoner').contextLength).toBe(200_000)
    expect(svc.capabilitiesFor('vendor/plain-small').contextLength).toBe(16_000)
  })

  it('an UNKNOWN model falls back to the 200k default, exactly like contextWindowFor', () => {
    const unknown = 'nobody/never-listed'
    expect(svc.capabilitiesFor(unknown).contextLength).toBe(DEFAULT_CONTEXT_WINDOW)
    expect(svc.capabilitiesFor(unknown).contextLength).toBe(svc.contextWindowFor(unknown))
  })

  // ── (3) vision + pricing reported straight from the caches ──────────────────
  it('reports vision from the cache (known true/false; unknown → false)', () => {
    expect(svc.capabilitiesFor('vendor/vision-reasoner').vision).toBe(true)
    expect(svc.capabilitiesFor('anthropic/claude-opus-4').vision).toBe(true)
    expect(svc.capabilitiesFor('vendor/plain-small').vision).toBe(false)
    expect(svc.capabilitiesFor('nobody/never-listed').vision).toBe(false)
  })

  it('reports per-token pricing from the cache (present only when the registry had it)', () => {
    expect(svc.capabilitiesFor('vendor/vision-reasoner').pricing).toEqual({
      prompt: 0.000003,
      completion: 0.000015
    })
    // A model the registry priced with no pricing block → no pricing field.
    expect(svc.capabilitiesFor('vendor/plain-small').pricing).toBeUndefined()
    expect(svc.capabilitiesFor('nobody/never-listed').pricing).toBeUndefined()
  })

  it('reports audio input when the registry advertised it', () => {
    expect(svc.capabilitiesFor('vendor/audio-in').audio).toBe(true)
  })

  // ── (4) reasoning: registry-first, name-hint fallback only when silent ──────
  it('reasoning PREFERS the registry over the hardcoded name-hint', () => {
    // Registry explicitly reports reasoning support → true.
    expect(svc.capabilitiesFor('vendor/vision-reasoner').reasoning).toBe(true)
    // Registry reports NO reasoning even though the NAME ('gpt-5') hits a hint:
    // the registry value (false) MUST win — this is the core reroute guarantee.
    expect(svc.capabilitiesFor('openai/gpt-5-nano').reasoning).toBe(false)
    expect(svc.capabilitiesFor('openai/gpt-5-nano').efforts).toEqual([])
  })

  it('falls back to the name-hint ONLY when the registry is silent about reasoning', () => {
    // Registry never reported reasoning for this id, but the NAME matches a hint.
    expect(svc.capabilitiesFor('anthropic/claude-opus-4').reasoning).toBe(true)
    // An UNKNOWN, hint-matching id (never listed) also resolves via the hint.
    expect(svc.capabilitiesFor('openai/o3-mini').reasoning).toBe(true)
    // An UNKNOWN id with no hint → false (never a false positive).
    expect(svc.capabilitiesFor('nobody/plain-name').reasoning).toBe(false)
  })

  it('offers the standard effort set for a reasoning model, none for a non-reasoning one', () => {
    expect(svc.capabilitiesFor('vendor/vision-reasoner').efforts).toEqual(['off', 'low', 'medium', 'high'])
    expect(svc.capabilitiesFor('vendor/plain-small').efforts).toEqual([])
  })

  it('offers the PROVIDER-ADVERTISED ladder verbatim (full ladder incl. xhigh/max)', () => {
    expect(svc.capabilitiesFor('vendor/full-effort').efforts).toEqual([
      'off',
      'low',
      'medium',
      'high',
      'xhigh',
      'max'
    ])
  })

  it('drops OFF for mandatory-reasoning models (they cannot disable thinking)', () => {
    expect(svc.capabilitiesFor('vendor/mandatory-max').efforts).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max'
    ])
  })

  it('honors an OpenCode-style effort subset', () => {
    expect(svc.capabilitiesFor('vendor/opencode-effort').efforts).toEqual(['low', 'medium', 'high'])
  })

  it('hides the control for toggle-only thinking models (no effort selection exists)', () => {
    expect(svc.capabilitiesFor('vendor/toggle-only').efforts).toEqual([])
  })

  // ── default-model resolution: no-arg reads the configured model ─────────────
  it('capabilitiesFor() with no argument describes the configured model', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({ data: MODELS }) }))
    const configured = new ProviderService(stubConfig('vendor/vision-reasoner'))
    await configured.listModels()
    expect(configured.capabilitiesFor()).toEqual(configured.capabilitiesFor('vendor/vision-reasoner'))
    expect(configured.capabilitiesFor().model).toBe('vendor/vision-reasoner')
  })

  // ── property-based: contextLength agreement holds across the whole id space ─
  it('P18 — capabilitiesFor(id).contextLength === contextWindowFor(id) for ALL ids (known + random unknown)', () => {
    for (const m of MODELS) {
      expect(svc.capabilitiesFor(m.id).contextLength).toBe(svc.contextWindowFor(m.id))
    }
    const rng = makeRng(0x5eed)
    for (let i = 0; i < 250; i++) {
      const id = `unknown/${Math.floor(rng() * 1e9).toString(36)}`
      expect(svc.capabilitiesFor(id).contextLength).toBe(svc.contextWindowFor(id))
      expect(svc.capabilitiesFor(id).contextLength).toBe(DEFAULT_CONTEXT_WINDOW)
    }
  })
})

/**
 * Custom-provider REAL model data — the provider layer reads the context window
 * from EVERY primary key an OpenAI-compatible server is known to use (not just
 * `context_length`), so a custom provider surfaces its TRUE window in the UI
 * instead of the 200K placeholder. When NO key is present, the 200K floor is
 * used — and NEVER a curated/family guess, since curated data is NVIDIA-only.
 */
const CUSTOM_MODELS = [
  { id: 'local/vllm-model', max_model_len: 262_144 }, // vLLM's key
  { id: 'router/big', top_provider: { context_length: 400_000 } }, // OpenRouter nested
  { id: 'gw/mid', context_window: 96_000 }, // gateway alias
  { id: 'server/legacy', max_context_length: 48_000 }, // alias
  { id: 'edge/inputonly', max_input_tokens: 33_000 }, // input-budget alias
  { id: 'bare/no-window' } // nothing → 200K floor
]

function customConfig(model = ''): IConfigService {
  const settings = {
    provider: { type: 'custom', baseURL: 'https://custom.test/api/v1', apiKey: 'k', model },
    limits: { providerMaxConcurrent: 0 }
  }
  return {
    get: () => settings,
    redacted: () => settings,
    save: () => settings,
    lastChange: () => null
  } as unknown as IConfigService
}

describe('ProviderService — custom provider surfaces REAL model data from every window key', () => {
  let svc: ProviderService

  beforeEach(async () => {
    // The list returns the payload; per-model DETAIL probes 404 so enrichment is
    // a clean no-op (the bare model legitimately has no window → 200K floor).
    vi.stubGlobal('fetch', async (url: string) => {
      if (/\/models\/.+/.test(String(url))) return { ok: false, json: async () => ({}) }
      return { ok: true, json: async () => ({ data: CUSTOM_MODELS }) }
    })
    svc = new ProviderService(customConfig())
    await svc.listModels()
  })

  afterEach(() => vi.unstubAllGlobals())

  it('reads the window from max_model_len / top_provider / context_window / max_context_length / max_input_tokens', () => {
    expect(svc.contextWindowFor('local/vllm-model')).toBe(262_144)
    expect(svc.contextWindowFor('router/big')).toBe(400_000)
    expect(svc.contextWindowFor('gw/mid')).toBe(96_000)
    expect(svc.contextWindowFor('server/legacy')).toBe(48_000)
    expect(svc.contextWindowFor('edge/inputonly')).toBe(33_000)
  })

  it('surfaces the real window as EXACT (not inferred) in the model list, for the UI', async () => {
    const listed = await svc.listModels()
    const vllm = listed.find((m) => m.id === 'local/vllm-model')
    expect(vllm?.contextLength).toBe(262_144)
    // Reported by the provider → exact, not a "~" heuristic guess.
    expect(vllm?.contextInferred).toBeUndefined()
  })

  it('uses the 200K floor when NO window key is present — never a curated/family guess (custom)', () => {
    expect(svc.contextWindowFor('bare/no-window')).toBe(DEFAULT_CONTEXT_WINDOW)
    // A custom model whose NAME matches an NVIDIA-curated family must NOT inherit
    // that family's window — curated context data is NVIDIA-only.
    expect(svc.contextWindowFor('meta/llama-3.1-8b-instruct')).toBe(DEFAULT_CONTEXT_WINDOW)
  })
})

/**
 * Multi-provider correctness — switching the selected provider (or editing its
 * endpoint/key) flushes the capability caches, so a model cached for provider A
 * can never shadow the newly-selected provider B for ANY workspace.
 */
describe('ProviderService — switching provider flushes stale capability caches', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('does not let a model cached for the previous provider shadow the newly-selected one', async () => {
    // A MUTABLE config we flip from provider A → provider B mid-life.
    const settings = {
      provider: { type: 'custom', baseURL: 'https://a.test/v1', apiKey: 'k', model: '' },
      limits: { providerMaxConcurrent: 0 }
    }
    const config = {
      get: () => settings,
      redacted: () => settings,
      save: () => settings,
      lastChange: () => null
    } as unknown as IConfigService

    // Provider A advertises a 500K window for shared/model.
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => ({ data: [{ id: 'shared/model', context_length: 500_000 }] })
    }))
    const svc = new ProviderService(config)
    await svc.listModels()
    expect(svc.contextWindowFor('shared/model')).toBe(500_000)

    // Switch to provider B (different baseURL). The A-era cached 500K must NOT
    // linger: a capability read alone detects the identity change and flushes,
    // so the id is unknown again → 200K floor, NOT the stale 500K.
    settings.provider.baseURL = 'https://b.test/v1'
    expect(svc.contextWindowFor('shared/model')).toBe(DEFAULT_CONTEXT_WINDOW)

    // Re-listing against B surfaces B's real window for the same id.
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => ({ data: [{ id: 'shared/model', context_length: 128_000 }] })
    }))
    await svc.listModels()
    expect(svc.contextWindowFor('shared/model')).toBe(128_000)
  })
})

/**
 * Layer 2 (capability DB) — frontier proprietary families resolve to CORRECT
 * capabilities even on a CUSTOM provider that advertises only a bare `{id}`.
 *
 * This is the regression guard for the reported bug: a Claude model served over
 * the tokenrouter/kiro custom proxy resolved to vision=false/'default' →
 * 'unknown' → its images were gambled into a hard IMAGE_FORMAT_UNSUPPORTED 400.
 * The FRONTIER table now enriches these for ALL provider types (capability fill
 * only — it never fabricates a model's existence, and a provider-reported value
 * still wins).
 */
describe('Frontier capability DB (Layer 2) — custom proxies get real caps', () => {
  it('resolves vision + reasoning + 1M context for Claude Opus 4.8 on a custom proxy (the reported bug)', () => {
    const caps = curatedCapabilities('kr/claude-opus-4.8-thinking-agentic', 'custom')
    expect(caps.vision).toBe(true)
    expect(caps.reasoning).toBe(true)
    expect(caps.contextWindow).toBe(1_000_000)
  })

  it('buildProfile marks the bare custom Claude id as POSITIVELY vision (source != default), so images are not gambled', () => {
    const p = buildProfile({ id: 'claude-opus-4.8-thinking-agentic' }, 'custom')
    expect(p.vision.value).toBe(true)
    // The whole point: a KNOWN capability (not 'default'), so stripImages/modelVision
    // treat it authoritatively instead of "unknown → optimistically send".
    expect(p.vision.source).not.toBe('default')
  })

  it('covers the current 2025–2026 frontier lineup on custom providers', () => {
    expect(curatedCapabilities('claude-sonnet-5', 'custom')).toMatchObject({ vision: true, contextWindow: 1_000_000 })
    expect(curatedCapabilities('claude-haiku-4.5', 'custom')).toMatchObject({ vision: true, contextWindow: 200_000 })
    expect(curatedCapabilities('claude-opus-4-5', 'custom')).toMatchObject({ vision: true, contextWindow: 200_000 })
    expect(curatedCapabilities('gpt-5.6-sol', 'custom')).toMatchObject({ vision: true, reasoning: true, contextWindow: 1_050_000 })
    expect(curatedCapabilities('gpt-5.1', 'custom')).toMatchObject({ vision: true, contextWindow: 400_000 })
    expect(curatedCapabilities('gemini-3-pro', 'custom')).toMatchObject({ vision: true, contextWindow: 1_000_000 })
    expect(curatedCapabilities('gemini-3.5-pro', 'custom')).toMatchObject({ vision: true, contextWindow: 2_000_000 })
    expect(curatedCapabilities('grok-4-fast', 'custom')).toMatchObject({ vision: true, contextWindow: 2_000_000 })
    expect(curatedCapabilities('grok-4', 'custom')).toMatchObject({ vision: true, contextWindow: 256_000 })
  })

  it('does NOT enrich NVIDIA open families on a custom provider (those stay provider-fetched)', () => {
    // llama lives in the NVIDIA-scoped CURATED table, never applied for custom.
    expect(curatedCapabilities('meta/llama-3.1-8b', 'custom').contextWindow).toBeUndefined()
    expect(curatedCapabilities('meta/llama-3.1-8b', 'custom').vision).toBeUndefined()
  })

  it('does NOT falsely flag legacy text-only models', () => {
    expect(curatedCapabilities('claude-2.1', 'custom').vision).toBeUndefined()
    expect(curatedCapabilities('gpt-3.5-turbo', 'custom').vision).toBeUndefined()
    expect(curatedCapabilities('gpt-3.5-turbo', 'custom').contextWindow).toBeUndefined()
  })
})

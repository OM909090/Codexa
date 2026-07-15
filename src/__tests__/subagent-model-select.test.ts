/**
 * Domain D · §2.20 / Property 17 — Subagent model auto-select heuristic.
 *
 * Targets the PURE selection function `selectSubAgentModel` against a FAKE
 * registry (a `ModelInfo[]`), so the whole heuristic is verifiable headlessly
 * with zero network / provider state.
 *
 * ┌─ Bug condition (C(X)) ──────────────────────────────────────────────────┐
 * │ A subagent is spawned with an EMPTY `provider.subAgentModel`. Today the   │
 * │ `createBackend` wiring omits `model` in that case, so the subagent blindly │
 * │ inherits the MAIN model — no task-type / capability / context-size match.  │
 * └────────────────────────────────────────────────────────────────────────┘
 *
 * Property 17 (fix-checking) — for any spawned subagent:
 *   (1) an explicit override is used VERBATIM (registry ignored);
 *   (2) an empty override DERIVES a model from the registry by task type /
 *       required capability / context size (NEVER blindly the main model);
 *   (3) an empty/unavailable registry falls back safely to `undefined`, so the
 *       caller uses the main model — i.e. today's behavior (no regression).
 *
 * **Validates: Requirements 2.20, 2.26**
 *
 * EXPECTED on unfixed code: FAILS to even import (`selectSubAgentModel` does not
 * exist) — confirming there is no derivation today (empty override ⇒ main model).
 * After the fix these all PASS.
 */
import { describe, it, expect } from 'vitest'
import { selectSubAgentModel, inferRequiresVision } from '../main/agent/subAgentModelSelect'
import type { ModelInfo } from '@shared/ipc'

/**
 * A fake provider registry spanning the three dimensions the heuristic keys on:
 * a small-context cheap model, a mid model, a large-context strong model, and a
 * vision-capable model. `id`s are distinctive so assertions read clearly.
 */
function registry(): ModelInfo[] {
  return [
    { id: 'vendor/small-cheap', name: 'Small', contextLength: 16_000, vision: false },
    { id: 'vendor/mid', name: 'Mid', contextLength: 128_000, vision: false },
    { id: 'vendor/large-strong', name: 'Large', contextLength: 1_000_000, vision: false },
    { id: 'vendor/vision', name: 'Vision', contextLength: 200_000, vision: true }
  ]
}

// ── Property 17 (1) — an explicit override always wins, verbatim ─────────────
describe('selectSubAgentModel — override honored (Property 17.1)', () => {
  it('returns the override VERBATIM regardless of role/task/registry', () => {
    expect(
      selectSubAgentModel({ override: 'explicit/model', role: 'Analyzer', task: 'read a file', models: registry() })
    ).toBe('explicit/model')
  })

  it('returns the override even when the registry is empty (registry ignored)', () => {
    expect(selectSubAgentModel({ override: 'explicit/model', models: [] })).toBe('explicit/model')
  })

  it('returns the override even when a stronger/weaker model exists in the registry', () => {
    // The override is NOT second-guessed against the registry — it wins as-is.
    expect(
      selectSubAgentModel({ override: 'vendor/small-cheap', role: 'Fixer', task: 'implement a big feature', models: registry() })
    ).toBe('vendor/small-cheap')
  })

  it('treats a whitespace-only override as empty and derives instead', () => {
    const picked = selectSubAgentModel({ override: '   ', role: 'Analyzer', task: 'map the module', models: registry() })
    expect(picked).not.toBe('   ')
    expect(registry().map((m) => m.id)).toContain(picked)
  })
})

// ── Property 17 (2) — empty override derives from the registry ───────────────
describe('selectSubAgentModel — registry-derived selection (Property 17.2)', () => {
  it('read/summarize roles (analyzer/mapper/reviewer) prefer a cheaper/smaller-context model', () => {
    expect(selectSubAgentModel({ override: '', role: 'Analyzer', task: 'analyze deps', models: registry() })).toBe('vendor/small-cheap')
    expect(selectSubAgentModel({ override: '', role: 'Mapper', task: 'map the tree', models: registry() })).toBe('vendor/small-cheap')
    expect(selectSubAgentModel({ override: '', role: 'Reviewer', task: 'review a diff', models: registry() })).toBe('vendor/small-cheap')
  })

  it('edit/build roles (fixer/engineer/builder/implementer) prefer a stronger/larger-context model', () => {
    expect(selectSubAgentModel({ override: '', role: 'Fixer', task: 'fix the bug', models: registry() })).toBe('vendor/large-strong')
    expect(selectSubAgentModel({ override: '', role: 'Backend Engineer', task: 'add an endpoint', models: registry() })).toBe('vendor/large-strong')
    expect(selectSubAgentModel({ override: '', role: 'Implementer', task: 'implement the plan', models: registry() })).toBe('vendor/large-strong')
  })

  it('a required vision capability restricts to a vision-capable model', () => {
    // Even a read-role subtask must land on the vision model when vision is required.
    expect(
      selectSubAgentModel({ override: '', role: 'Reviewer', task: 'review this screenshot', requiresVision: true, models: registry() })
    ).toBe('vendor/vision')
  })

  it('a large task/context biases toward a higher-context model even for a read role', () => {
    const bigContext = 'x'.repeat(4_000)
    expect(
      selectSubAgentModel({ override: '', role: 'Summarizer', task: 'summarize', context: bigContext, models: registry() })
    ).toBe('vendor/large-strong')
  })

  it('never returns a value outside the registry (never "blindly the main model")', () => {
    const ids = registry().map((m) => m.id)
    for (const role of ['Analyzer', 'Fixer', 'Researcher', 'Engineer', 'Assistant']) {
      const picked = selectSubAgentModel({ override: '', role, task: 'do the thing', models: registry() })
      expect(ids).toContain(picked)
    }
  })
})

// ── Property 17 (3) — empty/unavailable registry falls back safely ───────────
describe('selectSubAgentModel — safe fallback (Property 17.3)', () => {
  it('returns undefined when the registry is empty (caller uses the main model)', () => {
    expect(selectSubAgentModel({ override: '', role: 'Analyzer', task: 'read', models: [] })).toBeUndefined()
    expect(selectSubAgentModel({ models: [] })).toBeUndefined()
  })

  it('returns undefined when vision is required but no vision model is available', () => {
    const noVision: ModelInfo[] = [
      { id: 'a', name: 'A', contextLength: 32_000, vision: false },
      { id: 'b', name: 'B', contextLength: 64_000, vision: false }
    ]
    expect(selectSubAgentModel({ override: '', requiresVision: true, role: 'Analyzer', task: 't', models: noVision })).toBeUndefined()
  })

  it('is defensive against a missing/malformed models array', () => {
    // The caller may hand an undefined snapshot on a cold start (cache empty).
    expect(selectSubAgentModel({ override: '', models: undefined as unknown as ModelInfo[] })).toBeUndefined()
  })
})

// ── inferRequiresVision — the vision-capability signal the wiring derives ─────
describe('inferRequiresVision', () => {
  it('detects visual subtasks', () => {
    expect(inferRequiresVision('take a screenshot and describe it')).toBe(true)
    expect(inferRequiresVision('inspect the visual layout of the page')).toBe(true)
    expect(inferRequiresVision('read the diagram')).toBe(true)
  })

  it('does not flag ordinary code/text subtasks', () => {
    expect(inferRequiresVision('refactor the auth module')).toBe(false)
    expect(inferRequiresVision('summarize the API contract')).toBe(false)
    expect(inferRequiresVision('')).toBe(false)
  })
})

// ── Property-based coverage (deterministic mulberry32; fast-check not installed)
// Blankets the input domain for the three Property-17 guarantees. Same seed →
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

/** A random, well-formed registry of 1–6 models with varied context/vision. */
function randomRegistry(rng: () => number): ModelInfo[] {
  const n = 1 + Math.floor(rng() * 6)
  const models: ModelInfo[] = []
  for (let i = 0; i < n; i++) {
    const hasCtx = rng() > 0.2
    models.push({
      id: `m${i}/${Math.floor(rng() * 1e6).toString(36)}`,
      name: `M${i}`,
      ...(hasCtx ? { contextLength: 4_000 + Math.floor(rng() * 1_000_000) } : {}),
      vision: rng() > 0.7
    })
  }
  return models
}

const ROLES = ['Analyzer', 'Mapper', 'Reviewer', 'Researcher', 'Summarizer', 'Fixer', 'Engineer', 'Builder', 'Implementer', 'Assistant', '']
function randomRole(rng: () => number): string {
  return ROLES[Math.floor(rng() * ROLES.length)]!
}

describe('selectSubAgentModel — property-based (Property 17)', () => {
  it('P17.1 — a non-empty override is ALWAYS returned verbatim, for any registry/context', () => {
    const rng = makeRng(0x5aba9e)
    for (let i = 0; i < 200; i++) {
      const override = `ov/${Math.floor(rng() * 1e9).toString(36)}`
      const picked = selectSubAgentModel({
        override,
        role: randomRole(rng),
        task: 'task '.repeat(1 + Math.floor(rng() * 20)),
        requiresVision: rng() > 0.5,
        models: randomRegistry(rng)
      })
      expect(picked).toBe(override)
    }
  })

  it('P17.2 — an empty override with a non-empty registry always derives an in-registry model (never undefined, never off-registry) when no unmet capability', () => {
    const rng = makeRng(0xbee5)
    for (let i = 0; i < 200; i++) {
      const models = randomRegistry(rng)
      const ids = new Set(models.map((m) => m.id))
      // Only assert the "always resolves" guarantee when NOT gating on a
      // capability the registry may lack — otherwise undefined is the correct
      // (safe-fallback) answer, covered by P17.3.
      const picked = selectSubAgentModel({
        override: '',
        role: randomRole(rng),
        task: 'do work',
        requiresVision: false,
        models
      })
      expect(picked).toBeDefined()
      expect(ids.has(picked as string)).toBe(true)
    }
  })

  it('P17.3 — an empty registry ALWAYS yields undefined, for any context', () => {
    const rng = makeRng(0xf00d)
    for (let i = 0; i < 120; i++) {
      const picked = selectSubAgentModel({
        override: '',
        role: randomRole(rng),
        task: 'x'.repeat(Math.floor(rng() * 5_000)),
        requiresVision: rng() > 0.5,
        models: []
      })
      expect(picked).toBeUndefined()
    }
  })

  it('is deterministic — the same input yields the same output', () => {
    const rng = makeRng(0xd37)
    for (let i = 0; i < 120; i++) {
      const models = randomRegistry(rng)
      const input = { override: '', role: randomRole(rng), task: 'analyze and fix', requiresVision: rng() > 0.5, models }
      expect(selectSubAgentModel({ ...input })).toBe(selectSubAgentModel({ ...input }))
    }
  })
})

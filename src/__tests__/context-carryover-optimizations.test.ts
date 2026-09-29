import { describe, expect, it } from 'vitest'
import {
  digestBudgetFor,
  volatileBudgetFor,
  DIGEST_BUDGET_BASELINE,
  DIGEST_BUDGET_CEILING,
  VOLATILE_UNBUDGETED_HEADROOM
} from '../main/agent/context/volatileBudget'
import { MemoryService } from '../main/memory/MemoryService'
import { ProviderService } from '../main/provider/ProviderService'
import { defaultSettings } from '../shared/settings'
import type { ProviderSettings } from '@shared/settings'
import type { ChatMessage } from '@shared/types'
import type { IConfigService } from '../main/contracts'

/**
 * CARRYOVER OPTIMIZATIONS — the post-compaction continuity budget and the
 * prompt-cache lifetime.
 *
 * Context: compaction keeps a ~10% CARRYOVER (recent turns verbatim + the rolling
 * digest). Two things previously undercut that:
 *   1. the digest render was hard-capped at the 1.2k baseline no matter how large
 *      the model window was — and `memoryDigestTokenBudget` never reached
 *      MemoryService at all, so raising it did nothing; and
 *   2. cache entries lived 5 minutes, so any longer pause re-wrote the whole warm
 *      prefix as fresh input.
 *
 * These tests lock in the window-scaled digest (and that its size stays inside the
 * shared volatile budget, so it is never rendered-then-dropped) plus the TTL wire
 * contract.
 */

describe('digestBudgetFor — window-scaled continuity budget', () => {
  it('keeps the baseline on small windows and scales on large ones', () => {
    expect(digestBudgetFor(32_000)).toBe(DIGEST_BUDGET_BASELINE) // 480 → floor
    expect(digestBudgetFor(128_000)).toBe(DIGEST_BUDGET_BASELINE) // 1_920 → floor (2k baseline)
    expect(digestBudgetFor(200_000)).toBe(3_000) // 1.5% of window
    expect(digestBudgetFor(1_000_000)).toBe(15_000)
    expect(digestBudgetFor(4_000_000)).toBe(DIGEST_BUDGET_CEILING) // clamped
  })

  it('honors an explicit configured budget over the auto scale', () => {
    expect(digestBudgetFor(1_000_000, 3_000)).toBe(3_000)
    expect(digestBudgetFor(32_000, 20_000)).toBe(20_000)
  })

  it('falls back to the default window on a bad value', () => {
    expect(digestBudgetFor(0)).toBe(3_000) // 200k default window → 1.5%
    expect(digestBudgetFor(Number.NaN)).toBe(3_000)
  })

  it('the scaled digest always FITS the shared volatile budget (never rendered then dropped)', () => {
    // The volatile ceiling is derived from the same resolved digest budget, so a
    // window-scaled digest must never exceed the budget it has to be admitted
    // into — otherwise continuity silently vanishes from the prompt.
    for (const win of [32_000, 128_000, 200_000, 1_000_000, 2_000_000]) {
      const digest = digestBudgetFor(win)
      const minCeiling = digest + 800 + 500 + VOLATILE_UNBUDGETED_HEADROOM
      expect(volatileBudgetFor(win, minCeiling)).toBeGreaterThanOrEqual(digest)
    }
  })
})

describe('MemoryService — digest budget is wired and actually used', () => {
  /** Seed a session with a clear intent plus many distinct files/tools. */
  function seed(mem: MemoryService, key: string, turns = 120): void {
    mem.remember(key, { role: 'user', content: 'Ship the billing refactor end to end' })
    for (let i = 0; i < turns; i++) {
      mem.remember(key, {
        role: 'assistant',
        content: `Step ${i}: decided to use approach ${i} because it is simpler. Next, I'll verify it.`,
        toolUses: [{ id: `t${i}`, name: `tool_${i}`, input: { path: `src/billing/file_${i}.ts` } }]
      })
      mem.remember(key, { role: 'user', content: '', toolResults: [{ toolUseId: `t${i}`, content: 'ok' }] })
    }
  }

  it('produces a MUCH richer digest on a large window than at the baseline', () => {
    const small = new MemoryService(null, null, () => 10, () => DIGEST_BUDGET_BASELINE)
    const large = new MemoryService(null, null, () => 10, () => digestBudgetFor(1_000_000))
    // Seed beyond what the baseline caps can hold (120 files / 60 activity
    // lines): with the lossless-enough caps a 120-turn seed now fits the small
    // digest whole, so prove scaling with a longer session instead.
    seed(small, 'code', 400)
    seed(large, 'code', 400)

    const smallDigest = small.digest('code')
    const largeDigest = large.digest('code')

    expect(smallDigest.length).toBeGreaterThan(0)
    // The richer budget must retain materially more of the session's trail.
    expect(largeDigest.length).toBeGreaterThan(smallDigest.length * 2)
    // Both keep the irreplaceable anchor: the session intent.
    expect(smallDigest).toContain('Ship the billing refactor')
    expect(largeDigest).toContain('Ship the billing refactor')
    // The large digest retains far more of the artifact trail (files touched).
    const filesIn = (d: string): number => (d.match(/src\/billing\/file_\d+\.ts/g) ?? []).length
    expect(filesIn(largeDigest)).toBeGreaterThan(filesIn(smallDigest))
  })

  it('still respects the budget as the real bound (a bigger budget is not unbounded)', () => {
    const budget = digestBudgetFor(1_000_000)
    const mem = new MemoryService(null, null, () => 10, () => budget)
    seed(mem, 'code', 600) // far more history than any budget could hold
    // ~4 chars/token — the render is bounded well within the char backstop.
    expect(mem.digest('code').length).toBeLessThan(budget * 10)
  })

  it('defaults to the baseline when no resolver is injected (back-compat)', () => {
    const mem = new MemoryService(null, null, () => 10)
    seed(mem, 'code')
    const withResolver = new MemoryService(null, null, () => 10, () => DIGEST_BUDGET_BASELINE)
    seed(withResolver, 'code')
    expect(mem.digest('code')).toBe(withResolver.digest('code'))
  })
})

describe('prompt cache TTL — wire contract', () => {
  function stubConfig(): IConfigService {
    const settings = {
      provider: { baseURL: 'https://example.test/api/v1', apiKey: 'k', model: 'm' },
      limits: { providerMaxConcurrent: 0 }
    }
    return {
      get: () => settings,
      redacted: () => settings,
      save: () => settings,
      lastChange: () => null
    } as unknown as IConfigService
  }
  function settingsWith(ttl: '5m' | '1h', promptCache = true): ProviderSettings {
    return {
      ...defaultSettings().provider,
      baseURL: 'https://example.test/api/v1',
      model: 'm',
      reasoningEffort: 'off',
      promptCache,
      promptCacheTtl: ttl
    }
  }
  type BuildBody = (m: ChatMessage[], t: unknown[], p: ProviderSettings, s: boolean) => Record<string, unknown>
  function build(p: ProviderSettings): Record<string, unknown> {
    const svc = new ProviderService(stubConfig())
    const bb = (svc as unknown as { buildBody: BuildBody }).buildBody.bind(svc) as BuildBody
    return bb(
      [
        { role: 'system', content: 'STABLE' },
        { role: 'user', content: 'hello' }
      ],
      [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } }],
      p,
      false
    )
  }
  type Block = { cache_control?: { type: string; ttl?: string } }

  it("stamps ttl '1h' on every breakpoint (system, last tool, last message)", () => {
    const body = build(settingsWith('1h'))
    const system = body.system as Block[]
    const tools = body.tools as Block[]
    const msgs = body.messages as { content: Block[] }[]
    expect(system[0]!.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
    expect(tools[tools.length - 1]!.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
    const lastBlocks = msgs[msgs.length - 1]!.content
    expect(lastBlocks[lastBlocks.length - 1]!.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
  })

  it("'5m' omits ttl entirely — byte-identical to never specifying a lifetime", () => {
    const body = build(settingsWith('5m'))
    const system = body.system as Block[]
    const tools = body.tools as Block[]
    expect(system[0]!.cache_control).toEqual({ type: 'ephemeral' })
    expect(system[0]!.cache_control).not.toHaveProperty('ttl')
    expect(tools[tools.length - 1]!.cache_control).toEqual({ type: 'ephemeral' })
  })

  it('adds no cache_control at all when prompt caching is off', () => {
    const body = build(settingsWith('1h', false))
    const tools = body.tools as Block[]
    expect(tools.every((t) => t.cache_control === undefined)).toBe(true)
    const msgs = body.messages as { content: string | Block[] }[]
    const cached = msgs.some((m) => Array.isArray(m.content) && m.content.some((b) => b.cache_control))
    expect(cached).toBe(false)
  })
})

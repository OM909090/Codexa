/**
 * Volatile-memory budget: the combined identity/knowledge/digest/experience/
 * skill/retrieval blocks must be capped so a large context window doesn't let
 * them pack tens of thousands of tokens into every turn. The budget is the 25%
 * ratio clamped to [FLOOR, CEILING]; admission is whole-block, by priority.
 */
import { describe, it, expect } from 'vitest'
import {
  volatileBudgetFor,
  budgetVolatileBlocks,
  VOLATILE_CONTEXT_BUDGET_CEILING,
  VOLATILE_UNBUDGETED_HEADROOM,
  type VolatileBlock
} from '../main/agent/context/volatileBudget'
import type { ITokenService } from '../main/provider/TokenService'

/** 1 token per character — trivial, deterministic accounting for the test. */
const fakeTokens = { countText: (s: string) => s.length } as unknown as ITokenService

describe('volatileBudgetFor', () => {
  it('caps a large window at the absolute ceiling (not 25% of 200k)', () => {
    expect(volatileBudgetFor(200_000)).toBe(VOLATILE_CONTEXT_BUDGET_CEILING) // was 50_000 before the cap
    expect(volatileBudgetFor(1_000_000)).toBe(VOLATILE_CONTEXT_BUDGET_CEILING)
  })

  it('uses the 25% ratio for mid windows below the ceiling', () => {
    expect(volatileBudgetFor(16_000)).toBe(4_000) // 16k * 0.25
  })

  it('never drops below the floor, and defaults a bad window', () => {
    expect(volatileBudgetFor(4_000)).toBe(2_000) // 1_000 < floor → floor
    expect(volatileBudgetFor(0)).toBe(VOLATILE_CONTEXT_BUDGET_CEILING) // invalid → 200k default → ceiling
    expect(volatileBudgetFor(Number.NaN)).toBe(VOLATILE_CONTEXT_BUDGET_CEILING)
  })
})

describe('volatileBudgetFor with a configured minCeiling (throughput safety)', () => {
  it('raises the ceiling so it never clips a larger configured per-block budget', () => {
    // Owner cranked memory budgets: the shared cap must scale UP to fit them,
    // not silently clip the recall they asked for.
    expect(volatileBudgetFor(200_000, 12_000)).toBe(12_000)
  })

  it('keeps the baseline ceiling when the configured minCeiling is below it', () => {
    // Default per-block budgets (~2.5k) + headroom stay under 8k → baseline wins.
    expect(volatileBudgetFor(200_000, 4_000)).toBe(VOLATILE_CONTEXT_BUDGET_CEILING)
    expect(volatileBudgetFor(200_000, 0)).toBe(VOLATILE_CONTEXT_BUDGET_CEILING)
  })

  it('still lets the 25% ratio bind on a small window (history is protected)', () => {
    // Even with a big configured budget, a tiny model window caps memory at 25%
    // so a large recall block can't starve the live conversation.
    expect(volatileBudgetFor(16_000, 12_000)).toBe(4_000) // 16k * 0.25
  })

  it('matches the caller contract: blockSum + headroom raises the cap on a big window', () => {
    // Mirrors ContextAssembler: minCeiling = sum(configured block budgets) + headroom.
    const raisedKnowledge = 1_200 + 8_000 + 500 // digest + knowledge + experience
    const minCeiling = raisedKnowledge + VOLATILE_UNBUDGETED_HEADROOM // = 13_700
    expect(volatileBudgetFor(200_000, minCeiling)).toBe(13_700)
  })
})

describe('budgetVolatileBlocks', () => {
  it('admits blocks by priority until the budget is spent (drops low-priority whole)', () => {
    const blocks: VolatileBlock[] = [
      { kind: 'skill', text: 's'.repeat(60) }, // lowest priority
      { kind: 'identity', text: 'i'.repeat(40) }, // highest priority
      { kind: 'knowledge', text: 'k'.repeat(40) }
    ]
    // Budget fits identity(40) + knowledge(40) = 80, but not skill(60).
    const admitted = budgetVolatileBlocks(blocks, 90, fakeTokens)
    expect(admitted.has('identity')).toBe(true)
    expect(admitted.has('knowledge')).toBe(true)
    expect(admitted.has('skill')).toBe(false)
  })

  it('ignores empty blocks and admits everything under a generous budget', () => {
    const blocks: VolatileBlock[] = [
      { kind: 'identity', text: 'abc' },
      { kind: 'digest', text: '' }, // empty → ignored, costs nothing
      { kind: 'knowledge', text: 'de' }
    ]
    const admitted = budgetVolatileBlocks(blocks, 10_000, fakeTokens)
    expect(admitted.has('identity')).toBe(true)
    expect(admitted.has('knowledge')).toBe(true)
    expect(admitted.has('digest')).toBe(false)
  })
})


describe('budgetVolatileBlocks — durable memory (identity) is GUARANTEED', () => {
  // The identity block carries the owner profile + the `remember` notes. Dropping
  // it for budget is exactly the "I told it to remember but it never remembers"
  // bug — so it must be admitted even when the budget is tight.
  it('admits identity even when it alone exceeds the budget', () => {
    const blocks: VolatileBlock[] = [{ kind: 'identity', text: 'x'.repeat(5_000) }]
    const admitted = budgetVolatileBlocks(blocks, 1_000, fakeTokens)
    expect(admitted.has('identity')).toBe(true)
  })

  it('keeps identity while dropping lower-priority blocks that no longer fit', () => {
    const blocks: VolatileBlock[] = [
      { kind: 'identity', text: 'i'.repeat(900) },
      { kind: 'digest', text: 'd'.repeat(900) },
      { kind: 'knowledge', text: 'k'.repeat(900) }
    ]
    const admitted = budgetVolatileBlocks(blocks, 1_000, fakeTokens)
    expect(admitted.has('identity')).toBe(true) // guaranteed
    expect(admitted.has('digest')).toBe(false) // 900 + 900 > 1000
    expect(admitted.has('knowledge')).toBe(false)
  })

  it('still does NOT admit an EMPTY identity block (nothing to inject)', () => {
    const admitted = budgetVolatileBlocks([{ kind: 'identity', text: '   ' }], 1_000, fakeTokens)
    expect(admitted.has('identity')).toBe(false)
  })
})

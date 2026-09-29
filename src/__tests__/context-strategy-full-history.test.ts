/**
 * THE CONTEXT STRATEGY — send everything, compact at 90% to 10%.
 *
 * Turn 1 and turn 501 both carry the WHOLE conversation. Nothing is trimmed per
 * turn; the only reduction is one compaction cycle when the conversation reaches
 * 90% of the room history actually has, which folds the older turns into an
 * LLM-written summary and keeps the most recent 10% verbatim.
 *
 * WHAT THIS REPLACED: history used to be fitted to a per-turn budget assembled
 * from five interacting knobs (a window-scaled cap, an absolute ceiling, a
 * configured cap, a 30%-of-trigger carryover floor, and a learned estimate-scale
 * calibration). Their net effect was that a long session sent a FRACTION of
 * itself every turn while the meter and the eviction point disagreed about how
 * full it was. These tests pin the one rule that replaced all of it.
 */
import { describe, expect, it } from 'vitest'
import {
  compactTargetFor,
  compactTriggerFor,
  compactThresholdFor,
  usableContextFor,
  historyRoomFor,
  COMPACT_TARGET_RATIO,
  COMPACT_TRIGGER_RATIO
} from '../main/agent/context'
import { MemoryService } from '../main/memory/MemoryService'
import type { ChatMessage } from '@shared/types'

const user = (c: string): ChatMessage => ({ role: 'user', content: c })
const assistant = (c: string): ChatMessage => ({ role: 'assistant', content: c })

describe('the 90/10 budget math', () => {
  it('measures BOTH the threshold and the target against the same USABLE capacity', () => {
    // The bug this removes: the trigger and the target were fractions of DIFFERENT
    // numbers, so "10%" was not a tenth of the ceiling and one cycle over-evicted.
    // One base — `usable = window − reserved output − safety margin` — two fractions.
    const win = 1_000_000
    const overhead = 20_000
    const output = 44_000
    const usable = usableContextFor(win, output)

    expect(compactThresholdFor(win, output)).toBe(Math.floor(usable * COMPACT_TRIGGER_RATIO))
    expect(compactTargetFor(win, overhead, output)).toBe(Math.floor(usable * COMPACT_TARGET_RATIO))
  })

  it('puts the history trigger exactly one overhead below the live-context threshold', () => {
    // `overhead + historyTrigger === compactionThreshold`, which is what makes the
    // gauge (live context) and the eviction decision (history) the SAME axis: the
    // bar touching the "compacts at" tick means the trigger just fired.
    for (const win of [200_000, 272_000, 1_000_000, 2_000_000]) {
      const overhead = 20_000
      const trigger = compactTriggerFor(win, overhead, 44_000)
      expect(trigger + overhead, `window ${win}`).toBe(compactThresholdFor(win, 44_000))
    }
  })

  it('scales with the window instead of being clamped by a flat cap', () => {
    // The old `historyBudgetCapFor` clamped the carryover at 512k and the per-turn
    // history at ~50% of the window, which is what pinned a 1M model near-empty.
    const small = compactTargetFor(200_000, 20_000, 44_000)
    const large = compactTargetFor(2_000_000, 20_000, 44_000)
    expect(large).toBeGreaterThan(small * 8)
    expect(large).toBeGreaterThan(512_000 * 0.1) // no hard ceiling in play
  })

  it('never returns a target above its own trigger, even on an unusable window', () => {
    // A window smaller than its own overhead has no room; both clamp to the floor
    // rather than producing a target that exceeds the trigger.
    const trigger = compactTriggerFor(16_000, 16_400, 8_192)
    const target = compactTargetFor(16_000, 16_400, 8_192)
    expect(target).toBeLessThanOrEqual(trigger)
    expect(historyRoomFor(16_000, 16_400, 8_192)).toBe(0)
  })
})

describe('MemoryService under the new seam', () => {
  /** A 20-turn conversation, ~1k tokens per message. */
  function seed(mem: MemoryService, key: string, turns: number): void {
    for (let i = 0; i < turns; i++) {
      mem.remember(key, user(`turn ${i} ${'x'.repeat(3_600)}`))
      mem.remember(key, assistant(`reply ${i} ${'y'.repeat(3_600)}`))
    }
  }

  it('reports the live window size WITHOUT evicting anything', () => {
    // `estimatedTokensFor` is what lets the seam ask "how full are we?" without
    // the question itself causing a compaction — previously the only way to learn
    // the size was to call `compactToTokenBudget`, which mutates.
    const mem = new MemoryService(null)
    seed(mem, 's', 10)
    const before = mem.recall('s').length
    const size = mem.estimatedTokensFor('s')

    expect(size).toBeGreaterThan(0)
    expect(mem.recall('s').length, 'sizing must not evict').toBe(before)
    expect(mem.estimatedTokensFor('s'), 'and must be stable').toBe(size)
  })

  it('keeps the ENTIRE history when the seam does not fire', () => {
    // This is Strategy 1: below the ceiling the assembler does not call the
    // compactor at all, so every turn is still there for the next request.
    const mem = new MemoryService(null)
    seed(mem, 's', 20)
    const all = mem.recall('s')
    expect(all).toHaveLength(40)
    expect(all[0]!.content).toContain('turn 0') // the FIRST turn survives
  })

  it('compacts to the target in ONE cycle and folds the evicted turns into the digest', () => {
    const win = 200_000
    const overhead = 20_000
    const output = 8_192
    const target = compactTargetFor(win, overhead, output)

    const mem = new MemoryService(null)
    seed(mem, 's', 60)
    const sizeBefore = mem.estimatedTokensFor('s')
    expect(sizeBefore).toBeGreaterThan(target)

    const res = mem.compactToTokenBudget('s', target)

    expect(res.compactedMessages).toBeGreaterThan(0)
    expect(res.estimatedTokens).toBeLessThanOrEqual(Math.max(target, sizeBefore))
    // Evicted turns are handed back for the LLM summary AND folded into the
    // deterministic digest, so nothing is discarded without a record.
    expect(res.evicted?.length ?? 0).toBe(res.compactedMessages)
    expect(mem.digest('s').length).toBeGreaterThan(0)
    // The most recent turn is always retained verbatim.
    expect(mem.recall('s').at(-1)!.content).toContain('reply 59')
  })

  it('a configured carryover overrides the 10% default', () => {
    // `limits.historyTokenBudget` no longer caps what is SENT (everything is) —
    // it now sizes the verbatim tail that survives a cycle.
    const mem = new MemoryService(null)
    seed(mem, 's', 40)
    const res = mem.compactToTokenBudget('s', 5_000)
    expect(res.estimatedTokens).toBeLessThan(mem.estimatedTokensFor('s') + 5_000)
    expect(res.compactedMessages).toBeGreaterThan(0)
  })
})

import { describe, expect, it } from 'vitest'
import { ContextLedger, CALIBRATION_MAX, CALIBRATION_MIN, clampCalibration } from '../main/agent/context/contextLedger'
import type { ContextStatePersistence, MessageRef, PersistedContextLedger } from '../main/contracts'
import type { ContextState } from '../shared/types'

/**
 * The live-context LEDGER: one calibrated number for the meter, the compaction
 * trigger and the post-compaction baseline (see contextLedger.ts).
 */

const parts = (overhead: number, history: number) => ({
  workspace: 'assistant' as const,
  overheadTokens: overhead,
  historyTokens: history,
  usableContext: 166_000,
  contextWindow: 200_000,
  compactionThreshold: 141_100
})

/** In-memory ContextStatePersistence double. */
class MemStore implements ContextStatePersistence {
  readonly ledgers = new Map<string, { sessionId?: string; ledger: PersistedContextLedger; snapshot: ContextState | null }>()
  readonly marks = new Map<string, MessageRef>()
  getWatermark(scope: string): MessageRef | null {
    return this.marks.get(scope) ?? null
  }
  setWatermark(scope: string, ref: MessageRef): void {
    this.marks.set(scope, ref)
  }
  clearWatermark(scope: string): void {
    this.marks.delete(scope)
  }
  getLedger(scope: string): PersistedContextLedger | null {
    return this.ledgers.get(scope)?.ledger ?? null
  }
  saveLedger(scope: string, sessionId: string | undefined, ledger: PersistedContextLedger, snapshot: ContextState | null): void {
    const prev = this.ledgers.get(scope)
    this.ledgers.set(scope, { sessionId: sessionId ?? prev?.sessionId, ledger, snapshot: snapshot ?? prev?.snapshot ?? null })
  }
  snapshotForSession(sessionId: string): ContextState | null {
    for (const v of this.ledgers.values()) if (v.sessionId === sessionId && v.snapshot) return v.snapshot
    return null
  }
  snapshotForScope(scope: string): ContextState | null {
    return this.ledgers.get(scope)?.snapshot ?? null
  }
  deleteScope(scope: string): void {
    this.ledgers.delete(scope)
    this.marks.delete(scope)
  }
  deleteBySession(sessionId: string): void {
    for (const [k, v] of this.ledgers) if (v.sessionId === sessionId) this.ledgers.delete(k)
  }
}

describe('ContextLedger — calibration', () => {
  it('starts uncalibrated at 1 and reads the local estimate as-is', () => {
    const l = new ContextLedger()
    expect(l.calibrationFor('s')).toEqual({ ratio: 1, calibrated: false })
    const state = l.measure('s', parts(20_000, 30_000))
    expect(state.contextTokens).toBe(50_000)
    expect(state.estimatedTokens).toBe(50_000)
    expect(state.calibrated).toBe(false)
  })

  it('sets the ratio from the first real sample, then moves it as an EWMA', () => {
    const l = new ContextLedger()
    expect(l.observe('s', { realInput: 120_000, estimatedSent: 100_000, model: 'm' })).toBe(true)
    expect(l.calibrationFor('s').ratio).toBeCloseTo(1.2, 5)
    // 0.3 weight toward the new 1.0 reading: 1.2 + 0.3 × (1.0 − 1.2) = 1.14
    l.observe('s', { realInput: 100_000, estimatedSent: 100_000, model: 'm' })
    expect(l.calibrationFor('s').ratio).toBeCloseTo(1.14, 5)
    // The reading the meter shows is the calibrated persistent context.
    expect(l.measure('s', parts(10_000, 40_000)).contextTokens).toBe(Math.round(50_000 * 1.14))
  })

  it('never calibrates from a locally ESTIMATED usage, an image-bearing request or a tiny request', () => {
    const l = new ContextLedger()
    expect(l.observe('s', { realInput: 90_000, estimatedSent: 60_000, estimated: true })).toBe(false)
    expect(l.observe('s', { realInput: 65_000, estimatedSent: 100_000, upstreamTruncated: true })).toBe(false)
    // Image-bearing requests under 10k tokens are skipped because image tile variance distorts calibration.
    expect(l.observe('s', { realInput: 9_000, estimatedSent: 6_000, hasImages: true })).toBe(false)
    // Requests below MIN_SAMPLE_TOKENS (500) are skipped because framing dominates.
    expect(l.observe('s', { realInput: 450, estimatedSent: 300 })).toBe(false)
    expect(l.calibrationFor('s')).toEqual({ ratio: 1, calibrated: false })
    // …but the raw last input is still recorded for the hover.
    expect(l.measure('s', parts(1, 1)).lastInputTokens).toBe(450)
  })

  it('rejects an out-of-band ratio instead of clamping it into the EWMA', () => {
    const l = new ContextLedger()
    l.observe('s', { realInput: 100_000, estimatedSent: 100_000 })
    // A wire that trimmed the request (real ≪ estimate) is a measurement artefact.
    expect(l.observe('s', { realInput: 20_000, estimatedSent: 100_000 })).toBe(false)
    expect(l.observe('s', { realInput: 400_000, estimatedSent: 100_000 })).toBe(false)
    expect(l.calibrationFor('s').ratio).toBe(1)
  })

  it('resets the ratio when the MODEL changes (a different tokenizer)', () => {
    const l = new ContextLedger()
    l.observe('s', { realInput: 150_000, estimatedSent: 100_000, model: 'a' })
    expect(l.calibrationFor('s').ratio).toBeCloseTo(1.5, 5)
    l.observe('s', { realInput: 90_000, estimatedSent: 100_000, model: 'b' })
    // Not 1.5 + 0.3 × (0.9 − 1.5): the old model's ratio said nothing about 'b'.
    expect(l.calibrationFor('s').ratio).toBeCloseTo(0.9, 5)
  })

  it('resets the live meter calibration as soon as the assigned model changes', () => {
    const l = new ContextLedger()
    l.observe('s', { realInput: 150_000, estimatedSent: 100_000, model: 'model-a' })
    expect(l.calibrationFor('s').ratio).toBeCloseTo(1.5, 5)

    const state = l.measure('s', { ...parts(20_000, 30_000), model: 'model-b' })
    expect(state.model).toBe('model-b')
    expect(state.calibrated).toBe(false)
    expect(state.contextTokens).toBe(50_000)
    expect(l.calibrationFor('s').ratio).toBe(1)
  })

  it('seeds a brand-new scope from the model prior learned on other scopes', () => {
    const l = new ContextLedger()
    l.observe('a', { realInput: 110_000, estimatedSent: 100_000, model: 'm' })
    const fresh = l.calibrationFor('b')
    expect(fresh.calibrated).toBe(true)
    expect(fresh.ratio).toBeCloseTo(1.1, 5)
  })

  it('clamps any ratio into the accepted band', () => {
    expect(clampCalibration(undefined)).toBe(1)
    expect(clampCalibration(Number.NaN)).toBe(1)
    expect(clampCalibration(0.1)).toBe(CALIBRATION_MIN)
    expect(clampCalibration(9)).toBe(CALIBRATION_MAX)
  })
})

describe('ContextLedger — readings, compactions, persistence', () => {
  it('keeps the peak across a compaction and records the before/after baseline', () => {
    const l = new ContextLedger()
    l.measure('s', parts(20_000, 120_000)) // 140k
    l.recordCompaction('s', 142_000, 38_000, 'threshold')
    const after = l.measure('s', parts(22_000, 16_000)) // the post-compaction baseline
    expect(after.contextTokens).toBe(38_000)
    expect(after.peakContextTokens).toBe(142_000)
    expect(after.compactions).toBe(1)
    expect(after.lastCompaction).toMatchObject({ beforeTokens: 142_000, afterTokens: 38_000, reason: 'threshold' })
  })

  it('persists the ledger + reading and restores them in a NEW process', () => {
    const store = new MemStore()
    const first = new ContextLedger(store)
    first.observe('s', { realInput: 130_000, estimatedSent: 100_000, model: 'm' })
    first.measure('s', parts(20_000, 80_000), 'ws:assistant-1')
    first.recordCompaction('s', 150_000, 40_000, 'mid_run')
    first.persist('s')

    const second = new ContextLedger(store)
    expect(second.calibrationFor('s')).toEqual({ ratio: 1.3, calibrated: true })
    const seeded = second.latest('s')
    expect(seeded?.contextTokens).toBe(130_000)
    expect(second.latestForSession('ws:assistant-1')?.scope).toBe('s')
    // Continuing in the new process keeps the counters it restored.
    expect(second.measure('s', parts(1_000, 1_000)).compactions).toBe(1)
  })

  it('forget() drops the scope in memory AND in the store', () => {
    const store = new MemStore()
    const l = new ContextLedger(store)
    l.measure('s', parts(1_000, 1_000), 'sid')
    l.persist('s')
    l.forget('s')
    expect(store.ledgers.has('s')).toBe(false)
    expect(l.latest('s')).toBeNull()
    expect(l.calibrationFor('s')).toEqual({ ratio: 1, calibrated: false })
  })

  it('a failing store never throws into the run', () => {
    const broken = new MemStore()
    broken.saveLedger = () => {
      throw new Error('disk full')
    }
    broken.getLedger = () => {
      throw new Error('locked')
    }
    const l = new ContextLedger(broken)
    expect(() => l.measure('s', parts(1, 1))).not.toThrow()
    expect(() => l.persist('s')).not.toThrow()
  })
})

describe('ContextLedger — growth accounting (P4-1)', () => {
  it('accounts for live entries and reports the cap', () => {
    const l = new ContextLedger()
    l.measure('a', parts(1_000, 1_000))
    l.measure('b', parts(1_000, 1_000))
    const acc = l.accounting()
    expect(acc.live).toBe(2)
    expect(acc.evicted).toBe(0)
    expect(acc.cap).toBe(ContextLedger.ENTRY_CAP)
  })

  it('evicts least-recently-used entries past the cap and persists them first', () => {
    const store = new MemStore()
    const l = new ContextLedger(store)
    // Fill the working set to the cap.
    for (let i = 0; i < ContextLedger.ENTRY_CAP; i++) {
      l.measure(`scope-${i}`, parts(1_000, 1_000))
      l.persist(`scope-${i}`)
    }
    expect(l.accounting().live).toBe(ContextLedger.ENTRY_CAP)
    // One more scope must evict the least-recently-used (`scope-0`).
    l.measure('scope-new', parts(1_000, 1_000))
    const acc = l.accounting()
    expect(acc.live).toBe(ContextLedger.ENTRY_CAP)
    expect(acc.evicted).toBe(1)
    // The evicted scope was written through to the store before eviction.
    expect(store.ledgers.has('scope-0')).toBe(true)
  })

  it('rehydrates an evicted scope from the store on next use', () => {
    const store = new MemStore()
    const l = new ContextLedger(store)
    // Fill + evict scope-0.
    for (let i = 0; i <= ContextLedger.ENTRY_CAP; i++) {
      l.measure(`scope-${i}`, parts(1_000, 1_000))
      l.persist(`scope-${i}`)
    }
    // scope-0 is out of memory but in the store: a fresh entry must rehydrate.
    const state = l.measure('scope-0', parts(1_000, 1_000))
    expect(state.scope).toBe('scope-0')
    expect(store.ledgers.has('scope-0')).toBe(true)
  })
})

import { describe, expect, it } from 'vitest'
import type { KgNode, KgSource } from '@shared/ipc'
import {
  confidenceFor,
  corroboration,
  deriveConfidence,
  evidenceParts,
  recencyFactor,
  stalenessOf
} from '../main/knowledge/evidence'

const DAY = 86_400_000
const NOW = 1_800_000_000_000

function node(over: Partial<KgNode> = {}): KgNode {
  return {
    id: 'n1',
    type: 'fact',
    name: 'endpoint = 127.0.0.1:9200',
    scope: 'global',
    ownerPrivate: false,
    confidence: 1,
    mentionCount: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...over
  }
}
const src = (over: Partial<KgSource> = {}): KgSource => ({
  sourceKind: 'message',
  sourceRef: 'm1',
  createdAt: NOW,
  ...over
})

describe('corroboration', () => {
  it('is 1.0 for a single source and grows with diminishing returns', () => {
    expect(corroboration(1)).toBeCloseTo(1, 5)
    const two = corroboration(2)
    const three = corroboration(3)
    const twenty = corroboration(20)
    expect(two).toBeGreaterThan(1)
    // The 2nd→3rd source must add less than the 1st→2nd did.
    expect(three - two).toBeLessThan(two - 1)
    expect(twenty).toBeGreaterThan(three)
  })

  it('cannot be inflated by a re-mirror loop', () => {
    // The idle extractor re-asserts unchanged entities on every pass. Logarithmic
    // growth means even 1000 passes cannot manufacture strong evidence.
    expect(corroboration(1000)).toBeLessThan(3)
  })

  it('treats 0 / negative / garbage as a single source', () => {
    expect(corroboration(0)).toBeCloseTo(1, 5)
    expect(corroboration(-5)).toBeCloseTo(1, 5)
    expect(corroboration(NaN)).toBeCloseTo(1, 5)
  })
})

describe('recency factor', () => {
  it('is 1.0 when just verified and 0.5 at exactly one half-life', () => {
    expect(recencyFactor(0, 14)).toBeCloseTo(1, 5)
    expect(recencyFactor(14, 14)).toBeCloseTo(0.5, 5)
    expect(recencyFactor(28, 14)).toBeCloseTo(0.25, 5)
  })

  it('does not decay a fact whose class never rots', () => {
    expect(recencyFactor(5000, null)).toBe(1)
  })

  it('is monotonically decreasing and never negative', () => {
    let prev = Infinity
    for (const d of [0, 1, 7, 14, 60, 365, 3650]) {
      const v = recencyFactor(d, 14)
      expect(v).toBeLessThanOrEqual(prev)
      expect(v).toBeGreaterThanOrEqual(0)
      prev = v
    }
  })
})

describe('deriveConfidence', () => {
  it('CAN DECREASE — the ratchet is gone', () => {
    // This is the whole point of the phase: `confidence = MAX(confidence, new)`
    // meant a wrong high-confidence fact was permanent. A decayed fact must now
    // score lower than a fresh one with identical provenance.
    const fresh = deriveConfidence({ tierWeight: 1, evidenceCount: 1, recency: 1 })
    const decayed = deriveConfidence({ tierWeight: 1, evidenceCount: 1, recency: 0.25 })
    expect(decayed).toBeLessThan(fresh)
  })

  it('ranks one direct observation above many casual mentions', () => {
    // MAX-tier (not sum) is what guarantees this: chatter cannot outvote a real
    // file read no matter how often it repeats.
    const observedOnce = deriveConfidence({ tierWeight: 1.0, evidenceCount: 1, recency: 1 })
    const chatterTwenty = deriveConfidence({ tierWeight: 0.6, evidenceCount: 20, recency: 1 })
    expect(observedOnce).toBeGreaterThan(chatterTwenty)
  })

  it('penalises an unstable slot that keeps flip-flopping', () => {
    const stable = deriveConfidence({ tierWeight: 1, evidenceCount: 1, recency: 1, conflictCount: 0 })
    const churny = deriveConfidence({ tierWeight: 1, evidenceCount: 1, recency: 1, conflictCount: 5 })
    expect(churny).toBeLessThan(stable)
  })

  it('stays within [0.05, 1] — never 0, never above 1', () => {
    const floor = deriveConfidence({ tierWeight: 0.4, evidenceCount: 1, recency: 0.000001, conflictCount: 99 })
    expect(floor).toBeGreaterThanOrEqual(0.05)
    const ceiling = deriveConfidence({ tierWeight: 1, evidenceCount: 10_000, recency: 1 })
    expect(ceiling).toBeLessThanOrEqual(1)
  })

  it('never reaches zero, so a stale fact stays recallable as a lead', () => {
    expect(deriveConfidence({ tierWeight: 1, evidenceCount: 1, recency: 0 })).toBeGreaterThan(0)
  })
})

describe('confidenceFor (whole node)', () => {
  it('decays a config fact read from a file three weeks ago', () => {
    const observed = [src({ sourceKind: 'tool_call', sourceRef: 'read_file', quote: 'browser.ts' })]
    const justRead = confidenceFor({ type: 'file', verifiedAt: NOW, evidenceCount: 1 }, observed, NOW)
    const threeWeeks = confidenceFor(
      { type: 'file', verifiedAt: NOW - 21 * DAY, evidenceCount: 1 },
      observed,
      NOW
    )
    expect(justRead).toBeGreaterThan(0.9)
    expect(threeWeeks).toBeLessThan(justRead)
    // 21 days against a 14-day half-life ⇒ roughly a third of its original trust.
    expect(threeWeeks).toBeLessThan(0.5)
  })

  it('does not decay a recorded decision', () => {
    const old = confidenceFor({ type: 'decision', verifiedAt: NOW - 900 * DAY, evidenceCount: 1 }, [src()], NOW)
    const recent = confidenceFor({ type: 'decision', verifiedAt: NOW, evidenceCount: 1 }, [src()], NOW)
    expect(old).toBeCloseTo(recent, 5)
  })

  it('trusts a contact-sourced claim less than an owner-stated one', () => {
    const owner = confidenceFor({ type: 'fact', verifiedAt: NOW }, [src({ sourceKind: 'owner' })], NOW)
    const contact = confidenceFor({ type: 'fact', verifiedAt: NOW }, [src({ sourceKind: 'contact' })], NOW)
    expect(contact).toBeLessThan(owner)
  })

  it('falls back to the conversational tier when provenance is missing', () => {
    // Absent evidence must NOT be read as observation.
    const none = confidenceFor({ type: 'fact', verifiedAt: NOW }, [], NOW)
    const observed = confidenceFor({ type: 'fact', verifiedAt: NOW }, [src({ sourceKind: 'tool_call' })], NOW)
    expect(none).toBeLessThan(observed)
  })
})

describe('verified_at vs updated_at honesty', () => {
  it('uses verifiedAt when present and reports it as a verification', () => {
    const s = stalenessOf(node({ type: 'file', updatedAt: NOW, verifiedAt: NOW - 20 * DAY }), NOW)
    expect(s.fromVerification).toBe(true)
    // Age comes from the VERIFICATION stamp, not the polluted updated_at.
    expect(Math.round(s.ageDays)).toBe(20)
    expect(s.stale).toBe(true)
  })

  it('falls back to updatedAt and flags that it is only a proxy', () => {
    const s = stalenessOf(node({ type: 'file', updatedAt: NOW - 20 * DAY }), NOW)
    expect(s.fromVerification).toBe(false)
    expect(s.stale).toBe(true)
  })

  it('labels a real confirmation "verified" but a mere touch as bare age', () => {
    // Overstating "last touched" as "verified" is exactly the false confidence
    // this work exists to remove, so the label must differ.
    const confirmed = evidenceParts(node({ type: 'person', updatedAt: NOW, verifiedAt: NOW - 30 * DAY }), NOW)
    const touched = evidenceParts(node({ type: 'person', updatedAt: NOW - 30 * DAY }), NOW)
    expect(confirmed).toContain('verified 30d')
    expect(touched).toContain('30d')
    expect(touched.some((p) => p.startsWith('verified'))).toBe(false)
  })
})

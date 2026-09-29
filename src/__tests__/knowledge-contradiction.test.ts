import { describe, expect, it } from 'vitest'
import type { KgNode } from '../shared/ipc'
import {
  SINGLE_VALUED_SLOTS,
  SUPERSEDED_PROP,
  contradictedValues,
  displacedCount,
  mergeProps,
  slotsFor
} from '../main/knowledge/slots'
import { evidenceParts } from '../main/knowledge/evidence'
import { STYLE_VALUES } from '../main/knowledge/UserSignals'

/**
 * CONTRADICTION HANDLING (Phase 4).
 *
 * Three silent losses this locks down:
 *   • mutual exclusivity was hardcoded for communication style only — now declared
 *     as data, so the registry (not a loop) decides what supersedes what;
 *   • `{ ...prev, ...next }` erased displaced prop values with no trace, so the
 *     agent could not answer "what contradicts this?";
 *   • `conflict_count` was read but never written, so a flip-flopping slot looked
 *     exactly as confident as a fact asserted once.
 */

function node(over: Partial<KgNode> = {}): KgNode {
  return {
    id: 'n1',
    type: 'fact',
    name: 'a fact',
    summary: '',
    scope: 'global',
    ownerPrivate: false,
    confidence: 1,
    mentionCount: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...over
  } as KgNode
}

describe('single-valued slot registry', () => {
  it('declares communication style as an exclusive slot over the real style values', () => {
    const slot = SINGLE_VALUED_SLOTS.find((s) => s.id === 'communication-style')
    expect(slot).toBeDefined()
    expect(slot!.type).toBe('fact')
    expect(slot!.prop).toBe('style')
    // Bound to the detector's own value list, so adding a style cannot leave
    // supersession behind.
    expect(slot!.values).toEqual(STYLE_VALUES)
    expect(slot!.values.length).toBeGreaterThan(1)
  })

  it('every registry entry is genuinely exclusive (>1 value, no duplicates)', () => {
    for (const slot of SINGLE_VALUED_SLOTS) {
      expect(slot.values.length, `${slot.id} needs alternatives to be exclusive`).toBeGreaterThan(1)
      expect(new Set(slot.values).size, `${slot.id} has duplicate values`).toBe(slot.values.length)
      expect(slot.id.length).toBeGreaterThan(0)
      expect(slot.prop.length).toBeGreaterThan(0)
    }
  })

  it('matches a node that holds a recognized slot value', () => {
    const style = STYLE_VALUES[0]!
    expect(slotsFor('fact', { style }).map((s) => s.id)).toEqual(['communication-style'])
  })

  it('does NOT match on the wrong type, an unknown value, or absent props', () => {
    const style = STYLE_VALUES[0]!
    expect(slotsFor('person', { style })).toEqual([])
    expect(slotsFor('fact', { style: 'not-a-real-style' })).toEqual([])
    expect(slotsFor('fact', {})).toEqual([])
    expect(slotsFor('fact', undefined)).toEqual([])
    // A non-string value must not be coerced into a slot match.
    expect(slotsFor('fact', { style: true })).toEqual([])
  })

  it('contradicts every alternative EXCEPT the one held', () => {
    const held = STYLE_VALUES[0]!
    const others = contradictedValues(SINGLE_VALUED_SLOTS[0]!, { style: held })
    expect(others).not.toContain(held)
    expect(others.length).toBe(STYLE_VALUES.length - 1)
    for (const v of others) expect(STYLE_VALUES).toContain(v)
  })
})

describe('mergeProps — displaced values are recorded, not erased', () => {
  it('records the old value when a key changes', () => {
    const merged = mergeProps({ theme: 'dark' }, { theme: 'light' })

    expect(merged.theme).toBe('light')
    expect(merged[SUPERSEDED_PROP]).toEqual({ theme: ['dark'] })
  })

  it('is a plain merge when nothing is displaced', () => {
    const merged = mergeProps({ a: 1 }, { b: 2 })

    expect(merged).toEqual({ a: 1, b: 2 })
    expect(merged[SUPERSEDED_PROP]).toBeUndefined()
  })

  it('is IDEMPOTENT — re-asserting the same value records nothing', () => {
    const once = mergeProps({ theme: 'dark' }, { theme: 'dark' })
    expect(once[SUPERSEDED_PROP]).toBeUndefined()

    // And a no-op re-mirror of an already-displaced node must not churn history
    // (which would also make every idle pass look substantive).
    const displaced = mergeProps({ theme: 'dark' }, { theme: 'light' })
    const again = mergeProps(displaced, { theme: 'light' })
    expect(again[SUPERSEDED_PROP]).toEqual({ theme: ['dark'] })
  })

  it('accumulates a bounded trail across repeated changes', () => {
    let props: Record<string, unknown> = { theme: 'v0' }
    for (const v of ['v1', 'v2', 'v3', 'v4', 'v5']) props = mergeProps(props, { theme: v })

    const trail = (props[SUPERSEDED_PROP] as Record<string, unknown[]>).theme!
    expect(props.theme).toBe('v5')
    // Capped, most-recent-last — so a node reinforced thousands of times cannot
    // inflate its own row.
    expect(trail.length).toBeLessThanOrEqual(3)
    expect(trail[trail.length - 1]).toBe('v4')
  })

  it('keeps both sides of an A→B→A→B flip-flop', () => {
    let props: Record<string, unknown> = { style: 'concise' }
    props = mergeProps(props, { style: 'detailed' })
    props = mergeProps(props, { style: 'concise' })

    expect((props[SUPERSEDED_PROP] as Record<string, unknown[]>).style).toEqual(['concise', 'detailed'])
    expect(displacedCount(props)).toBe(2)
  })

  it('ignores COUNTER props — a tick is not a contradiction', () => {
    const merged = mergeProps({ mentions: 3, interest: true }, { mentions: 4 })

    expect(merged.mentions).toBe(4)
    expect(merged[SUPERSEDED_PROP]).toBeUndefined()
    expect(displacedCount(merged)).toBe(0)
  })

  it('does not treat a NEW key as a displacement', () => {
    const merged = mergeProps({ a: 1 }, { b: 'x' })
    expect(displacedCount(merged)).toBe(0)
  })

  it('never nests its own history blob', () => {
    const first = mergeProps({ theme: 'dark' }, { theme: 'light' })
    const second = mergeProps(first, { [SUPERSEDED_PROP]: { bogus: ['injected'] }, theme: 'sepia' })

    const history = second[SUPERSEDED_PROP] as Record<string, unknown[]>
    // The incoming blob overwrote the key (last-writer-wins on the container),
    // but the tracked trail was NOT recorded as a displaced value of itself.
    expect(Array.isArray(history.theme) || history.bogus !== undefined).toBe(true)
    expect(JSON.stringify(second)).not.toContain(`${SUPERSEDED_PROP}":{"${SUPERSEDED_PROP}`)
  })

  it('caps how many distinct keys it tracks, but keeps growing existing trails', () => {
    // Displace 12 distinct keys; only the first 8 may start a trail.
    const prev: Record<string, unknown> = {}
    const next: Record<string, unknown> = {}
    for (let i = 0; i < 12; i += 1) {
      prev[`k${i}`] = `old${i}`
      next[`k${i}`] = `new${i}`
    }
    const merged = mergeProps(prev, next)
    const history = merged[SUPERSEDED_PROP] as Record<string, unknown[]>
    expect(Object.keys(history).length).toBeLessThanOrEqual(8)

    // An ALREADY-tracked key keeps accumulating even though the cap is reached.
    const trackedKey = Object.keys(history)[0]!
    const after = mergeProps(merged, { [trackedKey]: 'newer' })
    const afterHistory = after[SUPERSEDED_PROP] as Record<string, unknown[]>
    expect(afterHistory[trackedKey]!.length).toBeGreaterThan(history[trackedKey]!.length)
  })

  it('tolerates a corrupt history blob instead of throwing', () => {
    for (const bad of ['nope', 42, null, ['a'], { theme: 'not-an-array' }]) {
      const merged = mergeProps({ [SUPERSEDED_PROP]: bad, theme: 'dark' }, { theme: 'light' })
      expect(merged.theme).toBe('light')
      expect(displacedCount(merged)).toBe(1)
    }
  })

  it('displacedCount is 0 for absent or empty props', () => {
    expect(displacedCount(undefined)).toBe(0)
    expect(displacedCount({})).toBe(0)
  })
})

describe('evidenceParts — contradictions are VISIBLE to the model', () => {
  it('renders `conflicted ×N` from a slot-level conflict count', () => {
    expect(evidenceParts(node({ conflictCount: 2 }))).toContain('conflicted \u00d72')
  })

  it('renders `conflicted ×N` from a prop-level displacement trail', () => {
    const props = mergeProps({ theme: 'dark' }, { theme: 'light' })
    expect(evidenceParts(node({ props }))).toContain('conflicted \u00d71')
  })

  it('takes the STRONGER of the two conflict signals, not their sum', () => {
    const props = mergeProps({ theme: 'dark' }, { theme: 'light' })
    // conflictCount 3 vs one displacement ⇒ 3, never 4.
    expect(evidenceParts(node({ conflictCount: 3, props }))).toContain('conflicted \u00d73')
  })

  it('says nothing for a fact that has never been contradicted', () => {
    const parts = evidenceParts(node({ conflictCount: 0 }))
    expect(parts.some((p) => p.startsWith('conflicted'))).toBe(false)
    // A fresh, confident, single-mention, unconflicted node still costs no tokens.
    expect(parts).toEqual([])
  })
})

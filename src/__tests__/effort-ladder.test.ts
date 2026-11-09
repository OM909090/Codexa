/**
 * Effort-ladder plumbing: the clamp that keeps stale settings honest, the
 * wire token passthrough, and the strictly-increasing Anthropic thinking
 * budget. Pure unit tests over `reasoning.ts`.
 */
import { describe, it, expect } from 'vitest'
import {
  clampEffort,
  effortWireValue,
  thinkingBudget,
  EFFORT_LADDER
} from '../main/provider/reasoning'

describe('clampEffort', () => {
  it('returns the requested level when the model offers it', () => {
    expect(clampEffort('high', ['off', 'low', 'medium', 'high', 'xhigh', 'max'])).toBe('high')
    expect(clampEffort('max', ['low', 'medium', 'high', 'xhigh', 'max'])).toBe('max')
  })

  it('clamps DOWN to the nearest offered level below the request', () => {
    expect(clampEffort('xhigh', ['off', 'low', 'medium', 'high'])).toBe('high')
    expect(clampEffort('max', ['low', 'medium', 'high', 'xhigh'])).toBe('xhigh')
  })

  it('bumps UP to the lowest offered level when nothing lower exists', () => {
    // Model only does 'high'+; a stored 'low' is better served at its floor.
    expect(clampEffort('low', ['high', 'xhigh', 'max'])).toBe('high')
  })

  it('returns OFF when the model offers no effort selection (send nothing)', () => {
    expect(clampEffort('high', [])).toBe('off')
    expect(clampEffort('max', ['off'])).toBe('off')
  })

  it('always passes OFF through (never sent on the wire anyway)', () => {
    expect(clampEffort('off', ['low', 'medium', 'high'])).toBe('off')
  })
})

describe('effortWireValue', () => {
  it('sends ladder members verbatim (low … max)', () => {
    expect(effortWireValue('low')).toBe('low')
    expect(effortWireValue('medium')).toBe('medium')
    expect(effortWireValue('high')).toBe('high')
    expect(effortWireValue('xhigh')).toBe('xhigh')
    expect(effortWireValue('max')).toBe('max')
  })
})

describe('thinkingBudget', () => {
  it('strictly increases with the ladder so a higher rung genuinely buys more thinking', () => {
    const budgets = (['low', 'medium', 'high', 'xhigh', 'max'] as const).map(thinkingBudget)
    for (let i = 1; i < budgets.length; i++) {
      expect(budgets[i]).toBeGreaterThan(budgets[i - 1]!)
    }
    expect(budgets).toEqual([4096, 8192, 16384, 32768, 65536])
  })

  it('keeps the internal ladder ordered low → high', () => {
    expect(EFFORT_LADDER).toEqual(['off', 'low', 'medium', 'high', 'xhigh', 'max'])
  })
})

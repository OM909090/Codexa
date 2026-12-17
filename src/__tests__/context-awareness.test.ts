import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  CONTEXT_NOTE_RESERVE_TOKENS,
  formatContextTokens,
  renderContextAwareness,
  type ContextAwarenessInput
} from '../main/agent/context/contextAwareness'

/**
 * CONTEXT AWARENESS FOR THE AGENT.
 *
 * The meter is a human instrument; before this, the model had no way to know its
 * own budget — no tool, no injected number, only the binary TRIM_NOTICE after the
 * wire had already dropped turns. These tests pin the two things that make the
 * fix trustworthy:
 *   • the note is rendered in the SAME units/denominator the meter and the
 *     compaction trigger use, so the three can never disagree, and
 *   • the Orchestrator actually puts it on the request, refreshed per measurement.
 */

function input(over: Partial<ContextAwarenessInput> = {}): ContextAwarenessInput {
  return {
    contextTokens: 0,
    usableContext: 0,
    compactionThreshold: 0,
    historyTokens: 0,
    historyTrigger: 0,
    compactions: 0,
    ...over
  }
}

describe('formatContextTokens — a scale an agent can reason with', () => {
  it('renders raw, thousands and millions compactly', () => {
    expect(formatContextTokens(0)).toBe('0')
    expect(formatContextTokens(842)).toBe('842')
    expect(formatContextTokens(342_000)).toBe('342k')
    expect(formatContextTokens(1_240_000)).toBe('1.24M')
    expect(formatContextTokens(1_000_000)).toBe('1M')
  })

  it('never renders a negative or non-finite count', () => {
    expect(formatContextTokens(-5)).toBe('0')
    expect(formatContextTokens(Number.NaN)).toBe('0')
  })
})

describe('renderContextAwareness — the agent is told its budget', () => {
  it('reports the fill against the USABLE capacity, matching the meter', () => {
    const note = renderContextAwareness(
      input({ contextTokens: 350_000, usableContext: 700_000, compactionThreshold: 595_000, historyTokens: 210_000, historyTrigger: 480_000 })
    )
    // 350k / 700k usable = 50% — the same number the meter draws.
    expect(note).toContain('350k of 700k usable tokens (50%)')
    // The trigger is named in tokens AND as the % of usable it sits at.
    expect(note).toContain('595k tokens (85%)')
    // Headroom is the gap to the fold, not to the raw window.
    expect(note).toContain('245k tokens of headroom')
  })

  it('names the retained conversation and the compaction count when there is one', () => {
    const note = renderContextAwareness(
      input({ contextTokens: 300_000, usableContext: 700_000, compactionThreshold: 595_000, historyTokens: 180_000, historyTrigger: 480_000, compactions: 2 })
    )
    expect(note).toContain('180k of its 480k trigger')
    expect(note).toContain('after 2 compactions')
  })

  it('singularises a single compaction', () => {
    const note = renderContextAwareness(
      input({ contextTokens: 300_000, usableContext: 700_000, compactionThreshold: 595_000, historyTokens: 180_000, historyTrigger: 480_000, compactions: 1 })
    )
    expect(note).toContain('after 1 compaction.')
    expect(note).not.toContain('1 compactions')
  })

  it('gives the agent a conversion rate so it can price a read before making it', () => {
    const note = renderContextAwareness(
      input({ contextTokens: 300_000, usableContext: 700_000, compactionThreshold: 595_000, historyTokens: 180_000, historyTrigger: 480_000 })
    )
    // The estimate the whole codebase uses: 3.1 chars/token for code-like text.
    expect(note).toContain('3.1 characters of code')
    expect(note).toMatch(/targeted reads/)
    expect(note).toMatch(/update_notes/)
  })

  it('says the ceiling is hard when no compaction threshold is known', () => {
    const note = renderContextAwareness(input({ contextTokens: 1_000, usableContext: 200_000 }))
    expect(note).toContain('hard ceiling')
  })

  it('stays silent rather than invent a denominator when the window is unknown', () => {
    // A percentage against an invented window is worse than nothing — the same
    // rule the meter follows when it renders "unknown".
    expect(renderContextAwareness(input({ contextTokens: 5_000 }))).toBe('')
    expect(renderContextAwareness(input({ contextTokens: 5_000, usableContext: 0 }))).toBe('')
  })

  it('clamps a context larger than the capacity to 100%', () => {
    const note = renderContextAwareness(input({ contextTokens: 900_000, usableContext: 700_000, compactionThreshold: 595_000 }))
    expect(note).toContain('(100%)')
    expect(note).toContain('0 tokens of headroom')
  })

  it('marks itself as runtime data, not the owner speaking', () => {
    const note = renderContextAwareness(input({ contextTokens: 1_000, usableContext: 200_000 }))
    expect(note).toMatch(/^CONTEXT AWARENESS/)
    expect(note).toContain('not from the owner')
  })
})

describe('the Orchestrator puts the note on every request', () => {
  const orchestrator = readFileSync(resolve(__dirname, '../main/agent/Orchestrator.ts'), 'utf8')

  it('builds the request with the note ahead of the history', () => {
    // Structure: [stable prompt, volatile blocks, context note, history...] — the
    // note must sit BEFORE the history so history stays contiguous for caching.
    expect(orchestrator).toMatch(/\[\.\.\.systemMessages, \.\.\.note, \.\.\.tail, \.\.\.promptTurn\]/)
  })

  it('refreshes the note on every measurement, not once per turn', () => {
    // measureContext() runs at turn start, after every step's provider usage and
    // after a fold — that is what keeps the note current across a long tool run.
    expect(orchestrator).toMatch(/refreshContextNote\(state\)/)
  })

  it('charges the note to the measured overhead so the meter cannot under-report', () => {
    expect(orchestrator).toMatch(/ctx\.systemTokens \+ stepToolTokens \+ \(contextNote\.content/)
    expect(CONTEXT_NOTE_RESERVE_TOKENS).toBeGreaterThan(0)
  })
})

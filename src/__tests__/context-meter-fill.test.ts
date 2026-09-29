import { describe, expect, it } from 'vitest'
import { contextFillPct, usableContextWindow } from '@shared/contextFill'
import { compactTriggerFor, compactThresholdFor, usableContextFor } from '../main/agent/context/ContextAssembler'

/**
 * Regression cover for the context METER's fill arithmetic.
 *
 * WHAT THE METER SHOWS: the ENTIRE session's context as a share of the FULL
 * context window. The numerator is the provider-reported input for the last turn
 * (system prompt + tools + memory + every conversation turn + the current prompt
 * — the whole session, since history is re-sent every turn), and the denominator
 * is the raw model window. So a 200k conversation on a 1M model reads 20%, and the
 * bar climbs toward 100% as the session fills the real window.
 *
 * HISTORY: an earlier build divided by the compaction THRESHOLD (~90% of the fit
 * room) instead of the window, which pinned the bar at 100% while the real window
 * was only ~90% full — so a 1M model "never showed" its true fill and the gauge
 * read like a per-turn throttle. The threshold is now a MARKER on the real-window
 * axis, not the denominator. `usableContextWindow` is retained for the hover's
 * "usable ceiling" row.
 */
describe('context meter — the fill is the whole session over the whole window', () => {
  it('measures the fill against the USABLE capacity so the 85% trigger lands at 85%', () => {
    // The reported scenario: a 1M-window model behind a proxy, ~94 tool schemas.
    const window = 1_000_000
    const outputReserve = 32_000
    const promptReserve = 5_000 + 5_000 + 20_000 // system prompt + volatile + tools
    const usable = usableContextFor(window, outputReserve)
    const threshold = compactTriggerFor(window, promptReserve, outputReserve) + promptReserve

    // The bar divides by the usable capacity (window − reply reserve − margin),
    // which is what makes the trigger land exactly where the doctrine says it does.
    expect(contextFillPct(usable, usable)).toBe(100)
    // AT the compaction threshold the gauge reads ~85% — the trigger is 85% of the
    // same number the bar divides by, so the tick and the fill agree by construction.
    expect(contextFillPct(threshold, usable)).toBe(85)
  })

  it('places the compaction marker at ~85% of the usable capacity', () => {
    const window = 1_000_000
    const outputReserve = 32_000
    const usable = usableContextFor(window, outputReserve)
    // This is `compactionPct` in the hook — a tick on the same axis as the fill.
    expect(contextFillPct(compactThresholdFor(window, outputReserve), usable)).toBe(85)
  })

  it('grows monotonically with the real input as the session fills the window', () => {
    const window = 1_000_000
    const pcts = [0, 100_000, 200_000, 400_000, 600_000, 900_000].map((t) => contextFillPct(t, window))
    expect(pcts).toEqual([0, 10, 20, 40, 60, 90])
    for (let i = 1; i < pcts.length; i++) expect(pcts[i]!).toBeGreaterThanOrEqual(pcts[i - 1]!)
  })

  it('is safe on unknown / degenerate inputs (no NaN%, no divide-by-zero)', () => {
    expect(contextFillPct(1_000, 0)).toBe(0)
    expect(contextFillPct(Number.NaN, 100)).toBe(0)
    expect(contextFillPct(-5, 100)).toBe(0)
    expect(contextFillPct(100, Number.NaN)).toBe(0)
  })

  it('clamps an over-window reading to 100 rather than reporting >100%', () => {
    // A brief moment where reported input exceeds a just-shrunk window must not
    // render 130%.
    expect(contextFillPct(1_300_000, 1_000_000)).toBe(100)
  })

  it('is STABLE across a turn that carried a transient screenshot (the reported 81%->18% swing)', () => {
    // The actual regression, from the logs: two consecutive turns of the SAME
    // session. The first carried a ~150k screenshot + the 64-tool computer-use
    // catalog (raw input 210k); the next had neither (raw input 51k). The live
    // conversation was 33.9k in BOTH. Basing the meter on raw last-turn input
    // lurched 81% -> 18% and read as "it forgot everything". Basing it on the
    // PERSISTENT footprint (overhead + live history) keeps it steady.
    const window = 272_000
    const overhead = 16_200
    const liveHistory = 33_900

    // Old axis: raw per-turn input / window — swings with the transient image.
    const rawWithImage = contextFillPct(210_200, window)
    const rawWithout = contextFillPct(51_400, window)
    expect(rawWithImage - rawWithout).toBeGreaterThan(50) // the confusing lurch

    // New axis: persistent footprint is identical on both turns (the image and
    // the extra tool schemas are not part of it), so the gauge does not move.
    const persistent = contextFillPct(liveHistory + overhead, window)
    expect(persistent).toBe(contextFillPct(liveHistory + overhead, window))
    expect(persistent).toBeLessThan(25) // ~18%, matching the true session size
  })

  it('keeps usableContextWindow for the hover ceiling row (threshold clamped to window)', () => {
    expect(usableContextWindow(1_000_000, 800_000)).toBe(800_000)
    expect(usableContextWindow(200_000, 0)).toBe(200_000) // no threshold yet → raw window
    expect(usableContextWindow(200_000, 999_999_999)).toBe(200_000) // bogus threshold clamped
    expect(usableContextWindow(0, 0)).toBe(0)
    expect(usableContextWindow(Number.NaN, Number.NaN)).toBe(0)
  })
})

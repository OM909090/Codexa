/**
 * Task 8.1 (Domain G, Requirement 2.28) — pure per-view clip detector.
 *
 * These tests pin the ONE measurement that defines horizontal clipping so the
 * enumeration pass is trustworthy before any CSS is changed (Task 8.2):
 *   • clipped iff scrollWidth > clientWidth, with the correct overflow amount;
 *   • NOT clipped when the box is equal-to or wider-than its content;
 *   • overflow is never negative.
 * The detector is pure/DOM-free, so it verifies headlessly in the `node` env.
 */
import { describe, expect, it } from 'vitest'
import { detectClip, formatClipOffender } from '../renderer/main/lib/clipDetect'

describe('detectClip', () => {
  it('flags a clip when content is wider than the box (with correct overflow)', () => {
    expect(detectClip({ scrollWidth: 1200, clientWidth: 1000 })).toEqual({ clipped: true, overflow: 200 })
  })

  it('reports a 1px clip at the exact boundary', () => {
    expect(detectClip({ scrollWidth: 1001, clientWidth: 1000 })).toEqual({ clipped: true, overflow: 1 })
  })

  it('does NOT clip when content exactly fills the box', () => {
    expect(detectClip({ scrollWidth: 1000, clientWidth: 1000 })).toEqual({ clipped: false, overflow: 0 })
  })

  it('does NOT clip (and never reports negative overflow) when the box is wider than content', () => {
    const r = detectClip({ scrollWidth: 800, clientWidth: 1000 })
    expect(r.clipped).toBe(false)
    expect(r.overflow).toBe(0)
    expect(r.overflow).toBeGreaterThanOrEqual(0)
  })

  it('handles a zero-width box without clipping', () => {
    expect(detectClip({ scrollWidth: 0, clientWidth: 0 })).toEqual({ clipped: false, overflow: 0 })
  })

  it('holds the invariants across a wide range of measurements', () => {
    // Lightweight sweep over the input space: for every (scroll, client) pair,
    // `clipped` must equal `scroll > client` and `overflow` must be the
    // non-negative difference. This is the universal property the enumeration
    // pass relies on (overflow never negative; clip iff wider).
    for (let scroll = 0; scroll <= 2000; scroll += 137) {
      for (let client = 0; client <= 2000; client += 149) {
        const { clipped, overflow } = detectClip({ scrollWidth: scroll, clientWidth: client })
        expect(clipped).toBe(scroll > client)
        expect(overflow).toBe(Math.max(0, scroll - client))
        expect(overflow).toBeGreaterThanOrEqual(0)
      }
    }
  })
})

describe('formatClipOffender', () => {
  it('formats a stable, greppable offender line', () => {
    expect(formatClipOffender({ viewId: 'browser', overflow: 200, viewportWidth: 1100 })).toBe(
      '[clip] view=browser overflow=200px viewport=1100px'
    )
  })
})

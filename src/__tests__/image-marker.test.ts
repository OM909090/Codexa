/**
 * Pure helpers for the composer image marker: viewport→canvas coordinate
 * mapping (scales displayed coords to the image's intrinsic pixels, clamped in
 * bounds) and stroke-width clamping.
 */
import { describe, it, expect } from 'vitest'
import { mapToCanvas, clampStroke, MARKER_COLORS, STROKE_MIN, STROKE_MAX } from '../renderer/main/lib/imageMarker'

describe('mapToCanvas', () => {
  const rect = { left: 100, top: 50, width: 400, height: 300 }

  it('scales a displayed point to intrinsic canvas pixels', () => {
    // Image is 800x600 shown in a 400x300 box → 2x scale. Click at box center.
    expect(mapToCanvas(rect, 800, 600, 300, 200)).toEqual({ x: 400, y: 300 })
  })

  it('maps the box origin to (0,0) and clamps out-of-bounds to the edges', () => {
    expect(mapToCanvas(rect, 800, 600, 100, 50)).toEqual({ x: 0, y: 0 })
    // Far outside → clamped to the far edge / origin, never negative or past max.
    expect(mapToCanvas(rect, 800, 600, 9999, 9999)).toEqual({ x: 800, y: 600 })
    expect(mapToCanvas(rect, 800, 600, 0, 0)).toEqual({ x: 0, y: 0 })
  })

  it('degrades safely on a zero-sized box (no divide-by-zero)', () => {
    const r = mapToCanvas({ left: 0, top: 0, width: 0, height: 0 }, 100, 100, 10, 10)
    expect(Number.isFinite(r.x)).toBe(true)
    expect(Number.isFinite(r.y)).toBe(true)
  })
})

describe('clampStroke', () => {
  it('clamps into [STROKE_MIN, STROKE_MAX] and rounds', () => {
    expect(clampStroke(0)).toBe(STROKE_MIN)
    expect(clampStroke(1000)).toBe(STROKE_MAX)
    expect(clampStroke(8.6)).toBe(9)
  })
})

describe('MARKER_COLORS', () => {
  it('offers a non-empty palette of valid hex colors', () => {
    expect(MARKER_COLORS.length).toBeGreaterThan(3)
    for (const c of MARKER_COLORS) expect(c).toMatch(/^#[0-9a-f]{6}$/i)
  })
})

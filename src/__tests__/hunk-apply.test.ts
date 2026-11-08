import { describe, it, expect } from 'vitest'
import { applyHunkDecisions } from '../shared/reviewHunks'

describe('applyHunkDecisions — per-hunk reject keeps only rejected hunks reverted', () => {
  it('accepts all hunks → identical to after', () => {
    const r = applyHunkDecisions('a\nb\nc', 'x\ny\nz', [])
    expect(r).toBe('x\ny\nz')
  })
  it('rejects all hunks → identical to before', () => {
    const r = applyHunkDecisions('a\nb\nc', 'x\ny\nz', [0])
    expect(r).toBe('a\nb\nc')
  })
  it('rejects one of two hunks → only that region reverts', () => {
    const before = ['1','2','3','4','5','6','7','8','9','10'].join('\n')
    const after  = ['ONE','2','3','4','5','6','7','8','9','TEN'].join('\n')
    const r = applyHunkDecisions(before, after, [0]) // reject first hunk only
    expect(r).toContain('1')
    expect(r).toContain('TEN')   // second hunk kept
  })
  it('empty diff yields after unchanged', () => {
    expect(applyHunkDecisions('same', 'same', [0])).toBe('same')
  })
})

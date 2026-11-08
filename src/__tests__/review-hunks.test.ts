import { describe, it, expect } from 'vitest'
import { computeHunks } from '../shared/reviewHunks'

describe('reviewHunks — line diff into review hunks', () => {
  it('identical text yields no hunks', () => {
    const r = computeHunks('a\nb\nc', 'a\nb\nc')
    expect(r.hunks).toHaveLength(0)
    expect(r.added).toBe(0)
    expect(r.removed).toBe(0)
  })
  it('one small edit yields one hunk with 3 lines of context', () => {
    const before = '1\n2\n3\n4\n5\n6\n7\n8\n9\n10'
    const after = '1\n2\n3\n4\nFIVE\n6\n7\n8\n9\n10'
    const r = computeHunks(before, after)
    expect(r.hunks).toHaveLength(1)
    expect(r.added).toBe(1)
    expect(r.removed).toBe(1)
    expect(r.hunks[0]?.lines.some((l) => l.text === 'FIVE' && l.marker === '+')).toBe(true)
    expect(r.hunks[0]?.lines.some((l) => l.text === '5' && l.marker === '-')).toBe(true)
    expect(r.hunks[0]?.oldStart).toBeGreaterThanOrEqual(1)
  })
  it('separate changes far apart produce two hunks', () => {
    const before = Array.from({ length: 40 }, (_, i) => `line${i}`).join('\n')
    const after = [
      ...Array.from({ length: 40 }, (_, i) => (i === 2 ? 'CHANGED' : i === 30 ? 'CHANGED2' : `line${i}`))
    ].join('\n')
    const r = computeHunks(before, after)
    expect(r.hunks.length).toBe(2)
  })
  it('pure insertion produces a + hunk with no removals', () => {
    const r = computeHunks('a\nb', 'a\nINSERTED\nb')
    expect(r.hunks).toHaveLength(1)
    expect(r.added).toBe(1)
    expect(r.removed).toBe(0)
  })
  it('pure deletion produces a - hunk with no additions', () => {
    const r = computeHunks('a\nb\nc', 'a\nc')
    expect(r.hunks).toHaveLength(1)
    expect(r.added).toBe(0)
    expect(r.removed).toBe(1)
  })
  it('total added/removed matches the hunk contents', () => {
    const r = computeHunks('a\nb\nc', 'x\ny\nz')
    const added = r.hunks.reduce((n, h) => n + h.added, 0)
    const removed = r.hunks.reduce((n, h) => n + h.removed, 0)
    expect(added).toBe(r.added)
    expect(removed).toBe(r.removed)
  })
})

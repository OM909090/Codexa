import { describe, expect, it } from 'vitest'
import { countLineChanges } from '../shared/lineDiff'

/**
 * LINE DIFF COUNTS — the green `+N` / red `-M` on a tool card.
 *
 * The count is what the owner reads at a glance ("how much did the agent
 * change?") and what the diff view highlights. It must be over LINES, and a
 * changed line must count as ONE removal plus ONE addition — the way a diff
 * reads — or the card would claim a one-line edit added a whole file.
 */
describe('countLineChanges', () => {
  it('reports nothing for an unchanged file', () => {
    expect(countLineChanges('a\nb\n', 'a\nb\n')).toEqual({ added: 0, removed: 0 })
    expect(countLineChanges('', '')).toEqual({ added: 0, removed: 0 })
  })

  it('counts a brand new file as all additions', () => {
    expect(countLineChanges('', 'a\nb\nc\n')).toEqual({ added: 3, removed: 0 })
  })

  it('counts an emptied file as all removals', () => {
    expect(countLineChanges('a\nb\n', '')).toEqual({ added: 0, removed: 2 })
  })

  it('counts a changed line as one removal and one addition', () => {
    expect(countLineChanges('a\nb\nc\n', 'a\nB\nc\n')).toEqual({ added: 1, removed: 1 })
  })

  it('counts appended and inserted lines', () => {
    expect(countLineChanges('a\nc\n', 'a\nb\nc\n')).toEqual({ added: 1, removed: 0 })
    expect(countLineChanges('a\nc\n', 'a\nb\nc\nd\n')).toEqual({ added: 2, removed: 0 })
  })

  it('counts removed lines', () => {
    expect(countLineChanges('a\nb\nc\n', 'a\nc\n')).toEqual({ added: 0, removed: 1 })
  })

  it('ignores the trailing newline when counting lines', () => {
    // 'a\nb\n' and 'a\nb' are the same two lines.
    expect(countLineChanges('a\nb\n', 'a\nb')).toEqual({ added: 0, removed: 0 })
  })

  it('handles a multi-line replacement', () => {
    // Two lines replaced by one.
    expect(countLineChanges('a\nb\nc\nd\n', 'a\nX\nd\n')).toEqual({ added: 1, removed: 2 })
  })

  it('falls back to a size difference on a huge file (never hangs)', () => {
    const huge = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n')
    const bigger = `${huge}\nextra`
    const counts = countLineChanges(huge, bigger)
    expect(counts.added).toBeGreaterThanOrEqual(0)
    expect(counts.removed).toBeGreaterThanOrEqual(0)
    expect(counts.added + counts.removed).toBeGreaterThan(0)
  })
})

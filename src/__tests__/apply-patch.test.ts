import { describe, it, expect } from 'vitest'
import { parsePatch, applyPatch, diffStrings } from '../main/agent/utils/apply-patch'

describe('apply-patch', () => {
  it('parses a simple one-hunk patch', () => {
    const patchText = [
      '--- a/foo.ts',
      '+++ b/foo.ts',
      '@@ -1,3 +1,3 @@',
      ' line one',
      '-line two old',
      '+line two new',
      ' line three'
    ].join('\n')
    const parsed = parsePatch(patchText)
    expect(parsed.oldPath).toBe('foo.ts')
    expect(parsed.newPath).toBe('foo.ts')
    expect(parsed.hunks).toHaveLength(1)
    expect(parsed.hunks[0]!.oldStart).toBe(1)
    expect(parsed.hunks[0]!.oldCount).toBe(3)
    expect(parsed.hunks[0]!.newCount).toBe(3)
  })

  it('applies a simple line replacement', () => {
    const original = 'line one\nline two old\nline three\n'
    const patchText = [
      '--- a/foo',
      '+++ b/foo',
      '@@ -1,3 +1,3 @@',
      ' line one',
      '-line two old',
      '+line two new',
      ' line three'
    ].join('\n')
    const parsed = parsePatch(patchText)
    const next = applyPatch(original, parsed)
    expect(next).toBe('line one\nline two new\nline three')
  })

  it('rejects when context does not match', () => {
    const original = 'line one\nline two\nline three\n'
    const patchText = [
      '--- a/foo',
      '+++ b/foo',
      '@@ -1,3 +1,3 @@',
      ' line one',
      '-line two old',
      '+line two new',
      ' line three'
    ].join('\n')
    const parsed = parsePatch(patchText)
    expect(() => applyPatch(original, parsed)).toThrow(/mismatch/i)
  })

  it('handles a multi-hunk patch', () => {
    const original = 'a\nb\nc\nd\ne\nf\n'
    const patchText = [
      '--- a/x',
      '+++ b/x',
      '@@ -1,2 +1,2 @@',
      '-a',
      '+A',
      ' b',
      '@@ -5,2 +5,2 @@',
      ' e',
      '-f',
      '+F'
    ].join('\n')
    const parsed = parsePatch(patchText)
    const next = applyPatch(original, parsed)
    expect(next).toBe('A\nb\nc\nd\ne\nF')
  })

  it('handles a pure insertion (no - lines)', () => {
    const original = 'a\nb\n'
    const patchText = [
      '--- a/x',
      '+++ b/x',
      '@@ -1,2 +1,3 @@',
      ' a',
      '+inserted',
      ' b'
    ].join('\n')
    const parsed = parsePatch(patchText)
    const next = applyPatch(original, parsed)
    expect(next).toBe('a\ninserted\nb')
  })

  it('handles a pure deletion (no + lines)', () => {
    const original = 'a\nremoved\nb\n'
    const patchText = [
      '--- a/x',
      '+++ b/x',
      '@@ -1,3 +1,2 @@',
      ' a',
      '-removed',
      ' b'
    ].join('\n')
    const parsed = parsePatch(patchText)
    const next = applyPatch(original, parsed)
    expect(next).toBe('a\nb')
  })

  it('diffStrings counts added and removed lines', () => {
    const a = 'a\nb\nc\n'
    const b = 'a\nB\nc\nd\n'
    const { added, removed, diff } = diffStrings(a, b, 'foo')
    expect(added).toBe(2)
    expect(removed).toBe(1)
    expect(diff).toContain('--- a/foo')
    expect(diff).toContain('+++ b/foo')
  })
})

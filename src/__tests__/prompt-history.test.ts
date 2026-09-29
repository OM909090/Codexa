import { describe, it, expect } from 'vitest'
import {
  addPrompt,
  onFirstLine,
  onLastLine,
  PROMPT_HISTORY_LIMIT
} from '../renderer/main/hooks/usePromptHistory'

/**
 * COMPOSER PROMPT HISTORY (↑/↓ recall)
 * ────────────────────────────────────
 * The composer had no way to recall a prompt you had already sent, so re-running
 * or editing a long instruction meant retyping it. These tests pin the two pure
 * pieces of the behaviour that decide whether it feels right:
 *
 *  • ORDERING/DEDUPE (`addPrompt`) — recency-ordered, no duplicate pile-up,
 *    bounded, and verbatim (multi-line and code-fenced prompts round-trip).
 *  • CARET GATING (`onFirstLine`/`onLastLine`) — the rule that keeps ↑/↓ from
 *    hijacking ordinary cursor movement inside a multi-line draft, which is the
 *    failure mode of a naive "↑ always recalls" implementation.
 *
 * The React/localStorage wiring is covered by typecheck + manual use; these are
 * the parts where a subtle rule change silently degrades the UX.
 */

describe('addPrompt — history ordering', () => {
  it('adds the newest prompt at the front', () => {
    expect(addPrompt(['a'], 'b')).toEqual(['b', 'a'])
  })

  it('ignores blank and whitespace-only prompts', () => {
    expect(addPrompt(['a'], '')).toEqual(['a'])
    expect(addPrompt(['a'], '   \n\t ')).toEqual(['a'])
  })

  it('does not duplicate an immediate repeat (returns the same array)', () => {
    const entries = ['a', 'b']
    expect(addPrompt(entries, 'a')).toBe(entries)
  })

  it('MOVES an older repeat to the front instead of duplicating it', () => {
    // Re-running an earlier instruction is common; history should reorder, not grow.
    expect(addPrompt(['c', 'b', 'a'], 'a')).toEqual(['a', 'c', 'b'])
  })

  it('caps the list at the documented limit, dropping the oldest', () => {
    const full = Array.from({ length: PROMPT_HISTORY_LIMIT }, (_, i) => `p${i}`)
    const next = addPrompt(full, 'newest')
    expect(next).toHaveLength(PROMPT_HISTORY_LIMIT)
    expect(next[0]).toBe('newest')
    expect(next).not.toContain(`p${PROMPT_HISTORY_LIMIT - 1}`)
  })

  it('preserves EVERY kind of prompt verbatim (multi-line, fences, unicode)', () => {
    const gnarly = 'fix this:\n\n```ts\nconst x = 1 // ← keep\n```\n\nधन्यवाद 🙏'
    expect(addPrompt([], gnarly)[0]).toBe(gnarly)
  })
})

describe('caret gating — arrows must not hijack multi-line editing', () => {
  const multi = 'line one\nline two\nline three'

  it('a single-line draft is BOTH first and last line (so ↑ and ↓ both recall)', () => {
    const s = 'hello'
    expect(onFirstLine(s, s.length)).toBe(true)
    expect(onLastLine(s, s.length)).toBe(true)
  })

  it('an empty draft recalls', () => {
    expect(onFirstLine('', 0)).toBe(true)
    expect(onLastLine('', 0)).toBe(true)
  })

  it('↑ recalls only while the caret is on the FIRST line', () => {
    expect(onFirstLine(multi, 0)).toBe(true)
    expect(onFirstLine(multi, 'line one'.length)).toBe(true)
    // Caret on line two → must move the cursor, not recall.
    expect(onFirstLine(multi, 'line one\n'.length)).toBe(false)
    expect(onFirstLine(multi, multi.length)).toBe(false)
  })

  it('↓ advances only while the caret is on the LAST line', () => {
    expect(onLastLine(multi, multi.length)).toBe(true)
    expect(onLastLine(multi, 'line one\nline two\n'.length)).toBe(true)
    // Caret on line one/two → ordinary cursor movement.
    expect(onLastLine(multi, 0)).toBe(false)
    expect(onLastLine(multi, 'line one\n'.length)).toBe(false)
  })

  it('a trailing newline still counts as being on the last line', () => {
    const s = 'text\n'
    expect(onLastLine(s, s.length)).toBe(true)
  })
})

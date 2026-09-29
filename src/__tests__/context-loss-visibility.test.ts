import { describe, expect, it } from 'vitest'
import { fitToContext } from '../main/provider/conversation'
import { composeSystemPrompt } from '../main/agent/context/systemPrompt'
import type { ChatMessage } from '@shared/types'

/**
 * CONTEXT-LOSS VISIBILITY (anti-hallucination).
 *
 * The reported symptom was "the models hallucinate a lot when context grows".
 * A root cause is that context loss was SILENT: `fitToContext` dropped the oldest
 * turns with no in-band marker in its normal path, and `budgetVolatileBlocks`
 * could drop whole memory blocks — including the session DIGEST (continuity) —
 * with nothing telling the model. A model that does not know it lost information
 * reconstructs the gap from imagination instead of re-reading it.
 *
 * These tests lock in that BOTH losses are now announced to the model, and that
 * the announcement is prompt-side only (never mutating persisted history).
 */

const user = (content: string): ChatMessage => ({ role: 'user', content })
const assistant = (content: string): ChatMessage => ({ role: 'assistant', content })

/** A conversation far larger than the budget, so trimming is forced. */
function longConvo(turns: number, filler = 400): ChatMessage[] {
  const msgs: ChatMessage[] = []
  for (let i = 1; i <= turns; i++) {
    msgs.push(user(`Turn ${i} question. ${'x'.repeat(filler)}`))
    msgs.push(assistant(`Turn ${i} answer. ${'y'.repeat(filler)}`))
  }
  return msgs
}

describe('fitToContext — announces a history trim', () => {
  it('prefixes a CONTEXT NOTICE onto the oldest retained turn when older turns were dropped', () => {
    const msgs = longConvo(60)
    const fitted = fitToContext(msgs, 4_000, 500, 200)

    expect(fitted.length).toBeLessThan(msgs.length) // trimming actually happened
    const head = fitted[0]!
    expect(head.role).toBe('user') // structure preserved: still a clean user turn
    expect(head.content).toContain('[CONTEXT NOTICE:')
    expect(head.content).toContain('trimmed')
    // It must tell the model what to DO about it, not just that it happened.
    expect(head.content).toMatch(/re-read|read_file|search_knowledge/i)
  })

  it('does NOT add the notice when the whole conversation fits (no loss to report)', () => {
    const msgs = [user('hello'), assistant('hi'), user('what is 2+2?')]
    const fitted = fitToContext(msgs, 200_000, 1_000, 500)
    expect(fitted).toHaveLength(3)
    expect(fitted[0]!.content).not.toContain('[CONTEXT NOTICE:')
  })

  it('never MUTATES the caller\u2019s messages (persisted history stays clean)', () => {
    const msgs = longConvo(60)
    const before = msgs.map((m) => m.content)
    fitToContext(msgs, 4_000, 500, 200)
    expect(msgs.map((m) => m.content)).toEqual(before)
    expect(msgs.some((m) => (m.content ?? '').includes('[CONTEXT NOTICE:'))).toBe(false)
  })

  it('does not stack the notice when fitting is applied repeatedly', () => {
    const msgs = longConvo(60)
    const once = fitToContext(msgs, 4_000, 500, 200)
    const twice = fitToContext(once, 4_000, 500, 200)
    const occurrences = (twice[0]!.content ?? '').split('[CONTEXT NOTICE:').length - 1
    expect(occurrences).toBeLessThanOrEqual(1)
  })

  it('still retains the NEWEST turn (the notice does not displace live context)', () => {
    const msgs = longConvo(60)
    msgs.push(user('FINAL question about module_60.ts'))
    const fitted = fitToContext(msgs, 4_000, 500, 200)
    expect(fitted[fitted.length - 1]!.content).toContain('FINAL question about module_60.ts')
  })
})

describe('composeSystemPrompt — announces omitted memory blocks', () => {
  const base = { workspace: 'assistant' as const, voice: false, island: false, vision: 'yes' as const }

  it('names the omitted blocks and tells the model to recover them', () => {
    const { volatile } = composeSystemPrompt({ ...base, omittedBlocks: ['digest', 'knowledge'] })
    expect(volatile).toContain('CONTEXT NOTE:')
    expect(volatile).toContain('digest')
    expect(volatile).toContain('knowledge')
    expect(volatile).toMatch(/search_knowledge|read_file/i)
    // The key instruction: missing, not irrelevant — do not reconstruct it.
    expect(volatile).toMatch(/MISSING/i)
  })

  it('adds no note when everything fit', () => {
    const { volatile } = composeSystemPrompt({ ...base, omittedBlocks: [] })
    expect(volatile).not.toContain('CONTEXT NOTE:')
    const noArg = composeSystemPrompt(base)
    expect(noArg.volatile).not.toContain('CONTEXT NOTE:')
  })

  it('keeps the note in the VOLATILE half (never poisoning the cached stable prefix)', () => {
    const { stable, volatile } = composeSystemPrompt({ ...base, omittedBlocks: ['digest'] })
    expect(volatile).toContain('CONTEXT NOTE:')
    expect(stable).not.toContain('CONTEXT NOTE:')
  })
})

describe('OPERATING doctrine — the re-read rule is always on', () => {
  it('instructs the model not to invent detail it cannot see', () => {
    const { stable } = composeSystemPrompt({
      workspace: 'assistant',
      voice: false,
      island: false,
      vision: 'yes'
    })
    expect(stable).toMatch(/NEVER INVENT WHAT YOU CANNOT SEE/i)
    expect(stable).toMatch(/CONTEXT NOTICE|CONTEXT NOTE/)
  })
})

import { describe, it, expect } from 'vitest'
import { buildRestored } from '../renderer/main/lib/restoreTimeline'
import type { SessionMessage } from '@shared/ipc'

/**
 * TRANSCRIPT RESTORE — the model's THINKING must survive a restart
 * ───────────────────────────────────────────────────────────────
 * Reasoning was persisted on the assistant turn all along
 * (SessionService → `messages.meta.reasoning`) and was even replayed back into
 * the model's context on restore — but the TIMELINE rebuild never read it. So a
 * restart brought back the replies and the tool rows while every thought bubble
 * silently disappeared, making it look like the thinking had never been saved.
 *
 * These tests pin the whole restore mapping (which persisted field becomes which
 * timeline item) because that is precisely where data loss hides.
 */

let n = 0
const nextId = (): string => `r${++n}`

function restore(messages: SessionMessage[]) {
  n = 0
  return buildRestored(messages, 'code', nextId)
}

describe('buildRestored — thinking', () => {
  it('rebuilds a thinking item from the persisted reasoning', () => {
    const tasks = restore([
      { role: 'user', content: 'refactor the parser' },
      { role: 'assistant', content: 'Done.', reasoning: 'The parser duplicates the lexer; extract it.' }
    ])
    const kinds = tasks[0]?.items.map((i) => i.kind)
    expect(kinds).toContain('thinking')
    const thinking = tasks[0]?.items.find((i) => i.kind === 'thinking')
    expect(thinking && 'text' in thinking ? thinking.text : '').toBe(
      'The parser duplicates the lexer; extract it.'
    )
  })

  it('places thinking BEFORE the reply text (the order it was produced in)', () => {
    const tasks = restore([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'the answer', reasoning: 'let me think' }
    ])
    const kinds = tasks[0]?.items.map((i) => i.kind) ?? []
    expect(kinds.indexOf('thinking')).toBeLessThan(kinds.indexOf('text'))
  })

  it('omits the thinking item when there is no reasoning (or it is blank)', () => {
    for (const reasoning of [undefined, '', '   \n ']) {
      const tasks = restore([
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'a', ...(reasoning === undefined ? {} : { reasoning }) }
      ])
      expect(tasks[0]?.items.map((i) => i.kind), String(reasoning)).not.toContain('thinking')
    }
  })

  it('restores thinking even for a turn that produced ONLY tool calls (no text)', () => {
    // The common shape mid-task: the model reasons, then acts. Previously this
    // restored as a bare tool row with the rationale gone.
    const tasks = restore([
      { role: 'user', content: 'find the bug' },
      {
        role: 'assistant',
        content: '',
        reasoning: 'check the resolver first',
        toolUses: [{ id: 't1', name: 'read_file', input: { path: 'a.ts' } }]
      }
    ])
    const kinds = tasks[0]?.items.map((i) => i.kind) ?? []
    expect(kinds).toEqual(['thinking', 'tool'])
  })

  it('keeps text and tool restore working alongside it (no regression)', () => {
    const tasks = restore([
      { role: 'user', content: 'do it' },
      {
        role: 'assistant',
        content: 'working',
        reasoning: 'plan',
        toolUses: [{ id: 't1', name: 'read_file', input: {} }]
      },
      { role: 'user', content: '', toolResults: [{ toolUseId: 't1', content: 'file body' }] }
    ])
    expect(tasks).toHaveLength(1)
    const items = tasks[0]?.items ?? []
    expect(items.map((i) => i.kind)).toEqual(['thinking', 'text', 'tool'])
    const tool = items.find((i) => i.kind === 'tool')
    // The tool result still pairs back onto its row.
    expect(tool && 'result' in tool ? tool.result : undefined).toBe('file body')
    expect(tasks[0]?.toolCount).toBe(1)
  })

  it('handles multi-turn transcripts, restoring thinking on each assistant turn', () => {
    const tasks = restore([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'a1', reasoning: 'r1' },
      { role: 'user', content: 'second' },
      { role: 'assistant', content: 'a2', reasoning: 'r2' }
    ])
    expect(tasks).toHaveLength(2)
    for (const [i, expected] of ['r1', 'r2'].entries()) {
      const think = tasks[i]?.items.find((it) => it.kind === 'thinking')
      expect(think && 'text' in think ? think.text : '').toBe(expected)
    }
  })

  it('preserves multi-line reasoning verbatim', () => {
    const reasoning = 'step 1: read\nstep 2: patch\n\n(then verify)'
    const tasks = restore([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'a', reasoning }
    ])
    const think = tasks[0]?.items.find((i) => i.kind === 'thinking')
    expect(think && 'text' in think ? think.text : '').toBe(reasoning)
  })
})

describe('buildRestored — voice-island source marker', () => {
  it('tags a task with source when the user turn was spoken through the island', () => {
    const tasks = restore([
      { role: 'user', content: 'what time is it', source: 'voice-island' },
      { role: 'assistant', content: 'It is 3pm.' }
    ])
    expect(tasks[0]?.source).toBe('voice-island')
  })

  it('leaves source undefined for an ordinary typed turn (back-compat)', () => {
    const tasks = restore([
      { role: 'user', content: 'typed question' },
      { role: 'assistant', content: 'typed answer' }
    ])
    expect(tasks[0]?.source).toBeUndefined()
  })

  it('marks only the spoken turns in a session that mixes typed and voice', () => {
    const tasks = restore([
      { role: 'user', content: 'typed' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'spoken', source: 'voice-island' },
      { role: 'assistant', content: 'a2' }
    ])
    expect(tasks.map((t) => t.source)).toEqual([undefined, 'voice-island'])
  })
})

import { describe, expect, it } from 'vitest'
import { foldSubAgentTrace, splitToolLabel } from '../renderer/main/lib/restoreTimeline'
import type { SwarmTraceEntry } from '@shared/swarm'

/**
 * The subagent drill-in renders its transcript through the SAME components as the
 * main chat by folding `SwarmTraceEntry[]` into `TimelineItem[]`. This pins the
 * mapping, because a drift here silently degrades the drill-in back to raw text
 * (which is the exact regression that made the panel "look totally different").
 */

let n = 0
const id = (): string => `x${n++}`
function entry(e: Partial<SwarmTraceEntry> & { kind: SwarmTraceEntry['kind']; text: string }): SwarmTraceEntry {
  return { id: `t${n++}`, at: n, ...e }
}

type ToolItem = Extract<ReturnType<typeof foldSubAgentTrace>[number], { kind: 'tool' }>
/** Assert an item is a tool row and return it narrowed (keeps tsc happy). */
function toolAt(items: ReturnType<typeof foldSubAgentTrace>, i: number): ToolItem {
  const it = items[i]
  if (!it || it.kind !== 'tool') throw new Error(`expected a tool item at ${i}, got ${it?.kind}`)
  return it
}

describe('foldSubAgentTrace', () => {
  it('maps thought → thinking and text → text', () => {
    const items = foldSubAgentTrace(
      [entry({ kind: 'thought', text: 'let me think' }), entry({ kind: 'text', text: 'here is the answer' })],
      id
    )
    expect(items.map((i) => i.kind)).toEqual(['thinking', 'text'])
    expect(items[0]).toMatchObject({ kind: 'thinking', text: 'let me think' })
    expect(items[1]).toMatchObject({ kind: 'text', text: 'here is the answer' })
  })

  it('merges CONSECUTIVE thought chunks into ONE block (the 240-char split fix)', () => {
    // The runner flushes reasoning in untrimmed 240-char chunks as separate
    // entries; the fold must re-join them into a single "Thought" block, exactly,
    // rather than one row per chunk with sentences split across rows.
    const items = foldSubAgentTrace(
      [
        entry({ kind: 'thought', text: 'I will first read the con' }),
        entry({ kind: 'thought', text: 'fig, then summarize it.' })
      ],
      id
    )
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ kind: 'thinking', text: 'I will first read the config, then summarize it.' })
  })

  it('starts a NEW thinking block after real output interrupts thinking', () => {
    const items = foldSubAgentTrace(
      [
        entry({ kind: 'thought', text: 'first thought' }),
        entry({ kind: 'text', text: 'an answer' }),
        entry({ kind: 'thought', text: 'second thought' })
      ],
      id
    )
    expect(items.map((i) => i.kind)).toEqual(['thinking', 'text', 'thinking'])
    expect(items[0]).toMatchObject({ text: 'first thought' })
    expect(items[2]).toMatchObject({ text: 'second thought' })
  })

  it('pairs a result onto the preceding tool call', () => {
    const items = foldSubAgentTrace(
      [entry({ kind: 'tool', text: 'read file: src/a.ts', tool: 'read_file' }), entry({ kind: 'result', text: 'export const a = 1' })],
      id
    )
    expect(items).toHaveLength(1)
    const tool = toolAt(items, 0)
    expect(tool.name).toBe('read_file')
    expect(tool.result).toBe('export const a = 1')
    expect(tool.label).toEqual({ verb: 'Read file', target: 'src/a.ts' })
    expect(tool.isError).toBeUndefined()
  })

  it('marks a paired error result', () => {
    const items = foldSubAgentTrace(
      [entry({ kind: 'tool', text: 'run: npm test', tool: 'run_command' }), entry({ kind: 'result', text: 'boom', isError: true })],
      id
    )
    const tool = toolAt(items, 0)
    expect(tool.result).toBe('boom')
    expect(tool.isError).toBe(true)
  })

  it('pairs each result with its OWN tool when several run in sequence', () => {
    const items = foldSubAgentTrace(
      [
        entry({ kind: 'tool', text: 'read file: a', tool: 'read_file' }),
        entry({ kind: 'result', text: 'A' }),
        entry({ kind: 'tool', text: 'read file: b', tool: 'read_file' }),
        entry({ kind: 'result', text: 'B' })
      ],
      id
    )
    expect(items).toHaveLength(2)
    expect(toolAt(items, 0).result).toBe('A')
    expect(toolAt(items, 1).result).toBe('B')
  })

  it('does not attach a result across an intervening thought', () => {
    // A thought closes the open tool, so a following result is orphaned → text.
    const items = foldSubAgentTrace(
      [
        entry({ kind: 'tool', text: 'read file: a', tool: 'read_file' }),
        entry({ kind: 'thought', text: 'hmm' }),
        entry({ kind: 'result', text: 'late result' })
      ],
      id
    )
    expect(items.map((i) => i.kind)).toEqual(['tool', 'thinking', 'text'])
    expect(toolAt(items, 0).result).toBeUndefined()
  })

  it('maps notice and awareness to notices, dropping blanks', () => {
    const items = foldSubAgentTrace(
      [entry({ kind: 'notice', text: 'heads up' }), entry({ kind: 'awareness', text: 'peer finished' }), entry({ kind: 'text', text: '   ' })],
      id
    )
    expect(items.map((i) => i.kind)).toEqual(['notice', 'notice'])
  })

  it('preserves trace entry ids (stable React keys, dedupe with live rows)', () => {
    const t = entry({ kind: 'text', text: 'hello' })
    const items = foldSubAgentTrace([t], id)
    expect(items[0]?.id).toBe(t.id)
  })
})

describe('splitToolLabel', () => {
  it('splits a "verb noun: target" line', () => {
    expect(splitToolLabel('read file: src/auth/login.ts', 'read_file')).toEqual({ verb: 'Read file', target: 'src/auth/login.ts' })
  })
  it('handles a target that itself contains a colon', () => {
    expect(splitToolLabel('open: https://example.com/x', 'browser_navigate')).toEqual({
      verb: 'Open',
      target: 'https://example.com/x'
    })
  })
  it('uses the whole line as the verb when there is no target', () => {
    expect(splitToolLabel('reported', 'x')).toEqual({ verb: 'Reported', target: '' })
  })
  it('humanizes the tool name when the text is empty', () => {
    expect(splitToolLabel('', 'search_files')).toEqual({ verb: 'Search files', target: '' })
  })
})

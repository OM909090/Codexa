import { describe, expect, it } from 'vitest'
import { buildRestored } from '../renderer/main/lib/restoreTimeline'
import type { SessionMessage } from '../shared/ipc'

/**
 * THE RESTORED TOOL CARD — what the transcript looks like after a restart.
 *
 * The green +N / red -M on an edit card, and the two sides of the change it
 * opens, live on the PERSISTED tool result. They were being dropped by the
 * compactor that writes the durable transcript, so a restarted app showed the
 * edit card with no counts at all — and clicking it could not show the lines
 * that changed.
 */
describe('buildRestored — the edit card after a restart', () => {
  const messages: SessionMessage[] = [
    { role: 'user', content: 'add the flag', createdAt: 1 },
    {
      role: 'assistant',
      content: 'on it',
      createdAt: 2,
      toolUses: [{ id: 'call_1', name: 'edit_file', input: { path: 'src/app.ts' } }]
    },
    {
      role: 'user',
      content: '',
      createdAt: 3,
      toolResults: [
        {
          toolUseId: 'call_1',
          content: 'Edited src/app.ts',
          diffs: [
            {
              path: 'src/app.ts',
              added: 3,
              removed: 1,
              before: 'const flag = false\n',
              after: 'const flag = true\nconst extra = 1\n',
              line: 1
            }
          ]
        }
      ]
    }
  ]

  it('restores the +N/-M counts on the edit card', () => {
    const tasks = buildRestored(messages, 'code', () => 'id1')
    const tool = tasks[0]?.items.find((i) => i.kind === 'tool')
    expect(tool).toBeDefined()
    if (tool?.kind !== 'tool') throw new Error('no tool item')
    expect(tool.diffs).toHaveLength(1)
    expect(tool.diffs[0]?.added).toBe(3)
    expect(tool.diffs[0]?.removed).toBe(1)
  })

  it('restores BOTH sides of the change, so the card can still show the lines', () => {
    const tasks = buildRestored(messages, 'code', () => 'id1')
    const tool = tasks[0]?.items.find((i) => i.kind === 'tool')
    if (tool?.kind !== 'tool') throw new Error('no tool item')
    expect(tool.diffs[0]?.before).toContain('const flag = false')
    expect(tool.diffs[0]?.after).toContain('const flag = true')
    // The line the edit started on (the editor jumps there).
    expect(tool.diffs[0]?.line).toBe(1)
  })
})

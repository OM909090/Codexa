import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '../shared/types'
import { buildMigrationDigest } from '../main/chat/migrationDigest'

/**
 * THE MIGRATION DIGEST — what a past session hands to the working session.
 *
 * It must be a faithful digest of the TRANSCRIPT: the requests that drove it,
 * the files it touched, what it concluded — and nothing that was not there.
 * A migration that invents context is worse than no migration at all.
 */
describe('buildMigrationDigest', () => {
  const messages: ChatMessage[] = [
    { role: 'user', content: 'Add a dark mode toggle' },
    {
      role: 'assistant',
      content: 'I will add the toggle.',
      toolUses: [{ id: '1', name: 'read_file', input: { path: 'src/App.tsx' } }]
    },
    { role: 'user', content: 'ok', toolResults: [{ toolUseId: '1', content: '…' }] },
    {
      role: 'assistant',
      content: 'Added the toggle and the CSS.',
      toolUses: [
        { id: '2', name: 'edit_file', input: { path: 'src/App.tsx' } },
        { id: '3', name: 'write_file', input: { path: 'src/theme.css' } }
      ]
    },
    { role: 'assistant', content: 'Done — the toggle is in the header.' }
  ]

  it('lists what was asked, what it touched and what it concluded', () => {
    const digest = buildMigrationDigest(messages, 'dark mode')
    expect(digest).toContain('dark mode')
    expect(digest).toContain('Add a dark mode toggle')
    expect(digest).toContain('src/App.tsx')
    expect(digest).toContain('src/theme.css')
    expect(digest).toContain('the toggle is in the header')
  })

  it('does NOT treat a tool result as a user request', () => {
    const digest = buildMigrationDigest(messages, 'dark mode')
    // The tool-result turn carries the content 'ok' — it is not a prompt.
    expect(digest).not.toMatch(/^\d+\. ok$/m)
  })

  it('says the current request takes priority', () => {
    expect(buildMigrationDigest(messages, 'dark mode')).toMatch(/current request takes priority/i)
  })

  it('never invents content that was not in the transcript', () => {
    const digest = buildMigrationDigest(messages, 'dark mode')
    expect(digest).not.toContain('light mode')
    expect(digest).not.toContain('src/never-touched.ts')
  })

  it('handles an empty transcript without throwing', () => {
    const digest = buildMigrationDigest([], 'empty')
    expect(digest).toContain('empty')
    expect(digest.length).toBeGreaterThan(0)
  })
})

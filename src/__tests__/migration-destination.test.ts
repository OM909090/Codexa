import { describe, expect, it } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { MemoryService } from '../main/memory/MemoryService'
import { ChatService } from '../main/chat/ChatService'
import type { ChatMessage } from '@shared/types'
import type { SessionMessage } from '@shared/ipc'

/**
 * MIGRATION DESTINATION
 *
 * The contract these tests pin down:
 *   1. An EXPLICIT destination receives the handover — even when it is not
 *      the currently-active session.
 *   2. A destination owned by ANOTHER workspace is refused.
 *   3. A destination that no longer exists is refused, and NOTHING is written.
 *   4. With no destination, the ACTIVE session is used (prior behaviour).
 *   5. With no active session and no destination, the migration REFUSES
 *      rather than guessing.
 *   6. The SOURCE session is never modified.
 */

const SOURCE = 'ws:code-old'
const ACTIVE = 'ws:code-active'
const OTHER = 'ws:code-other'
const sourceMessages: ChatMessage[] = [
  { role: 'user', content: 'add a migration for the sessions table' },
  { role: 'assistant', content: 'Working on it now.' }
]

interface SessionDouble {
  messages: (id: string) => SessionMessage[]
  append: (sessionId: string, message: ChatMessage, source?: string) => { sessionId: string; id: number }
  sessionForConversation: () => string | undefined
  latestForWorkspace: () => string | undefined
  workspaceForSession?: (id: string) => string | undefined
  appended: Array<{ sessionId: string; content: string; source?: string }>
}

function fakeSessions(opts?: { active?: string; ownerOf?: (id: string) => string | undefined }): SessionDouble {
  const appended: Array<{ sessionId: string; content: string; source?: string }> = []
  const active = opts?.active ?? ACTIVE
  return {
    appended,
    messages: (id: string) => {
      if (id === SOURCE) return sourceMessages.map((m) => ({ role: m.role, content: m.content ?? '' }))
      if (id === ACTIVE || id === OTHER) return []
      return []
    },
    append: (sessionId: string, message: ChatMessage, source?: string) => {
      appended.push({ sessionId, content: message.content ?? '', ...(source ? { source } : {}) })
      return { sessionId, id: appended.length }
    },
    sessionForConversation: () => (active ? active : undefined),
    latestForWorkspace: () => (active ? active : undefined),
    // The REAL service always answers this: the owning workspace for a known
    // session, undefined for a deleted/unknown one. The default double knows
    // SOURCE, ACTIVE and OTHER — and nothing else, so 'ws:code-deleted' is
    // correctly reported as gone.
    workspaceForSession:
      opts?.ownerOf ??
      ((id: string) => (id === SOURCE || id === ACTIVE || id === OTHER ? 'code' : undefined))
  }
}

function harness(sessions: SessionDouble): {
  chat: ChatService
  appended: Array<{ sessionId: string; content: string; source?: string }>
} {
  const bus = new EventBus()
  const memory = new MemoryService(null)
  const chat = new ChatService(
    { run: async () => undefined } as never,
    memory,
    sessions as never,
    bus,
    undefined,
    undefined,
    undefined,
    undefined
  )
  return { chat, appended: sessions.appended }
}

describe('migration destination — explicit binding', () => {
  it('sends the handover to the EXPLICIT destination, not the active session', async () => {
    const sessions = fakeSessions()
    const { chat, appended } = harness(sessions)

    const res = await chat.migrate(SOURCE, 'code', 'Old session', OTHER)

    expect(res.ok).toBe(true)
    // The handover went to the EXPLICIT destination...
    expect(appended).toHaveLength(1)
    expect(appended[0]!.sessionId).toBe(OTHER)
    // ...and NOT to the active session.
    expect(appended.some((a) => a.sessionId === ACTIVE)).toBe(false)
  })

  it('refuses a destination owned by ANOTHER workspace', async () => {
    const sessions = fakeSessions({ ownerOf: (id) => (id === OTHER ? 'assistant' : 'code') })
    const { chat, appended } = harness(sessions)

    const res = await chat.migrate(SOURCE, 'code', 'Old session', OTHER)

    expect(res.ok).toBe(false)
    expect(res.message).toMatch(/belongs to the assistant workspace/i)
    // NOTHING was written.
    expect(appended).toHaveLength(0)
  })

  it('refuses a destination that no longer exists, and writes nothing', async () => {
    const sessions = fakeSessions()
    const { chat, appended } = harness(sessions)

    const res = await chat.migrate(SOURCE, 'code', 'Old session', 'ws:code-deleted')

    expect(res.ok).toBe(false)
    expect(res.message).toMatch(/no longer exists/i)
    expect(appended).toHaveLength(0)
  })

  it('uses the ACTIVE session when no destination is given', async () => {
    const sessions = fakeSessions()
    const { chat, appended } = harness(sessions)

    const res = await chat.migrate(SOURCE, 'code', 'Old session')

    expect(res.ok).toBe(true)
    expect(appended[0]!.sessionId).toBe(ACTIVE)
  })

  it('REFUSES to migrate when there is no active session and no destination', async () => {
    const sessions = fakeSessions({ active: '' })
    const { chat, appended } = harness(sessions)

    const res = await chat.migrate(SOURCE, 'code', 'Old session')

    expect(res.ok).toBe(false)
    expect(res.message).toMatch(/no working session/i)
    // And nothing was written to any session.
    expect(appended).toHaveLength(0)
  })

  it('never modifies the SOURCE session', async () => {
    const sessions = fakeSessions()
    const { chat, appended } = harness(sessions)

    await chat.migrate(SOURCE, 'code', 'Old session', OTHER)

    expect(appended.some((a) => a.sessionId === SOURCE)).toBe(false)
  })

  it('refuses to migrate a session into ITSELF', async () => {
    const sessions = fakeSessions()
    const { chat, appended } = harness(sessions)

    const res = await chat.migrate(SOURCE, 'code', 'Old session', SOURCE)

    expect(res.ok).toBe(false)
    expect(res.message).toMatch(/already the working session/i)
    expect(appended).toHaveLength(0)
  })
})

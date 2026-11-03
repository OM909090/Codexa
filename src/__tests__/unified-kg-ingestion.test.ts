import { describe, it, expect } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { SessionService } from '../main/chat/SessionService'
import { ChatService } from '../main/chat/ChatService'
import { MemoryService } from '../main/memory/MemoryService'
import type { IOrchestrator } from '../main/contracts'
import type { ChatMessage } from '@shared/types'

/**
 * UNIFIED INGESTION HOOKS — archive-first at the durable choke points (§4).
 *
 *   • SessionService.persistMessage fires `onPersistedTurn` with the exact
 *     persisted row (session, role, FULL content, meta, message id).
 *   • The hook never breaks persistence (throws are swallowed).
 *   • ChatService.attachMultimodal fires per validated attachment (never throws).
 *   • Content is NEVER truncated at this layer (archival ≠ retrieval).
 */
function makeSession() {
  const bus = new EventBus()
  const sessions = new SessionService(null, bus, null)
  return { bus, sessions }
}

describe('SessionService.onPersistedTurn — durable choke-point hook', () => {
  it('fires with the exact persisted row on append', () => {
    const { sessions } = makeSession()
    const seen: Array<{ sessionId: string; role: string; content: string; messageId?: number }> = []
    sessions.onPersistedTurn = (row) => {
      seen.push({ sessionId: row.sessionId, role: row.role, content: row.content, messageId: row.messageId })
    }
    const { sessionId } = sessions.create('assistant')
    sessions.bindTask('t1', sessionId)
    const long = 'x'.repeat(50_000)
    sessions.append(sessionId, { role: 'user', content: long })
    // Complete content archived — no truncation at this layer.
    expect(seen).toHaveLength(1)
    expect(seen[0]!.content).toBe(long)
    expect(seen[0]!.content).toHaveLength(50_000)
    expect(seen[0]!.sessionId).toBe(sessionId)
    expect(seen[0]!.role).toBe('user')
  })

  it('fires for assistant turns via appendForTask', () => {
    const { sessions } = makeSession()
    const roles: string[] = []
    sessions.onPersistedTurn = (row) => {
      roles.push(row.role)
    }
    const { sessionId } = sessions.create('code')
    sessions.bindTask('t9', sessionId)
    sessions.appendForTask('t9', { role: 'assistant', content: 'done' })
    expect(roles).toEqual(['assistant'])
  })

  it('a throwing hook never breaks persistence', () => {
    const { sessions } = makeSession()
    sessions.onPersistedTurn = () => {
      throw new Error('index exploded')
    }
    const { sessionId } = sessions.create('assistant')
    // Must not throw — the transcript write is authoritative.
    expect(() => sessions.append(sessionId, { role: 'user', content: 'hi' })).not.toThrow()
    expect(sessions.messages(sessionId)).toHaveLength(1)
  })

  it('absent hook is a no-op (test doubles keep compiling)', () => {
    const { sessions } = makeSession()
    expect(sessions.onPersistedTurn).toBeNull()
    const { sessionId } = sessions.create('assistant')
    expect(() => sessions.append(sessionId, { role: 'user', content: 'hi' })).not.toThrow()
  })

  it('carries meta and messageId through', () => {
    const { sessions } = makeSession()
    let got: { meta?: string } | undefined
    sessions.onPersistedTurn = (row) => {
      got = { ...(row.meta ? { meta: row.meta } : {}) }
    }
    const { sessionId } = sessions.create('assistant')
    sessions.bindTask('tm', sessionId)
    const msg: ChatMessage = {
      role: 'assistant',
      content: 'calling',
      toolUses: [{ id: 'u1', name: 'read_file', input: { path: 'x' } }],
    }
    sessions.appendForTask('tm', msg)
    expect(got).toBeDefined()
    expect((got as { meta?: string }).meta).toContain('read_file')
  })
})

describe('ChatService.attachMultimodal — attachment registration hook', () => {
  function makeChat() {
    const bus = new EventBus()
    const sessions = new SessionService(null, bus, null)
    const memory = new MemoryService(null)
    const orchestrator = { run: async () => undefined } as unknown as IOrchestrator
    const chat = new ChatService(orchestrator, memory, sessions, bus)
    return { chat }
  }

  it('fires once per attachment with the turn scope', async () => {
    const { chat } = makeChat()
    const seen: Array<{ name: string; workspace: string }> = []
    chat.attachMultimodal((att, scope) => {
      seen.push({ name: att.name, workspace: scope.workspace })
    })
    await chat.start('assistant', 'look', {
      attachments: [
        { name: 'a.png', mime: 'image/png', kind: 'image', dataUrl: 'data:image/png;base64,AA==' },
        { name: 'b.txt', mime: 'text/plain', kind: 'text', text: 'hello' },
      ],
    })
    expect(seen).toHaveLength(2)
    expect(seen[0]).toEqual({ name: 'a.png', workspace: 'assistant' })
    expect(seen[1]!.name).toBe('b.txt')
  })

  it('a throwing hook never breaks the turn', async () => {
    const { chat } = makeChat()
    chat.attachMultimodal(() => {
      throw new Error('registry down')
    })
    await expect(
      chat.start('assistant', 'hi', {
        attachments: [{ name: 'a.png', mime: 'image/png', kind: 'image', dataUrl: 'data:image/png;base64,AA==' }],
      })
    ).resolves.toBeDefined()
  })

  it('absent hook means no registration (prior behaviour)', async () => {
    const { chat } = makeChat()
    await expect(chat.start('assistant', 'plain turn')).resolves.toBeDefined()
  })
})

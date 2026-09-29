import { describe, expect, it } from 'vitest'
import { ChatService } from '../main/chat/ChatService'
import { SessionService } from '../main/chat/SessionService'
import { EventBus } from '../main/core/EventBus'
import { MemoryService } from '../main/memory/MemoryService'
import type { IOrchestrator, SessionPersistence } from '../main/contracts'
import type { SessionEntry, SessionMessage, UsageStats, UsageSummary } from '@shared/ipc'
import type { WorkspaceId } from '@shared/types'

const zero: UsageSummary = { inputTokens: 0, outputTokens: 0, costUsd: 0 }

function makeStore(): SessionPersistence & { sessionCount(): number } {
  const sessions = new Map<string, SessionEntry>()
  const messages = new Map<string, SessionMessage[]>()
  const conversations = new Map<string, string>()

  return {
    insertSession(s) {
      sessions.set(s.id, { ...s })
    },
    listRecent(limit) {
      return [...sessions.values()]
        .filter((session) => !session.parentSessionId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit)
    },
    listChildren(parentSessionId) {
      return [...sessions.values()]
        .filter((session) => session.parentSessionId === parentSessionId)
        .sort((a, b) => a.createdAt - b.createdAt)
    },
    childIds(parentSessionId) {
      return [...sessions.values()].filter((s) => s.parentSessionId === parentSessionId).map((s) => s.id)
    },
    latestForWorkspace(workspace: WorkspaceId) {
      return [...sessions.values()]
        .filter((session) => session.workspace === workspace && !session.parentSessionId)
        .sort((a, b) => b.createdAt - a.createdAt)[0]?.id
    },
    getSession(id) {
      return sessions.get(id)
    },
    sessionForConversation(key) {
      return conversations.get(key)
    },
    bindConversation(key, sessionId) {
      conversations.set(key, sessionId)
    },
    insertMessage(message) {
      const list = messages.get(message.sessionId) ?? []
      const meta = message.meta
        ? (JSON.parse(message.meta) as Partial<SessionMessage>)
        : {}
      list.push({ role: message.role, content: message.content, ...meta })
      messages.set(message.sessionId, list)
    },
    listMessages(sessionId) {
      return [...(messages.get(sessionId) ?? [])]
    },
    deleteSession(id) {
      sessions.delete(id)
      messages.delete(id)
      for (const [key, sessionId] of conversations) {
        if (sessionId === id) conversations.delete(key)
      }
    },
    clearMessages(id) {
      messages.delete(id)
    },
    upsertUsage() {},
    recordUsageEvent() {},
    sumUsage: () => ({ ...zero }),
    getUsage: () => ({ ...zero }),
    usageStats(): UsageStats {
      return {
        allTime: { ...zero },
        currentMonth: { month: '2026-07', inputTokens: 0, outputTokens: 0, costUsd: 0, byWorkspace: [] },
        months: []
      }
    },
    lastTurn: () => ({ inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0 }),
    sessionCount: () => sessions.size
  }
}

function makeChatHarness(store: SessionPersistence): { chat: ChatService; memory: MemoryService } {
  const bus = new EventBus()
  const sessions = new SessionService(null, bus, store)
  const memory = new MemoryService(null)
  const orchestrator: IOrchestrator = { run: async () => undefined }
  return { chat: new ChatService(orchestrator, memory, sessions, bus), memory }
}

function makeChat(store: SessionPersistence): ChatService {
  return makeChatHarness(store).chat
}

describe('durable conversation session binding', () => {
  it('restores the same WhatsApp session per JID after an app restart', async () => {
    const store = makeStore()
    const jid = '15551234567@s.whatsapp.net'

    await makeChat(store).start('whatsapp', 'first message', { conversationId: jid })
    expect(store.sessionCount()).toBe(1)

    const restarted = makeChat(store)
    await restarted.start('whatsapp', 'second message', { conversationId: jid })

    expect(store.sessionCount()).toBe(1)
    expect(store.sessionForConversation(`whatsapp#${jid}`)).toBeTruthy()
  })

  it('keeps different WhatsApp JIDs in different persisted sessions', async () => {
    const store = makeStore()
    const chat = makeChat(store)

    await chat.start('whatsapp', 'one', { conversationId: '111@s.whatsapp.net' })
    await chat.start('whatsapp', 'two', { conversationId: '222@s.whatsapp.net' })

    expect(store.sessionCount()).toBe(2)
    expect(store.sessionForConversation('whatsapp#111@s.whatsapp.net')).not.toBe(
      store.sessionForConversation('whatsapp#222@s.whatsapp.net')
    )
  })

  it('persists user images in session metadata so restored turns keep vision context', async () => {
    const store = makeStore()
    const image = 'data:image/png;base64,AAAA'

    await makeChat(store).start('assistant', 'What is in this image?', {
      attachments: [{ name: 'screen.png', mime: 'image/png', kind: 'image', dataUrl: image }]
    })

    // The conversation is bound under its SESSION-scoped key on a multi-session
    // workspace (`assistant#<sessionId>`), so resolve the session from the store
    // rather than from the bare workspace key. See ChatService.scopeKeyFor.
    const sessionId = store.listRecent(10)[0]?.id
    expect(sessionId).toBeTruthy()
    expect(store.sessionForConversation(`assistant#${sessionId}`)).toBe(sessionId)
    const persisted = store.listMessages(sessionId!)[0]
    expect(persisted?.images).toEqual([image])
  })

  it('rehydrates persisted images into memory after restart', async () => {
    const store = makeStore()
    const image = 'data:image/png;base64,BBBB'
    await makeChat(store).start('assistant', 'Review this image', {
      attachments: [{ name: 'screen.png', mime: 'image/png', kind: 'image', dataUrl: image }]
    })

    const sessionId = store.listRecent(10)[0]?.id
    expect(sessionId).toBeTruthy()

    const restarted = makeChatHarness(store)
    await restarted.chat.start('assistant', 'Continue')

    // Rehydrated into the session's own conversation scope (multi-session
    // workspaces key per session), which is the scope the resumed turn reads.
    expect(restarted.memory.recall(`assistant#${sessionId}`)[0]?.images).toEqual([image])
  })

  it('persists assistant reasoning on orchestrator-produced tool-use turns', () => {
    const store = makeStore()
    const sessions = new SessionService(null, new EventBus(), store)
    const { sessionId } = sessions.create('assistant')
    sessions.bindTask('task-1', sessionId)

    sessions.appendForTask('task-1', {
      role: 'assistant',
      content: '',
      reasoning: 'Inspect before editing.',
      toolUses: [{ id: 'tool-1', name: 'read_file', input: { path: '/tmp/a' } }]
    })

    expect(store.listMessages(sessionId)[0]?.reasoning).toBe('Inspect before editing.')
  })

  it('rejects unsupported binary attachments before starting an agent turn', async () => {
    const chat = makeChat(makeStore())
    const binaryAttachment = {
      name: 'archive.bin',
      mime: 'application/octet-stream',
      kind: 'file',
      dataUrl: 'data:application/octet-stream;base64,AAECAw=='
    } as unknown as import('@shared/ipc').ChatAttachment

    // A binary with no model-usable representation is FLAGGED (named) and the
    // turn is rejected before any session/provider side effect — never silently
    // dropped or serialized into garbage.
    await expect(chat.start('assistant', 'Inspect this file', {
      attachments: [binaryAttachment]
    })).rejects.toThrow(/archive\.bin.*can.t be sent|unsupported attachment/i)
  })
})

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
      return [...sessions.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, limit)
    },
    latestForWorkspace(workspace: WorkspaceId) {
      return [...sessions.values()]
        .filter((session) => session.workspace === workspace)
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
      list.push({ role: message.role, content: message.content })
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

function makeChat(store: SessionPersistence): ChatService {
  const bus = new EventBus()
  const sessions = new SessionService(null, bus, store)
  const memory = new MemoryService(null)
  const orchestrator: IOrchestrator = { run: async () => undefined }
  const config = { get: () => ({ approvalPolicy: 'confirm-destructive' }) }
  return new ChatService(config as never, orchestrator, memory, sessions, bus)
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
})

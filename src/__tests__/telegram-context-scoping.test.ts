import { afterEach, describe, expect, it } from 'vitest'
import { ChatService } from '../main/chat/ChatService'
import { SessionService } from '../main/chat/SessionService'
import { EventBus } from '../main/core/EventBus'
import { MemoryService } from '../main/memory/MemoryService'
import { TelegramBotService } from '../main/services/TelegramBridge'
import { defaultSettings } from '../shared/settings'
import type { Settings, DeepPartialSettings } from '../shared/settings'
import type { IChatService, IConfigService, IOrchestrator, SessionPersistence } from '../main/contracts'
import type { ChatAttachment, SessionEntry, SessionMessage, UsageStats, UsageSummary } from '@shared/ipc'
import type { WorkspaceId } from '@shared/types'

/**
 * Telegram PER-CHAT context isolation.
 *
 * The bug: `TelegramBridge.startTurn` called `chat.start('telegram', text)` with
 * NO `conversationId`, so ChatService keyed memory on the bare workspace string
 * `telegram`. Every chat and group therefore shared ONE memory window and ONE
 * rolling digest — the model saw other chats' turns (wrong-context, invented
 * answers) and that single unbounded scope hit compaction far sooner, which is
 * what made replies drift as the conversation grew. WhatsApp always scoped per
 * JID; Telegram now scopes per chat id the same way.
 *
 * Covered here: (1) the bridge actually passes `conversationId`, and (2) the
 * end-to-end effect — two chats keep isolated memory scopes and separate
 * persisted sessions, and nothing lands in the shared bare `telegram` scope.
 */

// ── Part 1: the bridge passes a per-chat conversationId ──────────────────────

function makeConfig(): IConfigService {
  const settings = defaultSettings()
  settings.telegram = { enabled: false, botToken: 'T', allowedChatIds: [], allowAll: true }
  return {
    get: () => settings,
    redacted: () => settings,
    save: (patch: DeepPartialSettings): Settings => {
      if (patch.telegram) Object.assign(settings.telegram, patch.telegram)
      return settings
    },
    lastChange: () => null
  }
}

interface StartCall {
  workspace: WorkspaceId
  text: string
  conversationId?: string
  attachments?: ChatAttachment[]
}

class RecordingChat implements IChatService {
  readonly calls: StartCall[] = []
  async start(
    workspace: WorkspaceId,
    text: string,
    opts?: { conversationId?: string; attachments?: ChatAttachment[] }
  ): Promise<{ taskId: string }> {
    this.calls.push({
      workspace,
      text,
      ...(opts?.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
      ...(opts?.attachments ? { attachments: opts.attachments } : {})
    })
    return { taskId: `task-${this.calls.length}` }
  }
  cancel(): void {}
  cancelWorkspace(): void {}
  isTaskActive(): boolean { return false }
  clearSessionMemory(): void {}
  resetConversation(): string {
    return 'reset'
  }
}

interface BridgeInternals {
  startTurn(chatId: number, text: string, attachments?: ChatAttachment[]): Promise<void>
  clearAllTasks(): void
}

const bridges: BridgeInternals[] = []

function makeBridge(): { internals: BridgeInternals; chat: RecordingChat } {
  const chat = new RecordingChat()
  const bridge = new TelegramBotService(makeConfig(), chat, new EventBus())
  const internals = bridge as unknown as BridgeInternals
  // Track so the per-task watchdog timers are torn down after each test.
  bridges.push(internals)
  return { internals, chat }
}

afterEach(() => {
  for (const b of bridges.splice(0)) b.clearAllTasks()
})

describe('TelegramBridge — per-chat conversation scoping', () => {
  it('passes the chat id as conversationId so memory is keyed telegram#<chatId>', async () => {
    const { internals, chat } = makeBridge()
    await internals.startTurn(4242, 'hello')
    expect(chat.calls).toHaveLength(1)
    expect(chat.calls[0]!.workspace).toBe('telegram')
    expect(chat.calls[0]!.conversationId).toBe('4242')
  })

  it('gives DIFFERENT chats different conversation ids (no shared scope)', async () => {
    const { internals, chat } = makeBridge()
    await internals.startTurn(111, 'from chat one')
    await internals.startTurn(222, 'from chat two')
    expect(chat.calls.map((c) => c.conversationId)).toEqual(['111', '222'])
  })

  it('handles a NEGATIVE chat id (a group/channel) without mangling it', async () => {
    const { internals, chat } = makeBridge()
    await internals.startTurn(-1001234567890, 'group message')
    expect(chat.calls[0]!.conversationId).toBe('-1001234567890')
  })

  it('still forwards attachments alongside the conversation id', async () => {
    const { internals, chat } = makeBridge()
    const att: ChatAttachment = { name: 'p.jpg', mime: 'image/jpeg', kind: 'image', dataUrl: 'data:image/jpeg;base64,QQ==' }
    await internals.startTurn(777, '[sent a photo]', [att])
    expect(chat.calls[0]!.conversationId).toBe('777')
    expect(chat.calls[0]!.attachments).toEqual([att])
  })
})

// ── Part 2: the end-to-end effect on memory + sessions ───────────────────────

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
        .filter((s) => !s.parentSessionId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit)
    },
    listChildren(parentSessionId) {
      return [...sessions.values()]
        .filter((s) => s.parentSessionId === parentSessionId)
        .sort((a, b) => a.createdAt - b.createdAt)
    },
    childIds(parentSessionId) {
      return [...sessions.values()].filter((s) => s.parentSessionId === parentSessionId).map((s) => s.id)
    },
    latestForWorkspace(workspace: WorkspaceId) {
      return [...sessions.values()]
        .filter((s) => s.workspace === workspace && !s.parentSessionId)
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
        currentMonth: { month: '2026-08', inputTokens: 0, outputTokens: 0, costUsd: 0, byWorkspace: [] },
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

describe('Telegram chat isolation (end-to-end memory + session effect)', () => {
  it('keeps two chats in SEPARATE memory scopes and out of the shared bare scope', async () => {
    const { chat, memory } = makeChatHarness(makeStore())

    await chat.start('telegram', 'chat one secret', { conversationId: '111' })
    await chat.start('telegram', 'chat two secret', { conversationId: '222' })

    const one = memory.recall('telegram#111').map((m) => m.content)
    const two = memory.recall('telegram#222').map((m) => m.content)

    expect(one).toContain('chat one secret')
    expect(one).not.toContain('chat two secret') // no cross-chat bleed
    expect(two).toContain('chat two secret')
    expect(two).not.toContain('chat one secret')
    // Nothing accumulates in the shared bare `telegram` scope any more.
    expect(memory.recall('telegram')).toHaveLength(0)
  })

  it('persists a separate session per chat and resumes it after a restart', async () => {
    const store = makeStore()
    await makeChatHarness(store).chat.start('telegram', 'one', { conversationId: '111' })
    await makeChatHarness(store).chat.start('telegram', 'two', { conversationId: '222' })
    expect(store.sessionCount()).toBe(2)
    expect(store.sessionForConversation('telegram#111')).toBeTruthy()
    expect(store.sessionForConversation('telegram#222')).toBeTruthy()
    expect(store.sessionForConversation('telegram#111')).not.toBe(store.sessionForConversation('telegram#222'))

    // A "restart" (fresh services, same store) resumes the SAME session per chat
    // instead of creating a merged/duplicate one.
    const restarted = makeChatHarness(store)
    await restarted.chat.start('telegram', 'one again', { conversationId: '111' })
    expect(store.sessionCount()).toBe(2)
  })

  it('resetConversation clears ONLY the chat that asked (reusing its session)', async () => {
    const { chat, memory } = makeChatHarness(makeStore())
    await chat.start('telegram', 'one', { conversationId: '111' })
    await chat.start('telegram', 'two', { conversationId: '222' })

    chat.resetConversation('telegram', '111')

    expect(memory.recall('telegram#111')).toHaveLength(0) // cleared
    expect(memory.recall('telegram#222').map((m) => m.content)).toContain('two') // untouched
  })
})

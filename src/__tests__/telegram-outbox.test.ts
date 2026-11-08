import { describe, expect, it } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { TelegramBotService } from '../main/services/TelegramBridge'
import { groupTelegramOutboundRows } from '../main/db/repositories/TelegramRepository'
import { defaultSettings } from '../shared/settings'
import type { Settings, DeepPartialSettings } from '../shared/settings'
import type { IChatService, IConfigService, TelegramPersistence } from '../main/contracts'

// ── Telegram durable relay outbox (F-12) ────────────────────────────────────
//
// The outbound retry path used to be in-memory only: a chunk that exhausted
// its 3 retries during a Telegram outage sat in a Map and was LOST on restart.
// The durable outbox persists each per-chat FIFO queue and restores it on
// start(), so a reply survives a restart mid-outage.

const CHAT_ID = 4242

function makeConfig(): IConfigService {
  const settings = defaultSettings()
  settings.telegram = { enabled: false, botToken: '', allowedChatIds: [], allowAll: false }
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

class FakeChat implements IChatService {
  async start(): Promise<{ taskId: string }> {
    return { taskId: 'task-tg-outbox' }
  }
  cancel(): void {}
  cancelWorkspace(): void {}
  isTaskActive(): boolean { return false }
  clearSessionMemory(): void {}
  resetConversation(): string { return 'reset' }
}

/** In-memory TelegramPersistence mirroring the repository's FIFO semantics. */
class FakeStore implements TelegramPersistence {
  readonly outbox = new Map<string, string[]>()
  listOutbound(): Array<{ chatId: string; texts: string[] }> {
    return [...this.outbox.entries()].map(([chatId, texts]) => ({ chatId, texts: [...texts] }))
  }
  replaceOutbound(chatId: string, texts: string[]): void {
    if (texts.length > 0) this.outbox.set(chatId, [...texts])
    else this.outbox.delete(chatId)
  }
}

function makeBridge(store?: TelegramPersistence | null): TelegramBotService {
  const bus = new EventBus()
  return new TelegramBotService(makeConfig(), new FakeChat(), bus, undefined, undefined, store)
}

describe('Telegram durable outbox', () => {
  it('groupTelegramOutboundRows folds ordered rows into isolated per-chat FIFO queues', () => {
    expect(
      groupTelegramOutboundRows([
        { chat_id: '111', text: 'first', position: 0 },
        { chat_id: '111', text: 'second', position: 1 },
        { chat_id: '222', text: 'other', position: 0 }
      ])
    ).toEqual([
      { chatId: '111', texts: ['first', 'second'] },
      { chatId: '222', texts: ['other'] }
    ])
  })

  it('groupTelegramOutboundRows does not merge queues belonging to different chats', () => {
    expect(
      groupTelegramOutboundRows([
        { chat_id: '222', text: 'two', position: 0 },
        { chat_id: '111', text: 'one', position: 0 }
      ])
    ).toEqual([
      { chatId: '222', texts: ['two'] },
      { chatId: '111', texts: ['one'] }
    ])
  })

  it('queues persist to the store and are restored on start() before any send', async () => {
    const store = new FakeStore()
    const bridge = makeBridge(store)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b = bridge as any
    // Simulate a chunk stranded by a mid-outage restart: sits in the store.
    store.outbox.set(String(CHAT_ID), ['stranded reply 1', 'stranded reply 2'])
    // start() must refuse early (telegram disabled in the fake config) — but
    // the restore runs BEFORE that guard, so the stranded chunks must land in
    // the in-memory outbox even when start() returns without a bot.
    await bridge.start()
    expect(b.outbox.get(CHAT_ID)).toEqual(['stranded reply 1', 'stranded reply 2'])
  })

  it('a queued chunk is written through to the store with FIFO position', () => {
    const store = new FakeStore()
    const bridge = makeBridge(store)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b = bridge as any
    b.queueOutbound(CHAT_ID, 'hello')
    b.queueOutbound(CHAT_ID, 'world')
    expect(store.outbox.get(String(CHAT_ID))).toEqual(['hello', 'world'])
  })

  it('restoreOutbox does not clobber chunks already queued in this process', () => {
    const store = new FakeStore()
    const bridge = makeBridge(store)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b = bridge as any
    b.outbox.set(CHAT_ID, ['already queued this run'])
    store.outbox.set(String(CHAT_ID), ['stale from store'])
    b.restoreOutbox()
    expect(b.outbox.get(CHAT_ID)).toEqual(['already queued this run'])
  })

  it('undeliverable chunks leave the store (empty rows can persist as deletion)', () => {
    const store = new FakeStore()
    const bridge = makeBridge(store)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b = bridge as any
    b.persistOutboxChat(CHAT_ID)
    expect(store.outbox.has(String(CHAT_ID))).toBe(false)
  })

  it('no store wired: restoreOutbox is a no-op and queueing stays in-memory', () => {
    const bridge = makeBridge(null)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b = bridge as any
    b.queueOutbound(CHAT_ID, 'in memory only')
    expect(b.outbox.get(CHAT_ID)).toEqual(['in memory only'])
    expect(() => b.restoreOutbox()).not.toThrow()
  })
})

/**
 * WhatsApp OFFLINE inbound delivery (the "nothing ever syncs on boot" bug).
 *
 * Baileys tags a `messages.upsert` batch 'notify' for a LIVE message and
 * 'append' for one the server had QUEUED while we were offline
 * (messages-recv.js: `upsertMessage(msg, node.attrs.offline ? 'append' :
 * 'notify')`). The bridge used to `return` on anything that wasn't 'notify', so
 * EVERY message that arrived while the app was closed — or while the socket was
 * down — was silently discarded: the workspace never updated on restart and the
 * people who messaged meanwhile never got a reply.
 *
 * These tests pin the fixed contract: an 'append' batch is ingested (persisted,
 * broadcast, deduped) and its missed DMs are queued for the bounded catch-up.
 */
import { describe, it, expect, vi } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { WhatsAppBridge } from '../main/services/WhatsAppBridge'
import { defaultSettings } from '../shared/settings'
import type { Settings, DeepPartialSettings } from '../shared/settings'
import type { WhatsAppContact, WhatsAppDeadLetter, WhatsAppMessage } from '../shared/types'
import type { IChatService, IConfigService, WhatsAppPersistence } from '../main/contracts'

const DM = '15551234567@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'

class FakeStore implements WhatsAppPersistence {
  contacts = new Map<string, WhatsAppContact>()
  messages: WhatsAppMessage[] = []
  /** wa_id dedup key set, mirroring the real UNIQUE(jid, wa_id). */
  seen = new Set<string>()
  upsertContact(c: WhatsAppContact): void {
    this.contacts.set(c.jid, { ...c })
  }
  listContacts(): WhatsAppContact[] {
    return [...this.contacts.values()]
  }
  insertMessage(m: WhatsAppMessage, waId?: string | null): boolean {
    if (waId) {
      const key = `${m.jid}|${waId}`
      if (this.seen.has(key)) return false
      this.seen.add(key)
    }
    this.messages.push({ ...m })
    return true
  }
  listMessages(jid: string): WhatsAppMessage[] {
    return this.messages.filter((m) => m.jid === jid)
  }
  historyAnchors(): Array<{ jid: string; waId: string; fromMe: boolean; createdAt: number; count: number }> {
    return []
  }
  listOutbound(): Array<{ jid: string; texts: string[] }> {
    return []
  }
  replaceOutbound(): void {}
  insertDeadLetter(): void {}
  listDeadLetters(): WhatsAppDeadLetter[] {
    return []
  }
  clearAll(): void {}
}

function makeConfig(): IConfigService {
  const settings = defaultSettings()
  settings.whatsapp = { ...settings.whatsapp, enabled: false, autoReply: true, allowedJids: [], allowAll: true }
  return {
    get: () => settings,
    redacted: () => settings,
    save: (p: DeepPartialSettings): Settings => {
      if (p.whatsapp) Object.assign(settings.whatsapp, p.whatsapp)
      return settings
    },
    lastChange: () => null
  }
}

const noopChat: IChatService = {
  async start() {
    return { taskId: 't' }
  },
  cancel() {},
  cancelWorkspace() {},
  clearSessionMemory() {},
  resetConversation() {
    return 'r'
  },
  openVoiceSession() {}
} as unknown as IChatService

/** One Baileys-shaped message node. */
function msg(opts: { jid: string; id: string; text: string; fromMe?: boolean; tsSec: number; participant?: string }): unknown {
  return {
    key: { remoteJid: opts.jid, id: opts.id, fromMe: opts.fromMe ?? false, participant: opts.participant },
    message: { conversation: opts.text },
    messageTimestamp: opts.tsSec,
    pushName: 'Tester'
  }
}

const nowSec = (): number => Math.floor(Date.now() / 1000)

interface Internals {
  onMessages: (payload: unknown) => void
  scheduleCatchup: () => void
  runCatchup: () => void
  enqueue: (jid: string, text: string, m?: unknown) => void
}

describe('WhatsApp offline (append) inbound delivery', () => {
  it('ingests a queued offline batch instead of dropping it, and broadcasts it to the workspace', async () => {
    const store = new FakeStore()
    const bus = new EventBus()
    const seen: WhatsAppMessage[] = []
    bus.on('whatsapp:message', (m) => seen.push(m as WhatsAppMessage))
    const bridge = new WhatsAppBridge(makeConfig(), noopChat, bus, store)
    await bridge.start()
    const b = bridge as unknown as Internals
    // Suppress the debounced catch-up timer for this assertion.
    vi.spyOn(b, 'scheduleCatchup').mockImplementation(() => {})

    b.onMessages({
      type: 'append',
      messages: [msg({ jid: DM, id: 'OFF1', text: 'you there?', tsSec: nowSec() - 60 })]
    })

    // Persisted with the REAL message time (not the reconnect time)…
    expect(store.listMessages(DM)).toHaveLength(1)
    expect(store.listMessages(DM)[0]?.text).toBe('you there?')
    expect(store.listMessages(DM)[0]?.direction).toBe('inbound')
    // …and pushed to the open conversation view.
    expect(seen.map((m) => m.text)).toContain('you there?')
    await bridge.stop()
  })

  it('replies to a DM missed while offline through the bounded catch-up path', async () => {
    const store = new FakeStore()
    const bridge = new WhatsAppBridge(makeConfig(), noopChat, new EventBus(), store)
    await bridge.start()
    const b = bridge as unknown as Internals
    const enqueue = vi.spyOn(b, 'enqueue').mockImplementation(() => {})
    vi.spyOn(b, 'scheduleCatchup').mockImplementation(() => {})

    b.onMessages({ type: 'append', messages: [msg({ jid: DM, id: 'OFF2', text: 'ping', tsSec: nowSec() - 120 })] })
    b.runCatchup()

    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(enqueue.mock.calls[0]?.[0]).toBe(DM)
    expect(enqueue.mock.calls[0]?.[1]).toBe('ping')
    await bridge.stop()
  })

  it('does not answer an offline message the owner already replied to', async () => {
    const store = new FakeStore()
    const bridge = new WhatsAppBridge(makeConfig(), noopChat, new EventBus(), store)
    await bridge.start()
    const b = bridge as unknown as Internals
    const enqueue = vi.spyOn(b, 'enqueue').mockImplementation(() => {})
    vi.spyOn(b, 'scheduleCatchup').mockImplementation(() => {})

    const t = nowSec()
    b.onMessages({
      type: 'append',
      messages: [
        msg({ jid: DM, id: 'OFF3', text: 'are you free?', tsSec: t - 300 }),
        // The owner answered from their own phone AFTER it — nothing to catch up.
        msg({ jid: DM, id: 'OFF4', text: 'yes, calling now', tsSec: t - 120, fromMe: true })
      ]
    })
    b.runCatchup()

    expect(enqueue).not.toHaveBeenCalled()
    await bridge.stop()
  })

  it('stores offline GROUP messages for context but never late-replies to them', async () => {
    const store = new FakeStore()
    const bridge = new WhatsAppBridge(makeConfig(), noopChat, new EventBus(), store)
    await bridge.start()
    const b = bridge as unknown as Internals
    const enqueue = vi.spyOn(b, 'enqueue').mockImplementation(() => {})
    vi.spyOn(b, 'scheduleCatchup').mockImplementation(() => {})

    b.onMessages({
      type: 'append',
      messages: [
        msg({ jid: GROUP, id: 'G1', text: 'standup at 10', tsSec: nowSec() - 90, participant: DM })
      ]
    })
    b.runCatchup()

    const stored = store.listMessages(GROUP)
    expect(stored).toHaveLength(1)
    // Group lines stay sender-attributed so the agent knows who said what.
    expect(stored[0]?.text).toContain('standup at 10')
    expect(enqueue).not.toHaveBeenCalled()
    await bridge.stop()
  })

  it('deduplicates a message re-delivered by a later sync (no duplicate row, no second reply)', async () => {
    const store = new FakeStore()
    const bridge = new WhatsAppBridge(makeConfig(), noopChat, new EventBus(), store)
    await bridge.start()
    const b = bridge as unknown as Internals
    const enqueue = vi.spyOn(b, 'enqueue').mockImplementation(() => {})
    vi.spyOn(b, 'scheduleCatchup').mockImplementation(() => {})

    const batch = { type: 'append', messages: [msg({ jid: DM, id: 'DUP1', text: 'hello?', tsSec: nowSec() - 30 })] }
    b.onMessages(batch)
    b.onMessages(batch) // the server re-delivers the same id on the next reconnect
    b.runCatchup()

    expect(store.listMessages(DM)).toHaveLength(1)
    expect(enqueue).toHaveBeenCalledTimes(1)
    await bridge.stop()
  })

  it('still ignores batch kinds that carry no deliverable message', async () => {
    const store = new FakeStore()
    const bridge = new WhatsAppBridge(makeConfig(), noopChat, new EventBus(), store)
    await bridge.start()
    const b = bridge as unknown as Internals

    b.onMessages({ type: 'replace', messages: [msg({ jid: DM, id: 'R1', text: 'edited', tsSec: nowSec() })] })

    expect(store.listMessages(DM)).toHaveLength(0)
    await bridge.stop()
  })
})

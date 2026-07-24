/**
 * WhatsApp thinking→response swap. On an auto-reply turn the bridge posts a
 * "💭 Thinking…" placeholder and, when the turn completes, EDITS that same
 * message into the final reply (one message that turns from thinking into the
 * answer). If editing fails it deletes the placeholder and sends normally; an
 * empty reply removes the placeholder. Driven headlessly via the real inbound
 * entry point + a fake CONNECTED socket capturing send/edit/delete.
 */
import { describe, it, expect } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { WhatsAppBridge } from '../main/services/WhatsAppBridge'
import { defaultSettings } from '../shared/settings'
import type { Settings, DeepPartialSettings } from '../shared/settings'
import type { WhatsAppContact, WhatsAppDeadLetter, WhatsAppMessage } from '../shared/types'
import type { IChatService, IConfigService, WhatsAppPersistence } from '../main/contracts'

const JID = '15551230000@s.whatsapp.net'

class FakeStore implements WhatsAppPersistence {
  contacts = new Map<string, WhatsAppContact>()
  messages: WhatsAppMessage[] = []
  outbox = new Map<string, string[]>()
  deadLetters: WhatsAppDeadLetter[] = []
  upsertContact(c: WhatsAppContact): void { this.contacts.set(c.jid, { ...c }) }
  listContacts(): WhatsAppContact[] { return [...this.contacts.values()] }
  insertMessage(m: WhatsAppMessage): boolean { this.messages.push({ ...m }); return true }
  listMessages(jid: string): WhatsAppMessage[] { return this.messages.filter((m) => m.jid === jid) }
  historyAnchors(): Array<{ jid: string; waId: string; fromMe: boolean; createdAt: number; count: number }> { return [] }
  listOutbound(): Array<{ jid: string; texts: string[] }> { return [...this.outbox.entries()].map(([jid, texts]) => ({ jid, texts: [...texts] })) }
  replaceOutbound(jid: string, texts: string[]): void { if (texts.length) this.outbox.set(jid, [...texts]); else this.outbox.delete(jid) }
  insertDeadLetter(e: { jid: string; text: string; reason: string; attempts: number }): void { this.deadLetters.push({ ...e, createdAt: Date.now() }) }
  listDeadLetters(): WhatsAppDeadLetter[] { return [...this.deadLetters] }
  clearAll(): void { this.contacts.clear(); this.messages.length = 0; this.outbox.clear(); this.deadLetters.length = 0 }
}

function makeConfig(): IConfigService {
  const settings = defaultSettings()
  settings.whatsapp = { ...settings.whatsapp, enabled: false, autoReply: true, allowedJids: [], allowAll: true }
  return {
    get: () => settings,
    redacted: () => settings,
    save: (p: DeepPartialSettings): Settings => { if (p.whatsapp) Object.assign(settings.whatsapp, p.whatsapp); return settings },
    lastChange: () => null
  }
}

/** Fake chat: emits an optional text_delta then a terminal done for each turn. */
class FakeChat implements IChatService {
  private seq = 0
  constructor(private readonly bus: EventBus, private readonly reply: () => string) {}
  async start(_ws: string, _text: string, _opts?: { conversationId?: string }): Promise<{ taskId: string }> {
    const taskId = `t${++this.seq}`
    const text = this.reply()
    setTimeout(() => {
      if (text) this.bus.emit('agent:event', { type: 'text_delta', taskId, text })
      this.bus.emit('agent:event', { type: 'done', taskId, reason: 'end_turn' })
    }, 0)
    return { taskId }
  }
  cancel(): void {}
  cancelWorkspace(): void {}
  clearSessionMemory(): void {}
  resetConversation(): string { return 'r' }
  openVoiceSession(): void {}
}

interface SentCall { jid: string; content: Record<string, unknown> }
function makeFakeSock(opts?: { failEdit?: boolean }): { calls: SentCall[]; sock: unknown } {
  const calls: SentCall[] = []
  let n = 0
  return {
    calls,
    sock: {
      async sendMessage(jid: string, content: Record<string, unknown>) {
        calls.push({ jid, content })
        if (opts?.failEdit && content.edit) throw new Error('edit unsupported')
        return { key: { id: `k${++n}`, remoteJid: jid, fromMe: true } }
      },
      async sendPresenceUpdate() {}
    }
  }
}

/** Wire a fake socket into the bridge as if it were paired + connected. */
function connect(bridge: WhatsAppBridge, sock: unknown): void {
  const b = bridge as unknown as { sock: unknown; statusValue: string; me: { jid: string; name: string } }
  b.sock = sock
  b.statusValue = 'connected'
  b.me = { jid: 'me@s.whatsapp.net', name: 'Me' }
}

async function deliver(bridge: WhatsAppBridge, jid: string, text = 'hi'): Promise<void> {
  const b = bridge as unknown as { onMessages: (u: unknown) => void; lanes: Map<string, Promise<void>> }
  b.onMessages({ type: 'notify', messages: [{ key: { remoteJid: jid, fromMe: false, id: `m${Math.random()}` }, message: { conversation: text }, pushName: 'T' }] })
  const lane = b.lanes.get(jid)
  if (lane) await lane
}

async function waitFor(pred: () => boolean, tries = 80): Promise<void> {
  for (let i = 0; i < tries && !pred(); i++) await new Promise((r) => setTimeout(r, 20))
}

const txt = (c: SentCall): unknown => c.content.text

describe('WhatsApp thinking → response', () => {
  it('posts a placeholder then EDITS it into the final reply (exactly one final message)', async () => {
    const bus = new EventBus()
    const { calls, sock } = makeFakeSock()
    const bridge = new WhatsAppBridge(makeConfig(), new FakeChat(bus, () => 'Hello world') as unknown as IChatService, bus, new FakeStore())
    await bridge.start()
    connect(bridge, sock)

    await deliver(bridge, JID)
    await waitFor(() => calls.some((c) => c.content.edit))

    expect(txt(calls[0]!)).toBe('💭 Thinking…') // placeholder first
    const edit = calls.find((c) => c.content.edit)
    expect(edit?.content.text).toBe('Hello world') // reply edits the placeholder
    expect(calls.filter((c) => txt(c) === 'Hello world').length).toBe(1) // no duplicate send
    await bridge.stop()
  })

  it('falls back to delete + plain send when editing fails', async () => {
    const bus = new EventBus()
    const { calls, sock } = makeFakeSock({ failEdit: true })
    const bridge = new WhatsAppBridge(makeConfig(), new FakeChat(bus, () => 'Answer') as unknown as IChatService, bus, new FakeStore())
    await bridge.start()
    connect(bridge, sock)

    await deliver(bridge, JID)
    await waitFor(() => calls.some((c) => c.content.delete) && calls.some((c) => txt(c) === 'Answer' && !c.content.edit))

    expect(calls.some((c) => c.content.delete)).toBe(true) // placeholder removed
    expect(calls.some((c) => txt(c) === 'Answer' && !c.content.edit)).toBe(true) // sent normally
    await bridge.stop()
  })

  it('deletes the placeholder when the turn produces no text', async () => {
    const bus = new EventBus()
    const { calls, sock } = makeFakeSock()
    const bridge = new WhatsAppBridge(makeConfig(), new FakeChat(bus, () => '') as unknown as IChatService, bus, new FakeStore())
    await bridge.start()
    connect(bridge, sock)

    await deliver(bridge, JID)
    await waitFor(() => calls.some((c) => c.content.delete))

    expect(txt(calls[0]!)).toBe('💭 Thinking…')
    expect(calls.some((c) => c.content.delete)).toBe(true)
    expect(calls.some((c) => typeof txt(c) === 'string' && txt(c) !== '💭 Thinking…')).toBe(false)
    await bridge.stop()
  })
})

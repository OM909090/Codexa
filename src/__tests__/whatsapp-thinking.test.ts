/**
 * WhatsApp thinking→response swap. On an auto-reply turn the bridge posts a
 * "💭 Thinking…" placeholder and, when the turn completes, EDITS that same
 * message into the final reply (one message that turns from thinking into the
 * answer). If editing fails it sends the reply normally; an empty reply leaves
 * the placeholder untouched.
 *
 * Driven headlessly via the real inbound entry point (`onInbound`) + a FAKE
 * whatsapp-mcp runtime capturing every send (with its optional `editId`). The
 * transport is now the Go bridge's REST `/api/send` (which returns the sent id
 * and accepts an `edit_id`), not a Baileys socket — so the fake models that.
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
  isTaskActive(): boolean { return false }
  clearSessionMemory(): void {}
  resetConversation(): string { return 'r' }
}

interface SendCall { recipient: string; message?: string; mediaPath?: string; editId?: string }

/** A fake whatsapp-mcp runtime that records every send. `failEdit` makes any
 *  edit (a send carrying `editId`) fail, so the bridge falls back to a plain send. */
function makeFakeRuntime(opts?: { failEdit?: boolean }): { calls: SendCall[]; runtime: unknown } {
  const calls: SendCall[] = []
  let n = 0
  const runtime = {
    isRunning: () => true,
    messagesDbPath: '/tmp/none.db',
    serverDir: '/tmp',
    apiBaseUrl: 'http://127.0.0.1:0/api',
    async start() { return { ok: true } },
    async stop() {},
    async wipe() {},
    async send(o: SendCall) {
      calls.push({ ...o })
      if (opts?.failEdit && o.editId) return { ok: false, message: 'edit unsupported' }
      return { ok: true, id: `k${++n}`, message: 'ok' }
    },
    async download() { return null },
    async groupInfo() { return null }
  }
  return { calls, runtime }
}

/** Wire a fake runtime into the bridge as if it were paired + connected. */
function connect(bridge: WhatsAppBridge, runtime: unknown): void {
  const b = bridge as unknown as { runtime: unknown; statusValue: string; me: { jid: string; name: string } }
  b.runtime = runtime
  b.statusValue = 'connected'
  b.me = { jid: 'me@s.whatsapp.net', name: 'Me' }
}

function inbound(jid: string, text: string): Record<string, unknown> {
  return {
    type: 'message', id: `m${Math.random()}`, chatJid: jid, sender: jid, senderUser: jid.split('@')[0],
    senderName: 'T', fromMe: false, isGroup: false, chatName: '', content: text, timestamp: Date.now(),
    mediaType: '', filename: '', mentions: []
  }
}

async function deliver(bridge: WhatsAppBridge, jid: string, text = 'hi'): Promise<void> {
  const b = bridge as unknown as { onInbound: (u: unknown) => void; lanes: Map<string, Promise<void>> }
  b.onInbound(inbound(jid, text))
  const lane = b.lanes.get(jid)
  if (lane) await lane
}

async function waitFor(pred: () => boolean, tries = 80): Promise<void> {
  for (let i = 0; i < tries && !pred(); i++) await new Promise((r) => setTimeout(r, 20))
}

describe('WhatsApp thinking → response', () => {
  it('posts a placeholder then EDITS it into the final reply (exactly one final message)', async () => {
    const bus = new EventBus()
    const { calls, runtime } = makeFakeRuntime()
    const bridge = new WhatsAppBridge(makeConfig(), new FakeChat(bus, () => 'Hello world') as unknown as IChatService, bus, new FakeStore())
    await bridge.start()
    connect(bridge, runtime)

    await deliver(bridge, JID)
    await waitFor(() => calls.some((c) => c.editId))

    expect(calls[0]?.message).toBe('💭 Thinking…') // placeholder first
    const edit = calls.find((c) => c.editId)
    expect(edit?.message).toBe('Hello world') // reply edits the placeholder
    expect(calls.filter((c) => c.message === 'Hello world').length).toBe(1) // no duplicate send
    await bridge.stop()
  })

  it('falls back to a plain send when editing fails', async () => {
    const bus = new EventBus()
    const { calls, runtime } = makeFakeRuntime({ failEdit: true })
    const bridge = new WhatsAppBridge(makeConfig(), new FakeChat(bus, () => 'Answer') as unknown as IChatService, bus, new FakeStore())
    await bridge.start()
    connect(bridge, runtime)

    await deliver(bridge, JID)
    await waitFor(() => calls.some((c) => c.message === 'Answer' && !c.editId))

    expect(calls.some((c) => c.editId)).toBe(true) // an edit was attempted
    expect(calls.some((c) => c.message === 'Answer' && !c.editId)).toBe(true) // then sent normally
    await bridge.stop()
  })

  it('leaves only the placeholder when the turn produces no text', async () => {
    const bus = new EventBus()
    const { calls, runtime } = makeFakeRuntime()
    const bridge = new WhatsAppBridge(makeConfig(), new FakeChat(bus, () => '') as unknown as IChatService, bus, new FakeStore())
    await bridge.start()
    connect(bridge, runtime)

    await deliver(bridge, JID)
    await new Promise((r) => setTimeout(r, 100))

    expect(calls[0]?.message).toBe('💭 Thinking…')
    expect(calls.some((c) => c.editId)).toBe(false) // no edit issued
    expect(calls.filter((c) => c.message && c.message !== '💭 Thinking…').length).toBe(0) // no reply text sent
    await bridge.stop()
  })
})

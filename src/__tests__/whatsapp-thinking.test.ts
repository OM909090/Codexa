/**
 * WhatsApp thinking→response swap. On an auto-reply turn the bridge posts a
 * "💭 Thinking…" placeholder and, when the turn completes, withdraws it and
 * sends the final reply as a QUOTE of the triggering message — the Go edit
 * branch builds a plain edit and drops any quote, so the edit path is only
 * used when no triggering message is known (Item 6 (e)). If editing fails it
 * sends the reply normally; an empty reply withdraws the placeholder and
 * sends nothing.
 *
 * Driven headlessly via the real inbound entry point (`onInbound`) + a FAKE
 * whatsapp-mcp runtime capturing every send (with its optional `editId` /
 * `replyTo`) and every placeholder revoke. The transport is now the Go
 * bridge's REST `/api/send` (which returns the sent id and accepts an
 * `edit_id`), not a Baileys socket — so the fake models that.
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

interface SendCall { recipient: string; message?: string; mediaPath?: string; editId?: string; replyTo?: string }

/** A fake whatsapp-mcp runtime that records every send (with its optional
 *  `editId` / `replyTo`) and every placeholder revoke. `failEdit` makes any
 *  edit (a send carrying `editId`) fail, so the bridge falls back to a plain send. */
function makeFakeRuntime(opts?: { failEdit?: boolean }): { calls: SendCall[]; revokes: Array<{ jid: string; id: string }>; runtime: unknown } {
  const calls: SendCall[] = []
  const revokes: Array<{ jid: string; id: string }> = []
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
    async revoke(jid: string, id: string) {
      revokes.push({ jid, id })
      return { ok: true }
    },
    async download() { return null },
    async groupInfo() { return null }
  }
  return { calls, revokes, runtime }
}

/** Wire a fake runtime into the bridge as if it were paired + connected. */
function connect(bridge: WhatsAppBridge, runtime: unknown): void {
  const b = bridge as unknown as { runtime: unknown; statusValue: string; me: { jid: string; name: string } }
  b.runtime = runtime
  b.statusValue = 'connected'
  b.me = { jid: 'me@s.whatsapp.net', name: 'Me' }
}

function inbound(jid: string, text: string, id = `m${Math.random()}`): Record<string, unknown> {
  return {
    type: 'message', id, chatJid: jid, sender: jid, senderUser: jid.split('@')[0],
    senderName: 'T', fromMe: false, isGroup: false, chatName: '', content: text, timestamp: Date.now(),
    mediaType: '', filename: '', mentions: []
  }
}

async function deliver(bridge: WhatsAppBridge, jid: string, text = 'hi', id?: string): Promise<string> {
  const mid = id ?? `m${Math.random()}`
  const b = bridge as unknown as { onInbound: (u: unknown) => void; lanes: Map<string, Promise<void>> }
  b.onInbound(inbound(jid, text, mid))
  const lane = b.lanes.get(jid)
  if (lane) await lane
  return mid
}

async function waitFor(pred: () => boolean, tries = 80): Promise<void> {
  for (let i = 0; i < tries && !pred(); i++) await new Promise((r) => setTimeout(r, 20))
}

describe('WhatsApp thinking → response', () => {
  it('posts a placeholder then sends the final reply quoted to the triggering message (exactly one final message)', async () => {
    const bus = new EventBus()
    const { calls, revokes, runtime } = makeFakeRuntime()
    const bridge = new WhatsAppBridge(makeConfig(), new FakeChat(bus, () => 'Hello world') as unknown as IChatService, bus, new FakeStore())
    await bridge.start()
    connect(bridge, runtime)

    const mid = await deliver(bridge, JID)
    await waitFor(() => calls.some((c) => c.message === 'Hello world'))

    expect(calls[0]?.message).toBe('💭 Thinking…') // placeholder first
    expect(calls.some((c) => c.editId)).toBe(false) // never edited: the Go edit branch drops quotes
    const reply = calls.find((c) => c.message === 'Hello world')
    expect(reply?.replyTo).toBe(mid) // quoted to the triggering message
    expect(calls.filter((c) => c.message === 'Hello world').length).toBe(1) // no duplicate send
    expect(revokes).toEqual([{ jid: JID, id: 'k1' }]) // placeholder withdrawn once
    await bridge.stop()
  })

  it('falls back to a plain send when editing fails', async () => {
    const bus = new EventBus()
    const { calls, runtime } = makeFakeRuntime({ failEdit: true })
    const bridge = new WhatsAppBridge(makeConfig(), new FakeChat(bus, () => 'Answer') as unknown as IChatService, bus, new FakeStore())
    await bridge.start()
    connect(bridge, runtime)

    // No triggering message id: deliverReply takes the edit path (not the
    // quote path), so the failed edit + plain-send fallback is exercised.
    await deliver(bridge, JID, 'hi', '')
    await waitFor(() => calls.some((c) => c.message === 'Answer' && !c.editId))

    expect(calls.some((c) => c.editId)).toBe(true) // an edit was attempted
    expect(calls.some((c) => c.message === 'Answer' && !c.editId)).toBe(true) // then sent normally
    await bridge.stop()
  })

  it('withdraws the placeholder when the turn produces no text', async () => {
    const bus = new EventBus()
    const { calls, revokes, runtime } = makeFakeRuntime()
    const bridge = new WhatsAppBridge(makeConfig(), new FakeChat(bus, () => '') as unknown as IChatService, bus, new FakeStore())
    await bridge.start()
    connect(bridge, runtime)

    await deliver(bridge, JID)
    await new Promise((r) => setTimeout(r, 100))

    expect(calls[0]?.message).toBe('💭 Thinking…')
    expect(calls.some((c) => c.editId)).toBe(false) // no edit issued
    expect(calls.filter((c) => c.message && c.message !== '💭 Thinking…').length).toBe(0) // no reply text sent
    expect(revokes).toEqual([{ jid: JID, id: 'k1' }]) // placeholder withdrawn, not left in the chat
    await bridge.stop()
  })
})

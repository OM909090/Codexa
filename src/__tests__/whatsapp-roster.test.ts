/**
 * WhatsApp group roster/session awareness: the bridge captures group
 * participants (name + phone + admin) from group metadata and exposes them via
 * groupInfo(); the whatsapp_group_info tool formats that roster for the agent.
 */
import { describe, it, expect } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { WhatsAppBridge } from '../main/services/WhatsAppBridge'
import { createMessagingTools, type WhatsAppMediaSender, type TelegramMediaSender } from '../main/agent/tools/builtin/MessagingTools'
import { PathValidator } from '../main/security/PathValidator'
import { defaultSettings } from '../shared/settings'
import type { Settings, DeepPartialSettings } from '../shared/settings'
import type { WhatsAppContact, WhatsAppDeadLetter, WhatsAppMessage } from '../shared/types'
import type { IChatService, IConfigService, WhatsAppPersistence } from '../main/contracts'

const GROUP = '120363000000000000@g.us'
const SIG = new AbortController().signal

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
  listOutbound(): Array<{ jid: string; texts: string[] }> { return [] }
  replaceOutbound(): void {}
  insertDeadLetter(): void {}
  listDeadLetters(): WhatsAppDeadLetter[] { return [] }
  clearAll(): void {}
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

const noopChat: IChatService = {
  async start() { return { taskId: 't' } },
  cancel() {}, cancelWorkspace() {}, clearSessionMemory() {}, resetConversation() { return 'r' }, openVoiceSession() {}
} as unknown as IChatService

describe('WhatsAppBridge group roster capture', () => {
  it('captures participants (name + phone + admin) and exposes them via groupInfo', async () => {
    const bridge = new WhatsAppBridge(makeConfig(), noopChat, new EventBus(), new FakeStore())
    await bridge.start()
    const b = bridge as unknown as { ingestGroups: (l: unknown[]) => void }
    b.ingestGroups([
      {
        id: GROUP,
        subject: 'Project Team',
        size: 3,
        participants: [
          { id: '919876543210@s.whatsapp.net', admin: 'superadmin' },
          { id: '15551234567@s.whatsapp.net' },
          { id: '447700900000@s.whatsapp.net', admin: 'admin' }
        ]
      }
    ])

    const info = bridge.groupInfo(GROUP)
    expect(info?.subject).toBe('Project Team')
    expect(info?.count).toBe(3)
    expect(info?.participants).toHaveLength(3)
    const alice = info?.participants.find((p) => p.phone === '919876543210')
    expect(alice?.admin).toBe(true)
    expect(info?.participants.find((p) => p.phone === '15551234567')?.admin).toBe(false)
    // A non-group jid yields null.
    expect(bridge.groupInfo('15551234567@s.whatsapp.net')).toBeNull()
    await bridge.stop()
  })
})

describe('whatsapp_group_info tool', () => {
  const tgStub = { isConnected: () => false } as unknown as TelegramMediaSender

  function toolFor(wa: Partial<WhatsAppMediaSender>) {
    const full = { isConnected: () => true, findContacts: () => [], async sendMessage() { return true }, async sendMedia() {}, ...wa } as WhatsAppMediaSender
    const tools = createMessagingTools(full, tgStub, new PathValidator())
    const t = tools.find((x) => x.name === 'whatsapp_group_info')
    if (!t) throw new Error('tool missing')
    return t
  }

  it('formats the roster with names + numbers for the current group', async () => {
    const tool = toolFor({
      groupInfo: () => ({
        jid: GROUP,
        subject: 'Team',
        count: 2,
        participants: [
          { jid: 'a', name: 'Alice', phone: '919876543210', admin: true },
          { jid: 'b', name: 'Bob', phone: '15551234567' }
        ]
      })
    })
    const res = await tool.run({ __conversationId: GROUP }, SIG)
    expect(res.isError).toBeUndefined()
    expect(res.text).toContain('Group "Team" — 2 participants')
    expect(res.text).toContain('Alice — @919876543210 (admin)')
    expect(res.text).toContain('Bob — @15551234567')
  })

  it('rejects a non-group jid', async () => {
    const tool = toolFor({ groupInfo: () => null })
    const res = await tool.run({ __conversationId: '15551234567@s.whatsapp.net' }, SIG)
    expect(res.isError).toBe(true)
  })
})

import { describe, it, expect } from 'vitest'
import { createMessagingTools, type WhatsAppMediaSender, type TelegramMediaSender } from '../main/agent/tools/builtin/MessagingTools'
import type { PathValidator } from '../main/security/PathValidator'
import type { ToolResult } from '../main/contracts'

/**
 * whatsapp_send_media recipient resolution: an explicit `to` that is a contact
 * NAME (or phone) must resolve to a JID via the same path as whatsapp_send_message
 * (resolveWaRecipient), so "send it to John" works — not only a bare JID. A JID
 * `to` is used directly with no lookup; an ambiguous/unknown name refuses without
 * sending.
 */
const SIG = new AbortController().signal
const tg = { isConnected: () => false } as unknown as TelegramMediaSender
const fakePaths = { validate: (p: string) => p } as unknown as PathValidator
const DATA = 'data:text/plain;base64,QQ=='

function mediaTool(over: Partial<WhatsAppMediaSender>) {
  const calls: Array<{ jid: string; opts: { type: string; source: string } }> = []
  const wa = {
    isConnected: () => true,
    findContacts: () => [],
    async sendMessage() {
      return true
    },
    async sendMedia(jid: string, opts: { type: string; source: string }) {
      calls.push({ jid, opts })
    },
    ...over
  } as WhatsAppMediaSender
  const t = createMessagingTools(wa, tg, fakePaths).find((x) => x.name === 'whatsapp_send_media')
  if (!t) throw new Error('whatsapp_send_media missing')
  return { run: (i: Record<string, unknown>): Promise<ToolResult> => t.run(i, SIG), calls }
}

describe('whatsapp_send_media — recipient name resolution', () => {
  it('resolves a contact NAME to a JID via findContacts, then sends to that JID', async () => {
    const { run, calls } = mediaTool({ findContacts: (q) => (q === 'John' ? [{ jid: '999@s.whatsapp.net', name: 'John' }] : []) })
    const res = await run({ type: 'document', source: DATA, to: 'John' })
    expect(res.isError).toBeUndefined()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.jid).toBe('999@s.whatsapp.net')
  })

  it('uses a JID `to` directly (never searches contacts)', async () => {
    const { run, calls } = mediaTool({
      findContacts: () => {
        throw new Error('must not search when given a JID')
      }
    })
    const res = await run({ type: 'document', source: DATA, to: '123@s.whatsapp.net' })
    expect(res.isError).toBeUndefined()
    expect(calls[0]!.jid).toBe('123@s.whatsapp.net')
  })

  it('refuses an AMBIGUOUS name (multiple matches) without sending', async () => {
    const { run, calls } = mediaTool({
      findContacts: () => [
        { jid: 'a@s.whatsapp.net', name: 'John A' },
        { jid: 'b@s.whatsapp.net', name: 'John B' }
      ]
    })
    const res = await run({ type: 'document', source: DATA, to: 'John' })
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/multiple contacts/i)
    expect(calls).toHaveLength(0)
  })

  it('refuses an UNKNOWN name without sending', async () => {
    const { run, calls } = mediaTool({ findContacts: () => [] })
    const res = await run({ type: 'document', source: DATA, to: 'Nobody' })
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/no whatsapp contact matches/i)
    expect(calls).toHaveLength(0)
  })
})

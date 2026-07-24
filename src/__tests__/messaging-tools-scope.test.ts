import { describe, it, expect } from 'vitest'
import { createMessagingTools, type WhatsAppMediaSender, type TelegramMediaSender } from '../main/agent/tools/builtin/MessagingTools'
import type { PathValidator } from '../main/security/PathValidator'
import type { WorkspaceId } from '@shared/types'

/**
 * Gateway-only routing (audit finding #1). The owner's trusted workspaces
 * (assistant/code/telegram) must NOT hold direct WhatsApp/Telegram send tools —
 * they can only reach a channel through the `message_agent` relay, which wakes
 * that channel's gateway agent. Only the `whatsapp` workspace may send WhatsApp;
 * only the `telegram` workspace may send Telegram. This test locks that in so a
 * future edit can't silently re-grant a cross-channel send and let an agent
 * bypass the gateway.
 *
 * Stubs are creation-only: createMessagingTools captures the senders in closures
 * for run(), and these assertions only inspect the static `workspaces` field, so
 * the tools are never invoked.
 */
const wa = {} as unknown as WhatsAppMediaSender
const tg = {} as unknown as TelegramMediaSender
const paths = {} as unknown as PathValidator

describe('messaging tool workspace scoping — gateway-only routing', () => {
  const tools = createMessagingTools(wa, tg, paths)
  const byName = new Map(tools.map((t) => [t.name, t]))

  it('scopes whatsapp_* tools to the whatsapp gateway workspace only', () => {
    for (const name of ['whatsapp_find_contact', 'whatsapp_send_media', 'whatsapp_send_message', 'whatsapp_send_status']) {
      const t = byName.get(name)
      expect(t, `${name} should exist`).toBeTruthy()
      expect(t!.workspaces).toEqual(['whatsapp'])
    }
  })

  it('scopes telegram_* tools to the telegram workspace only', () => {
    for (const name of ['telegram_send_message', 'telegram_send_media']) {
      const t = byName.get(name)
      expect(t, `${name} should exist`).toBeTruthy()
      expect(t!.workspaces).toEqual(['telegram'])
    }
  })

  it('exposes NO messaging send/lookup tool to assistant or code (they must relay via message_agent)', () => {
    const initiators: WorkspaceId[] = ['assistant', 'code']
    for (const t of tools) {
      const ws = t.workspaces
      if (ws === 'all') throw new Error(`${t.name} must not be workspace 'all'`)
      for (const init of initiators) {
        expect(ws.includes(init), `${t.name} must NOT be available to ${init}`).toBe(false)
      }
    }
  })

  it('never lets whatsapp and telegram send tools cross channels', () => {
    expect(byName.get('whatsapp_send_message')!.workspaces).not.toContain('telegram')
    expect(byName.get('telegram_send_message')!.workspaces).not.toContain('whatsapp')
  })
})

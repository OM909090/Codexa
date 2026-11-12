import { describe, expect, it, vi } from 'vitest'
import { AgentCommService } from '../main/agent/AgentCommService'
import { EventBus } from '../main/core/EventBus'
import { FakeChat, JID_ANA, tick } from './whatsapp-master-fixture'

/**
 * A relay from another workspace to WhatsApp must go through the master. These
 * tests drive the real AgentCommService with the real chat-start bookkeeping and
 * a gateway double, and prove no WhatsApp turn starts except through the gateway.
 */
describe('workspace → WhatsApp relays go through the master, never straight to a chat', () => {
  it('a request that was already handled is answered as such, and nothing starts in WhatsApp', async () => {
    const bus = new EventBus()
    const chat = new FakeChat(bus)
    const gateway = {
      submit: vi.fn(async () => ({ kind: 'duplicate' as const, relay: { id: 'rly_1', status: 'completed' } }))
    }
    const comm = new AgentCommService(chat as never, bus, undefined, undefined, undefined, gateway as never)
    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'task-1', toWorkspace: 'whatsapp', intent: 'Tell Ana the invoice is settled' })
    expect(res.status).toBe('sent')
    expect(res.response).toMatch(/already handled as WhatsApp relay rly_1/)
    expect(gateway.submit).toHaveBeenCalledTimes(1)
    expect(chat.starts.filter((c) => c.workspace === 'whatsapp')).toHaveLength(0)
  })

  it("a routed request reports the worker's outcome back to the workspace that asked", async () => {
    const bus = new EventBus()
    const chat = new FakeChat(bus)
    const gateway = {
      submit: vi.fn(async () => ({
        kind: 'running' as const,
        relay: { id: 'rly_2', status: 'routed' },
        finished: Promise.resolve({ id: 'rly_2', status: 'completed', result: 'Ana said yes, she has the invoice.' })
      }))
    }
    const comm = new AgentCommService(chat as never, bus, undefined, undefined, undefined, gateway as never)
    const res = await comm.relay({
      fromWorkspace: 'assistant',
      fromTaskId: 'task-2',
      toWorkspace: 'whatsapp',
      intent: 'Ask Ana about the invoice',
      toConversation: JID_ANA
    })
    expect(res.status).toBe('sent')
    expect(gateway.submit).toHaveBeenCalledWith(expect.objectContaining({ recipientJid: JID_ANA, fromWorkspace: 'assistant' }))
    await tick(25)
    expect(chat.starts.some((c) => c.workspace === 'assistant' && c.text.includes('Ana said yes'))).toBe(true)
    expect(chat.starts.some((c) => c.workspace === 'whatsapp')).toBe(false)
  })

  it('a request held for the owner says so, and nothing is sent', async () => {
    const bus = new EventBus()
    const chat = new FakeChat(bus)
    const gateway = {
      submit: vi.fn(async () => ({ kind: 'held' as const, relay: { id: 'rly_3' }, reason: 'financial content' }))
    }
    const comm = new AgentCommService(chat as never, bus, undefined, undefined, undefined, gateway as never)
    const res = await comm.relay({ fromWorkspace: 'code', fromTaskId: 'task-3', toWorkspace: 'whatsapp', intent: 'Pay Ana 5000 rupees' })
    expect(res.status).toBe('sent')
    expect(res.response).toMatch(/Held for the owner's approval \(financial content\)/)
    expect(chat.starts.filter((c) => c.workspace === 'whatsapp')).toHaveLength(0)
  })

  it('without a gateway the relay keeps its previous direct path (the gateway is additive)', async () => {
    const bus = new EventBus()
    const chat = new FakeChat(bus)
    const comm = new AgentCommService(chat as never, bus)
    await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'task-4', toWorkspace: 'whatsapp', intent: 'Say hi', toConversation: JID_ANA })
    expect(chat.starts.some((c) => c.workspace === 'whatsapp')).toBe(true)
  })
})

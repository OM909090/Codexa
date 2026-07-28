import { describe, it, expect } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { AgentCommService } from '../main/agent/AgentCommService'
import type { AgentCommRecord, AgentEvent, WorkspaceId } from '@shared/types'
import type { IChatService } from '../main/contracts'

/**
 * The inter-agent communication router. `message_agent` is FIRE-AND-FORGET:
 * relay() dispatches the task and returns 'sent' IMMEDIATELY (the caller never
 * blocks on the target). The target's reply is collected in the BACKGROUND,
 * settled on the network log (`agent:comm`), and — for a workspace target —
 * routed BACK to the sender as a separate relay. These tests drive the real
 * service against a fake ChatService that scripts the target's `agent:event`
 * stream, so the routing + guard logic is verified without a provider.
 */

type RespondFn = (bus: EventBus, taskId: string, workspace: WorkspaceId, text: string) => void

/** Let scheduled macrotasks (the fake's setTimeout(0) emits + the background
 *  collector's async settle/report-back) run before asserting. */
const tick = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms))

function fakeChat(bus: EventBus, respond: RespondFn): IChatService {
  let n = 0
  const svc: Partial<IChatService> = {
    async start(workspace, text) {
      const taskId = `t-${++n}`
      // Emit the target's reply on a macrotask so the background collector has
      // already subscribed (it subscribes synchronously after start resolves).
      setTimeout(() => respond(bus, taskId, workspace, text), 0)
      return { taskId }
    },
    cancel() {},
    cancelWorkspace() {},
    clearSessionMemory() {},
    resetConversation() { return 'reset' },
    openVoiceSession() {}
  }
  return svc as IChatService
}

const ev = (e: AgentEvent): AgentEvent => e

describe('AgentCommService — inter-agent relay (fire-and-forget)', () => {
  it('returns immediately as "sent" and settles the target reply in the background', async () => {
    const bus = new EventBus()
    const comm = new AgentCommService(
      fakeChat(bus, (b, taskId, workspace) => {
        b.emit('agent:event', ev({ type: 'text_delta', taskId, workspace, text: 'Sent to John.' }))
        b.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'end_turn' }))
      }),
      bus
    )
    const seen: AgentCommRecord[] = []
    bus.on('agent:comm', (r) => seen.push(r as AgentCommRecord))

    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p1', toWorkspace: 'whatsapp', intent: 'Send to John: hi' })
    // One-shot: the caller does NOT wait — it gets an immediate 'sent' ack.
    expect(res.status).toBe('sent')

    await tick()
    // The SAME exchange (by id) settled to 'responded' asynchronously.
    const rec = comm.recent().find((r) => r.id === res.id)
    expect(rec?.status).toBe('responded')
    expect(rec?.response).toBe('Sent to John.')
    // Both the dispatch and the resolution are emitted for the UI.
    expect(seen.filter((s) => s.id === res.id).map((s) => s.status)).toEqual(
      expect.arrayContaining(['sent', 'responded'])
    )
    expect(comm.recent().find((r) => r.id === res.id)?.toWorkspace).toBe('whatsapp')
  })

  it('records a target-agent error as a failed relay (async)', async () => {
    const bus = new EventBus()
    const comm = new AgentCommService(
      fakeChat(bus, (b, taskId, workspace) => {
        b.emit('agent:event', ev({ type: 'error', taskId, workspace, message: 'boom' }))
        b.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'error' }))
      }),
      bus
    )
    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'code', intent: 'do x' })
    expect(res.status).toBe('sent')
    await tick()
    const rec = comm.recent().find((r) => r.id === res.id)
    expect(rec?.status).toBe('failed')
    expect(rec?.error).toContain('boom')
  })

  it('refuses a self-relay (an agent cannot message itself)', async () => {
    const bus = new EventBus()
    const comm = new AgentCommService(fakeChat(bus, () => {}), bus)
    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'assistant', intent: 'loop' })
    expect(res.status).toBe('declined')
    expect(res.error).toMatch(/itself/i)
  })

  it('declines an empty message', async () => {
    const bus = new EventBus()
    const comm = new AgentCommService(fakeChat(bus, () => {}), bus)
    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'code', intent: '   ' })
    expect(res.status).toBe('declined')
  })

  it('declines an unknown target workspace', async () => {
    const bus = new EventBus()
    const comm = new AgentCommService(fakeChat(bus, () => {}), bus)
    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'nope' as WorkspaceId, intent: 'hi' })
    expect(res.status).toBe('declined')
  })

  it('settles a done with no text (but no error) as a (textless) response, not a failure', async () => {
    const bus = new EventBus()
    const comm = new AgentCommService(
      fakeChat(bus, (b, taskId, workspace) => {
        b.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'end_turn' }))
      }),
      bus
    )
    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'code', intent: 'do x' })
    expect(res.status).toBe('sent')
    await tick()
    const rec = comm.recent().find((r) => r.id === res.id)
    expect(rec?.status).toBe('responded')
    expect(rec?.response).toBeTruthy()
  })

  it('runs a relay in an isolated conversation lane so it cannot cancel the target\'s live task', async () => {
    // Regression: ChatService is single-flight per conversation key. A relay must
    // NOT run on the target's bare-workspace key, or it would supersede (cancel)
    // the owner's live turn / an inbound-message task on that workspace.
    const bus = new EventBus()
    const starts: Array<{ workspace: WorkspaceId; conversationId?: string; hidden?: boolean }> = []
    const chat: Partial<IChatService> = {
      async start(workspace, _text, opts) {
        starts.push({ workspace, conversationId: opts?.conversationId, hidden: opts?.hidden })
        const taskId = `t-${starts.length}`
        setTimeout(() => {
          bus.emit('agent:event', ev({ type: 'text_delta', taskId, workspace, text: 'ok' }))
          bus.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'end_turn' }))
        }, 0)
        return { taskId }
      },
      cancel() {}, cancelWorkspace() {}, clearSessionMemory() {}, resetConversation() { return 'reset' }, openVoiceSession() {}
    }
    const comm = new AgentCommService(chat as IChatService, bus)
    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'code', intent: 'do x' })
    expect(res.status).toBe('sent')
    await tick()
    // The ORIGINAL relay ran on the dedicated 'relay' lane, hidden — never the bare "code" key.
    expect(starts[0]?.conversationId).toBe('relay')
    expect(starts[0]?.conversationId).not.toBe(undefined)
    expect(starts[0]?.hidden).toBe(true)
  })

  it('honours an explicit target conversation instead of the relay lane', async () => {
    const bus = new EventBus()
    const starts: Array<{ conversationId?: string }> = []
    const chat: Partial<IChatService> = {
      async start(workspace, _text, opts) {
        starts.push({ conversationId: opts?.conversationId })
        const taskId = `t-${starts.length}`
        setTimeout(() => bus.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'end_turn' })), 0)
        return { taskId }
      },
      cancel() {}, cancelWorkspace() {}, clearSessionMemory() {}, resetConversation() { return 'reset' }, openVoiceSession() {}
    }
    const comm = new AgentCommService(chat as IChatService, bus)
    await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'whatsapp', toConversation: '123@s.whatsapp.net', intent: 'hi' })
    await tick()
    expect(starts[0]?.conversationId).toBe('123@s.whatsapp.net')
  })

  it('records a relay that ends in error as failed even if it streamed partial text', async () => {
    // Regression: a done(reason:"error") is a failure even when partial text was
    // streamed first — it must not be mis-recorded as a successful response.
    const bus = new EventBus()
    const comm = new AgentCommService(
      fakeChat(bus, (b, taskId, workspace) => {
        b.emit('agent:event', ev({ type: 'text_delta', taskId, workspace, text: 'partial…' }))
        b.emit('agent:event', ev({ type: 'error', taskId, workspace, message: 'kaboom' }))
        b.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'error' }))
      }),
      bus
    )
    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'code', intent: 'do x' })
    expect(res.status).toBe('sent')
    await tick()
    const rec = comm.recent().find((r) => r.id === res.id)
    expect(rec?.status).toBe('failed')
    expect(rec?.error).toContain('kaboom')
  })

  it('routes a WORKSPACE target\'s reply BACK to the sender when its task finishes', async () => {
    // The core of the fire-and-forget round-trip: assistant → code (one-shot),
    // and when code finishes, its reply is relayed back code → assistant.
    const bus = new EventBus()
    const starts: Array<{ workspace: WorkspaceId; text: string }> = []
    const chat: Partial<IChatService> = {
      async start(workspace, text) {
        const taskId = `t-${starts.length + 1}`
        starts.push({ workspace, text })
        // The code agent replies with a result; the report-back turn (on the
        // assistant) just acknowledges (and must NOT loop back again).
        const reply = workspace === 'code' ? 'Refactor done: 3 files changed.' : 'ok'
        setTimeout(() => {
          bus.emit('agent:event', ev({ type: 'text_delta', taskId, workspace, text: reply }))
          bus.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'end_turn' }))
        }, 0)
        return { taskId }
      },
      cancel() {}, cancelWorkspace() {}, clearSessionMemory() {}, resetConversation() { return 'reset' }, openVoiceSession() {}
    }
    const comm = new AgentCommService(chat as IChatService, bus)
    const seen: AgentCommRecord[] = []
    bus.on('agent:comm', (r) => seen.push(r as AgentCommRecord))

    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'code', intent: 'refactor X' })
    expect(res.status).toBe('sent')
    await tick(60)

    // A report-back relay ran code → assistant carrying the code agent's reply…
    const report = seen.find((r) => r.fromWorkspace === 'code' && r.toWorkspace === 'assistant')
    expect(report).toBeTruthy()
    expect(report!.intent).toContain('Refactor done')
    // …and it did NOT ping-pong: exactly one report-back was started on the assistant.
    expect(starts.filter((s) => s.workspace === 'assistant').length).toBe(1)
  })
})

describe('AgentCommService — durable persistence', () => {
  it('persists both the dispatch and the settled state of a relay', async () => {
    const bus = new EventBus()
    const saved: AgentCommRecord[] = []
    const store = { record: (r: AgentCommRecord) => saved.push({ ...r }), recent: () => [] }
    const comm = new AgentCommService(
      fakeChat(bus, (b, taskId, workspace) => {
        b.emit('agent:event', ev({ type: 'text_delta', taskId, workspace, text: 'done' }))
        b.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'end_turn' }))
      }),
      bus,
      undefined,
      store
    )
    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'whatsapp', intent: 'hi' })
    expect(res.status).toBe('sent')
    await tick()
    // Same correlation id persisted across transitions: dispatched 'sent' then settled 'responded'.
    const forId = saved.filter((r) => r.id === res.id)
    expect(forId.map((r) => r.status)).toEqual(expect.arrayContaining(['sent', 'responded']))
    expect(forId[forId.length - 1]?.status).toBe('responded')
  })

  it('seeds the in-memory ring from the store on startup so the log survives a restart', () => {
    const bus = new EventBus()
    const persisted: AgentCommRecord[] = [
      { id: 'a', fromWorkspace: 'assistant', toWorkspace: 'code', intent: 'older', status: 'responded', createdAt: 1 },
      { id: 'b', fromWorkspace: 'assistant', toWorkspace: 'whatsapp', intent: 'newer', status: 'responded', createdAt: 2 }
    ]
    // The store contract returns NEWEST first.
    const store = { record: () => {}, recent: () => [...persisted].sort((x, y) => y.createdAt - x.createdAt) }
    const comm = new AgentCommService(fakeChat(bus, () => {}), bus, undefined, store)
    // recent() must surface the seeded rows, newest first — nothing was relayed
    // this session, so these can only have come from the store.
    expect(comm.recent().map((r) => r.id)).toEqual(['b', 'a'])
  })

  it('never lets a store write failure break a relay', async () => {
    const bus = new EventBus()
    const store = { record: () => { throw new Error('db locked') }, recent: () => [] }
    const comm = new AgentCommService(
      fakeChat(bus, (b, taskId, workspace) => {
        b.emit('agent:event', ev({ type: 'text_delta', taskId, workspace, text: 'ok' }))
        b.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'end_turn' }))
      }),
      bus,
      undefined,
      store
    )
    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'code', intent: 'do x' })
    // The dispatch still succeeds even though every persist() threw…
    expect(res.status).toBe('sent')
    await tick()
    // …and the in-memory record still settles.
    const rec = comm.recent().find((r) => r.id === res.id)
    expect(rec?.status).toBe('responded')
  })
})

describe('AgentCommService — relay reply round-trip (async report-back)', () => {
  it('reports a WhatsApp contact\'s later reply back to the originating workspace', async () => {
    const bus = new EventBus()
    const jid = '15551234567@s.whatsapp.net'
    const starts: Array<{ workspace: WorkspaceId; text: string }> = []
    const chat: Partial<IChatService> = {
      async start(workspace, text) {
        const taskId = `t-${starts.length + 1}`
        starts.push({ workspace, text })
        if (workspace === 'whatsapp') {
          // The gateway resolves + delivers, signals the resolved recipient, then confirms.
          setTimeout(() => {
            bus.emit('whatsapp:relay-sent', { taskId, jid })
            bus.emit('agent:event', ev({ type: 'text_delta', taskId, workspace, text: 'Sent to John.' }))
            bus.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'end_turn' }))
          }, 0)
        } else {
          setTimeout(() => {
            bus.emit('agent:event', ev({ type: 'text_delta', taskId, workspace, text: 'Told the owner.' }))
            bus.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'end_turn' }))
          }, 0)
        }
        return { taskId }
      },
      cancel() {}, cancelWorkspace() {}, clearSessionMemory() {}, resetConversation() { return 'reset' }, openVoiceSession() {}
    }
    const comm = new AgentCommService(chat as IChatService, bus)
    const seen: AgentCommRecord[] = []
    bus.on('agent:comm', (r) => seen.push(r as AgentCommRecord))

    // Owner → assistant → one-shot relay to the WhatsApp gateway.
    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'whatsapp', intent: 'Message John: running late' })
    expect(res.status).toBe('sent')
    await tick() // let relay-sent fire so the reply-origin is pinned

    // The contact REPLIES later → must trigger a report-back relay to the origin.
    bus.emit('whatsapp:message', { jid, direction: 'inbound', text: 'no problem, see you then', createdAt: Date.now() })
    await tick() // let the fire-and-forget report-back run

    // A report-back relay was started on the ORIGIN workspace (assistant)…
    expect(starts.some((s) => s.workspace === 'assistant')).toBe(true)
    // …and recorded on the network log as whatsapp → assistant carrying the reply.
    const report = seen.find((r) => r.fromWorkspace === 'whatsapp' && r.toWorkspace === 'assistant' && r.intent.includes('no problem'))
    expect(report).toBeTruthy()
  })

  it('does not report back for an inbound from a contact with no pending relay', async () => {
    const bus = new EventBus()
    const starts: WorkspaceId[] = []
    const chat: Partial<IChatService> = {
      async start(workspace) {
        starts.push(workspace)
        const taskId = `t-${starts.length}`
        setTimeout(() => bus.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'end_turn' })), 0)
        return { taskId }
      },
      cancel() {}, cancelWorkspace() {}, clearSessionMemory() {}, resetConversation() { return 'reset' }, openVoiceSession() {}
    }
    const comm = new AgentCommService(chat as IChatService, bus)
    // An unsolicited inbound (no relay was ever sent to this contact).
    bus.emit('whatsapp:message', { jid: '44111222333@s.whatsapp.net', direction: 'inbound', text: 'hi', createdAt: Date.now() })
    await tick(20)
    expect(starts.length).toBe(0) // nothing relayed
    expect(comm.recent().length).toBe(0) // and nothing recorded on the network log
  })

  it('reports a Telegram chat\'s later reply back to the originating workspace (symmetric)', async () => {
    const bus = new EventBus()
    const chatId = '987654321'
    const starts: Array<{ workspace: WorkspaceId; text: string }> = []
    const chat: Partial<IChatService> = {
      async start(workspace, text) {
        const taskId = `t-${starts.length + 1}`
        starts.push({ workspace, text })
        if (workspace === 'telegram') {
          setTimeout(() => {
            bus.emit('telegram:relay-sent', { taskId, jid: chatId })
            bus.emit('agent:event', ev({ type: 'text_delta', taskId, workspace, text: 'Sent.' }))
            bus.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'end_turn' }))
          }, 0)
        } else {
          setTimeout(() => bus.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'end_turn' })), 0)
        }
        return { taskId }
      },
      cancel() {}, cancelWorkspace() {}, clearSessionMemory() {}, resetConversation() { return 'reset' }, openVoiceSession() {}
    }
    const comm = new AgentCommService(chat as IChatService, bus)
    const seen: AgentCommRecord[] = []
    bus.on('agent:comm', (r) => seen.push(r as AgentCommRecord))

    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'telegram', intent: 'Message chat 987: hi' })
    expect(res.status).toBe('sent')
    await tick()

    bus.emit('telegram:inbound', { chatId, text: 'got it thanks' })
    await tick()

    expect(starts.some((s) => s.workspace === 'assistant')).toBe(true)
    const report = seen.find((r) => r.fromWorkspace === 'telegram' && r.toWorkspace === 'assistant' && r.intent.includes('got it thanks'))
    expect(report).toBeTruthy()
  })
})

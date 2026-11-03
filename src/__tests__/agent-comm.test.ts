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
    cancelWorkspace() {}, isTaskActive() { return false },
    clearSessionMemory() {},
    resetConversation() { return 'reset' },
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

  it('runs a relay to a workspace agent in that workspace\'s MAIN conversation so the round-trip wakes the owner\'s thread', async () => {
    // A relay to a workspace agent runs in that workspace's MAIN conversation
    // (bare key), NOT an isolated `relay:*` lane: both the forwarded task and the
    // async report-back then appear in the owner's actual chat, so the reply WAKES
    // and CONTINUES the live thread instead of piling up a separate relay session
    // the owner never sees. (Accepted trade: a relay arriving mid-turn supersedes
    // it — the same single-flight rule as two back-to-back messages.)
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
      cancel() {}, cancelWorkspace() {}, isTaskActive() { return false }, clearSessionMemory() {}, resetConversation() { return 'reset' }
    }
    const comm = new AgentCommService(chat as IChatService, bus)
    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'code', intent: 'do x' })
    expect(res.status).toBe('sent')
    await tick()
    // Empty conversationId ⇒ ChatService maps to the bare `code` key (code's main
    // conversation), so the relay never shows up as a separate `relay:*` session.
    expect(starts[0]?.conversationId).toBe('')
    expect(starts[0]?.conversationId).not.toMatch(/^relay/)
    // …but NOT hidden. `hidden` is ephemeral end-to-end: ChatService skips
    // `memory.remember`/`session.append` and the Orchestrator then skips
    // `persistTurn` for every assistant turn and tool result. A relayed task
    // therefore persisted NOTHING — a delegated job (telegram → studio) showed up
    // in the session list, consumed real context, and opened COMPLETELY BLANK,
    // with its progress unrecoverable after a restart. A relay is real work the
    // owner must be able to watch and resume, and `wrapPrompt` already carries the
    // "automated relay from <x>" provenance in the text, so the transcript still
    // reads as a relay rather than as an owner-typed message.
    expect(starts[0]?.hidden).toBe(false)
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
      cancel() {}, cancelWorkspace() {}, isTaskActive() { return false }, clearSessionMemory() {}, resetConversation() { return 'reset' }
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
      cancel() {}, cancelWorkspace() {}, isTaskActive() { return false }, clearSessionMemory() {}, resetConversation() { return 'reset' }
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
      cancel() {}, cancelWorkspace() {}, isTaskActive() { return false }, clearSessionMemory() {}, resetConversation() { return 'reset' }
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
      cancel() {}, cancelWorkspace() {}, isTaskActive() { return false }, clearSessionMemory() {}, resetConversation() { return 'reset' }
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
      cancel() {}, cancelWorkspace() {}, isTaskActive() { return false }, clearSessionMemory() {}, resetConversation() { return 'reset' }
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

describe('AgentCommService — origin-conversation threading (the Telegram round-trip bug)', () => {
  it("delivers a gateway contact's reply back INTO the originating chat, not the relay lane", async () => {
    // Repro of the reported bug: owner (Telegram chat C) → telegram agent →
    // message_agent(whatsapp, "ask Sandy…"). When Sandy replies, the report-back
    // MUST run on the telegram workspace IN conversation C — otherwise it lands in
    // the generic 'relay' lane, telegram_send can't resolve a recipient ("No valid
    // recipient"), and the owner never sees the reply.
    const bus = new EventBus()
    const jid = '15551234567@s.whatsapp.net'
    const chatC = '12345' // the Telegram chat the owner messaged from
    const starts: Array<{ workspace: WorkspaceId; conversationId?: string }> = []
    const chat: Partial<IChatService> = {
      async start(workspace, _text, opts) {
        const taskId = `t-${starts.length + 1}`
        starts.push({ workspace, conversationId: opts?.conversationId })
        setTimeout(() => {
          // The whatsapp gateway resolves + delivers to Sandy, signalling the JID.
          if (workspace === 'whatsapp') bus.emit('whatsapp:relay-sent', { taskId, jid })
          bus.emit('agent:event', ev({ type: 'text_delta', taskId, workspace, text: 'ok' }))
          bus.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'end_turn' }))
        }, 0)
        return { taskId }
      },
      cancel() {}, cancelWorkspace() {}, isTaskActive() { return false }, clearSessionMemory() {}, resetConversation() { return 'reset' }
    }
    const comm = new AgentCommService(chat as IChatService, bus)

    // Forward relay carries the telegram agent's OWN conversation (chat C).
    const res = await comm.relay({
      fromWorkspace: 'telegram',
      fromTaskId: 'p',
      fromConversation: chatC,
      toWorkspace: 'whatsapp',
      intent: 'Message Sandy: share your email'
    })
    expect(res.status).toBe('sent')
    await tick() // let whatsapp:relay-sent pin the reply-origin (carrying chat C)

    // Sandy replies on WhatsApp → the report-back runs on telegram, into chat C.
    bus.emit('whatsapp:message', { jid, direction: 'inbound', text: 'Yes', createdAt: Date.now() })
    await tick()

    const back = starts.find((s) => s.workspace === 'telegram')
    expect(back).toBeTruthy()
    // The heart of the fix: delivered INTO the originating chat, not the 'relay' lane.
    expect(back!.conversationId).toBe(chatC)
    expect(back!.conversationId).not.toBe('relay')
  })

  it('a report-back into the owner channel chat does NOT pin a reply-origin (no mis-relay of the next message)', async () => {
    // Latent hazard guarded by the expectReply gate: once the report-back is
    // delivered into the owner's own Telegram chat, that chat must NOT become a
    // reply-origin — otherwise the owner's NEXT message would be relayed to the
    // whatsapp agent as if it were a contact's reply.
    const bus = new EventBus()
    const jid = '15551234567@s.whatsapp.net'
    const chatC = '12345'
    const starts: WorkspaceId[] = []
    const chat: Partial<IChatService> = {
      async start(workspace, _text, opts) {
        const taskId = `t-${starts.length + 1}`
        starts.push(workspace)
        void opts
        setTimeout(() => {
          if (workspace === 'whatsapp') bus.emit('whatsapp:relay-sent', { taskId, jid })
          bus.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'end_turn' }))
        }, 0)
        return { taskId }
      },
      cancel() {}, cancelWorkspace() {}, isTaskActive() { return false }, clearSessionMemory() {}, resetConversation() { return 'reset' }
    }
    const comm = new AgentCommService(chat as IChatService, bus)

    await comm.relay({ fromWorkspace: 'telegram', fromTaskId: 'p', fromConversation: chatC, toWorkspace: 'whatsapp', intent: 'Message Sandy' })
    await tick()
    bus.emit('whatsapp:message', { jid, direction: 'inbound', text: 'Yes', createdAt: Date.now() })
    await tick()
    const afterReportBack = starts.length
    // The one legitimate telegram→whatsapp relay is the ORIGINAL forward relay.
    const waRelaysBefore = comm.recent().filter((r) => r.fromWorkspace === 'telegram' && r.toWorkspace === 'whatsapp').length

    // Owner sends a fresh message to the Telegram bot from the SAME chat C.
    bus.emit('telegram:inbound', { chatId: chatC, text: 'thanks, adding him now' })
    await tick()

    // It must NOT spawn a NEW relay — the report-back never pinned chat C as an
    // origin, so the owner's own message is not mis-relayed to the whatsapp agent.
    expect(starts.length).toBe(afterReportBack)
    const waRelaysAfter = comm.recent().filter((r) => r.fromWorkspace === 'telegram' && r.toWorkspace === 'whatsapp').length
    expect(waRelaysAfter).toBe(waRelaysBefore)
  })
})

describe('AgentCommService — session routing controller (reuse, isolate, newProject, failure notify)', () => {
  // Fake chat that records every start's (workspace, conversationId) and emits a
  // normal completion so the relay settles.
  function capturingChat(bus: EventBus, starts: Array<{ workspace: WorkspaceId; conversationId?: string }>): IChatService {
    let n = 0
    const svc: Partial<IChatService> = {
      async start(workspace, _text, opts) {
        const taskId = `t-${++n}`
        starts.push({ workspace, conversationId: opts?.conversationId })
        setTimeout(() => {
          bus.emit('agent:event', ev({ type: 'text_delta', taskId, workspace, text: 'ok' }))
          bus.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'end_turn' }))
        }, 0)
        return { taskId }
      },
      cancel() {}, cancelWorkspace() {}, isTaskActive() { return false }, clearSessionMemory() {}, resetConversation() { return 'reset' }
    }
    return svc as IChatService
  }

  it('routes repeated forwards to a workspace agent into its ONE main conversation (no session per task)', async () => {
    const bus = new EventBus()
    const starts: Array<{ workspace: WorkspaceId; conversationId?: string }> = []
    const comm = new AgentCommService(capturingChat(bus, starts), bus)
    await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p1', toWorkspace: 'code', intent: 'fix bug 1' })
    await tick()
    await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p2', toWorkspace: 'code', intent: 'fix bug 2' })
    await tick()
    const code = starts.filter((s) => s.workspace === 'code')
    expect(code.length).toBe(2)
    expect(code[0]!.conversationId).toBe('') // code's MAIN conversation
    expect(code[1]!.conversationId).toBe('') // SAME main conversation — not a new session
  })

  it('routes every workspace forward into the main conversation, and mints a fresh thread ONLY on newProject', async () => {
    const bus = new EventBus()
    const starts: Array<{ workspace: WorkspaceId; conversationId?: string }> = []
    const comm = new AgentCommService(capturingChat(bus, starts), bus)
    await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'code', intent: 'a' })
    await comm.relay({ fromWorkspace: 'telegram', fromTaskId: 'p', toWorkspace: 'code', intent: 'b' })
    await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'code', intent: 'c', newProject: true })
    await tick()
    const ids = starts.filter((s) => s.workspace === 'code').map((s) => s.conversationId)
    expect(ids[0]).toBe('')                  // main conversation regardless of origin
    expect(ids[1]).toBe('')                  // origin no longer isolates — same main conversation
    expect(ids[2]).toMatch(/^relay:new:/)    // explicit fresh project → brand-new thread
  })

  it('routes a channel-origin forward to a workspace into that workspace\'s main conversation', async () => {
    const bus = new EventBus()
    const starts: Array<{ workspace: WorkspaceId; conversationId?: string }> = []
    const comm = new AgentCommService(capturingChat(bus, starts), bus)
    // A telegram chat relays a job to code: the FORWARD runs in code's main
    // conversation (the origin channel no longer mints a `relay:*` lane). The
    // reply back to the telegram chat is routed by `toConversation` — see the
    // channel round-trip test above.
    await comm.relay({ fromWorkspace: 'telegram', fromTaskId: 'p', fromConversation: '12345', toWorkspace: 'code', intent: 'fix the build' })
    await tick()
    expect(starts.find((s) => s.workspace === 'code')?.conversationId).toBe('')
  })

  it('notifies the ORIGIN when a relayed task fails (no more silent hang)', async () => {
    const bus = new EventBus()
    const starts: WorkspaceId[] = []
    const chat: Partial<IChatService> = {
      async start(workspace) {
        const taskId = `t-${starts.length + 1}`
        starts.push(workspace)
        setTimeout(() => {
          if (workspace === 'code') {
            bus.emit('agent:event', ev({ type: 'error', taskId, workspace, message: 'compile blew up' }))
            bus.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'error' }))
          } else {
            bus.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'end_turn' }))
          }
        }, 0)
        return { taskId }
      },
      cancel() {}, cancelWorkspace() {}, isTaskActive() { return false }, clearSessionMemory() {}, resetConversation() { return 'reset' }
    }
    const comm = new AgentCommService(chat as IChatService, bus)
    const seen: AgentCommRecord[] = []
    bus.on('agent:comm', (r) => seen.push(r as AgentCommRecord))
    await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'code', intent: 'build it' })
    await tick(60)
    const report = seen.find((r) => r.fromWorkspace === 'code' && r.toWorkspace === 'assistant' && /could NOT complete/i.test(r.intent))
    expect(report).toBeTruthy()
    expect(report!.intent).toContain('compile blew up')
    expect(starts.includes('assistant')).toBe(true) // the origin was woken to receive the failure notice
  })
})

describe('AgentCommService — WhatsApp hub-to-per-user delegation', () => {
  const CONTACTS = [
    { jid: '15551234567@s.whatsapp.net', name: 'Alice', phone: '15551234567' },
    { jid: '15557654321@s.whatsapp.net', name: 'Bob', phone: '15557654321' },
  ]
  function hubChat(bus: EventBus, starts: Array<{ workspace: WorkspaceId; conversationId?: string; text: string }>): IChatService {
    let n = 0
    const svc: Partial<IChatService> = {
      async start(workspace, text, opts) {
        const taskId = `t-${++n}`
        starts.push({ workspace, conversationId: opts?.conversationId, text })
        setTimeout(() => {
          bus.emit('agent:event', ev({ type: 'text_delta', taskId, workspace, text: 'Sent to Alice.' }))
          bus.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'end_turn' }))
        }, 0)
        return { taskId }
      },
      cancel() {}, cancelWorkspace() {}, isTaskActive() { return false }, clearSessionMemory() {}, resetConversation() { return 'reset' }
    }
    return svc as IChatService
  }

  it('pins an unaddressed whatsapp relay naming one contact onto that contact lane', async () => {
    const bus = new EventBus()
    const starts: Array<{ workspace: WorkspaceId; conversationId?: string; text: string }> = []
    const comm = new AgentCommService(hubChat(bus, starts), bus, undefined, null, () => CONTACTS)
    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'whatsapp', intent: 'Tell Alice the meeting moved to 3pm' })
    expect(res.status).toBe('sent')
    await tick()
    // Adopted: runs on Alice's own lane (per-user agent with full context), not the shared relay lane.
    expect(starts[0]?.conversationId).toBe('15551234567@s.whatsapp.net')
    // The per-user agent is told this is delegated owner work at high priority.
    expect(starts[0]?.text).toContain('DELEGATED — HIGH PRIORITY')
    expect(starts[0]?.text).toContain('15551234567@s.whatsapp.net')
  })

  it('keeps the shared relay lane when the intent names nobody (no contact context to adopt)', async () => {
    const bus = new EventBus()
    const starts: Array<{ workspace: WorkspaceId; conversationId?: string; text: string }> = []
    const comm = new AgentCommService(hubChat(bus, starts), bus, undefined, null, () => CONTACTS)
    await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'whatsapp', intent: 'Summarize recent WhatsApp activity' })
    await tick()
    expect(starts[0]?.conversationId).toBe('relay')
  })

  it('keeps the shared relay lane when the intent is ambiguous (two contacts match)', async () => {
    const bus = new EventBus()
    const starts: Array<{ workspace: WorkspaceId; conversationId?: string; text: string }> = []
    const dupes = [
      { jid: '1@s.whatsapp.net', name: 'Sam' },
      { jid: '2@s.whatsapp.net', name: 'Sam' },
    ]
    const comm = new AgentCommService(hubChat(bus, starts), bus, undefined, null, () => dupes)
    await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'whatsapp', intent: 'Tell Sam hello' })
    await tick()
    // Ambiguous ⇒ never guess a recipient for a private message.
    expect(starts[0]?.conversationId).toBe('relay')
  })

  it('never adopts a group lane (per-user delegation is 1:1 only)', async () => {
    const bus = new EventBus()
    const starts: Array<{ workspace: WorkspaceId; conversationId?: string; text: string }> = []
    const withGroup = [...CONTACTS, { jid: '120363414083955653@g.us', name: 'Family' }]
    const comm = new AgentCommService(hubChat(bus, starts), bus, undefined, null, () => withGroup)
    await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'whatsapp', intent: 'Tell Family dinner is at 7' })
    await tick()
    expect(starts[0]?.conversationId).toBe('relay')
  })

  it('honours an explicit toConversation over hub adoption', async () => {
    const bus = new EventBus()
    const starts: Array<{ workspace: WorkspaceId; conversationId?: string; text: string }> = []
    const comm = new AgentCommService(hubChat(bus, starts), bus, undefined, null, () => CONTACTS)
    await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'p', toWorkspace: 'whatsapp', toConversation: '15557654321@s.whatsapp.net', intent: 'Tell Alice hi' })
    await tick()
    // Explicit address wins — the hub never overrides what the caller chose.
    expect(starts[0]?.conversationId).toBe('15557654321@s.whatsapp.net')
    expect(starts[0]?.text).not.toContain('DELEGATED — HIGH PRIORITY')
  })
})

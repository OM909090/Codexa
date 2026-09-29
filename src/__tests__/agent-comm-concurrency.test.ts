import { describe, expect, it } from 'vitest'
import { AgentCommService } from '../main/agent/AgentCommService'
import { EventBus } from '../main/core/EventBus'
import type { IChatService } from '../main/contracts'
import type { WorkspaceId } from '@shared/types'

/**
 * MULTI-SIDE RELAY RELIABILITY.
 *
 * The bug: a relay to a target that was already handling one was DECLINED
 * ("already handling a relayed request — try again once it responds"). Nothing
 * ever retried, so whenever two sides communicated at once the second message or
 * file was simply lost. The refusal existed for a real reason — ChatService is
 * single-flight per conversation lane, so dispatching onto a busy lane would
 * SUPERSEDE (cancel) the first relay — so the fix is to QUEUE, preserving both the
 * single-flight guarantee and the work.
 *
 * These tests drive the queue deterministically: `chat.start` records each
 * dispatch and the test decides when a target's turn completes.
 */
const tick = (ms = 10): Promise<void> => new Promise((r) => setTimeout(r, ms))

function harness() {
  const bus = new EventBus()
  /**
   * Every dispatched turn. NOTE: completing a relay also makes the service relay
   * the target's REPLY back to the sender (`reportAgentReply`), which is its own
   * dispatch — so queue assertions filter to the workspace under test rather than
   * counting every start.
   */
  const starts: Array<{ workspace: WorkspaceId; text: string; taskId: string }> = []
  const chat: Partial<IChatService> = {
    async start(workspace, text) {
      const taskId = `t-${starts.length + 1}`
      starts.push({ workspace, text, taskId })
      return { taskId }
    },
    cancel() {},
    cancelWorkspace() {}, isTaskActive() { return false },
    clearSessionMemory() {},
    resetConversation() {
      return 'reset'
    },
  }
  /** Complete a dispatched relayed turn, releasing its target's lane. */
  const finish = async (taskId: string, workspace: WorkspaceId = 'code'): Promise<void> => {
    bus.emit('agent:event', { type: 'text_delta', taskId, workspace, text: 'ok' })
    bus.emit('agent:event', { type: 'done', taskId, workspace, reason: 'end_turn' })
    await tick()
  }
  /** Dispatches aimed at one workspace (excludes the reply-back relays). */
  const startsTo = (ws: WorkspaceId): typeof starts => starts.filter((s) => s.workspace === ws)
  return { comm: new AgentCommService(chat as IChatService, bus), starts, startsTo, finish }
}

const relayTo = (comm: AgentCommService, to: WorkspaceId, intent: string, from: WorkspaceId = 'assistant') =>
  comm.relay({ fromWorkspace: from, fromTaskId: 'x', toWorkspace: to, intent })

describe('concurrent relays to the SAME target', () => {
  it('dispatches the first and QUEUES the second instead of declining it', async () => {
    const { comm, starts } = harness()

    const first = await relayTo(comm, 'code', 'task one')
    const second = await relayTo(comm, 'code', 'task two')

    expect(first.status).toBe('sent')
    // The key regression: NOT declined.
    expect(second.status).toBe('sent')
    expect(second.response).toMatch(/queued/i)
    expect(second.response).toMatch(/do not resend/i)
    // Only ONE turn actually started — the lane's single-flight is preserved.
    expect(starts).toHaveLength(1)
    expect(starts[0]!.text).toContain('task one')
  })

  it('dispatches the queued relay automatically when the target frees up', async () => {
    const { comm, startsTo, finish } = harness()
    await relayTo(comm, 'code', 'task one')
    await relayTo(comm, 'code', 'task two')
    expect(startsTo('code')).toHaveLength(1)

    await finish('t-1')

    expect(startsTo('code')).toHaveLength(2)
    expect(startsTo('code')[1]!.text).toContain('task two')
  })

  it('drains a backlog in FIFO order', async () => {
    const { comm, startsTo, finish } = harness()
    await relayTo(comm, 'code', 'one')
    await relayTo(comm, 'code', 'two')
    await relayTo(comm, 'code', 'three')

    // Release the in-flight one, then the one promoted in its place.
    await finish('t-1')
    await finish(startsTo('code')[1]!.taskId)

    const dispatched = startsTo('code')
    expect(dispatched).toHaveLength(3)
    expect(dispatched.map((s) => s.text.match(/TASK: (\w+)/)?.[1])).toEqual(['one', 'two', 'three'])
  })

  it('refuses only once the queue is FULL, with a clear reason', async () => {
    const { comm } = harness()
    await relayTo(comm, 'code', 'in-flight')
    // MAX_QUEUED_PER_TARGET = 5
    for (let i = 0; i < 5; i++) {
      const r = await relayTo(comm, 'code', `queued ${i}`)
      expect(r.status).toBe('sent')
    }
    const overflow = await relayTo(comm, 'code', 'too much')
    expect(overflow.status).toBe('declined')
    expect(overflow.error).toMatch(/limit/i)
  })

  it('frees a queue slot once a queued relay is dispatched', async () => {
    const { comm, finish } = harness()
    await relayTo(comm, 'code', 'in-flight')
    for (let i = 0; i < 5; i++) await relayTo(comm, 'code', `q${i}`)
    expect((await relayTo(comm, 'code', 'full')).status).toBe('declined')

    await finish('t-1') // promotes q0 → one slot opens

    expect((await relayTo(comm, 'code', 'now ok')).status).toBe('sent')
  })
})

describe('relays to DIFFERENT targets are not serialized against each other', () => {
  it('dispatches both immediately', async () => {
    const { comm, startsTo } = harness()
    const a = await relayTo(comm, 'code', 'for code', 'telegram')
    const b = await relayTo(comm, 'assistant', 'for assistant', 'telegram')

    expect(a.status).toBe('sent')
    expect(b.status).toBe('sent')
    expect(b.response).not.toMatch(/queued/i)
    // Both ran immediately — neither was made to wait on the other.
    expect(startsTo('code')).toHaveLength(1)
    expect(startsTo('assistant')).toHaveLength(1)
  })

  it('treats different conversations of one channel as different targets', async () => {
    const { comm, startsTo } = harness()
    await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'x', toWorkspace: 'whatsapp', toConversation: 'a@s.whatsapp.net', intent: 'one' })
    await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'x', toWorkspace: 'whatsapp', toConversation: 'b@s.whatsapp.net', intent: 'two' })
    expect(startsTo('whatsapp')).toHaveLength(2) // two contacts messaged at once
  })
})

describe('preserved guards', () => {
  it('still refuses a self-relay', async () => {
    const { comm } = harness()
    const res = await relayTo(comm, 'assistant', 'to myself', 'assistant')
    expect(res.status).toBe('declined')
    expect(res.error).toMatch(/cannot relay to itself/i)
  })

  it('records a queued relay in the network log like any other', async () => {
    const { comm } = harness()
    await relayTo(comm, 'code', 'first')
    await relayTo(comm, 'code', 'queued one')
    const intents = comm.recent(10).map((r) => r.intent)
    expect(intents).toContain('first')
    expect(intents).toContain('queued one')
  })
})

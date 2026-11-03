import { describe, expect, it, vi } from 'vitest'
import { CallAgentTurn } from '../main/calls/CallAgentTurn'
import type { AgentEvent } from '@shared/types'

/** A bus that behaves like the real one: `on` returns its unsubscribe. */
function bus() {
  const handlers = new Set<(payload: unknown) => void>()
  return {
    on(_event: string, handler: (payload: unknown) => void): () => void {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
    emit(payload: unknown): void {
      for (const h of handlers) h(payload)
    },
    get size(): number {
      return handlers.size
    }
  }
}

interface Run {
  text: string
  taskId: string
}

/**
 * A chat service whose run emits a real `agent:event` stream — deltas then a
 * terminal `done` — so the reply is collected the way the app collects it.
 */
function fakeChat(chunks: string[]) {
  const runs: Run[] = []
  let taskId = ''
  const service = {
    runs,
    start: async (_w: string, text: string, opts?: { taskId: string }): Promise<{ taskId: string }> => {
      taskId = opts?.taskId ?? 'unknown'
      runs.push({ text, taskId })
      return { taskId }
    },
    cancel: (): void => {
      taskId = ''
    }
  }
  return {
    runs,
    service,
    /** Stream the reply, then end the run. */
    async flushEnd(busEmit: (payload: unknown) => void): Promise<void> {
      for (const c of chunks) {
        busEmit({ type: 'text_delta', taskId, workspace: 'code', text: c })
      }
      const ended = taskId
      taskId = ''
      if (ended) busEmit({ type: 'done', taskId: ended, reason: 'complete' })
    }
  }
}

/**
 * The real seam this covers: a spoken turn must return exactly the assistant's
 * text for ITS task, collected from the same `agent:event` stream the renderer
 * reads — not invented, and not another run's words.
 */
describe('a call turn runs through the agent and collects the reply', () => {
  it('returns the text the run streamed', async () => {
    const b = bus()
    const chat = fakeChat(['On ', 'it. ', 'Done.'])
    const turn = new CallAgentTurn({ chat: chat.service, bus: b })

    const started = turn.run('code', 'ship the fix', 'call-1-1', new AbortController().signal)
    await chat.flushEnd(b.emit.bind(b))
    const reply = await started

    expect(reply).toBe('On it. Done.')
    expect(chat.runs).toEqual([{ text: 'ship the fix', taskId: 'call-1-1' }])
  })

  it('ignores another run\'s deltas', async () => {
    const b = bus()
    const chat = fakeChat([])
    const turn = new CallAgentTurn({ chat: chat.service, bus: b })
    b.emit({
      type: 'text_delta',
      taskId: 'someone-else',
      workspace: 'code',
      text: 'NOT MINE'
    } as AgentEvent)
    const started = turn.run('code', 'hello', 'call-2-1', new AbortController().signal)
    await chat.flushEnd(b.emit.bind(b))
    expect(await started).toBe('')
  })

  it('returns empty when the owner barges in', async () => {
    const b = bus()
    const cancel = vi.fn()
    const chat = {
      start: async () => ({ taskId: 'call-3-1' }),
      cancel
    }
    const turn = new CallAgentTurn({
      chat,
      bus: b
    })
    const ac = new AbortController()
    const started = turn.run('code', 'tell me a long story', 'call-3-1', ac.signal)
    ac.abort()
    expect(await started).toBe('')
    // The aborted run is cancelled, not left streaming into a hung-up call.
    expect(cancel).toHaveBeenCalledWith('call-3-1')
  })

  it('leaves no listener behind once a turn ends', async () => {
    const b = bus()
    const chat = fakeChat(['ok'])
    const turn = new CallAgentTurn({ chat: chat.service, bus: b })
    const before = b.size
    const started = turn.run('code', 'one', 'call-4-1', new AbortController().signal)
    await chat.flushEnd(b.emit.bind(b))
    await started
    expect(b.size).toBe(before)
  })
})

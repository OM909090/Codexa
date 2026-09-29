import { describe, it, expect, vi } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { AgentCommService } from '../main/agent/AgentCommService'
import type { AgentEvent, WorkspaceId } from '@shared/types'
import type { IChatService } from '../main/contracts'

/**
 * RELAY COLLECTOR RACE — a COMPLETED relay reported as a TIMEOUT
 * ─────────────────────────────────────────────────────────────
 * `dispatch()` used to subscribe to the target's events only AFTER
 * `await chat.start(...)` resolved. But the real `ChatService.start` launches the
 * orchestrator run BEFORE it returns, and `Orchestrator.run` emits `started`
 * synchronously before its first await — so the collector reliably missed
 * `started`, and could miss a fast `done` as well.
 *
 * Missing `done` was the damaging case: the relay promise never resolved, so it
 * sat until the 15-minute fire-and-forget timer and then settled as TIMEOUT for a
 * target that had actually reached the workspace, done the work, and finished —
 * leaving the exchange stuck on "sent" with no completion tick, which is exactly
 * what was observed on a telegram → studio delegation.
 *
 * WHY THIS WAS NEVER CAUGHT: the existing suite's `fakeChat` emits the target's
 * events on a `setTimeout(0)` macrotask specifically "so the background collector
 * has already subscribed" — i.e. the harness reproduced the safe ordering, not the
 * real one. These tests emit the lifecycle SYNCHRONOUSLY inside `start()`, which is
 * how production actually behaves.
 */

type Emit = (bus: EventBus, taskId: string, workspace: WorkspaceId) => void

/**
 * Fake ChatService that emits the target's whole lifecycle SYNCHRONOUSLY inside
 * `start()` — strictly before `dispatch` could subscribe under the old code.
 */
function syncEmittingChat(bus: EventBus, emit: Emit | null): IChatService {
  let n = 0
  const svc: Partial<IChatService> = {
    async start(workspace) {
      const taskId = `t-${++n}`
      emit?.(bus, taskId, workspace)
      return { taskId }
    },
    cancel() {},
    cancelWorkspace() {}, isTaskActive() { return false },
    clearSessionMemory() {},
    resetConversation() {
      return 'reset'
    },
  }
  return svc as IChatService
}

const ev = (e: AgentEvent): AgentEvent => e
const tick = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('relay collector subscribes BEFORE the target starts', () => {
  it('settles as RESPONDED when the whole lifecycle fires before start() resolves', async () => {
    const bus = new EventBus()
    const comm = new AgentCommService(
      syncEmittingChat(bus, (b, taskId, workspace) => {
        // Real ordering: `started` is emitted synchronously by the run.
        b.emit('agent:event', ev({ type: 'started', taskId, workspace, title: 'reel' }))
        b.emit('agent:event', ev({ type: 'text_delta', taskId, workspace, text: 'rendered reel.mp4' }))
        b.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'end_turn' }))
      }),
      bus
    )

    const res = await comm.relay({
      fromWorkspace: 'telegram',
      fromTaskId: 'p1',
      toWorkspace: 'code',
      intent: 'make a reel about the new release'
    })
    // One-shot ack: the caller still does not block.
    expect(res.status).toBe('sent')

    await tick()

    const rec = comm.recent().find((r) => r.id === res.id)
    // BEFORE the fix this stayed 'sent' and later became 'timeout'.
    expect(rec?.status).toBe('responded')
    expect(rec?.status).not.toBe('timeout')
  })

  it("carries the target's reply text into the settled record (the report-back payload)", async () => {
    const bus = new EventBus()
    const comm = new AgentCommService(
      syncEmittingChat(bus, (b, taskId, workspace) => {
        b.emit('agent:event', ev({ type: 'started', taskId, workspace, title: 'x' }))
        b.emit('agent:event', ev({ type: 'text_delta', taskId, workspace, text: 'reel.mp4 — 42s, 1080x1920' }))
        b.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'end_turn' }))
      }),
      bus
    )
    const res = await comm.relay({
      fromWorkspace: 'telegram',
      fromTaskId: 'p1',
      toWorkspace: 'code',
      intent: 'make a reel'
    })
    await tick()
    expect(comm.recent().find((r) => r.id === res.id)?.response).toContain('reel.mp4')
  })

  it('treats a synchronous target ERROR as failed (not a timeout)', async () => {
    const bus = new EventBus()
    const comm = new AgentCommService(
      syncEmittingChat(bus, (b, taskId, workspace) => {
        b.emit('agent:event', ev({ type: 'started', taskId, workspace, title: 'x' }))
        b.emit('agent:event', ev({ type: 'error', taskId, workspace, message: 'no model selected' }))
        b.emit('agent:event', ev({ type: 'done', taskId, workspace, reason: 'error' }))
      }),
      bus
    )
    const res = await comm.relay({
      fromWorkspace: 'telegram',
      fromTaskId: 'p1',
      toWorkspace: 'code',
      intent: 'do it'
    })
    await tick()
    const rec = comm.recent().find((r) => r.id === res.id)
    expect(rec?.status).toBe('failed')
    expect(rec?.error).toContain('no model selected')
  })

  it('settles immediately as FAILED when the target task cannot be created', async () => {
    // start() throws → the collector must settle now, not sit on the 15-min timer.
    const bus = new EventBus()
    const chat = {
      async start() {
        throw new Error('workspace unavailable')
      },
      cancel() {},
      cancelWorkspace() {}, isTaskActive() { return false },
      clearSessionMemory() {},
      resetConversation() {
        return 'reset'
      },
    } as unknown as IChatService
    const comm = new AgentCommService(chat, bus)

    const res = await comm.relay({
      fromWorkspace: 'telegram',
      fromTaskId: 'p1',
      toWorkspace: 'code',
      intent: 'do it'
    })
    await tick()
    expect(comm.recent().find((r) => r.id === res.id)?.status).toBe('failed')
  })

  it('still reports a REAL timeout when the target genuinely never finishes', async () => {
    vi.useFakeTimers()
    try {
      const bus = new EventBus()
      // Emits nothing at all — the timeout path must still fire.
      const comm = new AgentCommService(syncEmittingChat(bus, null), bus)
      const res = await comm.relay({
        fromWorkspace: 'telegram',
        fromTaskId: 'p1',
        toWorkspace: 'code',
        intent: 'a job that never completes'
      })
      // Past the 15-minute fire-and-forget window.
      await vi.advanceTimersByTimeAsync(16 * 60_000)
      expect(comm.recent().find((r) => r.id === res.id)?.status).toBe('timeout')
    } finally {
      vi.useRealTimers()
    }
  })
})

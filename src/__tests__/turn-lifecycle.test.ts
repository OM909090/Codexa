import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatService } from '../main/chat/ChatService'
import { SessionService } from '../main/chat/SessionService'
import { EventBus } from '../main/core/EventBus'
import { MemoryService } from '../main/memory/MemoryService'
import { WorkspaceService } from '../main/workspace/WorkspaceService'
import { Orchestrator } from '../main/agent/Orchestrator'
import { warmModelWithin, WARM_MODEL_DEADLINE_MS } from '../main/provider/warmWithin'
import type { IEpisodeService, IOrchestrator, IProviderService, IToolRegistry, ProviderStreamEvent, RunOptions } from '../main/contracts'
import type { AgentEvent, WorkspaceId } from '@shared/types'

/**
 * Turn and session lifecycle: the paths that decide whether a run starts,
 * stops, or keeps its context.
 */

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

interface Harness {
  chat: ChatService
  sessions: SessionService
  memory: MemoryService
  bus: EventBus
  events: AgentEvent[]
  runs: Map<string, RunOptions>
  /** `isSuperseded()` as the run saw it when it was aborted (it is cleared once the run settles). */
  supersededAtAbort: Map<string, boolean>
  /** Resolve a run (the orchestrator finished). */
  finish: (taskId: string) => void
}

/**
 * ChatService over a fake orchestrator. A run stays pending until `finish()`.
 * When `obeyAbort` it also settles as soon as it is cancelled (a well-behaved
 * run); otherwise it ignores the signal (a stuck one).
 */
function harness(opts: { obeyAbort?: boolean } = {}): Harness {
  const bus = new EventBus()
  const sessions = new SessionService(null, bus, null)
  const memory = new MemoryService(null)
  const runs = new Map<string, RunOptions>()
  const resolvers = new Map<string, () => void>()
  const supersededAtAbort = new Map<string, boolean>()
  const events: AgentEvent[] = []
  bus.on('agent:event', (e) => events.push(e as AgentEvent))
  const orchestrator: IOrchestrator = {
    run: (o: RunOptions) =>
      new Promise<void>((resolve) => {
        runs.set(o.taskId, o)
        resolvers.set(o.taskId, resolve)
        o.signal.addEventListener(
          'abort',
          () => {
            supersededAtAbort.set(o.taskId, o.isSuperseded?.() ?? false)
            if (opts.obeyAbort) resolve()
          },
          { once: true }
        )
      })
  }
  return {
    chat: new ChatService(orchestrator, memory, sessions, bus),
    sessions,
    memory,
    bus,
    events,
    runs,
    supersededAtAbort,
    finish: (taskId) => resolvers.get(taskId)?.()
  }
}

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('single-flight holds for prompts that arrive together', () => {
  it('lets the LATER of two back-to-back prompts supersede the earlier, instead of running both', async () => {
    const h = harness({ obeyAbort: true })
    const x = await h.chat.start('code', 'first task')

    // Both arrive while X is still running. Each awaits before it claims the
    // conversation, and both used to pass the in-flight check and run together.
    const [a, b] = await Promise.all([h.chat.start('code', 'second'), h.chat.start('code', 'third')])

    expect(h.runs.get(x.taskId)!.signal.aborted).toBe(true)
    expect(h.runs.get(a.taskId)!.signal.aborted).toBe(true)
    expect(h.supersededAtAbort.get(a.taskId)).toBe(true) // taken over by the later prompt, not a plain Stop
    expect(h.runs.get(b.taskId)!.signal.aborted).toBe(false) // the one left running
    const key = h.runs.get(b.taskId)!.memoryKey!
    expect(h.memory.recall(key).map((m) => m.content)).toEqual(['first task', 'second', 'third'])
    h.finish(b.taskId)
  })

  it('keeps separate conversations independent (no queueing across keys)', async () => {
    const h = harness({ obeyAbort: true })
    const a = await h.chat.start('code', 'code work')
    const b = await h.chat.start('assistant', 'assistant work')
    expect(h.runs.get(a.taskId)!.signal.aborted).toBe(false)
    expect(h.runs.get(b.taskId)!.signal.aborted).toBe(false)
  })
})

describe('Stop always ends the task for the UI', () => {
  it('emits done:cancelled when a cancelled run never unwinds', async () => {
    vi.useFakeTimers()
    const h = harness({ obeyAbort: false }) // ignores the abort: stuck
    const { taskId } = await h.chat.start('code', 'long job')
    h.chat.cancel(taskId)

    await vi.advanceTimersByTimeAsync(9_000)
    expect(h.events.some((e) => e.type === 'done' && e.taskId === taskId)).toBe(false)
    await vi.advanceTimersByTimeAsync(2_000)
    const done = h.events.filter((e) => e.type === 'done' && e.taskId === taskId)
    expect(done).toHaveLength(1)
    expect(done[0]).toMatchObject({ reason: 'cancelled', workspace: 'code' })
    // The run is still tracked until it really settles.
    expect(h.chat.isTaskActive(taskId)).toBe(true)
  })

  it('does not emit a second done when the run unwinds normally', async () => {
    vi.useFakeTimers()
    const h = harness({ obeyAbort: false })
    const { taskId } = await h.chat.start('code', 'job')
    h.bus.on('agent:event', () => undefined)
    h.chat.cancel(taskId)
    // The real orchestrator emits its own done while unwinding.
    h.bus.emit('agent:event', { type: 'done', taskId, workspace: 'code', reason: 'cancelled' })
    h.finish(taskId)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(h.events.filter((e) => e.type === 'done' && e.taskId === taskId)).toHaveLength(1)
  })

  it('Stop-all frees each conversation for the next prompt at once', async () => {
    const h = harness({ obeyAbort: true })
    const a = await h.chat.start('code', 'job')
    h.chat.cancelWorkspace('code')
    await tick()
    const b = await h.chat.start('code', 'next')
    expect(h.runs.get(a.taskId)!.signal.aborted).toBe(true)
    expect(h.runs.get(b.taskId)!.signal.aborted).toBe(false)
  })
})

describe('switching away never wipes a running conversation', () => {
  it('keeps the live window of an in-flight run, and reclaims it once the run is done', async () => {
    const h = harness({ obeyAbort: true })
    const { taskId } = await h.chat.start('code', 'refactor the parser')
    const key = h.runs.get(taskId)!.memoryKey!

    h.chat.clearSessionMemory('code') // what a workspace switch does
    expect(h.memory.recall(key).map((m) => m.content)).toEqual(['refactor the parser'])

    h.finish(taskId)
    await tick()
    h.chat.clearSessionMemory('code')
    expect(h.memory.recall(key)).toEqual([])
  })
})

describe('a prompt after deleting the open session', () => {
  it('starts a fresh session instead of continuing an older, unrelated one', async () => {
    const h = harness({ obeyAbort: true })
    const older = h.sessions.create('assistant').sessionId
    const first = await h.chat.start('assistant', 'plan my trip')
    h.finish(first.taskId)
    await tick()

    const open = h.sessions.create('assistant').sessionId
    const second = await h.chat.start('assistant', 'draft the email')
    h.finish(second.taskId)
    await tick()

    h.sessions.deleteSession(open)
    const third = await h.chat.start('assistant', 'new topic')
    const key = h.runs.get(third.taskId)!.memoryKey!

    expect(key).not.toContain(older)
    expect(key).not.toContain(open)
    // The new prompt carries none of the older conversation's context.
    expect(h.memory.recall(key).map((m) => m.content)).toEqual(['new topic'])
    expect(h.sessions.messages(older).map((m) => m.content)).toEqual(['plan my trip'])
  })

  it('keeps resuming the open session when an OLDER one is deleted', async () => {
    const h = harness({ obeyAbort: true })
    const older = h.sessions.create('assistant').sessionId
    const open = h.sessions.create('assistant').sessionId
    h.sessions.deleteSession(older)
    const t = await h.chat.start('assistant', 'continue')
    expect(h.runs.get(t.taskId)!.memoryKey).toContain(open)
  })
})

describe('the run always reports how it ended', () => {
  it('still emits done with the real reason when the episode log throws', async () => {
    const bus = new EventBus()
    const events: AgentEvent[] = []
    bus.on('agent:event', (e) => events.push(e as AgentEvent))
    const provider = {
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000,
      stream: async function* () {
        yield { type: 'text', text: 'all done' } as ProviderStreamEvent
        yield { type: 'stop' } as ProviderStreamEvent
      }
    } as unknown as IProviderService
    const tools = { listFor: () => [], has: () => false, execute: async () => ({ text: '' }) } as unknown as IToolRegistry
    const episodes = {
      record: () => {
        throw new Error('database is locked')
      },
      recent: () => [],
      experienceFor: () => '',
      dispose: () => undefined
    } as unknown as IEpisodeService
    const orch = new Orchestrator(provider, tools, bus, undefined, undefined, undefined, undefined, undefined, episodes, undefined, undefined, () => ({ maxSteps: 4, autoResumeMax: 0 }))

    await orch.run({ taskId: 't1', workspace: 'assistant', prompt: 'hi', signal: new AbortController().signal })

    const done = events.filter((e) => e.type === 'done')
    expect(done).toHaveLength(1)
    expect(done[0]).toMatchObject({ reason: 'end_turn' })
  })
})

describe('warmModelWithin', () => {
  it('never holds a turn longer than the deadline', async () => {
    vi.useFakeTimers()
    const warmModel = vi.fn(() => new Promise<void>(() => undefined)) // hangs forever
    let settled = false
    void warmModelWithin({ warmModel }).then(() => (settled = true))
    await vi.advanceTimersByTimeAsync(WARM_MODEL_DEADLINE_MS - 1)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toBe(true)
  })

  it('returns as soon as a fast warm finishes, and swallows its failure', async () => {
    await expect(warmModelWithin({ warmModel: async () => undefined })).resolves.toBeUndefined()
    await expect(warmModelWithin({ warmModel: () => Promise.reject(new Error('down')) })).resolves.toBeUndefined()
    await expect(warmModelWithin({})).resolves.toBeUndefined()
  })
})

describe('WorkspaceService switching', () => {
  function service(): { ws: WorkspaceService; announced: WorkspaceId[]; flushed: WorkspaceId[] } {
    const bus = new EventBus()
    const ws = new WorkspaceService(bus)
    const announced: WorkspaceId[] = []
    const flushed: WorkspaceId[] = []
    bus.on('workspace:active-changed', (w) => announced.push(w as WorkspaceId))
    ws.onBeforeSwitch = (old) => flushed.push(old)
    return { ws, announced, flushed }
  }

  it('applies a too-rapid switch shortly afterwards instead of dropping it', async () => {
    vi.useFakeTimers()
    const { ws, announced } = service()
    ws.switch('code')
    ws.switch('telegram') // within the interval
    expect(ws.active()).toBe('code')
    await vi.advanceTimersByTimeAsync(500)
    expect(ws.active()).toBe('telegram')
    expect(announced).toEqual(['code', 'telegram'])
  })

  it('coalesces a burst to the LAST request', async () => {
    vi.useFakeTimers()
    const { ws, announced, flushed } = service()
    ws.switch('code')
    ws.switch('telegram')
    ws.switch('whatsapp')
    await vi.advanceTimersByTimeAsync(600)
    expect(ws.active()).toBe('whatsapp')
    expect(announced).toEqual(['code', 'whatsapp'])
    expect(flushed).toEqual(['assistant', 'code'])
  })

  it('cancels a pending switch when the user returns to the current workspace', async () => {
    vi.useFakeTimers()
    const { ws, announced } = service()
    ws.switch('code')
    ws.switch('telegram')
    ws.switch('code')
    await vi.advanceTimersByTimeAsync(600)
    expect(ws.active()).toBe('code')
    expect(announced).toEqual(['code'])
  })

  it('never throws for ordinary navigation, however often', async () => {
    vi.useFakeTimers()
    const { ws } = service()
    const order: WorkspaceId[] = ['code', 'assistant', 'telegram', 'whatsapp']
    for (let i = 0; i < 40; i++) {
      expect(() => ws.switch(order[i % order.length]!)).not.toThrow()
      await vi.advanceTimersByTimeAsync(300)
    }
    await vi.advanceTimersByTimeAsync(1_000)
    expect(ws.active()).toBe(order[39 % order.length])
  })

  it('still rejects an unknown workspace', () => {
    const { ws } = service()
    expect(() => ws.switch('studio' as WorkspaceId)).toThrow(/invalid workspace/)
  })
})

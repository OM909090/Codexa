import { describe, it, expect } from 'vitest'
import {
  SchedulerService,
  MIN_EVERY_MS,
  MIN_DELAY_MS,
  type ScheduledWake,
  type SchedulerStore,
  type CreateWakeInput,
  type IScheduler,
} from '../main/schedule/SchedulerService'
import { createScheduleTools } from '../main/agent/tools/builtin/ScheduleTools'
import { ChatService } from '../main/chat/ChatService'
import { SessionService } from '../main/chat/SessionService'
import { EventBus } from '../main/core/EventBus'
import { MemoryService } from '../main/memory/MemoryService'
import type { IOrchestrator, RunOptions, ToolResult } from '../main/contracts'

/**
 * Self-wake scheduler (the agent's personal cron). The firing decision is a pure
 * tick() over an injected clock, so behaviour is verified WITHOUT real timers;
 * durability + startup re-arm are exercised via an in-memory store. The
 * schedule_wake tool is driven through a fake IScheduler to assert input parsing
 * (inSeconds/everySeconds/at → the scheduler's delayMs/everyMs/at).
 */
const SIGNAL = new AbortController().signal
const noTimers = {
  setInterval: (): ReturnType<typeof setInterval> => ({}) as unknown as ReturnType<typeof setInterval>,
  clearInterval: (): void => undefined
}

function makeService(fire: (w: ScheduledWake) => void, nowRef: { t: number }, seed: ScheduledWake[] = []) {
  let stored: ScheduledWake[] = [...seed]
  const store: SchedulerStore = { load: () => stored, save: (w) => { stored = [...w] } }
  const svc = new SchedulerService({ fire, store, now: () => nowRef.t, ...noTimers })
  return { svc, getStored: (): ScheduledWake[] => stored }
}

describe('SchedulerService', () => {
  it('fires a one-shot only after its time, exactly once, then drops it', () => {
    const nowRef = { t: 1000 }
    const fired: ScheduledWake[] = []
    const { svc } = makeService((w) => fired.push(w), nowRef)
    const wake = svc.create({ workspace: 'assistant', prompt: 'ping', delayMs: 5000 })
    expect(wake.fireAt).toBe(6000)
    expect(svc.tick()).toEqual([]) // now 1000 < 6000
    nowRef.t = 6000
    expect(svc.tick()).toHaveLength(1)
    expect(fired.map((w) => w.prompt)).toEqual(['ping'])
    expect(svc.list()).toHaveLength(0) // one-shot removed after firing
    nowRef.t = 999_999
    expect(svc.tick()).toEqual([]) // never fires again
    expect(fired).toHaveLength(1)
  })

  it('re-arms a recurring wake by its interval instead of dropping it', () => {
    const nowRef = { t: 1000 }
    const fired: ScheduledWake[] = []
    const { svc } = makeService((w) => fired.push(w), nowRef)
    const wake = svc.create({ workspace: 'assistant', prompt: 'check', everyMs: 60_000 })
    expect(wake.fireAt).toBe(61_000) // now + everyMs when no start given
    nowRef.t = 61_000
    svc.tick()
    const listed = svc.list()
    expect(listed).toHaveLength(1)
    expect(listed[0]!.fireAt).toBe(121_000) // advanced by everyMs
    expect(fired).toHaveLength(1)
  })

  it('floors a sub-minute recurring interval and clamps a past one-shot time', () => {
    const nowRef = { t: 10_000 }
    const { svc } = makeService(() => undefined, nowRef)
    expect(svc.create({ workspace: 'assistant', prompt: 'x', everyMs: 5_000 }).everyMs).toBe(MIN_EVERY_MS)
    expect(svc.create({ workspace: 'assistant', prompt: 'x', at: 500 }).fireAt).toBe(10_000 + MIN_DELAY_MS)
  })

  it('cancels a wake and reports whether one was removed', () => {
    const nowRef = { t: 1000 }
    const { svc } = makeService(() => undefined, nowRef)
    const w = svc.create({ workspace: 'assistant', prompt: 'x', delayMs: 5000 })
    expect(svc.cancel(w.id)).toBe(true)
    expect(svc.cancel(w.id)).toBe(false)
    expect(svc.list()).toHaveLength(0)
  })

  it('rejects a wake with no prompt or no timing', () => {
    const { svc } = makeService(() => undefined, { t: 1 })
    expect(() => svc.create({ workspace: 'assistant', prompt: '   ', delayMs: 1000 })).toThrow()
    expect(() => svc.create({ workspace: 'assistant', prompt: 'x' })).toThrow()
  })

  it('persists wakes and fires an OVERDUE one-shot on startup (survives a restart)', () => {
    const nowRef = { t: 100_000 }
    const fired: ScheduledWake[] = []
    const seed: ScheduledWake[] = [{ id: 'x1', workspace: 'assistant', prompt: 'resume', createdAt: 1, fireAt: 5000 }]
    const { svc } = makeService((w) => fired.push(w), nowRef, seed)
    svc.start()
    expect(fired.map((w) => w.prompt)).toEqual(['resume']) // overdue → fired on start
    expect(svc.list()).toHaveLength(0)
  })

  it('scopes list() to a workspace', () => {
    const { svc } = makeService(() => undefined, { t: 1000 })
    svc.create({ workspace: 'assistant', prompt: 'a', delayMs: 5000 })
    svc.create({ workspace: 'code', prompt: 'b', delayMs: 5000 })
    expect(svc.list('assistant').map((w) => w.prompt)).toEqual(['a'])
    expect(svc.list()).toHaveLength(2)
  })
})

function fakeScheduler() {
  const created: CreateWakeInput[] = []
  const wakes: ScheduledWake[] = []
  const sched: IScheduler = {
    create(input) {
      created.push(input)
      const w: ScheduledWake = {
        id: `w${created.length}`,
        workspace: input.workspace,
        prompt: input.prompt,
        createdAt: 0,
        fireAt: 0,
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
        ...(input.everyMs ? { everyMs: input.everyMs } : {})
      }
      wakes.push(w)
      return w
    },
    list: () => wakes,
    runs: () => [],
    cancel(id) {
      const i = wakes.findIndex((w) => w.id === id)
      if (i >= 0) {
        wakes.splice(i, 1)
        return true
      }
      return false
    }
  }
  return { sched, created, wakes }
}

const runTool = (sched: IScheduler) => {
  const t = createScheduleTools(sched).find((x) => x.name === 'schedule_wake')
  if (!t) throw new Error('schedule_wake missing')
  return (input: Record<string, unknown>): Promise<ToolResult> => t.run(input, SIGNAL)
}

describe('schedule_wake tool', () => {
  it('creates a one-shot from inSeconds (→ delayMs)', async () => {
    const { sched, created } = fakeScheduler()
    const res = await runTool(sched)({ action: 'create', prompt: 'do X', inSeconds: 120, __workspace: 'assistant' })
    expect(res.isError).toBeUndefined()
    expect(created[0]!.delayMs).toBe(120_000)
    expect(created[0]!.prompt).toBe('do X')
    expect(res.text).toContain('Scheduled wake')
  })

  it('creates a recurring wake from everySeconds (→ everyMs) and carries the conversation id', async () => {
    const { sched, created } = fakeScheduler()
    await runTool(sched)({ action: 'create', prompt: 'ping', everySeconds: 3600, __workspace: 'telegram', __conversationId: '12345' })
    expect(created[0]!.everyMs).toBe(3_600_000)
    expect(created[0]!.conversationId).toBe('12345')
  })

  it('parses an ISO `at` into epoch ms', async () => {
    const { sched, created } = fakeScheduler()
    await runTool(sched)({ action: 'create', prompt: 'p', at: '2026-08-14T09:00:00Z', __workspace: 'assistant' })
    expect(created[0]!.at).toBe(Date.parse('2026-08-14T09:00:00Z'))
  })

  it('errors on a missing prompt or missing timing', async () => {
    const { sched } = fakeScheduler()
    expect((await runTool(sched)({ action: 'create', inSeconds: 10, __workspace: 'assistant' })).isError).toBe(true)
    expect((await runTool(sched)({ action: 'create', prompt: 'p', __workspace: 'assistant' })).isError).toBe(true)
  })

  it('lists and cancels', async () => {
    const { sched } = fakeScheduler()
    await runTool(sched)({ action: 'create', prompt: 'p', inSeconds: 10, __workspace: 'assistant' })
    const listed = await runTool(sched)({ action: 'list', __workspace: 'assistant' })
    expect(listed.text).toContain('w1')
    expect((await runTool(sched)({ action: 'cancel', id: 'w1', __workspace: 'assistant' })).text).toContain('Cancelled')
    expect((await runTool(sched)({ action: 'cancel', id: 'nope', __workspace: 'assistant' })).text).toContain('No scheduled wake')
  })
})

/**
 * A scheduled wake must fire into the SESSION it was scheduled from.
 *
 * THE BUG: the desktop send carried no conversationId, so the run's memory key
 * collapsed to the bare workspace and the orchestrator injected
 * `__conversationId: ''`. ScheduleTools read that as "no lane", so the wake
 * persisted as `{ workspace: 'code', conversationId: undefined }` and the fire
 * path called `chat.start(workspace, prompt, {})` — a bare-workspace start, which
 * resolves to whichever session is CURRENTLY active. The follow-up therefore
 * appeared in the rightmost/most-recent session rather than the one that asked
 * for it: "the schedule is not attached to the session it was scheduled in".
 *
 * THE FIX (session-scoped conversation keys): the key is now
 * `<workspace>#<sessionId>`, so the injected `__conversationId` IS the origin
 * session id, it round-trips through the durable wake, and the fire path starts
 * that exact conversation. This covers the whole loop end to end.
 */
describe('a scheduled wake fires into its ORIGIN session', () => {
  /** The `__conversationId` the orchestrator injects for a given memory key — the
   *  real derivation from `Orchestrator.handleToolCall`, not a restatement. */
  const injectedConversationId = (memoryKey: string): string =>
    memoryKey.includes('#') ? memoryKey.slice(memoryKey.indexOf('#') + 1) : ''

  /** ChatService over an orchestrator that only records the memory key each turn
   *  was given, so we can assert WHICH conversation the wake actually started. */
  function chatRecorder(): { chat: ChatService; sessions: SessionService; keyOf: (taskId: string) => string | undefined } {
    const bus = new EventBus()
    const sessions = new SessionService(null, bus, null)
    const keys = new Map<string, string>()
    const orchestrator: IOrchestrator = {
      run: (opts: RunOptions) => {
        keys.set(opts.taskId, opts.memoryKey ?? '')
        return Promise.resolve()
      }
    }
    return {
      chat: new ChatService(orchestrator, new MemoryService(null), sessions, bus),
      sessions,
      keyOf: (taskId) => keys.get(taskId)
    }
  }

  it('round-trips the origin session from the tool call to the fired turn', async () => {
    const { chat, sessions, keyOf } = chatRecorder()

    // 1. A turn runs in session A of the code workspace, and the agent schedules
    //    a follow-up from inside it.
    const first = await chat.start('code', 'work on the migration')
    const originKey = keyOf(first.taskId)!
    expect(originKey).toMatch(/^code#ws:code-/) // session-scoped, not bare
    const originSession = injectedConversationId(originKey)
    expect(originSession).toMatch(/^ws:code-/)

    const { sched, wakes } = fakeScheduler()
    await runTool(sched)({
      action: 'create',
      prompt: 'check the migration finished',
      inSeconds: 60,
      __workspace: 'code',
      __conversationId: originSession
    })

    // 2. The durable wake carries the origin session (it used to be undefined).
    expect(wakes[0]!.conversationId).toBe(originSession)

    // 3. The user opens a NEW session and prompts it, so session B is now the
    //    active one — this is what used to steal the wake, because a bare start
    //    resolves through `activeFor(workspace)`.
    sessions.create('code')
    const second = await chat.start('code', 'something else entirely')
    expect(keyOf(second.taskId)).not.toBe(originKey)

    // 4. The fire path, exactly as `createBackend` wires it.
    const wake = wakes[0]!
    const fired = await chat.start(
      wake.workspace,
      wake.prompt,
      wake.conversationId ? { conversationId: wake.conversationId } : {}
    )

    // THE REGRESSION THIS LOCKS DOWN: the wake ran in session A, not the newer one.
    expect(keyOf(fired.taskId)).toBe(originKey)
  })

  it('still fires into the workspace default when there is no origin session', async () => {
    // A single-session surface injects an empty conversation id, so the wake keeps
    // no lane and a bare start is the CORRECT behaviour there.
    expect(injectedConversationId('telegram')).toBe('')
    const { sched, wakes } = fakeScheduler()
    await runTool(sched)({
      action: 'create',
      prompt: 'daily digest',
      inSeconds: 60,
      __workspace: 'telegram',
      __conversationId: ''
    })
    expect(wakes[0]!.conversationId).toBeUndefined()

    const { chat, keyOf } = chatRecorder()
    const wake = wakes[0]!
    const fired = await chat.start(wake.workspace, wake.prompt, wake.conversationId ? { conversationId: wake.conversationId } : {})
    expect(keyOf(fired.taskId)).toBe('telegram')
  })
})

describe('SchedulerService — run ledger (Control Room audit trail)', () => {
  it('records every fire with workspace, prompt, and task linkage', async () => {
    const nowRef = { t: 1000 }
    const { svc } = makeService(() => ({ taskId: 'task-1' }) as never, nowRef)
    svc.create({ workspace: 'code', prompt: 'nightly build check', delayMs: 5000 })
    nowRef.t = 6000
    svc.tick()
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
    const runs = svc.runs()
    expect(runs).toHaveLength(1)
    expect(runs[0]!.workspace).toBe('code')
    expect(runs[0]!.prompt).toBe('nightly build check')
    expect(runs[0]!.taskId).toBe('task-1')
    expect(runs[0]!.status).toBe('running')
  })

  it('settles a run to done with output when its turn completes', async () => {
    const nowRef = { t: 1000 }
    const { svc } = makeService(() => ({ taskId: 'task-9' }) as never, nowRef)
    svc.create({ workspace: 'assistant', prompt: 'remind me', delayMs: 5000 })
    nowRef.t = 6000
    svc.tick()
    await new Promise((r) => setTimeout(r, 0))
    svc.settleRun({ taskId: 'task-9' }, { status: 'done', output: 'Reminder delivered.' })
    const runs = svc.runs()
    expect(runs[0]!.status).toBe('done')
    expect(runs[0]!.output).toBe('Reminder delivered.')
    expect(runs[0]!.resolvedAt).toBe(6000)
  })

  it('ignores settle for unknown task ids (never throws)', () => {
    const nowRef = { t: 1000 }
    const { svc } = makeService(() => undefined, nowRef)
    expect(() => svc.settleRun({ taskId: 'nope' }, { status: 'done' })).not.toThrow()
    expect(svc.runs()).toHaveLength(0)
  })

  it('bounds the ledger at MAX_SCHEDULE_RUNS', async () => {
    const nowRef = { t: 1000 }
    const { svc } = makeService(() => undefined, nowRef)
    for (let i = 0; i < 210; i++) {
      svc.create({ workspace: 'assistant', prompt: `wake ${i}`, delayMs: 1000 })
      nowRef.t += 2000
      svc.tick()
      await Promise.resolve()
    }
    await new Promise((r) => setTimeout(r, 0))
    expect(svc.runs(500)).toHaveLength(200)
  })
})

describe('SchedulerService — run ledger tracking (who / how long / what came out)', () => {
  it('propagates creatorTaskId from wake to run', async () => {
    const nowRef = { t: 1000 }
    const { svc } = makeService(() => ({ taskId: 'task-7' }) as never, nowRef)
    svc.create({ workspace: 'assistant', prompt: 'ping', delayMs: 5000, creatorTaskId: 'creator-1' })
    nowRef.t = 6000
    svc.tick()
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
    const runs = svc.runs()
    expect(runs).toHaveLength(1)
    expect(runs[0]!.taskId).toBe('task-7')
    expect(runs[0]!.creatorTaskId).toBe('creator-1')
  })

  it('records durationMs + reason on settle', async () => {
    const nowRef = { t: 1000 }
    const { svc } = makeService(() => ({ taskId: 'task-8' }) as never, nowRef)
    svc.create({ workspace: 'code', prompt: 'build', delayMs: 5000 })
    nowRef.t = 6000
    svc.tick()
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
    nowRef.t = 9500
    svc.settleRun({ taskId: 'task-8' }, { status: 'done', output: 'ok', reason: 'end_turn' })
    const runs = svc.runs()
    expect(runs[0]!.status).toBe('done')
    expect(runs[0]!.durationMs).toBe(3500)
    expect(runs[0]!.reason).toBe('end_turn')
    expect(runs[0]!.resolvedAt).toBe(9500)
  })

  it('persists the run ledger and reloads it on start (bounded)', async () => {
    const nowRef = { t: 1000 }
    let storedRuns: import('../main/schedule/SchedulerService').ScheduleRun[] = []
    const runStore: import('../main/schedule/SchedulerService').RunLedgerStore = {
      load: () => storedRuns,
      save: (r) => {
        storedRuns = [...r]
      },
    }
    let stored: ScheduledWake[] = []
    const store: SchedulerStore = {
      load: () => stored,
      save: (w) => {
        stored = [...w]
      },
    }
    const svc = new SchedulerService({
      fire: () => undefined,
      store,
      runStore,
      now: () => nowRef.t,
      ...noTimers,
    })
    svc.create({ workspace: 'assistant', prompt: 'a', delayMs: 1000 })
    nowRef.t = 2000
    svc.tick()
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
    expect(storedRuns).toHaveLength(1)
    // A fresh service reloads the ledger instead of resetting to empty.
    const svc2 = new SchedulerService({
      fire: () => undefined,
      store,
      runStore,
      now: () => nowRef.t,
      ...noTimers,
    })
    svc2.start()
    expect(svc2.runs()).toHaveLength(1)
    expect(svc2.runs()[0]!.prompt).toBe('a')
  })

  it('notifies on create / cancel / settle so the Control Room re-pulls', async () => {
    const nowRef = { t: 1000 }
    let calls = 0
    let stored: ScheduledWake[] = []
    const store: SchedulerStore = {
      load: () => stored,
      save: (w) => {
        stored = [...w]
      },
    }
    const svc = new SchedulerService({
      fire: () => ({ taskId: 't1' }),
      store,
      now: () => nowRef.t,
      onChanged: () => {
        calls += 1
      },
      ...noTimers,
    })
    const w = svc.create({ workspace: 'assistant', prompt: 'x', delayMs: 5000 })
    expect(calls).toBe(1)
    // A second wake that stays pending past the tick (its fire time is later),
    // so cancel() actually removes something and notifies.
    const pending = svc.create({ workspace: 'assistant', prompt: 'later', delayMs: 60_000 })
    expect(calls).toBe(2)
    nowRef.t = 6000
    svc.tick()
    await Promise.resolve()
    svc.settleRun({ taskId: 't1' }, { status: 'done' })
    expect(calls).toBeGreaterThanOrEqual(4)
    expect(svc.cancel(pending.id)).toBe(true)
    expect(calls).toBeGreaterThanOrEqual(5)
    void w
  })

  it('passes the scheduling task as creatorTaskId from the tool', async () => {
    const { sched, created } = fakeScheduler()
    await runTool(sched)({
      action: 'create',
      prompt: 'remind me',
      inSeconds: 60,
      __workspace: 'assistant',
      __taskId: 'sched-task-1',
    })
    expect(created[0]!.creatorTaskId).toBe('sched-task-1')
  })
})

/**
 * SESSION ATTRIBUTION on the agent event stream — the "timeline bleed" fix.
 *
 * THE BUG: `AgentEvent` carried `workspace` + `taskId` and nothing else, so the
 * renderer's timeline reducer could only isolate by WORKSPACE. assistant, code and
 * studio hold several concurrent sessions, so a task streaming in session B passed
 * that filter and rendered into whichever session's transcript was open — its
 * `started` title, its text deltas, its tool rows. Worse, `subagent`/`notice`/
 * `todos` are task-CREATING events, so a phantom "Task" row with no user message
 * appeared in the session the user was reading.
 *
 * THE FIX: main stamps every task-scoped event with the session the run belongs
 * to, derived once from the run's memory key (`<workspace>#<sessionId>`), and the
 * reducer drops a KNOWN mismatch. Both unknowns fail OPEN — an unstamped event
 * (the single-session channels never stamp) and a view with no session yet both
 * render exactly as before, so the channel views' workspace-wide activity strips
 * are untouched.
 */
import { describe, expect, it } from 'vitest'
import { Orchestrator } from '../main/agent/Orchestrator'
import { ChatService } from '../main/chat/ChatService'
import { SessionService } from '../main/chat/SessionService'
import { EventBus } from '../main/core/EventBus'
import { MemoryService } from '../main/memory/MemoryService'
import { createTodoTools } from '../main/agent/tools/builtin/TodoTools'
import {
  agentEventIsForShownSession,
  makeSessionId,
  MULTI_SESSION_WORKSPACES,
  sessionIdForScopeKey,
  sessionIdFromScopeKey,
  type AgentEvent
} from '@shared/types'
import type { IOrchestrator, IProviderService, IToolRegistry, ProviderStreamEvent, RunOptions } from '../main/contracts'

// ── the pure scope-key → session derivation ──────────────────────────────────

describe('sessionIdFromScopeKey', () => {
  it('extracts the session id from a session-scoped conversation key', () => {
    const sid = makeSessionId('code', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
    expect(sessionIdFromScopeKey(`code#${sid}`)).toBe(sid)
  })

  it('returns undefined for a BARE workspace key (nothing to attribute to)', () => {
    expect(sessionIdFromScopeKey('code')).toBeUndefined()
    expect(sessionIdFromScopeKey('assistant')).toBeUndefined()
  })

  it('FAILS CLOSED on the single-session scope keys, so those surfaces stay unstamped', () => {
    // The channel bridges key per contact/chat and span many sessions in one
    // view — stamping them would start filtering the channel views' activity
    // strips.
    expect(sessionIdFromScopeKey('assistant#voice')).toBeUndefined()
    expect(sessionIdFromScopeKey('whatsapp#15551230000@s.whatsapp.net')).toBeUndefined()
    expect(sessionIdFromScopeKey('telegram#42')).toBeUndefined()
  })

  it('rejects a tail that is not a well-formed session id', () => {
    expect(sessionIdFromScopeKey('code#ws:notaworkspace-1')).toBeUndefined()
    expect(sessionIdFromScopeKey('code#ws:code')).toBeUndefined() // no `-uuid` segment
    expect(sessionIdFromScopeKey('code#')).toBeUndefined()
  })

  it('accepts only a session id whose own workspace parses (the id, not the prefix, is the source)', () => {
    // The prefix is NOT trusted to describe the tail: the tail is parsed on its
    // own merits, which is what keeps a forged/mismatched key from being adopted.
    const sid = makeSessionId('assistant', 'ffffffff-1111-2222-3333-444444444444')
    expect(sessionIdFromScopeKey(`assistant#${sid}`)).toBe(sid)
  })
})

// ── sessionIdForScopeKey: the stamp every emitter uses ───────────────────────

describe('sessionIdForScopeKey', () => {
  it('passes session-scoped keys through unchanged', () => {
    const sid = makeSessionId('code', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
    expect(sessionIdForScopeKey(`code#${sid}`)).toBe(sid)
  })

  it('has no special voice scope: a spoken turn continues a real session', () => {
    // The permanent `assistant#voice` conversation is gone. A spoken turn now runs
    // in the owner's open session (`assistant#ws:assistant-…`), so it is stamped
    // exactly like a typed turn of that session — and the old alias is nothing.
    const sid = makeSessionId('assistant', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
    expect(sessionIdForScopeKey(`assistant#${sid}`)).toBe(sid)
    expect(sessionIdForScopeKey('assistant#voice')).toBeUndefined()
  })

  it('leaves the channel bridges and bare keys unstamped (workspace-wide strips)', () => {
    expect(sessionIdForScopeKey('whatsapp#15551230000@s.whatsapp.net')).toBeUndefined()
    expect(sessionIdForScopeKey('telegram#42')).toBeUndefined()
    expect(sessionIdForScopeKey('code')).toBeUndefined()
  })
})

// ── the pure reducer predicate ───────────────────────────────────────────────

describe('agentEventIsForShownSession', () => {
  const A = makeSessionId('code', '11111111-1111-1111-1111-111111111111')
  const B = makeSessionId('code', '22222222-2222-2222-2222-222222222222')

  it('drops a known mismatch — this is the bleed that used to render', () => {
    expect(agentEventIsForShownSession(B, A)).toBe(false)
  })

  it('renders the shown session', () => {
    expect(agentEventIsForShownSession(A, A)).toBe(true)
  })

  it('FAILS OPEN when the event carries no session (single-session surfaces)', () => {
    expect(agentEventIsForShownSession(undefined, A)).toBe(true)
    expect(agentEventIsForShownSession('', A)).toBe(true)
  })

  it('FAILS OPEN when no session is shown yet (nothing hydrated to contradict)', () => {
    expect(agentEventIsForShownSession(A, null)).toBe(true)
    expect(agentEventIsForShownSession(A, undefined)).toBe(true)
  })
})

// ── Orchestrator: every emitted event carries the run's session ──────────────

function providerFor(events: ProviderStreamEvent[]): IProviderService {
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000,
    stream: async function* () {
      for (const e of events) yield e
    }
  } as IProviderService
}

function noTools(): IToolRegistry {
  return { listFor: () => [], has: () => false, execute: async () => ({ text: '' }) }
}

/** Run one Orchestrator task with the given memory key and capture every event. */
async function runWithKey(memoryKey: string | undefined): Promise<AgentEvent[]> {
  const bus = new EventBus()
  const events: AgentEvent[] = []
  bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))
  const orch = new Orchestrator(providerFor([{ type: 'text', text: 'hello' }]), noTools(), bus)
  await orch.run({
    taskId: 't1',
    workspace: 'code',
    prompt: 'hi',
    signal: new AbortController().signal,
    ...(memoryKey ? { memoryKey } : {})
  })
  return events
}

describe('Orchestrator stamps the run session on every event it emits', () => {
  const SID = makeSessionId('code', '33333333-3333-3333-3333-333333333333')

  it('stamps started, text_delta and done for a session-scoped run', async () => {
    const events = await runWithKey(`code#${SID}`)
    // Every task-scoped event, not a hand-picked few: the stamp is applied in the
    // single `emit` funnel precisely so no event type can be missed.
    const taskScoped = events.filter((e) => e.type !== 'session_status')
    expect(taskScoped.length).toBeGreaterThan(0)
    for (const e of taskScoped) {
      expect(e.sessionId, `event ${e.type} was emitted unattributed`).toBe(SID)
    }
    // The specific ones the timeline reducer keys off must be present.
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['started', 'text_delta', 'done']))
  })

  it('leaves events UNSTAMPED for a bare-workspace run (single-session behaviour)', async () => {
    const events = await runWithKey(undefined)
    expect(events.length).toBeGreaterThan(0)
    for (const e of events) expect(e.sessionId).toBeUndefined()
  })

  it('leaves events UNSTAMPED for a channel-scoped run', async () => {
    const events = await runWithKey('whatsapp#15551230000@s.whatsapp.net')
    for (const e of events) expect(e.sessionId).toBeUndefined()
  })

  it('releases the binding after the run, so a later stray event is not misattributed', async () => {
    const bus = new EventBus()
    const events: AgentEvent[] = []
    bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))
    const orch = new Orchestrator(providerFor([{ type: 'text', text: 'x' }]), noTools(), bus)
    const signal = new AbortController().signal
    await orch.run({ taskId: 'reused', workspace: 'code', prompt: 'a', signal, memoryKey: `code#${SID}` })
    expect(events.every((e) => e.sessionId === SID)).toBe(true)

    // Same taskId, now on a BARE key: nothing may leak from the previous run.
    events.length = 0
    await orch.run({ taskId: 'reused', workspace: 'code', prompt: 'b', signal })
    expect(events.every((e) => e.sessionId === undefined)).toBe(true)
  })
})

// ── two live sessions in one workspace never cross ───────────────────────────

describe('two concurrent sessions in one workspace produce disjoint event streams', () => {
  it('each session\u2019s events are attributed to it, and the reducer keeps only one', async () => {
    const bus = new EventBus()
    const events: AgentEvent[] = []
    bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))
    const orch = new Orchestrator(providerFor([{ type: 'text', text: 'work' }]), noTools(), bus)
    const signal = new AbortController().signal
    const a = makeSessionId('code', '44444444-4444-4444-4444-444444444444')
    const b = makeSessionId('code', '55555555-5555-5555-5555-555555555555')

    await orch.run({ taskId: 'ta', workspace: 'code', prompt: 'A', signal, memoryKey: `code#${a}` })
    await orch.run({ taskId: 'tb', workspace: 'code', prompt: 'B', signal, memoryKey: `code#${b}` })

    // Both ran in the SAME workspace, so the old workspace-only filter kept all of
    // them; the session stamp is what separates the two transcripts.
    expect(events.some((e) => e.sessionId === a)).toBe(true)
    expect(events.some((e) => e.sessionId === b)).toBe(true)

    // A view showing session A renders A's events and none of B's.
    const shownInA = events.filter((e) => agentEventIsForShownSession(e.sessionId, a))
    expect(shownInA.length).toBeGreaterThan(0)
    expect(shownInA.every((e) => e.sessionId === a)).toBe(true)
    expect(shownInA.some((e) => e.sessionId === b)).toBe(false)
  })
})

// ── ChatService: the events IT emits agree with the orchestrator's ───────────

function chatHarness(): { chat: ChatService; events: AgentEvent[]; finish: (taskId: string) => void } {
  const bus = new EventBus()
  const events: AgentEvent[] = []
  bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))
  const resolvers = new Map<string, () => void>()
  const orchestrator: IOrchestrator = {
    run: (opts: RunOptions) => new Promise<void>((resolve) => resolvers.set(opts.taskId, resolve))
  }
  return {
    chat: new ChatService(orchestrator, new MemoryService(null), new SessionService(null, bus, null), bus),
    events,
    finish: (taskId) => resolvers.get(taskId)?.()
  }
}

describe('ChatService stamps the events it emits directly', () => {
  it('attributes the opening user_message to the session the turn runs in', async () => {
    const h = chatHarness()
    const { taskId } = await h.chat.start('code', 'do the thing')
    const opening = h.events.find((e) => e.type === 'user_message')
    expect(opening).toBeDefined()
    // A desktop send carries no conversationId, so this is exactly the path that
    // used to collapse to the bare workspace key and emit unattributed.
    expect(opening!.sessionId).toMatch(/^ws:code-/)
    h.finish(taskId)
  })

  it('leaves a channel turn unstamped, matching the orchestrator', async () => {
    const h = chatHarness()
    const { taskId } = await h.chat.start('telegram', 'from the device', { conversationId: '42' })
    expect(h.events.find((e) => e.type === 'user_message')!.sessionId).toBeUndefined()
    h.finish(taskId)
  })

  it('attributes a spoken turn to the open session it continues, exactly like a typed one', async () => {
    // Voice no longer has a permanent side conversation: a spoken turn runs as the
    // live main assistant of the session the owner has open.
    const h = chatHarness()
    const { taskId, conversationKey, sessionId } = await h.chat.start('assistant', 'spoken turn', { voice: true, live: 'main' })
    const opening = h.events.find((e) => e.type === 'user_message')
    expect(opening).toBeDefined()
    expect(opening!.sessionId).toMatch(/^ws:assistant-/)
    expect(opening!.sessionId).toBe(sessionId)
    expect(conversationKey).toBe(`assistant#${sessionId}`)
    h.finish(taskId)
  })
})

// ── write_todos: a task-CREATING event, so it must be attributed too ─────────

describe('write_todos attributes its timeline row', () => {
  const SID = makeSessionId('code', '66666666-6666-6666-6666-666666666666')

  async function runTodos(scope: string): Promise<AgentEvent | undefined> {
    const bus = new EventBus()
    const events: AgentEvent[] = []
    bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))
    const [writeTodos] = createTodoTools(bus)
    await writeTodos!.run(
      {
        todos: [{ text: 'step one', status: 'in_progress' }],
        __workspace: 'code',
        __taskId: 'tt',
        __scope: scope
      },
      new AbortController().signal
    )
    return events.find((e) => e.type === 'todos')
  }

  it('stamps the session for a session-scoped conversation', async () => {
    expect((await runTodos(`code#${SID}`))!.sessionId).toBe(SID)
  })

  it('stays unstamped on a bare scope', async () => {
    expect((await runTodos('code'))!.sessionId).toBeUndefined()
  })
})

// ── the multi-session set has ONE definition ─────────────────────────────────

describe('MULTI_SESSION_WORKSPACES', () => {
  it('covers the desktop workspaces that multiplex sessions, and excludes the channels', () => {
    expect([...MULTI_SESSION_WORKSPACES].sort()).toEqual(['assistant', 'code'])
    expect(MULTI_SESSION_WORKSPACES.has('whatsapp')).toBe(false)
    expect(MULTI_SESSION_WORKSPACES.has('telegram')).toBe(false)
  })

  it('agrees with what sessionIdFromScopeKey will attribute', () => {
    // The two rules have to line up: the event mirror gates on the SET while the
    // orchestrator gates on the KEY, and a disagreement would stamp some of a
    // task's events and not others — which reads to the reducer as a mismatch.
    for (const ws of MULTI_SESSION_WORKSPACES) {
      const sid = makeSessionId(ws, '77777777-7777-7777-7777-777777777777')
      expect(sessionIdFromScopeKey(`${ws}#${sid}`)).toBe(sid)
    }
  })
})

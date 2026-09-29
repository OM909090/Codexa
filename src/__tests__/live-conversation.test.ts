import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent } from '@shared/types'
import { EventBus } from '../main/core/EventBus'
import { MemoryService } from '../main/memory/MemoryService'
import type { IProviderService, ProviderStreamEvent } from '../main/contracts'
import { InMemoryLiveTaskPersistence, TaskStore, type LiveTaskView } from '../main/live/TaskStore'
import { UpdateAggregator, similarity, type Development } from '../main/live/UpdateAggregator'
import { NarrativeController, decideNarration, type NarrationPorts } from '../main/live/NarrativeController'
import { SILENT, narrate, narrationMessages } from '../main/live/narrator'
import { SpeechChunker, SpeechScheduler, speakable } from '../main/live/SpeechScheduler'
import { LiveConversation } from '../main/live/LiveConversation'

/**
 * THE LIVE RUNTIME's CONVERSATION LAYER
 * ─────────────────────────────────────
 * Tasks report reality as events; the conversation is built from them:
 *
 *  • the AGGREGATOR merges a task's new events into one development, dedupes
 *    what was already told, correlates tasks that found the same thing, and
 *    scores what is left;
 *  • the CONTROLLER speaks only in a natural gap — nobody talking, no turn
 *    running — and is event-driven (no timer on the speaking path); what the
 *    main assistant already SAW is never narrated again, and an update the owner
 *    talks over is abandoned and stays pending;
 *  • the NARRATOR is one small streamed call that may choose silence;
 *  • the SCHEDULER starts audio at the first natural clause and remembers what
 *    it said (the echo guard).
 */

const KEY = 'assistant#ws:assistant-s1'

function seed(store: TaskStore, ordinal: number, title: string, over: Partial<Parameters<TaskStore['create']>[0]> = {}): LiveTaskView {
  return store.create({
    taskId: `T${ordinal}`,
    ordinal,
    conversationKey: KEY,
    workspace: 'assistant',
    title,
    goal: `goal of ${title}`,
    grants: [],
    root: '/tmp/x',
    createdAt: 1_000 * ordinal,
    ...over
  })
}

function fresh(): { store: TaskStore; agg: UpdateAggregator } {
  const store = new TaskStore(new InMemoryLiveTaskPersistence())
  return { store, agg: new UpdateAggregator(store) }
}

describe('UpdateAggregator', () => {
  it('merges a task’s findings into one development, strongest first', () => {
    const { store, agg } = fresh()
    seed(store, 1, 'flight search')
    store.append('T1', { type: 'ACTIVITY', tool: 'web_extract', summary: 'airline page' })
    store.append('T1', { type: 'FINDING', summary: 'IndiGo 6E-203 departs 7:10 for ₹4,800', importance: 0.7, confidence: 0.9 })
    store.append('T1', { type: 'FINDING', summary: 'Air India AI-850 departs 9:00 for ₹5,600', importance: 0.5, confidence: 0.8 })
    const { developments } = agg.pending(KEY)
    expect(developments).toHaveLength(1)
    const d = developments[0]!
    expect(d.kind).toBe('finding')
    expect(d.facts[0]).toMatch(/IndiGo/)
    expect(d.facts).toHaveLength(2)
    expect(d.tasks[0]).toMatchObject({ ordinal: 1, title: 'flight search' })
  })

  it('a question supersedes progress and is HIGH', () => {
    const { store, agg } = fresh()
    seed(store, 1, 'bug fix')
    store.append('T1', { type: 'PROGRESS', summary: 'reproduced the crash' })
    store.append('T1', { type: 'QUESTION', questionId: 'q1', question: 'Which branch should I push to?', options: ['main', 'dev'] })
    const d = agg.pending(KEY).developments[0]!
    expect(d.kind).toBe('question')
    expect(d.level).toBe('high')
    expect(d.facts[0]).toMatch(/Which branch.*main \/ dev/)
    expect(d.question).toMatchObject({ questionId: 'q1' })
  })

  it('a final report supersedes the findings it summarizes', () => {
    const { store, agg } = fresh()
    seed(store, 1, 'report')
    store.append('T1', { type: 'FINDING', summary: 'x is 4', importance: 0.6, confidence: 1 })
    store.append('T1', { type: 'COMPLETED', report: 'Done: x is 4 and y is 5.' })
    const d = agg.pending(KEY).developments[0]!
    expect(d.kind).toBe('completed')
    expect(d.facts).toEqual(['Done: x is 4 and y is 5.'])
    expect(d.level).toBe('medium')
  })

  it('what the main already SAW or the owner was TOLD is not pending', () => {
    const { store, agg } = fresh()
    seed(store, 1, 'a')
    const e = store.append('T1', { type: 'FINDING', summary: 'first', importance: 0.6, confidence: 1 })!
    store.markSeen('T1', e.seq)
    expect(agg.pending(KEY).developments).toHaveLength(0)
    store.append('T1', { type: 'FINDING', summary: 'second thing entirely', importance: 0.6, confidence: 1 })
    expect(agg.pending(KEY).developments[0]!.facts).toEqual(['second thing entirely'])
  })

  it('a repeat of something already told is settled, not re-announced', () => {
    const { store, agg } = fresh()
    seed(store, 1, 'a')
    store.append('T1', { type: 'FINDING', summary: 'the cheapest flight is IndiGo at 7:10', importance: 0.6, confidence: 1 })
    agg.markTold(agg.pending(KEY).developments)
    store.append('T1', { type: 'FINDING', summary: 'the cheapest flight is IndiGo at 7:10 am', importance: 0.6, confidence: 1 })
    const { developments, settled } = agg.pending(KEY)
    expect(developments).toHaveLength(0)
    expect(settled.map((s) => s.taskId)).toEqual(['T1'])
  })

  it('a cancel the voice assistant asked for is not news; bookkeeping-only events are settled', () => {
    const { store, agg } = fresh()
    seed(store, 1, 'a')
    seed(store, 2, 'b')
    store.append('T1', { type: 'CANCELLED', reason: 'cancelled by the voice assistant' })
    store.append('T2', { type: 'ACTIVITY', tool: 'read_file', summary: 'x' })
    const { developments, settled } = agg.pending(KEY)
    expect(developments).toHaveLength(0)
    expect(settled.map((s) => s.taskId).sort()).toEqual(['T1', 'T2'])
  })

  it('correlates two tasks that found the same thing — corroboration raises confidence', () => {
    const { store, agg } = fresh()
    seed(store, 1, 'search one')
    seed(store, 2, 'search two')
    store.append('T1', { type: 'FINDING', summary: 'the library dropped Python 3.8 support in version 2.0', importance: 0.6, confidence: 0.6 })
    store.append('T2', { type: 'FINDING', summary: 'version 2.0 of the library dropped Python 3.8 support', importance: 0.6, confidence: 0.6 })
    const { developments } = agg.pending(KEY)
    expect(developments).toHaveLength(1)
    expect(developments[0]!.tasks.map((t) => t.ordinal).sort()).toEqual([1, 2])
    expect(developments[0]!.scores.confidence).toBeCloseTo(0.7, 5)
  })

  it('scores relevance to what the owner is talking about', () => {
    const { store, agg } = fresh()
    seed(store, 1, 'research')
    store.append('T1', { type: 'FINDING', summary: 'the hotel has a pool and free breakfast', importance: 0.5, confidence: 1 })
    const cold = agg.pending(KEY, { recentOwnerText: 'what time is the meeting' }).developments[0]!
    const warm = agg.pending(KEY, { recentOwnerText: 'does the hotel have breakfast' }).developments[0]!
    expect(warm.scores.userRelevance).toBeGreaterThan(cold.scores.userRelevance)
    expect(warm.priority).toBeGreaterThan(cold.priority)
  })

  it('similarity is word-based and Unicode-aware', () => {
    expect(similarity('फ्लाइट सुबह सात बजे है', 'फ्लाइट सुबह सात बजे')).toBeGreaterThan(0.5)
    expect(similarity('apples and pears', 'trains and planes')).toBe(0)
  })
})

// ── the decision ────────────────────────────────────────────────────────────

function dev(level: Development['level'], priority = 0.5, kind: Development['kind'] = 'finding'): Development {
  return {
    key: `${kind}-${level}-${priority}`,
    kind,
    tasks: [{ taskId: 'T1', ordinal: 1, title: 't', seq: 1 }],
    facts: ['f'],
    level,
    scores: { importance: 0.5, urgency: 0.5, novelty: 1, confidence: 1, userRelevance: 0, speakability: 1 },
    priority,
    at: 0
  }
}

describe('decideNarration', () => {
  const idle = { ownerSpeaking: false, assistantSpeaking: false, mainTurnActive: false }
  it('never talks over the owner — not even for a critical update', () => {
    expect(decideNarration({ ...idle, ownerSpeaking: true }, [dev('critical')], { inFlight: false })).toEqual({ action: 'hold', reason: 'owner_speaking' })
  })
  it('holds while a main turn runs or the assistant is speaking, except for critical', () => {
    expect(decideNarration({ ...idle, mainTurnActive: true }, [dev('high')], { inFlight: false })).toEqual({ action: 'hold', reason: 'main_turn' })
    expect(decideNarration({ ...idle, assistantSpeaking: true }, [dev('medium')], { inFlight: false })).toEqual({ action: 'hold', reason: 'assistant_speaking' })
    const crit = decideNarration({ ...idle, assistantSpeaking: true }, [dev('critical'), dev('low')], { inFlight: false })
    expect(crit).toMatchObject({ action: 'speak', preempt: true })
  })
  it('speaks medium and up in a gap, with low items riding along; low alone waits', () => {
    expect(decideNarration(idle, [dev('low')], { inFlight: false })).toEqual({ action: 'hold', reason: 'only_low' })
    const d = decideNarration(idle, [dev('medium', 0.9), dev('low', 0.2), dev('low', 0.1), dev('low', 0.05)], { inFlight: false })
    expect(d).toMatchObject({ action: 'speak', preempt: false })
    if (d.action === 'speak') expect(d.batch).toHaveLength(3)
    expect(decideNarration(idle, [], { inFlight: false })).toEqual({ action: 'none' })
    expect(decideNarration(idle, [dev('high')], { inFlight: true })).toEqual({ action: 'hold', reason: 'in_flight' })
  })
})

// ── the controller ──────────────────────────────────────────────────────────

interface FakePorts extends NarrationPorts {
  spoken: string[]
  said: string[]
  cancelled: string[]
  lines: Array<string | null>
  gate?: Promise<void>
}

function ports(store: TaskStore, lines: Array<string | null>): FakePorts {
  const p: FakePorts = {
    spoken: [],
    said: [],
    cancelled: [],
    lines,
    async narrate(_batch, signal, onText) {
      if (p.gate) await p.gate
      if (signal.aborted) return null
      const line = p.lines.shift() ?? null
      if (line) onText(line)
      return line
    },
    speech: {
      open: () => undefined,
      push: (_id, delta) => p.spoken.push(delta),
      close: () => undefined,
      cancel: (id) => p.cancelled.push(id),
      interrupt: () => undefined
    },
    recordSaid: (text) => p.said.push(text),
    runningTasks: () => store.list(KEY).filter((t) => t.status === 'running'),
    recentOwnerText: () => ''
  }
  return p
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe('NarrativeController', () => {
  afterEach(() => vi.useRealTimers())

  it('speaks a finished task at once in an open gap, and records it as said', async () => {
    const { store, agg } = fresh()
    seed(store, 1, 'flight search')
    const p = ports(store, ['The flight search is done: IndiGo at 7:10 is cheapest.'])
    const c = new NarrativeController(KEY, agg, p, { heartbeatMs: 0 })
    store.onEvent(() => c.onTaskEvent())
    store.append('T1', { type: 'COMPLETED', report: 'IndiGo 7:10 ₹4,800 is cheapest' })
    await flush()
    expect(p.said).toEqual(['The flight search is done: IndiGo at 7:10 is cheapest.'])
    expect(store.view('T1')!.toldSeq).toBe(store.view('T1')!.lastSeq)
    // told → never again
    c.evaluate()
    await flush()
    expect(p.said).toHaveLength(1)
  })

  it('waits for the owner to finish, then speaks in the gap', async () => {
    const { store, agg } = fresh()
    seed(store, 1, 'a')
    const p = ports(store, ['Task one needs you: morning or evening?'])
    const c = new NarrativeController(KEY, agg, p, { heartbeatMs: 0 })
    c.signal({ ownerSpeaking: true })
    store.append('T1', { type: 'QUESTION', questionId: 'q', question: 'morning or evening?' })
    c.onTaskEvent()
    await flush()
    expect(p.said).toEqual([])
    c.signal({ ownerSpeaking: false })
    await flush()
    expect(p.said).toEqual(['Task one needs you: morning or evening?'])
  })

  it('an update the owner talks over before it is spoken stays pending', async () => {
    const { store, agg } = fresh()
    seed(store, 1, 'a')
    const p = ports(store, ['first try', 'second try'])
    let open!: () => void
    p.gate = new Promise((r) => (open = r))
    const c = new NarrativeController(KEY, agg, p, { heartbeatMs: 0 })
    store.append('T1', { type: 'FAILED', error: 'the site is down' })
    c.onTaskEvent()
    await flush()
    expect(c.narrating).toBe(true)
    c.signal({ ownerSpeaking: true }) // owner cuts in while the line is generating
    open()
    await flush()
    expect(p.said).toEqual([])
    expect(p.cancelled).toHaveLength(1)
    expect(store.view('T1')!.toldSeq).toBe(0)
    p.gate = undefined
    p.lines = ['second try']
    c.signal({ ownerSpeaking: false })
    await flush()
    expect(p.said).toEqual(['second try'])
  })

  it('silence is a decision: seen, not said, never re-evaluated', async () => {
    const { store, agg } = fresh()
    seed(store, 1, 'a')
    const p = ports(store, [null, 'should not be used'])
    const c = new NarrativeController(KEY, agg, p, { heartbeatMs: 0 })
    store.append('T1', { type: 'BLOCKED', reason: 'captcha' })
    c.onTaskEvent()
    await flush()
    expect(p.said).toEqual([])
    const v = store.view('T1')!
    expect(v.seenSeq).toBe(v.lastSeq)
    expect(v.toldSeq).toBe(0)
    c.evaluate()
    await flush()
    expect(p.lines).toEqual(['should not be used'])
  })

  it('holds during a main turn; the turn ending opens the gap', async () => {
    const { store, agg } = fresh()
    seed(store, 1, 'a')
    const p = ports(store, ['Task one finished.'])
    const c = new NarrativeController(KEY, agg, p, { heartbeatMs: 0 })
    c.signal({ mainTurnActive: true })
    store.append('T1', { type: 'COMPLETED', report: 'ok' })
    c.onTaskEvent()
    await flush()
    expect(p.said).toEqual([])
    c.signal({ mainTurnActive: false, assistantSpeaking: true })
    await flush()
    expect(p.said).toEqual([])
    c.signal({ assistantSpeaking: false })
    await flush()
    expect(p.said).toEqual(['Task one finished.'])
  })

  it('a long quiet task gets a "still working" line — only in a gap', async () => {
    vi.useFakeTimers()
    let now = 1_000
    const { store, agg } = fresh()
    seed(store, 1, 'long job', { createdAt: 1_000 })
    store.append('T1', { type: 'PROGRESS', summary: 'reading page 3 of 10' })
    const seen = store.view('T1')!
    store.markSeen('T1', seen.lastSeq)
    const p = ports(store, ['Still on the long job — page three of ten.'])
    const c = new NarrativeController(KEY, agg, p, { heartbeatMs: 60_000, now: () => now })
    c.evaluate()
    now += 61_000
    await vi.advanceTimersByTimeAsync(61_000)
    expect(p.said).toEqual(['Still on the long job — page three of ten.'])
    c.dispose()
  })
})

// ── the narrator ────────────────────────────────────────────────────────────

function streaming(chunks: string[], extra: ProviderStreamEvent[] = []): IProviderService {
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000,
    stream: async function* () {
      for (const c of chunks) yield { type: 'text', text: c } as ProviderStreamEvent
      for (const e of extra) yield e
      yield { type: 'stop' } as ProviderStreamEvent
    }
  } as unknown as IProviderService
}

describe('narrator', () => {
  const input = {
    character: 'You are Codexa.',
    tail: [{ role: 'owner' as const, text: 'find me a flight' }],
    world: 'TASKS: • #1 "flights" — done',
    developments: [dev('medium', 0.7, 'completed')],
    activeTasks: 1
  }

  it('fences the developments and states the rules', () => {
    const msgs = narrationMessages(input)
    expect(msgs[0]!.content).toMatch(/exactly <silent>/)
    expect(msgs[0]!.content).toMatch(/language the owner has been speaking/)
    expect(msgs[1]!.content).toMatch(/source="task-report" label="new developments"/)
    expect(msgs[1]!.content).toMatch(/Owner: find me a flight/)
  })

  it('streams a spoken line and reports usage', async () => {
    const got: string[] = []
    const r = await narrate(
      streaming(['  The flight', ' search is done.'], [{ type: 'usage', usage: { inputTokens: 300, outputTokens: 12 } } as ProviderStreamEvent]),
      input,
      new AbortController().signal,
      (d) => got.push(d)
    )
    expect(r.text).toBe('The flight search is done.')
    expect(got.join('')).toBe('The flight search is done.')
    expect(r.usage).toMatchObject({ inputTokens: 300, outputTokens: 12 })
  })

  it('never speaks the silence marker, even when it arrives in pieces', async () => {
    const got: string[] = []
    const r = await narrate(streaming(['<si', 'lent>']), input, new AbortController().signal, (d) => got.push(d))
    expect(r.text).toBeNull()
    expect(got).toEqual([])
    const r2 = await narrate(streaming([SILENT]), input, new AbortController().signal, (d) => got.push(d))
    expect(r2.text).toBeNull()
  })

  it('a line that merely starts with "<" is still spoken; an error is silence', async () => {
    const got: string[] = []
    const r = await narrate(streaming(['<3 that worked']), input, new AbortController().signal, (d) => got.push(d))
    expect(r.text).toBe('<3 that worked')
    const bad = await narrate(streaming([], [{ type: 'error', message: 'boom' } as ProviderStreamEvent]), input, new AbortController().signal, () => undefined)
    expect(bad.text).toBeNull()
    expect(bad.error).toBe('boom')
  })
})

// ── speech ──────────────────────────────────────────────────────────────────

describe('SpeechChunker / SpeechScheduler', () => {
  it('releases the first clause early, then whole sentences', () => {
    const out: string[] = []
    const c = new SpeechChunker((p) => out.push(p))
    c.push('Okay, so the flight search found three options, and the cheapest')
    expect(out).toEqual(['Okay, so the flight search found three options,'])
    c.push(' is IndiGo at 7:10. It costs ₹4,800. The next')
    expect(out).toEqual(['Okay, so the flight search found three options,', 'and the cheapest is IndiGo at 7:10. It costs ₹4,800.'])
    c.flush()
    expect(out[out.length - 1]).toBe('The next')
  })

  it('never splits a decimal or a version number', () => {
    const out: string[] = []
    const c = new SpeechChunker((p) => out.push(p))
    c.push('Pi is 3.14 and the version is v2.0.1 now')
    expect(out).toEqual([])
    c.flush()
    expect(out).toEqual(['Pi is 3.14 and the version is v2.0.1 now'])
  })

  it('reads formatting as nothing and links as "a link"', () => {
    expect(speakable('**Done** — see [the report](https://x.io/r) or https://y.io/z')).toBe('Done — see the report or a link')
    expect(speakable('- first\n- second')).toBe('first second')
    expect(speakable('use `npm test`')).toBe('use npm test')
  })

  it('remembers what it says, and stops everything on barge-in', () => {
    const spoken: string[] = []
    let stops = 0
    const heard: string[] = []
    const s = new SpeechScheduler({ speak: (t) => spoken.push(t), stop: () => stops++ }, { remember: (t) => heard.push(t) })
    s.open('r1', 'reply')
    s.push('r1', 'Sure. ')
    s.push('r1', 'Starting that now.')
    s.close('r1')
    expect(spoken).toEqual(['Sure.', 'Starting that now.'])
    expect(heard).toEqual(spoken)
    expect(s.spokenText('r1')).toBe('Sure. Starting that now.')
    s.open('n1', 'narration')
    s.push('n1', 'Task two is')
    s.interrupt()
    expect(stops).toBe(1)
    expect(s.openStream).toBeNull()
    // a cancel of a stream that is no longer open does not cut other audio
    s.cancel('n1')
    expect(stops).toBe(1)
  })
})

// ── the composed conversation ───────────────────────────────────────────────

describe('LiveConversation', () => {
  it('turns a finished task into a spoken, recorded, accounted update', async () => {
    const store = new TaskStore(new InMemoryLiveTaskPersistence())
    seed(store, 1, 'flight search')
    const bus = new EventBus()
    const events: AgentEvent[] = []
    const narrations: string[] = []
    bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))
    bus.on('live:narration', (e: unknown) => narrations.push((e as { text: string }).text))
    const memory = new MemoryService(null)
    memory.remember(KEY, { role: 'user', content: 'find me a flight' })
    memory.remember(KEY, { role: 'assistant', content: "I've started a search." })
    const appended: string[] = []
    const spoken: string[] = []
    const speech = new SpeechScheduler({ speak: (t) => spoken.push(t), stop: () => undefined })
    const provider = streaming(['Your flight search is done — IndiGo at 7:10 is the cheapest.'], [
      { type: 'usage', usage: { inputTokens: 420, outputTokens: 18 } } as ProviderStreamEvent
    ])
    const conv = new LiveConversation({
      conversationKey: KEY,
      workspace: 'assistant',
      sessionId: 'ws:assistant-s1',
      store,
      supervisor: { worldModel: () => 'TASKS: • #1 "flight search" — done' },
      provider,
      memory,
      session: { append: (_sid, msg) => void appended.push(msg.content) },
      bus,
      speech,
      heartbeatMs: 0
    })
    store.append('T1', { type: 'COMPLETED', report: 'IndiGo 6E-203 at 7:10, ₹4,800, is the cheapest.' })
    await vi.waitFor(() => expect(narrations).toHaveLength(1))
    expect(spoken.join(' ')).toMatch(/IndiGo at 7:10/)
    expect(appended).toEqual(['Your flight search is done — IndiGo at 7:10 is the cheapest.'])
    const last = memory.recall(KEY).at(-1)!
    expect(last).toMatchObject({ role: 'assistant' })
    expect(last.content).toMatch(/flight search is done/)
    const usage = events.find((e): e is Extract<AgentEvent, { type: 'usage' }> => e.type === 'usage')!
    expect(usage).toMatchObject({ purpose: 'narration', sessionId: 'ws:assistant-s1', inputTokens: 420 })
    expect(store.view('T1')!.toldSeq).toBe(store.view('T1')!.lastSeq)
    conv.dispose()
  })
})

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { SwarmService } from '../main/swarm/SwarmService'
import { SessionService } from '../main/chat/SessionService'
import { resumeBrief } from '../main/swarm/prompts'
import { EventBus } from '../main/core/EventBus'
import type { SessionEntry, SessionMessage } from '@shared/ipc'
import type { IProviderService, ISessionService, IToolRegistry, SessionPersistence, SwarmPersistence } from '../main/contracts'
import type { SwarmAgent, SwarmDocEntry, SwarmMessage, SwarmRun, SwarmTraceEntry } from '@shared/swarm'
import type { WorkspaceId } from '@shared/types'

/**
 * SUBAGENTS AS FIRST-CLASS SESSIONS.
 *
 * A subagent used to be an anonymous in-memory record: its transcript lived only
 * in a bounded Map, it had no identity the rest of the app could address, and the
 * moment it finished the drill-in composer went dead. This suite pins the four
 * properties that make it a session instead:
 *
 *   1. IDENTITY WITHOUT CONTAMINATION. Each agent owns a real session row parented
 *      to the master that launched it — and that child must NOT be treated as a
 *      top-level session anywhere, or launching a helper would steal the
 *      workspace's active slot, bury the user's own conversation in the sidebar,
 *      and win the "resume this on restart" race against its own parent.
 *   2. THE MASTER'S CONTEXT SURVIVES ITS OWN DISPATCH. `session:created` makes
 *      ChatService wipe a workspace's memory and todo plan; a subagent session must
 *      never travel down that path.
 *   3. THE TRANSCRIPT IS DURABLE. Reasoning, tool calls and results — including
 *      `thought` rows, which are the model's thinking — are persisted and readable
 *      after the process that produced them is gone.
 *   4. THE AGENT REMAINS ADDRESSABLE. A settled agent is RESUMED rather than
 *      refused, because a session you cannot reply to is a receipt.
 */

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'codexa-subsess-'))
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1\n')
})
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

// ── fakes ────────────────────────────────────────────────────────────────────

/** An in-memory SessionPersistence that enforces the real parent filtering. */
function sessionStore(): SessionPersistence {
  const sessions = new Map<string, SessionEntry>()
  const messages = new Map<string, SessionMessage[]>()
  const zero = { inputTokens: 0, outputTokens: 0, costUsd: 0 }
  // Typed as the real seam (rather than cast at the end), so every method here is
  // contextually checked against the contract the production adapter implements —
  // a fake that silently drifts from the interface is a test that stops testing.
  const store: SessionPersistence = {
    insertSession: (s) => void sessions.set(s.id, { ...s }),
    // Mirrors the repository: top-level only.
    listRecent: (limit) =>
      [...sessions.values()]
        .filter((s) => !s.parentSessionId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit),
    listChildren: (parentSessionId) =>
      [...sessions.values()]
        .filter((s) => s.parentSessionId === parentSessionId)
        .sort((a, b) => a.createdAt - b.createdAt),
    childIds: (parentSessionId) =>
      [...sessions.values()].filter((s) => s.parentSessionId === parentSessionId).map((s) => s.id),
    latestForWorkspace: (workspace) =>
      [...sessions.values()]
        .filter((s) => s.workspace === workspace && !s.parentSessionId)
        .sort((a, b) => b.createdAt - a.createdAt)[0]?.id,
    sessionForConversation: () => undefined,
    bindConversation: () => {},
    getSession: (id) => sessions.get(id),
    insertMessage: (m) => {
      const list = messages.get(m.sessionId) ?? []
      list.push({ role: m.role, content: m.content })
      messages.set(m.sessionId, list)
    },
    listMessages: (id) => messages.get(id) ?? [],
    deleteSession: (id) => {
      sessions.delete(id)
      messages.delete(id)
    },
    clearMessages: (id) => void messages.set(id, []),
    upsertUsage: () => {},
    recordUsageEvent: () => {},
    getUsage: () => ({ ...zero }),
    sumUsage: () => ({ ...zero }),
    lastTurn: () => ({ inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0 }),
    usageStats: () => ({
      allTime: { ...zero },
      currentMonth: { month: '2026-01', inputTokens: 0, outputTokens: 0, costUsd: 0, byWorkspace: [] },
      months: []
    })
  }
  return store
}

/** An in-memory SwarmPersistence that records what the service asked it to keep. */
function swarmStore(): SwarmPersistence & { traces: Array<{ agentId: string; entry: SwarmTraceEntry }> } {
  let run: SwarmRun | null = null
  const agents = new Map<string, SwarmAgent>()
  const docs: SwarmDocEntry[] = []
  const msgs: SwarmMessage[] = []
  const traces: Array<{ agentId: string; entry: SwarmTraceEntry }> = []
  return {
    traces,
    saveRun: (r) => void (run = { ...r }),
    saveAgent: (a) => void agents.set(a.id, { ...a }),
    appendEntry: (e) => void docs.push(e),
    saveMessage: (m) => void msgs.push(m),
    latestRun: () => (run ? { ...run } : null),
    agentsFor: () => [...agents.values()].map((a) => ({ ...a })),
    entriesFor: () => docs.map((d) => ({ ...d })),
    messagesFor: () => msgs.map((m) => ({ ...m })),
    appendTrace: (_runId, agentId, entry) => void traces.push({ agentId, entry }),
    traceFor: (agentId, limit) =>
      traces
        .filter((t) => t.agentId === agentId)
        .map((t) => t.entry)
        .slice(-limit),
    clearAll: () => {
      run = null
      agents.clear()
      docs.length = 0
      msgs.length = 0
      traces.length = 0
    }
  }
}

function registry(): IToolRegistry {
  const names = ['read_file', 'list_dir', 'read_document', 'search_files', 'swarm_note', 'swarm_read_doc', 'swarm_handoff']
  return {
    listFor: () => names.map((name) => ({ type: 'function', function: { name, description: name, parameters: {} } })),
    has: () => true,
    execute: vi.fn(async () => ({ text: 'ok' }))
  } as unknown as IToolRegistry
}

/** A provider that plays one turn per call, then reports. */
function scripted(turns: string[]): IProviderService {
  let call = 0
  return {
    stream: vi.fn(async function* () {
      const text = turns[Math.min(call, turns.length - 1)] ?? 'reported'
      call++
      yield { type: 'reasoning' as const, text: 'thinking about it '.repeat(20) }
      yield { type: 'text' as const, text }
      yield { type: 'stop' as const }
    }),
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000
  } as unknown as IProviderService
}

function limits() {
  return () => ({ maxParallel: 4, maxSteps: 6, tokenBudget: 1_000_000 })
}

/** A master session bound to a task, exactly as ChatService.start would leave it. */
function masterSession(bus: EventBus, store: SessionPersistence, workspace: WorkspaceId, taskId: string) {
  const session = new SessionService(null, bus, store)
  const { sessionId } = session.create(workspace)
  session.bindTask(taskId, sessionId)
  return { session, sessionId }
}

function swarm(
  bus: EventBus,
  session: ISessionService | null,
  store: SwarmPersistence | null,
  provider: IProviderService = scripted(['reported'])
): SwarmService {
  return new SwarmService(
    bus,
    provider,
    registry(),
    () => root,
    limits(),
    store,
    undefined,
    undefined,
    undefined,
    session ? () => session : undefined
  )
}

// ── 1. identity without contamination ────────────────────────────────────────
describe('a subagent owns a nested session', () => {
  it('parents the agent session to the master session that dispatched it', async () => {
    const bus = new EventBus()
    const store = sessionStore()
    const { session, sessionId } = masterSession(bus, store, 'code', 'task-1')
    const svc = swarm(bus, session, swarmStore())

    await svc.dispatch([{ id: 'a', role: 'Reader', task: 'read the auth code', capabilities: ['read'] }], new AbortController().signal, {
      taskId: 'task-1',
      goal: 'g',
      workspace: 'code'
    })

    const children = session.listChildren(sessionId)
    expect(children).toHaveLength(1)
    expect(children[0]?.parentSessionId).toBe(sessionId)
    expect(children[0]?.agentId).toBe('a')
    expect(children[0]?.agentRole).toBe('Reader')
    // The task becomes the title, so the drill-in list reads as a list of jobs.
    expect(children[0]?.title).toContain('read the auth code')
    // …and the agent knows its own session, which is what the UI navigates to.
    expect(svc.state().agents[0]?.sessionId).toBe(children[0]?.id)
  })

  it('keeps child sessions OUT of the top-level list', async () => {
    const bus = new EventBus()
    const store = sessionStore()
    const { session, sessionId } = masterSession(bus, store, 'code', 'task-1')
    const svc = swarm(bus, session, swarmStore())

    await svc.dispatch(
      [
        { id: 'a', role: 'A', task: 'ta', capabilities: ['read'] },
        { id: 'b', role: 'B', task: 'tb', capabilities: ['read'] }
      ],
      new AbortController().signal,
      { taskId: 'task-1', goal: 'g', workspace: 'code' }
    )

    // Two helpers exist, but the sidebar still shows exactly the one conversation
    // the user started. Otherwise twenty subagents would bury it.
    const listed = session.list(50)
    expect(listed).toHaveLength(1)
    expect(listed[0]?.id).toBe(sessionId)
    expect(session.listChildren(sessionId)).toHaveLength(2)
  })

  it('never lets a subagent win the workspace resume race against its master', async () => {
    const bus = new EventBus()
    const store = sessionStore()
    const { session, sessionId } = masterSession(bus, store, 'code', 'task-1')
    const svc = swarm(bus, session, swarmStore())

    await svc.dispatch([{ id: 'a', role: 'A', task: 'ta', capabilities: ['read'] }], new AbortController().signal, {
      taskId: 'task-1',
      goal: 'g',
      workspace: 'code'
    })

    // A subagent writes far more turns, far faster, than the master supervising
    // it. Without the parent filter the activity ordering would reopen the app
    // inside a helper's transcript.
    expect(session.latestForWorkspace('code')).toBe(sessionId)
  })

  it('reports the parent for a child and nothing for a master', async () => {
    const bus = new EventBus()
    const store = sessionStore()
    const { session, sessionId } = masterSession(bus, store, 'code', 'task-1')
    const svc = swarm(bus, session, swarmStore())
    await svc.dispatch([{ id: 'a', role: 'A', task: 'ta', capabilities: ['read'] }], new AbortController().signal, {
      taskId: 'task-1',
      goal: 'g',
      workspace: 'code'
    })

    const child = session.listChildren(sessionId)[0]
    expect(session.parentOf(child?.id ?? '')).toBe(sessionId)
    expect(session.parentOf(sessionId)).toBeUndefined()
  })

  it('deleting a master cascades to its subagent sessions', async () => {
    const bus = new EventBus()
    const store = sessionStore()
    const { session, sessionId } = masterSession(bus, store, 'code', 'task-1')
    const svc = swarm(bus, session, swarmStore())
    await svc.dispatch(
      [
        { id: 'a', role: 'A', task: 'ta', capabilities: ['read'] },
        { id: 'b', role: 'B', task: 'tb', capabilities: ['read'] }
      ],
      new AbortController().signal,
      { taskId: 'task-1', goal: 'g', workspace: 'code' }
    )
    const children = session.listChildren(sessionId).map((c) => c.id)
    expect(children).toHaveLength(2)

    session.deleteSession(sessionId)

    // `parent_session_id` could not be a real FK (SQLite cannot ALTER in a
    // constraint), so the cascade is explicit — and must actually happen, or
    // helper rows would be orphaned and unreachable from any list.
    expect(session.listChildren(sessionId)).toHaveLength(0)
    for (const id of children) expect(store.getSession(id)).toBeUndefined()
  })

  it('runs agents normally when there is no session service (no navigable session)', async () => {
    const bus = new EventBus()
    const svc = swarm(bus, null, swarmStore())
    const report = await svc.dispatch([{ id: 'a', role: 'A', task: 'ta', capabilities: ['read'] }], new AbortController().signal, {
      taskId: 'task-1',
      goal: 'g',
      workspace: 'code'
    })
    // Degrades to "runs but is not navigable" rather than refusing to dispatch.
    expect(report).toBeTruthy()
    expect(svc.state().agents[0]?.sessionId).toBeUndefined()
    expect(svc.state().agents[0]?.status).toBe('done')
  })
})

// ── 2. the master's context survives its own dispatch ────────────────────────
describe('a subagent session does not detonate the master context', () => {
  it('announces child creation on session:childCreated, never session:created', async () => {
    const bus = new EventBus()
    const store = sessionStore()
    const created: string[] = []
    const childCreated: Array<{ id: string; parent: string }> = []
    const { session, sessionId } = masterSession(bus, store, 'code', 'task-1')
    // Subscribe AFTER the master exists so only the dispatch is observed.
    bus.on('session:created', (id) => void created.push(id as string))
    bus.on('session:childCreated', (id, parent) => void childCreated.push({ id: id as string, parent: parent as string }))
    const svc = swarm(bus, session, swarmStore())

    await svc.dispatch([{ id: 'a', role: 'A', task: 'ta', capabilities: ['read'] }], new AbortController().signal, {
      taskId: 'task-1',
      goal: 'g',
      workspace: 'code'
    })

    // `session:created` means "the user started a new conversation" and makes
    // ChatService wipe the workspace's memory window AND its todo plan. A master
    // launching a helper mid-task must not trigger that.
    expect(created).toEqual([])
    expect(childCreated).toHaveLength(1)
    expect(childCreated[0]?.parent).toBe(sessionId)
  })
})

// ── 3. the transcript is durable ─────────────────────────────────────────────
describe('a subagent transcript survives the process', () => {
  it('persists trace lines, including the model thinking', async () => {
    const bus = new EventBus()
    const store = swarmStore()
    const svc = swarm(bus, null, store, scripted(['done reading']))

    await svc.dispatch([{ id: 'a', role: 'A', task: 'ta', capabilities: ['read'] }], new AbortController().signal, {
      taskId: 'task-1',
      goal: 'g',
      workspace: 'code'
    })

    expect(store.traces.length).toBeGreaterThan(0)
    // `thought` rows ARE the thinking. Losing them to a restart is the specific
    // complaint this persistence exists to answer.
    expect(store.traces.some((t) => t.entry.kind === 'thought')).toBe(true)
    expect(store.traces.some((t) => t.entry.kind === 'text')).toBe(true)
    for (const t of store.traces) expect(t.agentId).toBe('a')
  })

  it('reads the transcript back for an agent whose live buffer is cold', async () => {
    const bus = new EventBus()
    const store = swarmStore()
    const first = swarm(bus, null, store, scripted(['done reading']))
    await first.dispatch([{ id: 'a', role: 'A', task: 'ta', capabilities: ['read'] }], new AbortController().signal, {
      taskId: 'task-1',
      goal: 'g',
      workspace: 'code'
    })
    const before = first.trace('a')
    expect(before.length).toBeGreaterThan(0)

    // A NEW service over the same store is exactly what a restart looks like.
    const restarted = swarm(new EventBus(), null, store)
    restarted.hydrate()

    const after = restarted.trace('a')
    expect(after.map((e) => e.id)).toEqual(before.map((e) => e.id))
    expect(after.some((e) => e.kind === 'thought')).toBe(true)
  })

  it('merges persisted and live lines without duplicating either', async () => {
    const bus = new EventBus()
    const store = swarmStore()
    const svc = swarm(bus, null, store, scripted(['done']))
    await svc.dispatch([{ id: 'a', role: 'A', task: 'ta', capabilities: ['read'] }], new AbortController().signal, {
      taskId: 'task-1',
      goal: 'g',
      workspace: 'code'
    })

    const merged = svc.trace('a')
    expect(new Set(merged.map((e) => e.id)).size).toBe(merged.length)
  })
})

// ── 4. restart recovery ──────────────────────────────────────────────────────
describe('hydrate restores the run a subagent session points at', () => {
  it('restores agents so a drilled-into subagent is still addressable', async () => {
    const bus = new EventBus()
    const store = swarmStore()
    const first = swarm(bus, null, store, scripted(['done']))
    await first.dispatch([{ id: 'a', role: 'Reader', task: 'read it', capabilities: ['read'] }], new AbortController().signal, {
      taskId: 'task-1',
      goal: 'the goal',
      workspace: 'code'
    })

    const restarted = swarm(new EventBus(), null, store)
    // Before hydration the runtime knows nothing — this is the state that made a
    // restored drill-in report "no longer part of the live run".
    expect(restarted.state().agents).toHaveLength(0)
    restarted.hydrate()

    const agents = restarted.state().agents
    expect(agents).toHaveLength(1)
    expect(agents[0]?.id).toBe('a')
    expect(agents[0]?.role).toBe('Reader')
    expect(restarted.state().run?.goal).toBe('the goal')
  })

  it('marks an interrupted agent FAILED rather than leaving it running forever', () => {
    const store = swarmStore()
    // An agent recorded mid-flight, as a crash or a quit would leave it.
    store.saveRun({
      id: 'run-1',
      root,
      goal: 'g',
      status: 'running',
      taskId: 't',
      fileCount: 0,
      loc: 0,
      createdAt: 1,
      updatedAt: 2
    })
    store.saveAgent({
      id: 'a',
      runId: 'run-1',
      role: 'A',
      task: 'ta',
      scope: '.',
      status: 'running',
      dependsOn: [],
      capabilities: ['read'],
      tools: ['read_file'],
      activity: 'reading',
      steps: 3,
      tokensIn: 10,
      tokensOut: 5,
      costUsd: 0,
      filesRead: [],
      filesWritten: [],
      docCursor: 0,
      docWrites: 0,
      docs: []
    })

    const svc = swarm(new EventBus(), null, store)
    svc.hydrate()

    // Nothing is executing it, so reporting it as live would be a lie the UI
    // spins on forever. Failed + a reason is the honest recovery.
    const agent = svc.state().agents[0]
    expect(agent?.status).toBe('failed')
    expect(agent?.error).toMatch(/restart/i)
    expect(svc.state().run?.status).toBe('failed')
  })

  it('is idempotent and leaves a live run untouched', async () => {
    const bus = new EventBus()
    const store = swarmStore()
    const svc = swarm(bus, null, store, scripted(['done']))
    await svc.dispatch([{ id: 'a', role: 'A', task: 'ta', capabilities: ['read'] }], new AbortController().signal, {
      taskId: 'task-1',
      goal: 'g',
      workspace: 'code'
    })
    const before = svc.state().agents.length
    svc.hydrate()
    svc.hydrate()
    expect(svc.state().agents).toHaveLength(before)
  })
})

// ── 5. the agent stays addressable ───────────────────────────────────────────
describe('a settled subagent is resumed, not refused', () => {
  it('accepts a message after the agent has finished', async () => {
    const bus = new EventBus()
    const svc = swarm(bus, null, swarmStore(), scripted(['first report', 'second report']))
    await svc.dispatch([{ id: 'a', role: 'A', task: 'ta', capabilities: ['read'] }], new AbortController().signal, {
      taskId: 'task-1',
      goal: 'g',
      workspace: 'code'
    })
    expect(svc.state().agents[0]?.status).toBe('done')

    // This returned FALSE before: the composer went dead the moment the agent
    // finished, which is exactly when the owner had read the result and wanted to
    // ask one more thing.
    expect(svc.steer('a', 'also check the token refresh path')).toBe(true)
  })

  it('records the resume in the transcript so the new turn is not mysterious', async () => {
    const bus = new EventBus()
    const store = swarmStore()
    const svc = swarm(bus, null, store, scripted(['first report', 'second report']))
    await svc.dispatch([{ id: 'a', role: 'A', task: 'ta', capabilities: ['read'] }], new AbortController().signal, {
      taskId: 'task-1',
      goal: 'g',
      workspace: 'code'
    })

    svc.steer('a', 'look at the refresh path too')
    const notice = store.traces.find((t) => t.entry.kind === 'notice' && /resumed by the owner/.test(t.entry.text))
    expect(notice).toBeTruthy()
    expect(notice?.entry.text).toContain('refresh path')
  })

  it('queues guidance (rather than resuming) while the agent is genuinely running', async () => {
    const bus = new EventBus()
    const store = swarmStore()
    // Hold the agent inside a tool call so "running" is a fact, not a race.
    let release = (): void => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const tools = {
      listFor: () => [{ type: 'function', function: { name: 'read_file', description: 'read_file', parameters: {} } }],
      has: () => true,
      execute: vi.fn(async () => {
        await held
        return { text: 'ok' }
      })
    } as unknown as IToolRegistry

    let call = 0
    const provider = {
      stream: vi.fn(async function* () {
        if (call++ === 0) {
          yield { type: 'tool_use' as const, toolId: 't0', toolName: 'read_file' }
          yield { type: 'tool_input' as const, toolId: 't0', inputJson: JSON.stringify({ path: 'src/a.ts' }) }
          yield { type: 'stop' as const }
          return
        }
        yield { type: 'text' as const, text: 'reported' }
        yield { type: 'stop' as const }
      }),
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000
    } as unknown as IProviderService

    const svc = new SwarmService(bus, provider, tools, () => root, limits(), store, undefined, undefined, undefined, undefined)
    const dispatched = svc.dispatch([{ id: 'a', role: 'A', task: 'ta', capabilities: ['read'] }], new AbortController().signal, {
      taskId: 'task-1',
      goal: 'g',
      workspace: 'code'
    })

    // Wait until the tool has actually been entered.
    await vi.waitFor(() => expect(tools.execute).toHaveBeenCalled())
    expect(svc.state().agents[0]?.status).toBe('running')

    expect(svc.steer('a', 'narrow it to the token path')).toBe(true)
    // The live path must NOT record a resume notice — that would mean a second
    // loop had been started on top of the one already in flight.
    expect(store.traces.some((t) => /resumed by the owner/.test(t.entry.text))).toBe(false)

    release()
    await dispatched
    expect(svc.state().agents[0]?.status).toBe('done')
  })

  it('refuses only when the agent is unknown or the text is empty', async () => {
    const bus = new EventBus()
    const svc = swarm(bus, null, swarmStore(), scripted(['done']))
    await svc.dispatch([{ id: 'a', role: 'A', task: 'ta', capabilities: ['read'] }], new AbortController().signal, {
      taskId: 'task-1',
      goal: 'g',
      workspace: 'code'
    })
    expect(svc.steer('nope', 'hello')).toBe(false)
    expect(svc.steer('a', '   ')).toBe(false)
  })
})

// ── 6. the resume brief ──────────────────────────────────────────────────────
describe('resumeBrief', () => {
  const agent = {
    id: 'a',
    runId: 'r',
    role: 'Reader',
    task: 'read the auth code',
    scope: '.',
    status: 'done',
    dependsOn: [],
    capabilities: ['read'],
    tools: ['read_file'],
    activity: '',
    steps: 2,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    filesRead: ['src/auth/login.ts'],
    filesWritten: ['notes.md'],
    docCursor: 0,
    docWrites: 0,
    docs: [],
    summary: 'login uses a bearer token'
  } as unknown as SwarmAgent

  it('carries forward what the agent established and the new instruction', () => {
    const text = resumeBrief({ agent, instruction: 'now check refresh' })
    expect(text).toMatch(/BEING RESUMED/)
    expect(text).toContain('login uses a bearer token')
    expect(text).toContain('src/auth/login.ts')
    expect(text).toContain('notes.md')
    expect(text).toContain('now check refresh')
  })

  it('tells the agent not to trust its memory of file contents', () => {
    // The provider transcript is deliberately NOT replayed (tool_use/tool_result
    // pairing makes a reassembled transcript a 400 waiting to happen), so the
    // agent must be told to re-read rather than assume.
    expect(resumeBrief({ agent, instruction: 'x' })).toMatch(/re-read any you need/i)
  })

  it('omits sections it has no evidence for', () => {
    const bare = { ...agent, summary: undefined, filesRead: [], filesWritten: [] } as unknown as SwarmAgent
    const text = resumeBrief({ agent: bare, instruction: 'go on' })
    expect(text).not.toMatch(/WHAT YOU REPORTED LAST TIME/)
    expect(text).not.toMatch(/FILES YOU/)
    expect(text).toContain('go on')
  })
})

// ── 7. a subagent belongs to the workspace that launched it ──────────────────
describe('a subagent is tagged with its launching workspace, not code', () => {
  interface SubagentEvent {
    type: string
    workspace?: string
    subAgentId?: string
  }

  async function dispatchFrom(workspace: WorkspaceId): Promise<SubagentEvent[]> {
    const bus = new EventBus()
    const store = sessionStore()
    const { session } = masterSession(bus, store, workspace, 'task-1')
    const captured: SubagentEvent[] = []
    bus.on('agent:event', (ev) => {
      const e = ev as SubagentEvent
      if (e.type === 'subagent') captured.push(e)
    })
    const svc = swarm(bus, session, swarmStore())
    await svc.dispatch([{ id: 'a', role: 'Researcher', task: 'research it', capabilities: ['read'] }], new AbortController().signal, {
      taskId: 'task-1',
      goal: 'g',
      workspace
    })
    return captured
  }

  it('routes an ASSISTANT-launched subagent to the assistant timeline (the screenshot bug)', async () => {
    const events = await dispatchFrom('assistant')
    expect(events.length).toBeGreaterThan(0)
    // Every mirrored row must be tagged assistant — useAgentStream drops events
    // whose workspace != the panel's scope, so a single 'code' here is what made
    // the subagent vanish from Assistant and appear under Code.
    for (const e of events) expect(e.workspace).toBe('assistant')
    expect(events.every((e) => e.subAgentId === 'a')).toBe(true)
  })

  it('routes a TELEGRAM-launched subagent to the telegram timeline', async () => {
    const events = await dispatchFrom('telegram')
    expect(events.length).toBeGreaterThan(0)
    for (const e of events) expect(e.workspace).toBe('telegram')
  })

  it('still tags a code-launched subagent code', async () => {
    const events = await dispatchFrom('code')
    expect(events.length).toBeGreaterThan(0)
    for (const e of events) expect(e.workspace).toBe('code')
  })
})

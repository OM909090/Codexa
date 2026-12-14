import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { AgentEvent, ChatMessage } from '@shared/types'
import { setLogSink } from '@shared/logger'
import { EventBus } from '../main/core/EventBus'
import { SessionService } from '../main/chat/SessionService'
import { MemoryService } from '../main/memory/MemoryService'
import { ToolRegistry } from '../main/agent/tools/ToolRegistry'
import { Orchestrator } from '../main/agent/Orchestrator'
import { TaskStore } from '../main/live/TaskStore'
import { ResourceBroker } from '../main/live/ResourceBroker'
import { TaskSupervisor } from '../main/live/TaskSupervisor'
import { createLiveMainTools, createLiveWorkerTools } from '../main/live/LiveTools'
import { buildCapabilityManifest, mainAssistantPrompt } from '../main/live/prompts'
import { formatDuration } from '../main/live/events'
import type { IEventBus, IOrchestrator, IProviderService, ProviderCallOptions, ProviderStreamEvent } from '../main/contracts'

/**
 * "RUNNING" IS NOT "PROGRESSING"
 * ──────────────────────────────
 * Observed: a browser task opened BrowserOS and then sat for six minutes behind
 * a model whose every request timed out, until the provider gave up and the task
 * failed. Throughout, the voice assistant told the owner "it's still running"
 * three times — the task was `running`, and nothing else was known about it. The
 * console showed none of its steps, so the owner could not check either.
 *
 * What must hold now:
 *  • a running task's status says what it is doing NOW — the tool it is in, or
 *    how long it has waited for the model and whether the provider is failing;
 *  • no sign of life for two minutes is reported as STALLED, once per quiet
 *    spell, and the first sign of life after it as RECOVERED;
 *  • waiting for the owner's answer or for a shared engine is not a stall;
 *  • every step, stall and ending reaches the console log, attributed to the task;
 *  • a worker's model calls wait longer on a slow provider than a turn's do.
 */

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'codexa-liveness-'))
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }))
afterEach(() => setLogSink(null))

const KEY_PREFIX = 'assistant#'

function setup() {
  const base = mkdtempSync(path.join(tmpRoot, 's-'))
  const bus: IEventBus = new EventBus()
  const session = new SessionService(null, bus)
  const memory = new MemoryService(null)
  const store = new TaskStore(null)
  const broker = new ResourceBroker()
  let t = Date.now()
  const runs: Array<{ taskId: string; signal: AbortSignal }> = []
  // A worker that never finishes on its own: the test plays its event stream.
  const orchestrator = {
    run: (opts: { taskId: string; signal: AbortSignal }) => {
      runs.push({ taskId: opts.taskId, signal: opts.signal })
      return new Promise<void>((resolve) => opts.signal.addEventListener('abort', () => resolve(), { once: true }))
    }
  } as unknown as IOrchestrator
  const supervisor = new TaskSupervisor({
    store,
    broker,
    bus,
    orchestrator,
    session,
    memory,
    tools: new ToolRegistry(),
    getProjectRoot: () => path.join(base, 'home'),
    homeDir: path.join(base, 'home'),
    workspaceDataDir: () => path.join(base, 'ws'),
    privateDirFor: (_ws, _sid, agent) => path.join(base, 'data', agent),
    sharedDirFor: () => path.join(base, 'data', 'shared'),
    now: () => t,
    watchdogMs: 0
  })
  const { sessionId } = session.create('assistant')
  session.bindTask('main-1', sessionId)
  const key = `${KEY_PREFIX}${sessionId}`
  const lines: string[] = []
  setLogSink((level, scope, args) => lines.push(`${level} [${scope}] ${args.map((a) => String(a)).join(' ')}`))

  const delegate = () => {
    const r = supervisor.delegate({ conversationKey: key, workspace: 'assistant', parentRunId: 'main-1', goal: 'Check whether the Kaggle notebook is running.', title: 'kaggle check', grants: [] })
    if (!r.ok) throw new Error(r.error)
    return r.view
  }
  let runId = ''
  const emit = (e: Record<string, unknown>): void => {
    bus.emit('agent:event', { taskId: runId, workspace: 'assistant', ...e } as unknown as AgentEvent)
  }
  return {
    bus,
    store,
    session,
    runs,
    delegate,
    supervisor,
    key,
    lines,
    advance: (ms: number) => void (t += ms),
    start: async () => {
      const view = delegate()
      // The supervisor creates the worker directories before entering the run.
      await vi.waitFor(() => expect(runs).toHaveLength(1))
      runId = runs[0]!.taskId
      return { view, runId }
    },
    emit,
    types: (taskId: string) => store.events(taskId).map((e) => e.type)
  }
}

describe('a running task says what it is doing', () => {
  it('seals the child binding exactly once on cancellation before worker startup', async () => {
    const h = setup()
    const terminals: string[] = []
    h.bus.on('agent:event', ev => { if (ev.type === 'done') terminals.push(ev.taskId) })
    const view = h.delegate()
    expect(h.supervisor.cancel(h.key, '1').ok).toBe(true)
    await vi.waitFor(() => expect(h.store.view(view.taskId)?.status).toBe('cancelled'))
    expect(h.runs).toHaveLength(0)
    expect(terminals).toHaveLength(1)
    expect(h.session.sessionForTask(terminals[0]!)).toBeUndefined()
    h.supervisor.shutdown()
  })

  it('tracks tool, model wait and provider retries, and reports one stall per quiet spell', async () => {
    const h = setup()
    const { view } = await h.start()
    h.emit({ type: 'tool_call', toolId: 't1', name: 'browser_engine_start', input: {} })
    expect(h.supervisor.liveness(view.taskId)).toBe('using browser_engine_start (0s) · 1 tool call in 0s')
    h.advance(1_000)
    h.emit({ type: 'tool_result', toolId: 't1', result: 'BrowserOS started' })
    h.advance(75_000)
    h.emit({ type: 'notice', text: 'Network issue (provider did not respond within 60000ms) — retrying (1/10) in 3s…', level: 'warn' })

    const waiting = 'waiting for the model (1m 15s); the provider failed once and is retrying · 1 tool call in 1m 16s'
    expect(h.supervisor.liveness(view.taskId)).toBe(waiting)
    // What the voice assistant sees every turn — not just "running".
    expect(h.supervisor.worldModel(h.key, { markSeen: false })).toContain(`  now: ${waiting}`)

    // Two minutes without a sign of life: STALLED, with what it is stuck behind.
    h.advance(45_000)
    h.supervisor.checkStalls()
    const stalls = h.store.events(view.taskId).filter((e) => e.type === 'STALLED')
    expect(stalls).toHaveLength(1)
    expect(stalls[0]).toMatchObject({ waitingOn: 'model', idleMs: 120_000, retries: 1 })
    expect(h.store.view(view.taskId)!.stalled?.reason).toBe(
      'no progress for 2m — waiting for the model; the provider failed once and is retrying'
    )
    expect(h.supervisor.liveness(view.taskId)).toMatch(/^NO PROGRESS for 2m — waiting for the model \(2m\);/)
    expect(h.supervisor.worldModel(h.key, { markSeen: false })).toMatch(/now: NO PROGRESS for 2m/)

    // Still quiet: not reported again.
    h.advance(30_000)
    h.supervisor.checkStalls()
    expect(h.store.events(view.taskId).filter((e) => e.type === 'STALLED')).toHaveLength(1)

    // The model finally answers: recovery is recorded and the stall is over.
    h.emit({ type: 'text_delta', text: 'Looking at the open tabs.' })
    expect(h.types(view.taskId).slice(-2)).toEqual(['STALLED', 'RECOVERED'])
    expect(h.store.events(view.taskId).at(-1)).toMatchObject({ type: 'RECOVERED', stalledMs: 150_000 })
    expect(h.store.view(view.taskId)!.stalled).toBeUndefined()
    expect(h.supervisor.liveness(view.taskId)).toMatch(/^the model is writing its next step · /)

    // Every step reached the log, attributed to the task.
    const log = h.lines.join('\n')
    expect(log).toMatch(/info \[live:supervisor\] task #1 "kaggle check" started/)
    expect(log).toMatch(/info \[live:supervisor\] task #1 → browser_engine_start/)
    expect(log).toMatch(/warn \[live:supervisor\] task #1: Network issue \(provider did not respond within 60000ms\)/)
    expect(log).toMatch(/warn \[live:supervisor\] task #1 "kaggle check": no progress for 2m — waiting for the model/)
    expect(log).toMatch(/info \[live:supervisor\] task #1 is moving again after 2m 30s without progress/)
  })

  it('names a tool that never returns', async () => {
    const h = setup()
    const { view } = await h.start()
    h.emit({ type: 'tool_call', toolId: 'n1', name: 'mcp__browseros__navigate', input: { url: 'https://www.kaggle.com/code' } })
    h.advance(120_000)
    h.supervisor.checkStalls()
    expect(h.store.events(view.taskId).at(-1)).toMatchObject({ type: 'STALLED', waitingOn: 'tool', tool: 'mcp__browseros__navigate' })
    expect(h.store.view(view.taskId)!.stalled?.reason).toBe('no progress for 2m — mcp__browseros__navigate has not returned')
    expect(h.supervisor.liveness(view.taskId)).toBe('NO PROGRESS for 2m — using mcp__browseros__navigate (2m) · 1 tool call in 2m')
    expect(h.lines.join('\n')).toMatch(/task #1 → mcp__browseros__navigate \(https:\/\/www\.kaggle\.com\/code\)/)
  })

  it('waiting for the owner or for a shared engine is not a stall', async () => {
    const h = setup()
    const { view, runId } = await h.start()
    const asked = h.supervisor.ask(runId, 'Which notebook — the Chatterbox one?', {}, new AbortController().signal)
    expect(h.store.view(view.taskId)!.status).toBe('waiting_input')
    h.advance(10 * 60_000)
    h.supervisor.checkStalls()
    // The status says what it waits for; the pulse does not contradict it.
    expect(h.supervisor.liveness(view.taskId)).toBeUndefined()
    expect(h.types(view.taskId)).not.toContain('STALLED')

    expect(h.supervisor.answer(h.key, '1', 'yes, the Chatterbox one', 'owner').ok).toBe(true)
    await asked
    h.supervisor.checkStalls()
    expect(h.types(view.taskId)).not.toContain('STALLED')

    const ref = { role: 'worker' as const, liveTaskId: view.taskId }
    h.supervisor.noteResourceWait(ref, 'engine:browser', 'task 2 (other)')
    expect(h.store.view(view.taskId)!.status).toBe('waiting_resource')
    h.advance(10 * 60_000)
    h.supervisor.checkStalls()
    h.supervisor.noteResourceAcquired(ref, 'engine:browser')
    h.supervisor.checkStalls()
    expect(h.store.view(view.taskId)!.status).toBe('running')
    expect(h.types(view.taskId)).not.toContain('STALLED')
    expect(h.lines.join('\n')).toMatch(/task #1 asked the voice assistant a question and is waiting for the answer/)
    // The question text stays out of the log.
    expect(h.lines.join('\n')).not.toMatch(/Chatterbox one\?/)
  })

  it('check_tasks shows the pulse and the recent steps', async () => {
    const h = setup()
    const { view } = await h.start()
    h.emit({ type: 'tool_call', toolId: 'a', name: 'browser_engine_start', input: {} })
    h.emit({ type: 'tool_result', toolId: 'a', result: 'ok' })
    h.emit({ type: 'tool_call', toolId: 'b', name: 'mcp__browseros__tabs', input: {} })
    h.emit({ type: 'tool_result', toolId: 'b', result: 'ok' })
    h.advance(40_000)
    const out = h.supervisor.describe(h.key, '1')
    expect(out).toMatch(/now: waiting for the model \(40s\) · 2 tool calls in 40s/)
    // Event times are wall-clock, the supervisor's is the test clock: only the shape is pinned.
    expect(out).toMatch(/Recent steps \(2 so far, newest last\): browser_engine_start \d+s ago; mcp__browseros__tabs \d+s ago\./)
    expect(view.taskId).toBeTruthy()
  })

  it('logs how a task ended and why', async () => {
    const h = setup()
    const { view } = await h.start()
    h.emit({ type: 'tool_call', toolId: 'a', name: 'browser_engine_start', input: {} })
    h.emit({ type: 'tool_result', toolId: 'a', result: 'ok' })
    h.advance(6 * 60_000)
    h.emit({ type: 'error', message: 'provider did not respond within 180000ms. Gave up after 2 attempt(s)' })
    h.emit({ type: 'done', reason: 'model_error' })
    const v = h.store.view(view.taskId)!
    expect(v.status).toBe('failed')
    expect(v.error).toMatch(/provider did not respond/)
    expect(h.supervisor.liveness(view.taskId)).toBeUndefined()
    expect(h.lines.join('\n')).toMatch(/warn \[live:supervisor\] task #1 "kaggle check" FAILED after 6m \(1 tool call\): provider did not respond within 180000ms/)
  })
})

describe('the voice assistant is told what "running" means', () => {
  it('its prompt forbids a bare "still working" and names NO PROGRESS', () => {
    const p = mainAssistantPrompt(buildCapabilityManifest([], []))
    expect(p).toMatch(/"Running" only means a task has not ended/)
    expect(p).toMatch(/NO PROGRESS means it is stuck/)
  })

  it('formats durations the way they are spoken', () => {
    expect(formatDuration(0)).toBe('0s')
    expect(formatDuration(45_400)).toBe('45s')
    expect(formatDuration(120_000)).toBe('2m')
    expect(formatDuration(125_000)).toBe('2m 5s')
    expect(formatDuration(3_780_000)).toBe('1h 3m')
  })
})

// ── a worker's model calls wait longer on a slow provider ────────────────────

function call(id: string, name: string, input: Record<string, unknown>): ProviderStreamEvent[] {
  return [
    { type: 'tool_use', toolId: id, toolName: name },
    { type: 'tool_input', toolId: id, inputJson: JSON.stringify(input) }
  ]
}

describe('provider patience by role', () => {
  it('gives every worker model call background patience, and main turns none', async () => {
    const bus = new EventBus()
    const tools = new ToolRegistry()
    const session = new SessionService(null, bus)
    const memory = new MemoryService(null)
    const seen: Array<{ worker: boolean; opts: ProviderCallOptions | undefined }> = []
    const provider = {
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000,
      stream: async function* (messages: ChatMessage[], _tools: unknown[], _signal: AbortSignal, opts?: ProviderCallOptions) {
        const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n')
        const worker = sys.includes('BACKGROUND TASK #')
        seen.push({ worker, opts })
        const results = messages.filter((m) => (m.toolResults?.length ?? 0) > 0).length
        if (!worker && results === 0) {
          yield* call('m1', 'delegate_task', { goal: 'Check the notebook.', title: 'notebook' })
          yield { type: 'stop' } as ProviderStreamEvent
          return
        }
        yield { type: 'text', text: worker ? 'The notebook is stopped.' : 'Started that.' } as ProviderStreamEvent
        yield { type: 'stop' } as ProviderStreamEvent
      }
    } as unknown as IProviderService
    const orch = new Orchestrator(provider, tools, bus, { request: vi.fn(async () => true), respond: vi.fn() } as never, memory)
    const store = new TaskStore(null)
    const broker = new ResourceBroker()
    const base = mkdtempSync(path.join(tmpRoot, 'p-'))
    const supervisor = new TaskSupervisor({
      store,
      broker,
      bus,
      orchestrator: orch,
      session,
      memory,
      tools,
      getProjectRoot: () => path.join(base, 'home'),
      homeDir: path.join(base, 'home'),
      workspaceDataDir: () => path.join(base, 'ws'),
      privateDirFor: (_ws, _sid, agent) => path.join(base, 'data', agent),
      sharedDirFor: () => path.join(base, 'data', 'shared'),
      watchdogMs: 0
    })
    tools.registerAll(createLiveMainTools(supervisor))
    tools.registerAll(createLiveWorkerTools(supervisor))
    orch.attachLive({ hooks: supervisor, leases: broker })
    const { sessionId } = session.create('assistant')
    const mainKey = `assistant#${sessionId}`
    const done = new Promise<void>((resolve) => {
      const off = store.onEvent((e) => {
        if (e.type === 'COMPLETED') {
          off()
          resolve()
        }
      })
    })
    session.bindTask('main-1', sessionId)
    memory.remember(mainKey, { role: 'user', content: 'is my notebook running?' })
    await orch.run({
      taskId: 'main-1',
      workspace: 'assistant',
      prompt: 'is my notebook running?',
      signal: new AbortController().signal,
      memoryKey: mainKey,
      sessionId,
      voice: true,
      live: { role: 'main' }
    })
    await done

    const worker = seen.filter((s) => s.worker)
    const main = seen.filter((s) => !s.worker)
    expect(worker.length).toBeGreaterThan(0)
    expect(main.length).toBeGreaterThan(0)
    for (const s of worker) {
      expect(s.opts?.patience).toBe('background')
      // The orchestrator labels every provider call with capture attribution
      // (workspace + taskId) — see Orchestrator's `labeledOpts`. Exact-match on
      // the whole options object is an artifact of the pre-labeling contract, not
      // of the patience rule this test names; assert the attribute, not the bag.
      expect(s.opts?.taskId).toBeTruthy()
    }
    for (const s of main) expect(s.opts?.patience).toBeUndefined()
    supervisor.shutdown()
  })
})

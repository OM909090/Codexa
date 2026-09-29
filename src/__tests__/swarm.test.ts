import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { SwarmService } from '../main/swarm/SwarmService'
import { normalizeSpecs } from '../main/agent/tools/builtin/SwarmTools'
import { clampCapabilities, resolveTools } from '../main/swarm/toolPolicy'
import { assignIds, dagState, findCycles, unknownDeps } from '../main/swarm/dag'
import { SwarmDoc } from '../main/swarm/SwarmDoc'
import { EventBus } from '../main/core/EventBus'
import type { IProviderService, IToolRegistry } from '../main/contracts'
import type { AppError } from '@shared/types'
import type { SwarmCapability, SwarmEvent } from '@shared/swarm'

/**
 * Behavioural coverage for the swarm, replacing the deleted subagent suites.
 *
 * The properties pinned here are the ones the old implementation got wrong, so
 * they are the ones most worth locking:
 *
 *   1. TOOL ISOLATION is enforced by the RUNTIME. The previous system only
 *      subtracted the spawn tools from the workspace catalog, so "isolation" was
 *      a suggestion. A call outside an agent's allowlist must be REFUSED, not
 *      executed.
 *   2. WRITE SCOPE is enforced. An agent may read anywhere but must not write
 *      outside its own subtree, because a peer owns that subtree.
 *   3. The DAG FAILS CLOSED. A cycle or an unknown dependency id fails its agent
 *      before anything runs, and a dependent is SKIPPED when its upstream fails
 *      rather than running on a broken premise.
 *   4. The STEP CEILING reports `failed`, never a fabricated success.
 *   5. AWARENESS actually flows: an entry one agent writes reaches its peers
 *      through the shared document's revision cursor.
 *   6. CONFLICTS are detected by full path, not basename.
 */

let root: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'codexa-swarm-'))
  mkdirSync(join(root, 'src', 'auth'), { recursive: true })
  mkdirSync(join(root, 'src', 'ui'), { recursive: true })
  writeFileSync(join(root, 'src', 'auth', 'login.ts'), "import { view } from '../ui/view'\nexport const login = () => view()\n")
  writeFileSync(join(root, 'src', 'auth', 'token.ts'), 'export const token = 1\n')
  writeFileSync(join(root, 'src', 'auth', 'session.ts'), 'export const session = 2\n')
  writeFileSync(join(root, 'src', 'ui', 'view.ts'), 'export const view = () => 3\n')
  writeFileSync(join(root, 'src', 'ui', 'panel.ts'), 'export const panel = 4\n')
  writeFileSync(join(root, 'src', 'ui', 'button.ts'), 'export const button = 5\n')
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

function limits(over: Partial<{ maxParallel: number; maxSteps: number; tokenBudget: number }> = {}) {
  return () => ({ maxParallel: 4, maxSteps: 8, tokenBudget: 1_000_000, ...over })
}

/** A tool executor with the registry's real signature, so `mock.calls` is typed. */
function executor(impl: (name: string, input: Record<string, unknown>) => Promise<{ text: string; isError?: boolean }>) {
  return vi.fn((name: string, input: Record<string, unknown>, _signal: AbortSignal) => impl(name, input))
}

/** A registry that reports every tool as registered and records what it ran. */
function registry(execute = executor(async () => ({ text: 'ok' }))): IToolRegistry & { execute: typeof execute } {
  const names = [
    'read_file',
    'list_dir',
    'read_document',
    'search_files',
    'write_file',
    'edit_file',
    'run_command',
    'swarm_note',
    'swarm_read_doc',
    'swarm_handoff'
  ]
  return {
    listFor: () => names.map((name) => ({ type: 'function', function: { name, description: name, parameters: {} } })),
    has: () => true,
    execute
  } as IToolRegistry & { execute: typeof execute }
}

/** A provider that plays a fixed script of turns, then reports. */
function scriptedProvider(turns: Array<Array<{ name: string; input: unknown }> | string>) {
  let call = 0
  const stream = vi.fn(async function* () {
    const turn = turns[Math.min(call, turns.length - 1)] ?? 'reported'
    call++
    if (typeof turn === 'string') {
      yield { type: 'text' as const, text: turn }
      yield { type: 'stop' as const }
      return
    }
    let i = 0
    for (const c of turn) {
      const id = `t${i++}`
      yield { type: 'tool_use' as const, toolId: id, toolName: c.name }
      yield { type: 'tool_input' as const, toolId: id, inputJson: JSON.stringify(c.input) }
    }
    yield { type: 'stop' as const }
  })
  const provider = {
    stream,
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000
  } as unknown as IProviderService
  return { provider, stream }
}

function service(
  provider: IProviderService,
  tools: IToolRegistry,
  bus = new EventBus(),
  over: Partial<{ maxParallel: number; maxSteps: number; tokenBudget: number }> = {}
): SwarmService {
  return new SwarmService(bus, provider, tools, () => root, limits(over))
}

const ctx = { taskId: 'task-1', goal: 'understand the project' }

// ── shutdown quiescence ──────────────────────────────────────────────────────
describe('swarm shutdown quiescence', () => {
  it('aborts active work and keeps dependencies alive until the execution promise unwinds', async () => {
    let markEntered!: (signal: AbortSignal) => void
    const entered = new Promise<AbortSignal>((resolve) => {
      markEntered = resolve
    })
    let releaseWork!: () => void
    const workReleased = new Promise<void>((resolve) => {
      releaseWork = resolve
    })
    let aborts = 0
    const stream = vi.fn(async function* (_messages: unknown, _tools: unknown, signal: AbortSignal) {
      signal.addEventListener('abort', () => aborts++, { once: true })
      markEntered(signal)
      yield { type: 'text' as const, text: 'still running' }
      // Deliberately non-cooperative: abort is observable, but the provider does
      // not settle until released. Shutdown must wait rather than overlap DB close.
      await workReleased
      yield { type: 'stop' as const }
    })
    const provider = {
      stream,
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000
    } as unknown as IProviderService
    const bus = new EventBus()
    const svc = service(provider, registry(), bus)
    let reentrantDrain: Promise<void> | null = null
    bus.on('swarm:event', (raw) => {
      const event = raw as SwarmEvent
      if (event.type !== 'agent' || event.agent.status !== 'failed' || reentrantDrain) return
      reentrantDrain = svc.cancelAndDrain()
    })
    const dispatching = svc.dispatch(
      [{ id: 'a1', role: 'Worker', task: 'keep working', capabilities: ['read'] }],
      new AbortController().signal,
      ctx
    )
    const agentSignal = await entered

    const { Container } = await import('../main/di/Container')
    const container = new Container()
    const closeDatabase = vi.fn()
    container.registerDisposable('database', closeDatabase)
    container.registerDisposable('swarm', () => svc.cancelAndDrain())

    const disposing = container.dispose()
    const drain = svc.cancelAndDrain()
    expect(reentrantDrain).toBe(drain)
    expect(svc.cancelAndDrain()).toBe(drain)
    expect(agentSignal.aborted).toBe(true)
    expect(aborts).toBe(1)
    expect(svc.state().run?.status).toBe('cancelled')

    let drainSettled = false
    let disposalSettled = false
    void drain.then(() => {
      drainSettled = true
    })
    void disposing.then(() => {
      disposalSettled = true
    })
    await Promise.resolve()

    expect(drainSettled).toBe(false)
    expect(disposalSettled).toBe(false)
    expect(closeDatabase).not.toHaveBeenCalled()
    expect(svc.steer('a1', 'start another turn')).toBe(false)

    const refused = await svc.dispatch(
      [{ id: 'a2', role: 'Late worker', task: 'should never start', capabilities: ['read'] }],
      new AbortController().signal,
      ctx
    )
    expect(refused).toMatch(/shutting down/i)
    expect(stream).toHaveBeenCalledTimes(1)

    releaseWork()
    await Promise.all([dispatching, drain, disposing])

    expect(drainSettled).toBe(true)
    expect(disposalSettled).toBe(true)
    expect(closeDatabase).toHaveBeenCalledOnce()
  })

  it('does not resurrect a settled agent when shutdown begins during resume admission', async () => {
    const { provider, stream } = scriptedProvider(['first report', 'must not start'])
    const bus = new EventBus()
    const svc = service(provider, registry(), bus)
    await svc.dispatch([{ id: 'a1', role: 'Worker', task: 'finish', capabilities: ['read'] }], new AbortController().signal, ctx)

    let drain: Promise<void> | null = null
    bus.on('swarm:event', (raw) => {
      const event = raw as SwarmEvent
      if (event.type !== 'agent' || event.agent.activity !== 'resuming' || drain) return
      drain = svc.cancelAndDrain()
    })

    expect(svc.steer('a1', 'continue')).toBe(false)
    if (!drain) throw new Error('resume admission did not trigger shutdown')
    await svc.cancelAndDrain()

    expect(svc.state().run?.status).not.toBe('running')
    expect(svc.state().agents.find((agent) => agent.id === 'a1')?.status).toBe('failed')
    expect(stream).toHaveBeenCalledTimes(1)
  })

  it('does not continue dispatch admission when queued-agent publication starts shutdown', async () => {
    const { provider, stream } = scriptedProvider(['must not start'])
    const bus = new EventBus()
    const svc = service(provider, registry(), bus)
    let drain: Promise<void> | null = null
    bus.on('swarm:event', (raw) => {
      const event = raw as SwarmEvent
      if (event.type !== 'agent' || event.agent.status !== 'queued' || drain) return
      drain = svc.cancelAndDrain()
    })

    const report = await svc.dispatch(
      [{ id: 'a1', role: 'Worker', task: 'must not run', capabilities: ['read'] }],
      new AbortController().signal,
      ctx
    )
    if (!drain) throw new Error('queued-agent publication did not trigger shutdown')
    await svc.cancelAndDrain()

    expect(report).toMatch(/cancelled/i)
    expect(svc.state().run?.status).toBe('cancelled')
    expect(stream).not.toHaveBeenCalled()
  })

  it('is idempotent and settles when all tracked executions already settled', async () => {
    const { provider, stream } = scriptedProvider(['reported'])
    const svc = service(provider, registry())
    await svc.dispatch([{ id: 'a1', role: 'Worker', task: 'finish', capabilities: ['read'] }], new AbortController().signal, ctx)

    const first = svc.cancelAndDrain()
    const second = svc.cancelAndDrain()

    expect(second).toBe(first)
    await expect(first).resolves.toBeUndefined()
    expect(svc.cancelAndDrain()).toBe(first)

    const refused = await svc.dispatch(
      [{ id: 'a2', role: 'Late worker', task: 'should never start', capabilities: ['read'] }],
      new AbortController().signal,
      ctx
    )
    expect(refused).toMatch(/shutting down/i)
    expect(stream).toHaveBeenCalledTimes(1)
  })
})

// ── 1. tool isolation ────────────────────────────────────────────────────────
describe('swarm tool isolation', () => {
  it('refuses a tool outside the agent allowlist instead of executing it', async () => {
    // The agent is granted read+search only, then tries to write.
    const { provider } = scriptedProvider([[{ name: 'write_file', input: { path: 'src/auth/login.ts', content: 'x' } }], 'reported'])
    const execute = executor(async () => ({ text: 'should not run' }))
    const svc = service(provider, registry(execute))

    await svc.dispatch([{ id: 'a', role: 'Reader', task: 'read it', scope: 'src/auth', capabilities: ['read'] }], new AbortController().signal, ctx)

    expect(execute).not.toHaveBeenCalled()
    const agent = svc.state().agents.find((a) => a.id === 'a')
    expect(agent?.tools).not.toContain('write_file')
    expect(agent?.tools).toContain('read_file')
  })

  it('runs a tool that IS in the allowlist', async () => {
    const { provider } = scriptedProvider([[{ name: 'read_file', input: { path: 'src/auth/login.ts' } }], 'reported'])
    const execute = executor(async () => ({ text: 'file body' }))
    const svc = service(provider, registry(execute))

    await svc.dispatch([{ id: 'a', role: 'Reader', task: 'read it', scope: 'src/auth', capabilities: ['read'] }], new AbortController().signal, ctx)

    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[0]?.[0]).toBe('read_file')
  })

  it('never exposes a way to launch more agents (recursion is impossible by construction)', () => {
    const grants: SwarmCapability[][] = [['read'], ['read', 'write', 'shell', 'browser', 'docs', 'web', 'knowledge', 'search']]
    for (const caps of grants) {
      const tools = resolveTools(clampCapabilities(caps, { write: true, shell: true }))
      expect(tools).not.toContain('swarm_dispatch')
      expect(tools).not.toContain('swarm_map')
    }
  })

  it('the run-level switch is a ceiling the per-agent grant cannot exceed', () => {
    // An orchestrator asking for `write` on a read-only run does not get it.
    const denied = clampCapabilities(['read', 'write', 'shell'], { write: false, shell: false })
    expect(denied).not.toContain('write')
    expect(denied).not.toContain('shell')
    const allowed = clampCapabilities(['read', 'write'], { write: true, shell: false })
    expect(allowed).toContain('write')
    expect(allowed).not.toContain('shell')
  })

  it('always grants read + search, so an agent can never work blind', () => {
    expect(clampCapabilities([], { write: false, shell: false })).toEqual(expect.arrayContaining(['read', 'search']))
    expect(clampCapabilities(['browser'], { write: false, shell: false })).toEqual(
      expect.arrayContaining(['read', 'search', 'browser'])
    )
  })
})

// ── 2. write scope ───────────────────────────────────────────────────────────
describe('swarm write scope', () => {
  it('refuses a write outside the agent scope even when it holds the write capability', async () => {
    const { provider } = scriptedProvider([[{ name: 'write_file', input: { path: 'src/ui/panel.ts', content: 'x' } }], 'reported'])
    const execute = executor(async () => ({ text: 'should not run' }))
    const svc = service(provider, registry(execute))

    await svc.dispatch(
      [{ id: 'a', role: 'Fixer', task: 'fix auth', scope: 'src/auth', capabilities: ['read', 'write'] }],
      new AbortController().signal,
      { ...ctx, allowWrite: true }
    )

    expect(execute).not.toHaveBeenCalled()
    expect(svc.state().agents.find((a) => a.id === 'a')?.filesWritten).toEqual([])
  })

  it('allows a write inside the scope and records it as real evidence', async () => {
    const { provider } = scriptedProvider([[{ name: 'write_file', input: { path: 'src/auth/token.ts', content: 'x' } }], 'reported'])
    const execute = executor(async () => ({ text: 'written' }))
    const svc = service(provider, registry(execute))

    await svc.dispatch(
      [{ id: 'a', role: 'Fixer', task: 'fix auth', scope: 'src/auth', capabilities: ['read', 'write'] }],
      new AbortController().signal,
      { ...ctx, allowWrite: true }
    )

    expect(execute).toHaveBeenCalledTimes(1)
    expect(svc.state().agents.find((a) => a.id === 'a')?.filesWritten).toContain('src/auth/token.ts')
  })

  it('does not record a file as written when the tool call FAILED', async () => {
    const { provider } = scriptedProvider([[{ name: 'write_file', input: { path: 'src/auth/token.ts', content: 'x' } }], 'reported'])
    const execute = executor(async () => ({ text: 'disk full', isError: true }))
    const svc = service(provider, registry(execute))

    await svc.dispatch(
      [{ id: 'a', role: 'Fixer', task: 'fix auth', scope: 'src/auth', capabilities: ['read', 'write'] }],
      new AbortController().signal,
      { ...ctx, allowWrite: true }
    )

    expect(svc.state().agents.find((a) => a.id === 'a')?.filesWritten).toEqual([])
  })
})

// ── 3. DAG fails closed ──────────────────────────────────────────────────────
describe('swarm DAG scheduling', () => {
  it('fails a dependency cycle instead of running it out of order', async () => {
    const { provider, stream } = scriptedProvider(['reported'])
    const svc = service(provider, registry())

    const report = await svc.dispatch(
      [
        { id: 'a', role: 'A', task: 'first', dependsOn: ['b'] },
        { id: 'b', role: 'B', task: 'second', dependsOn: ['a'] }
      ],
      new AbortController().signal,
      ctx
    )

    expect(stream).not.toHaveBeenCalled()
    expect(svc.state().agents.every((a) => a.status === 'failed')).toBe(true)
    expect(report).toMatch(/cycle/i)
  })

  it('fails an unknown dependency id rather than ignoring the typo', async () => {
    const { provider, stream } = scriptedProvider(['reported'])
    const svc = service(provider, registry())

    const report = await svc.dispatch([{ id: 'a', role: 'A', task: 'first', dependsOn: ['nope'] }], new AbortController().signal, ctx)

    expect(stream).not.toHaveBeenCalled()
    expect(svc.state().agents[0]?.status).toBe('failed')
    expect(report).toMatch(/unknown dependency/i)
  })

  it('SKIPS a dependent when its upstream fails, never running it on a broken premise', async () => {
    // The first turn errors, so agent `a` fails; `b` depends on it.
    const stream = vi.fn(async function* () {
      yield { type: 'error' as const, message: 'provider exploded' }
    })
    const provider = {
      stream,
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000
    } as unknown as IProviderService
    const svc = service(provider, registry())

    await svc.dispatch(
      [
        { id: 'a', role: 'A', task: 'first' },
        { id: 'b', role: 'B', task: 'second', dependsOn: ['a'] }
      ],
      new AbortController().signal,
      ctx
    )

    const agents = svc.state().agents
    expect(agents.find((x) => x.id === 'a')?.status).toBe('failed')
    expect(agents.find((x) => x.id === 'b')?.status).toBe('skipped')
    // `b` never ran: exactly one provider turn happened (a's).
    expect(stream).toHaveBeenCalledTimes(1)
  })

  it('escalates loudly over the error contract when an agent fails', async () => {
    const stream = vi.fn(async function* () {
      yield { type: 'error' as const, message: 'permanent failure' }
    })
    const provider = {
      stream,
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000
    } as unknown as IProviderService
    const bus = new EventBus()
    const errors: AppError[] = []
    bus.on('app:error', (e) => errors.push(e as AppError))
    const svc = service(provider, registry(), bus)

    await svc.dispatch([{ id: 'a', role: 'A', task: 'always fails' }], new AbortController().signal, ctx)

    const escalation = errors.find((e) => e.code === 'swarm.agents_failed')
    expect(escalation).toBeDefined()
    expect(escalation?.severity).toBe('warning')
  })

  it('runs a satisfied dependent AFTER its upstream completes', async () => {
    const { provider, stream } = scriptedProvider(['done'])
    const svc = service(provider, registry())

    await svc.dispatch(
      [
        { id: 'a', role: 'A', task: 'first' },
        { id: 'b', role: 'B', task: 'second', dependsOn: ['a'] }
      ],
      new AbortController().signal,
      ctx
    )

    const agents = svc.state().agents
    expect(agents.every((x) => x.status === 'done')).toBe(true)
    expect(stream).toHaveBeenCalledTimes(2)
    const a = agents.find((x) => x.id === 'a')!
    const b = agents.find((x) => x.id === 'b')!
    expect(a.endedAt ?? 0).toBeLessThanOrEqual(b.startedAt ?? Number.MAX_SAFE_INTEGER)
  })

  it('exposes the pure DAG primitives it schedules with', () => {
    const nodes = assignIds([{ id: 'x', dependsOn: ['y'] }, { id: 'y', dependsOn: ['x'] }])
    const byId = new Map(nodes.map((n) => [n.id, n]))
    expect(findCycles(nodes, byId).sort()).toEqual(['x', 'y'])
    expect(unknownDeps({ id: 'z', dependsOn: ['ghost'] }, byId)).toEqual(['ghost'])
    expect(dagState({ id: 'z', dependsOn: ['x'] }, byId, () => 'failed')).toBe('blocked')
    expect(dagState({ id: 'z', dependsOn: ['x'] }, byId, () => 'done')).toBe('ready')
    expect(dagState({ id: 'z', dependsOn: ['x'] }, byId, () => undefined)).toBe('waiting')
  })

  it('assigns unique ids without clobbering a duplicate', () => {
    const ids = assignIds([{ id: 'dup' }, { id: 'dup' }, {}]).map((n) => n.id)
    expect(new Set(ids).size).toBe(3)
    expect(ids[0]).toBe('dup')
  })
})

// ── 4. step ceiling ──────────────────────────────────────────────────────────
describe('swarm step ceiling', () => {
  it('reports failed partial work, never a fabricated success', async () => {
    // Every turn issues a tool call, so the agent can only stop at the ceiling.
    let n = 0
    const stream = vi.fn(async function* () {
      const id = `t${n++}`
      yield { type: 'tool_use' as const, toolId: id, toolName: 'read_file' }
      yield { type: 'tool_input' as const, toolId: id, inputJson: JSON.stringify({ path: `src/auth/f${n}.ts` }) }
      yield { type: 'stop' as const }
    })
    const provider = {
      stream,
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000
    } as unknown as IProviderService
    const svc = service(provider, registry(), new EventBus(), { maxSteps: 4 })

    await svc.dispatch([{ id: 'a', role: 'A', task: 'never ends', scope: 'src/auth' }], new AbortController().signal, ctx)

    const agent = svc.state().agents[0]
    expect(agent?.status).toBe('failed')
    expect(agent?.error).toMatch(/step ceiling/i)
    expect(agent?.summary).toBeUndefined()
  })

  it('breaks a stuck loop repeating the same call with identical arguments', async () => {
    const stream = vi.fn(async function* () {
      yield { type: 'tool_use' as const, toolId: 't', toolName: 'read_file' }
      yield { type: 'tool_input' as const, toolId: 't', inputJson: JSON.stringify({ path: 'src/auth/login.ts' }) }
      yield { type: 'stop' as const }
    })
    const provider = {
      stream,
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000
    } as unknown as IProviderService
    const execute = executor(async () => ({ text: 'body' }))
    const svc = service(provider, registry(execute), new EventBus(), { maxSteps: 6 })

    await svc.dispatch([{ id: 'a', role: 'A', task: 'stuck', scope: 'src/auth' }], new AbortController().signal, ctx)

    // The third identical call is refused, so the tool ran at most twice.
    expect(execute.mock.calls.length).toBeLessThanOrEqual(2)
  })
})

// ── 5. shared progress document + awareness ──────────────────────────────────
describe('shared progress document', () => {
  it('hands a peer only what it has not seen, and never its own entries', () => {
    const doc = new SwarmDoc('run-1')
    const first = doc.append({ author: 'a', section: 'decision', title: 'use zod', body: 'validate at the edge' })
    expect(first.rev).toBe(1)

    // `b` has seen nothing → it gets a's entry.
    const forB = doc.awarenessFor('b', 0)
    expect(forB?.text).toContain('use zod')
    expect(forB?.rev).toBe(1)

    // `a` is the author → nothing new for it.
    expect(doc.awarenessFor('a', 0)).toBeNull()

    // Once b's cursor advances, the same entry is not repeated.
    expect(doc.awarenessFor('b', forB!.rev)).toBeNull()

    doc.append({ author: 'c', section: 'finding', title: 'missing test', body: 'auth has no tests', refs: ['src/auth/login.ts'] })
    const next = doc.awarenessFor('b', forB!.rev)
    expect(next?.text).toContain('missing test')
    expect(next?.text).not.toContain('use zod')
  })

  it('keeps a monotonic revision so a cursor stays valid, and filters by section', () => {
    const doc = new SwarmDoc('run-2')
    doc.append({ author: 'a', section: 'plan', title: 'p', body: 'b' })
    doc.append({ author: 'a', section: 'finding', title: 'f', body: 'b' })
    expect(doc.revision).toBe(2)
    expect(doc.section('finding')).toHaveLength(1)
    expect(doc.section('plan')[0]?.title).toBe('p')
    expect(doc.render()).toContain('revision 2')
  })

  it('injects a peer entry into a running agent and records the writer in the graph', async () => {
    // Agent `a` writes a note; `b` depends on it and must be handed it.
    const { provider } = scriptedProvider([
      [{ name: 'swarm_note', input: { section: 'decision', title: 'shared fact', body: 'auth uses JWT' } }],
      'reported'
    ])
    const bus = new EventBus()
    const events: SwarmEvent[] = []
    bus.on('swarm:event', (e) => events.push(e as SwarmEvent))
    // `swarm_note` reaches the service through the real tool, so wire the tool's
    // effect into the registry fake the way the composition root does.
    const svc = service(
      provider,
      {
        listFor: () => [
          { type: 'function', function: { name: 'swarm_note', description: 'n', parameters: {} } },
          { type: 'function', function: { name: 'read_file', description: 'r', parameters: {} } }
        ],
        has: () => true,
        execute: async (name, input) => {
          if (name === 'swarm_note') {
            svcRef?.writeDoc({
              author: String(input.__swarmAgentId ?? ''),
              section: String(input.section ?? 'progress'),
              title: String(input.title ?? ''),
              body: String(input.body ?? '')
            })
            return { text: 'recorded' }
          }
          return { text: 'ok' }
        }
      } as IToolRegistry,
      bus
    )
    const svcRef: SwarmService | null = svc

    await svc.dispatch([{ id: 'a', role: 'A', task: 'record a fact' }], new AbortController().signal, ctx)

    const doc = svc.state().doc
    expect(doc.some((e) => e.title === 'shared fact' && e.author === 'a')).toBe(true)
    // A document write is broadcast as a message, which is what the panel animates.
    expect(events.some((e) => e.type === 'message' && e.message.kind === 'doc')).toBe(true)
    // The agent's own write must not be replayed to it as news.
    const agent = svc.state().agents[0]!
    expect(agent.docWrites).toBeGreaterThan(0)
  })

  it("records a finished agent's report in the document so later agents inherit it", async () => {
    const { provider } = scriptedProvider(['I read the auth module; it uses JWT.'])
    const svc = service(provider, registry())

    await svc.dispatch([{ id: 'a', role: 'A', task: 'read auth' }], new AbortController().signal, ctx)

    const doc = svc.state().doc
    expect(doc.some((e) => e.author === 'a' && e.body.includes('JWT'))).toBe(true)
  })
})

// ── 6. reporting honesty ─────────────────────────────────────────────────────
describe('swarm reporting', () => {
  it('flags an agent that reported done without touching anything', async () => {
    const { provider } = scriptedProvider(['All good, nothing to report.'])
    const svc = service(provider, registry())

    const report = await svc.dispatch([{ id: 'a', role: 'A', task: 'look at it' }], new AbortController().signal, ctx)

    expect(report).toMatch(/touched nothing/)
    expect(report).toMatch(/VERIFY/)
  })

  it('detects a real conflict by FULL path and not by basename', async () => {
    const { renderBatchReport, findConflicts } = await import('../main/swarm/prompts')
    const base = {
      runId: 'r',
      task: 't',
      scope: '.',
      status: 'done' as const,
      dependsOn: [],
      capabilities: ['read' as const],
      tools: [],
      activity: '',
      steps: 1,
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      filesRead: [],
      docCursor: 0,
      docWrites: 0,
      docs: []
    }
    // Same basename, different files → NOT a conflict (the old basename compare
    // reported this on nearly every run).
    const distinct = [
      { ...base, id: 'a', role: 'A', filesWritten: ['src/auth/index.ts'] },
      { ...base, id: 'b', role: 'B', filesWritten: ['src/ui/index.ts'] }
    ]
    expect(findConflicts(distinct)).toEqual([])
    expect(renderBatchReport(distinct, 3)).not.toMatch(/CONFLICT/)

    // Same file → a real conflict.
    const clashing = [
      { ...base, id: 'a', role: 'A', filesWritten: ['src/auth/index.ts'] },
      { ...base, id: 'b', role: 'B', filesWritten: ['src/auth/index.ts'] }
    ]
    expect(findConflicts(clashing)).toEqual([{ file: 'src/auth/index.ts', agents: ['a', 'b'] }])
    expect(renderBatchReport(clashing, 3)).toMatch(/CONFLICT/)
  })
})

// ── 7. the dispatch tool contract ────────────────────────────────────────────
describe('swarm_dispatch input normalization', () => {
  it('passes through id, scope, dependsOn and capabilities', () => {
    const specs = normalizeSpecs([
      { id: 'mapper', role: 'Mapper', task: 'map it', scope: 'src/auth' },
      { id: 'fixer', role: 'Fixer', task: 'fix it', dependsOn: ['mapper'], capabilities: ['read', 'write'] }
    ])
    expect(specs).toHaveLength(2)
    expect(specs[0]?.scope).toBe('src/auth')
    expect(specs[1]?.dependsOn).toEqual(['mapper'])
    expect(specs[1]?.capabilities).toEqual(['read', 'write'])
  })

  it('drops unknown capabilities rather than granting them', () => {
    const specs = normalizeSpecs([{ role: 'R', task: 't', capabilities: ['read', 'sudo', 'write'] }])
    expect(specs[0]?.capabilities).toEqual(['read', 'write'])
  })

  it('drops entries with no task and reports nothing invented in their place', () => {
    const specs = normalizeSpecs([{ id: 'a' }, { task: '   ' }, { role: 'R', task: 'real' }])
    expect(specs).toHaveLength(1)
    expect(specs[0]?.task).toBe('real')
  })

  it('caps one dispatch at 8 agents', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ role: `R${i}`, task: `t${i}` }))
    expect(normalizeSpecs(many)).toHaveLength(8)
  })
})

// ── 8. scoping ───────────────────────────────────────────────────────────────
describe('swarm scoping to the Code workspace project', () => {
  /**
   * SUBAGENTS WITHOUT A PROJECT.
   *
   * This used to refuse outright ("No project is open"), which made launching
   * subagents a code-workspace-only capability. But dispatching subagents is how a
   * master agent protects its OWN context — hand off focused investigation, get
   * back only the findings — and that is just as useful on the assistant, studio
   * and telegram surfaces, none of which have a code project. Only the SWARM
   * WORKING STYLE (`swarm_map` + scope-owning agents) is inherently about a
   * codebase.
   *
   * With no project the run is now rooted in the calling workspace's own AGENT DATA
   * AREA — never a codebase — so a rootless subagent's writes land exactly where
   * agent files belong.
   */
  it('DISPATCHES with no project open, rooting the run in the agent data area', async () => {
    const { provider, stream } = scriptedProvider(['reported'])
    const svc = new SwarmService(new EventBus(), provider, registry(), () => '', limits())

    const out = await svc.dispatch([{ id: 'a', role: 'A', task: 't' }], new AbortController().signal, {
      ...ctx,
      workspace: 'assistant',
      sessionKey: 'assistant'
    })

    // It actually ran the agent instead of bailing out.
    expect(stream).toHaveBeenCalled()
    expect(out).not.toMatch(/No project is open/i)
  })

  it('still reports the agent outcome for a rootless dispatch', async () => {
    const { provider } = scriptedProvider(['reported'])
    const svc = new SwarmService(new EventBus(), provider, registry(), () => '', limits())

    const out = await svc.dispatch([{ id: 'a', role: 'Researcher', task: 'find the docs' }], new AbortController().signal, {
      ...ctx,
      workspace: 'telegram',
      sessionKey: 'telegram'
    })

    expect(out).toMatch(/Researcher/i)
  })

  it('maps the project into scopes ranked so the most-depended-on module leads', async () => {
    const { provider } = scriptedProvider(['reported'])
    const svc = service(provider, registry())

    const scopes = await svc.map()

    expect(scopes.length).toBeGreaterThan(0)
    const paths = scopes.map((s) => s.path)
    expect(paths.some((p) => p.includes('auth'))).toBe(true)
    expect(paths.some((p) => p.includes('ui'))).toBe(true)
    // `src/ui` is imported by `src/auth`, so it must carry the fan-in.
    const ui = scopes.find((s) => s.path.includes('ui'))
    expect(ui?.fanIn).toBeGreaterThan(0)
    expect(svc.repoMap()).toMatch(/PROJECT MAP/)
  })

  it('normalises a scope that tries to climb out of the project root', async () => {
    const { provider } = scriptedProvider(['reported'])
    const svc = service(provider, registry())

    await svc.dispatch([{ id: 'a', role: 'A', task: 't', scope: '../../etc' }], new AbortController().signal, ctx)

    // Collapsed to the root rather than silently granting a wider view.
    expect(svc.state().agents[0]?.scope).toBe('.')
  })
})

// ── 9. the capability sets name only real tools ───────────────────────────────
describe('swarm capability sets', () => {
  it('names only tools that actually exist in the code workspace catalog', async () => {
    // A phantom entry is not a crash — the runner intersects the allowlist with
    // the live catalog — but it would be shown to the user as a capability the
    // agent has, and would never resolve. Pin it against the real registry.
    const { ToolRegistry } = await import('../main/agent/tools/ToolRegistry')
    const { createBuiltinTools } = await import('../main/agent/tools/index')
    const { createSwarmTools } = await import('../main/agent/tools/builtin/SwarmTools')
    const { SWARM_CAPABILITIES } = await import('@shared/swarm')

    const reg = new ToolRegistry()
    reg.registerAll(createBuiltinTools(() => root, () => ({}) as never))
    reg.registerAll(createSwarmTools({ map: async () => [], repoMap: () => '', dispatch: async () => '' } as never))

    const catalog = new Set(reg.listFor('code').map((d) => (d as { function: { name: string } }).function.name))
    const declared = resolveTools(clampCapabilities([...SWARM_CAPABILITIES], { write: true, shell: true }))
    // Document, whiteboard and knowledge tools are built from services the
    // composition root wires separately, so they are not in this minimal
    // registry — exclude exactly those and require every other name to be real.
    const externallyWired = new Set([
      'render_document',
      'create_pdf',
      'create_docx',
      'read_document',
      'whiteboard_draw',
      'whiteboard_read',
      'search_knowledge',
      'knowledge_neighbors',
      // Built from the KnowledgeGateway, which the composition root assembles
      // from all four memory stores — same category as the two above.
      'recall',
      'parallel_web_search',
      'web_extract',
      // BrowserOS engine lifecycle — wired from the BrowserOsEngine service in
      // the composition root, so not present in this minimal registry.
      'browser_engine_start',
      'browser_engine_stop',
      'browser_engines'
    ])
    const phantom = declared.filter((t) => !catalog.has(t) && !externallyWired.has(t))
    expect(phantom).toEqual([])
  })
})

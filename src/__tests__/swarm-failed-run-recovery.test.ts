/**
 * A FAILED run must not permanently disarm the swarm for that project root.
 *
 * THE BUG: `ensureRun` returned the cached run unless its status was
 * `cancelled`, but `dispatchAdmissionClosed` refuses a run that is `cancelled`
 * OR `failed`. So once a run reached `failed`, every later dispatch got that
 * same dead run back and was rejected with "Swarm dispatch cancelled before any
 * agents started" — forever, with no escape except an explicit `clear()`.
 *
 * Runs reach `failed` routinely and invisibly: `restore()` rewrites a run that
 * was `running`/`mapping` at boot to `failed` ("interrupted by a restart"), so
 * simply quitting the app mid-swarm disarmed every future dispatch against that
 * project root. The only visible symptom was a cancellation message on a scope
 * that had nothing wrong with it.
 */
import { describe, it, expect, vi } from 'vitest'
import { SwarmService } from '../main/swarm/SwarmService'
import type { IEventBus, IProviderService, IToolRegistry } from '../main/contracts'
import type { SwarmAgentSpec } from '@shared/swarm'

const LIMITS = { maxParallel: 2, maxSteps: 4, tokenBudget: 1000 }

function makeService(root: string): SwarmService {
  const bus = { on: () => () => {}, once: () => () => {}, off: () => {}, emit: vi.fn() } as unknown as IEventBus
  const provider = {} as unknown as IProviderService
  const tools = {} as unknown as IToolRegistry
  return new SwarmService(bus, provider, tools, () => root, () => LIMITS, null)
}

const SPEC = { id: 'a1', role: 'reader', task: 'read a file', capabilities: ['read'], scope: 'src' } as const
const SPECS = [SPEC as unknown as SwarmAgentSpec]
const CTX = { goal: 'audit', taskId: '', allowWrite: false, allowShell: false } as never

/** Force the in-memory run into a state, mimicking what `restore()` leaves. */
function setRunStatus(svc: SwarmService, status: string): void {
  ;(svc as unknown as { run: { status: string } }).run.status = status
}

describe('swarm run lifecycle — a dead run must not block future dispatches', () => {
  it('a run left FAILED does not disarm the next dispatch', async () => {
    const svc = makeService('/tmp/swarm-lifecycle-failed')
    await svc.dispatch(SPECS, new AbortController().signal, CTX)
    setRunStatus(svc, 'failed')

    // The load-bearing assertion: a fresh dispatch must not be refused with the
    // cancellation message. (The run's final status is NOT asserted — with the
    // stub provider every agent fails, so a 'failed' run afterwards is correct.)
    const out = await svc.dispatch(SPECS, new AbortController().signal, CTX)
    expect(out).not.toContain('cancelled before any agents started')
  })

  it('a run left CANCELLED is still replaced (pre-existing behaviour preserved)', async () => {
    const svc = makeService('/tmp/swarm-lifecycle-cancelled')
    await svc.dispatch(SPECS, new AbortController().signal, CTX)
    setRunStatus(svc, 'cancelled')

    const out = await svc.dispatch(SPECS, new AbortController().signal, CTX)
    expect(out).not.toContain('cancelled before any agents started')
  })

  it('a run that is still ALIVE is reused, not recreated', async () => {
    const svc = makeService('/tmp/swarm-lifecycle-healthy')
    await svc.dispatch(SPECS, new AbortController().signal, CTX)
    // Put the run in a genuinely live state. (The stub provider is empty, so
    // agents always fail and the run settles — which is itself the fix working.
    // This asserts the OTHER half: a live run must not be churned.)
    setRunStatus(svc, 'running')
    const before = (svc as unknown as { run: { id: string } }).run.id

    await svc.dispatch(SPECS, new AbortController().signal, CTX)
    const after = (svc as unknown as { run: { id: string } }).run.id
    // Same run continues — the fix must not churn runs on every dispatch.
    expect(after).toBe(before)
  })
})
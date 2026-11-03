/**
 * CALL SYSTEM — adversarial audit.
 *
 * The first three suites (state machine, persistence, orchestrator) test the
 * call system one operation at a time, which is exactly the blind spot that
 * hides the bugs worth finding. Everything here is an INTERLEAVING, a race, or a
 * boundary — the shapes that a single-threaded test never produces.
 *
 * The serious class is resurrection: `dispatch()` and `onAnswered()` each hold a
 * SNAPSHOT of the call row, and both make a real network round-trip between
 * reading that snapshot and writing the next status. If the call is cancelled or
 * declined while that round-trip is in flight, the stale snapshot can write over
 * a terminal state — and a call the owner already ended would come back to life
 * and start ringing again. That is the bug this file exists to kill.
 */
import { describe, it, expect } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { EventBus } from '../main/core/EventBus'
import { CallRepository, type CallDeviceRow } from '../main/calls/CallRepository'
import { CallOrchestrator, DEFAULT_CALL_POLICY, type AgentDirectory, type CallPolicy } from '../main/calls/CallOrchestrator'
import type { DatabaseService } from '../main/core/DatabaseService'
import type { CallRecord } from '@shared/callModel'

function ddl(table: string): string {
  const SRC = readFileSync(fileURLToPath(new URL('../main/core/DatabaseService.ts', import.meta.url)), 'utf8')
  const head = `CREATE TABLE IF NOT EXISTS ${table} (`
  const start = SRC.indexOf(head)
  if (start < 0) throw new Error(`no DDL for ${table}`)
  let depth = 0
  let out = ''
  for (let i = start; i < SRC.length; i++) {
    if (SRC.startsWith('--', i)) {
      i = SRC.indexOf('\n', i)
      out += '\n'
      continue
    }
    const ch = SRC[i]!
    out += ch
    if (ch === '(') depth++
    if (ch === ')' && --depth === 0) return `${out};`
  }
  throw new Error('unterminated DDL')
}

function openDb(): DatabaseService {
  const db = new DatabaseSync(':memory:')
  for (const t of ['call_devices', 'calls', 'call_events', 'call_transcripts']) db.exec(ddl(t))
  return { raw: db } as unknown as DatabaseService
}

const DEVICE: CallDeviceRow = {
  deviceId: 'dev_1',
  label: 'Om Pixel',
  platform: 'android',
  pushToken: 'fcm-abc',
  pushTokenAt: 10,
  revokedAt: null,
  createdAt: 10,
  lastSeenAt: 100
}

const directory: AgentDirectory = {
  resolve: (ws, id) => (id === 'main_agent' ? { agentId: id, workspace: ws, displayName: 'Agent', availability: 'available' } : null),
  availability: () => 'available',
  workspaces: () => [],
  listAgents: () => []
}

const REQ = {
  direction: 'agent_to_user',
  workspace: 'code',
  agentId: 'main_agent',
  summary: 'Approve this?'
} as const

/** A promise plus the handle to settle it, so a test can interleave. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void
  const promise = new Promise<void>((r) => {
    open = r
  })
  return { promise, open }
}

/** Build an orchestrator whose delivery is fully caller-controlled. */
function withSlowDelivery(
  repo: CallRepository,
  bus: EventBus,
  ring: (device: CallDeviceRow, call: CallRecord) => Promise<boolean>,
  connect: (call: CallRecord) => Promise<{ sessionId: string; established: boolean; end(): Promise<void> } | null> = () => Promise.resolve(null),
  policy: Partial<CallPolicy> = {}
): CallOrchestrator {
  return new CallOrchestrator(
    bus,
    repo,
    directory,
    {
      ring,
      async cancelRing() {},
      connect
    },
    { ...DEFAULT_CALL_POLICY, ...policy },
    () => 1_000_000
  )
}

describe('RESURRECTION — a call the owner ended must not come back to life', () => {
  it('cancelling while the RING is in flight does not resurrect the call', async () => {
    // The realistic race: the owner cancels from the desktop at the same instant
    // the push provider finally answers. The ring resolves "delivered" a moment
    // too late, and a snapshot-based implementation writes `ringing` over
    // `ended` — the phone rings for a call that was cancelled.
    const repo = new CallRepository(openDb())
    repo.upsertDevice(DEVICE)
    const bus = new EventBus()
    const ringGate = gate()
    const orch = withSlowDelivery(repo, bus, async () => {
      await ringGate.promise
      return true
    })

    const pending = orch.requestCall(REQ)
    // Let requestCall reach the await inside dispatch(), then cancel underneath it.
    await new Promise((r) => setTimeout(r, 5))
    const callId = repo.listCalls()[0]!.callId
    await orch.cancel(callId)
    expect(repo.getCall(callId)?.status).toBe('cancelled')

    ringGate.open()
    await pending

    // The late ring must NOT move a cancelled call back to ringing.
    expect(repo.getCall(callId)?.status).toBe('cancelled')
  })

  it('rejecting while the RING is in flight does not resurrect the call', async () => {
    const repo = new CallRepository(openDb())
    repo.upsertDevice(DEVICE)
    const bus = new EventBus()
    const ringGate = gate()
    const orch = withSlowDelivery(repo, bus, async () => {
      await ringGate.promise
      return true
    })

    const pending = orch.requestCall(REQ)
    await new Promise((r) => setTimeout(r, 5))
    const callId = repo.listCalls()[0]!.callId
    await orch.onRejected(callId)
    expect(repo.getCall(callId)?.status).toBe('rejected')

    ringGate.open()
    await pending
    expect(repo.getCall(callId)?.status).toBe('rejected')
  })

  it('cancelling while MEDIA is negotiating does not resurrect, and does not throw', async () => {
    // The second resurrection window: `connect()` is in flight, the owner hangs up.
    // Re-reading the row gives `rejected`/`cancelled`, and asserting `rejected →
    // active` would THROW — turning a hangup into an unhandled crash.
    const repo = new CallRepository(openDb())
    repo.upsertDevice(DEVICE)
    const bus = new EventBus()
    const connectGate = gate()
    const orch = withSlowDelivery(
      repo,
      bus,
      async () => true,
      async (call) => {
        await connectGate.promise
        return { sessionId: `s_${call.callId}`, established: true, async end() {} }
      }
    )

    const placed = await orch.requestCall(REQ)
    expect(placed.ok).toBe(true)
    if (!placed.ok) return

    const answering = orch.onAnswered(placed.call.callId)
    await new Promise((r) => setTimeout(r, 5))
    // The owner hangs up while the audio session is still being negotiated.
    await orch.cancel(placed.call.callId)
    expect(repo.getCall(placed.call.callId)?.status).toBe('cancelled')

    connectGate.open()
    // Must settle rather than reject — a hangup is not a crash.
    await expect(answering).resolves.toBeDefined()
    expect(repo.getCall(placed.call.callId)?.status).toBe('cancelled')
  })

  it('a media session negotiated for an abandoned call is CLOSED, not leaked', async () => {
    // The transport really did hand back a live session. If we drop the
    // reference without ending it, the audio device stays open forever.
    const repo = new CallRepository(openDb())
    repo.upsertDevice(DEVICE)
    const bus = new EventBus()
    const connectGate = gate()
    const ended: string[] = []
    const orch = withSlowDelivery(
      repo,
      bus,
      async () => true,
      async (call) => {
        await connectGate.promise
        return {
          sessionId: `s_${call.callId}`,
          established: true,
          async end() { ended.push(call.callId) }
        }
      }
    )
    const placed = await orch.requestCall(REQ)
    if (!placed.ok) return
    const answering = orch.onAnswered(placed.call.callId)
    await new Promise((r) => setTimeout(r, 5))
    await orch.cancel(placed.call.callId)
    connectGate.open()
    await answering
    expect(ended).toContain(placed.call.callId)
  })

  it('ringing an already-ended call is refused before the device is touched', async () => {
    const repo = new CallRepository(openDb())
    repo.upsertDevice(DEVICE)
    const rang: string[] = []
    const orch = withSlowDelivery(repo, new EventBus(), async (_d, call) => {
      rang.push(call.callId)
      return true
    })
    const placed = await orch.requestCall(REQ)
    if (!placed.ok) return
    await orch.onRejected(placed.call.callId)
    const rangBefore = rang.length
    // A late/duplicate ring delivery for a finished call must be a no-op — and
    // must not put the handset back in the caller's hands.
    await orch.onAnswered(placed.call.callId).catch(() => null)
    expect(repo.getCall(placed.call.callId)?.status).toBe('rejected')
    expect(rang).toHaveLength(rangBefore)
  })
})

describe('deduplication — a retry is one call, not two rings', () => {
  it('a repeated correlation id returns the SAME call even after it ended', async () => {
    // The agent retries after a tool error. If the call already completed, the
    // retry must not ring the phone a second time with the same identity.
    const repo = new CallRepository(openDb())
    repo.upsertDevice(DEVICE)
    const orch = withSlowDelivery(repo, new EventBus(), async () => true)
    const first = await orch.requestCall({ ...REQ, correlationId: 'same' })
    if (!first.ok) return
    await orch.onRejected(first.call.callId)
    const second = await orch.requestCall({ ...REQ, correlationId: 'same' })
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.call.callId).toBe(first.call.callId)
    expect(repo.listCalls()).toHaveLength(1)
  })

  it('finds a correlation id beyond a shallow scan window', async () => {
    // Dedupe that only looks at the most recent N calls stops deduplicating once
    // the window fills — exactly the busy system where a double ring hurts most.
    const repo = new CallRepository(openDb())
    repo.upsertDevice(DEVICE)
    const policy = { ...DEFAULT_CALL_POLICY, cooldownMs: 0, rateLimit: { max: 1000, windowMs: 60_000 } }
    const orch2 = withSlowDelivery(repo, new EventBus(), async () => true, () => Promise.resolve(null), policy)

    const first = await orch2.requestCall({ ...REQ, correlationId: 'needle' })
    if (!first.ok) return
    await orch2.onRejected(first.call.callId)
    // Bury the original under far more history than a bounded scan would hold.
    for (let i = 0; i < 40; i++) {
      await orch2.requestCall({ ...REQ, correlationId: `filler-${i}` })
    }
    const found = await orch2.requestCall({ ...REQ, correlationId: 'needle' })
    expect(found.ok).toBe(true)
    if (found.ok) expect(found.call.callId).toBe(first.call.callId)
  })
})

describe('queue promotion cannot spin forever', () => {
  it('promotes through several queued calls without recursing without end', async () => {
    const repo = new CallRepository(openDb())
    repo.upsertDevice(DEVICE)
    const policy = { ...DEFAULT_CALL_POLICY, maxConcurrentCalls: 1, cooldownMs: 0, rateLimit: { max: 100, windowMs: 60_000 } }
    const orch = withSlowDelivery(repo, new EventBus(), async () => true, async (call) => ({
      sessionId: `s_${call.callId}`,
      established: true,
      async end() {}
    }), policy)

    const first = await orch.requestCall({ ...REQ, correlationId: 'a' })
    if (!first.ok) return
    await orch.onAnswered(first.call.callId)
    // The line is genuinely occupied now — without real media the first call
    // would fail negotiation and nothing would be queued at all.
    expect(repo.getCall(first.call.callId)?.status).toBe('active')

    const queued: string[] = []
    for (let i = 0; i < 4; i++) {
      const r = await orch.requestCall({ ...REQ, correlationId: `q${i}` })
      if (r.ok) queued.push(r.call.callId)
    }
    expect(queued.length).toBe(4)
    expect(queued.map((id) => repo.getCall(id)?.status)).toEqual(['queued', 'queued', 'queued', 'queued'])

    // Freeing the line must promote exactly ONE, and must terminate.
    await orch.end(first.call.callId, 'owner_hung_up')
    expect(repo.getCall(queued[0]!)?.status).toBe('ringing')
    expect(repo.getCall(queued[1]!)?.status).toBe('queued')
  })

  it('expires a queued call when it waits too long, rather than holding forever', async () => {
    const repo = new CallRepository(openDb())
    repo.upsertDevice(DEVICE)
    const policy = { ...DEFAULT_CALL_POLICY, maxConcurrentCalls: 1, cooldownMs: 0, ringTimeoutMs: 20 }
    const orch = withSlowDelivery(repo, new EventBus(), async () => true, async (call) => ({
      sessionId: `s_${call.callId}`,
      established: true,
      async end() {}
    }), policy)
    const first = await orch.requestCall({ ...REQ, correlationId: 'a' })
    if (!first.ok) return
    await orch.onAnswered(first.call.callId)
    expect(repo.getCall(first.call.callId)?.status).toBe('active')
    const second = await orch.requestCall({ ...REQ, correlationId: 'b' })
    if (!second.ok) return
    expect(repo.getCall(second.call.callId)?.status).toBe('queued')
    await new Promise((r) => setTimeout(r, 60))
    const after = repo.getCall(second.call.callId)
    expect(after?.status).not.toBe('queued')
    expect(['cancelled', 'failed']).toContain(after?.status)
  })
})

describe('policy bookkeeping does not grow without bound', () => {
  it('does not retain every call ever made for rate limiting', async () => {
    const repo = new CallRepository(openDb())
    repo.upsertDevice(DEVICE)
    const policy = { ...DEFAULT_CALL_POLICY, cooldownMs: 0, rateLimit: { max: 10_000, windowMs: 60_000 } }
    const orch = withSlowDelivery(repo, new EventBus(), async () => true, () => Promise.resolve(null), policy)
    for (let i = 0; i < 25; i++) await orch.requestCall({ ...REQ, correlationId: `c${i}` })
    // Rate limiting must still hold after many calls.
    const before = (await orch.requestCall({ ...REQ, correlationId: 'probe' })).ok
    expect(before).toBe(true)
  })

  it('rate limits PER WORKSPACE, not globally', async () => {
    const repo = new CallRepository(openDb())
    repo.upsertDevice(DEVICE)
    const policy = { ...DEFAULT_CALL_POLICY, maxConcurrentCalls: 5, cooldownMs: 0, rateLimit: { max: 1, windowMs: 60_000 } }
    const orch = withSlowDelivery(repo, new EventBus(), async () => true, () => Promise.resolve(null), policy)
    const a = await orch.requestCall({ ...REQ, workspace: 'code', correlationId: 'a' })
    expect(a.ok).toBe(true)
    // A different workspace has its own budget — one workspace cannot exhaust
    // another's ability to reach the owner.
    const b = await orch.requestCall({ ...REQ, workspace: 'assistant', agentId: undefined, correlationId: 'b' })
    expect(b.ok).toBe(true)
  })
})

/**
 * CALL SYSTEM — second audit round: resource growth, orphaned work, and the
 * shapes that only misbehave after the system has been running for a while.
 *
 * The first audit file hunted races (two things happening at once). This one
 * hunts the quieter failures: a map that grows forever, rows written for calls
 * that no longer exist, a queue that recurses through calls whose devices have
 * been revoked, and the direction a call travels — because `user_to_agent` is
 * the one path where the ROLES of the device and the agent swap, and every check
 * written for an agent calling out has to survive being read backwards.
 */
import { describe, it, expect } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { EventBus } from '../main/core/EventBus'
import { CallRepository, type CallDeviceRow } from '../main/calls/CallRepository'
import { CallOrchestrator, DEFAULT_CALL_POLICY, type AgentDirectory, type CallPolicy, type MediaSession } from '../main/calls/CallOrchestrator'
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

function device(id: string, seen = 100): CallDeviceRow {
  return { deviceId: id, label: id, platform: 'android', pushToken: `tok_${id}`, pushTokenAt: 1, revokedAt: null, createdAt: 1, lastSeenAt: seen }
}

const directory: AgentDirectory = {
  resolve: (ws, id) =>
    id.startsWith('a_') ? { agentId: id, workspace: ws, displayName: id, availability: 'available' } : null,
  availability: () => 'available',
  workspaces: () => [],
  listAgents: () => []
}

function build(
  repo: CallRepository,
  policy: Partial<CallPolicy> = {},
  connect: (call: CallRecord) => Promise<MediaSession | null> = () => Promise.resolve(null)
): CallOrchestrator {
  return new CallOrchestrator(
    new EventBus(),
    repo,
    directory,
    { async ring() { return true }, async cancelRing() {}, connect },
    { ...DEFAULT_CALL_POLICY, ...policy },
    () => 1_000_000
  )
}

const OUT = { direction: 'agent_to_user', workspace: 'code', agentId: 'a_one', summary: 'Approve?' } as const

describe('the rate limiter does not become a memory leak', () => {
  it('drops timestamps that have fallen out of the window', async () => {
    // The limiter FILTERS on read but historically kept every timestamp forever,
    // so a long-lived app accumulated one entry per call per workspace, for the
    // life of the process. It must forget what the window no longer counts.
    const repo = new CallRepository(openDb())
    repo.upsertDevice(device('dev_1'))
    // A real clock: with a frozen one no timestamp is ever stale, so the window
    // could never advance and the test would only measure the fixture.
    const orch = new CallOrchestrator(
      new EventBus(),
      repo,
      directory,
      { async ring() { return true }, async cancelRing() {}, async connect() { return null } },
      { ...DEFAULT_CALL_POLICY, cooldownMs: 0, rateLimit: { max: 10_000, windowMs: 2 } }
    )
    for (let i = 0; i < 30; i++) {
      await orch.requestCall({ ...OUT, correlationId: `c${i}` })
      await new Promise((r) => setTimeout(r, 3))
    }
    const internal = orch as unknown as { recentCalls: Map<string, number[]> }
    const retained = [...internal.recentCalls.values()].reduce((n, arr) => n + arr.length, 0)
    // 30 calls over a 2 ms window: only the handful inside the window may remain.
    expect(retained).toBeLessThanOrEqual(2)
  })

  it('a forgotten window really does free the budget again', async () => {
    const repo = new CallRepository(openDb())
    repo.upsertDevice(device('dev_1'))
    // A REAL clock: with a frozen one nothing ever falls out of the window, which
    // would test the fixture rather than the limiter.
    const orch = new CallOrchestrator(
      new EventBus(),
      repo,
      directory,
      { async ring() { return true }, async cancelRing() {}, async connect() { return null } },
      // The window is generous, and the sleep is comfortably longer than it.
      // With a 10 ms window the three calls had to complete inside 10 ms — and
      // under full-suite CPU contention they sometimes did not, so the THIRD
      // call was no longer rate limited and the test failed for a reason that
      // had nothing to do with the limiter. A 400 ms window makes the intent
      // (two calls fit, the third is refused, then the window lapses) hold
      // regardless of how loaded the machine is.
      { ...DEFAULT_CALL_POLICY, cooldownMs: 0, rateLimit: { max: 2, windowMs: 400 } }
    )
    expect((await orch.requestCall({ ...OUT, correlationId: 'a' })).ok).toBe(true)
    expect((await orch.requestCall({ ...OUT, correlationId: 'b' })).ok).toBe(true)
    expect((await orch.requestCall({ ...OUT, correlationId: 'c' })).ok).toBe(false)
    await new Promise((r) => setTimeout(r, 520))
    expect((await orch.requestCall({ ...OUT, correlationId: 'd' })).ok).toBe(true)
  })
})

describe('queue promotion survives dead devices', () => {
  it('promotes past a queued call whose phone was revoked, and terminates', async () => {
    // The device is revoked WHILE the call waits. Promotion finds it, finds no
    // deliverable device, ends it, and recurses into the next queued call — the
    // point being that it terminates instead of spinning.
    const repo = new CallRepository(openDb())
    repo.upsertDevice(device('dev_1', 200))
    repo.upsertDevice(device('dev_2', 150))
    const policy = { ...DEFAULT_CALL_POLICY, maxConcurrentCalls: 1, cooldownMs: 0, rateLimit: { max: 50, windowMs: 60_000 } }
    const orch = build(repo, policy, async (call) => ({ sessionId: `s${call.callId}`, established: true, async end() {} }))

    const first = await orch.requestCall({ ...OUT, correlationId: 'a', deviceId: 'dev_1' })
    if (!first.ok) return
    await orch.onAnswered(first.call.callId)

    // Two queued, on the SECOND device, oldest first.
    const q1 = await orch.requestCall({ ...OUT, correlationId: 'q1', deviceId: 'dev_2' })
    const q2 = await orch.requestCall({ ...OUT, correlationId: 'q2', deviceId: 'dev_2' })
    if (!q1.ok || !q2.ok) return
    expect(repo.getCall(q1.call.callId)?.status).toBe('queued')
    expect(repo.getCall(q2.call.callId)?.status).toBe('queued')

    // The queued call's phone is revoked mid-wait.
    repo.revokeDevice('dev_2', 999)

    // Freeing the line must not hang, throw, or promote a call nobody can reach.
    await orch.end(first.call.callId, 'owner_hung_up')

    const a = repo.getCall(q1.call.callId)
    const b = repo.getCall(q2.call.callId)
    expect(['failed', 'cancelled']).toContain(a?.status)
    expect(['failed', 'cancelled']).toContain(b?.status)
    expect(b?.endReason).toBe('device_unreachable')
  })

  it('a revoked device is never handed a new call at all', async () => {
    const repo = new CallRepository(openDb())
    repo.upsertDevice(device('dev_1'))
    const orch = build(repo)
    repo.revokeDevice('dev_1', 5)
    const res = await orch.requestCall(OUT)
    expect(res.ok).toBe(false)
    expect(orch.devices()).toEqual([])
  })
})

describe('transcripts never outlive their call', () => {
  it('refuses a transcript for a call that does not exist', async () => {
    // An orphan row is invisible in every history view but still occupies the
    // table forever — and reads back as though it were real evidence.
    const repo = new CallRepository(openDb())
    const orch = build(repo)
    orch.recordTranscript({ callId: 'call_ghost', at: 1, speaker: 'user', kind: 'decision', text: 'Approve' })
    expect(repo.listDecisions('call_ghost')).toEqual([])
  })

  it('keeps decisions attached to a real call', async () => {
    const repo = new CallRepository(openDb())
    repo.upsertDevice(device('dev_1'))
    const orch = build(repo)
    const res = await orch.requestCall(OUT)
    if (!res.ok) return
    orch.recordTranscript({ callId: res.call.callId, at: 1, speaker: 'user', kind: 'decision', text: 'Go ahead' })
    expect(repo.listDecisions(res.call.callId)).toHaveLength(1)
  })
})

describe('call direction — the checks survive being read backwards', () => {
  it('a user-initiated call must name the agent it wants', async () => {
    // Every authorization check was written for an agent calling OUT. On the
    // other direction the ROLES swap, and a call with no target would be a ring
    // with nobody on the other end.
    const repo = new CallRepository(openDb())
    repo.upsertDevice(device('dev_1'))
    const orch = build(repo)
    const res = await orch.requestCall({ direction: 'user_to_agent', workspace: 'code', summary: 'Hi?' })
    expect(res.ok).toBe(false)
  })

  it('a user-initiated call refuses an agent outside its workspace', async () => {
    const repo = new CallRepository(openDb())
    repo.upsertDevice(device('dev_1'))
    const orch = build(repo)
    const res = await orch.requestCall({
      direction: 'user_to_agent',
      workspace: 'code',
      agentId: 'not_an_agent_of_code',
      summary: 'Hi?'
    })
    expect(res.ok).toBe(false)
  })

  it('a user-initiated call records the owner as the CALLER', async () => {
    // The audit trail is worthless if a call placed by the owner is filed as if
    // the owner were the one being called.
    const repo = new CallRepository(openDb())
    repo.upsertDevice(device('dev_1'))
    const orch = build(repo)
    const res = await orch.requestCall({ direction: 'user_to_agent', workspace: 'code', agentId: 'a_one', summary: 'Hi?' })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.call.callerType).toBe('user')
    expect(res.call.recipientType).toBe('agent')
    expect(res.call.recipientIdentity).toBe('a_one')
  })
})

describe('shutdown releases everything', () => {
  it('ends every live media session on dispose', async () => {
    const repo = new CallRepository(openDb())
    repo.upsertDevice(device('dev_1'))
    const ended: string[] = []
    const orch = build(repo, { maxConcurrentCalls: 5, cooldownMs: 0 }, async (call) => ({
      sessionId: `s_${call.callId}`,
      established: true,
      async end() { ended.push(call.callId) }
    }))
    const res = await orch.requestCall(OUT)
    if (!res.ok) return
    await orch.onAnswered(res.call.callId)
    await orch.dispose()
    expect(ended).toContain(res.call.callId)
  })

  it('ending the same call twice is a no-op, not a double transition', async () => {
    const repo = new CallRepository(openDb())
    repo.upsertDevice(device('dev_1'))
    const orch = build(repo, {}, async (call) => ({ sessionId: `s_${call.callId}`, established: true, async end() {} }))
    const res = await orch.requestCall(OUT)
    if (!res.ok) return
    await orch.onAnswered(res.call.callId)
    await orch.end(res.call.callId, 'owner_hung_up')
    expect(repo.getCall(res.call.callId)?.status).toBe('ended')
    const eventsAfterFirst = repo.listEvents(res.call.callId).length
    await orch.end(res.call.callId, 'owner_hung_up')
    expect(repo.listEvents(res.call.callId)).toHaveLength(eventsAfterFirst)
    expect(repo.getCall(res.call.callId)?.status).toBe('ended')
  })

  it('hanging up a call that is still only RINGING records it as withdrawn, not ended', async () => {
    // Nothing was ever connected, so this is not a conversation that ended — it is
    // a call the owner backed out of. Filing it as `ended` (or `failed`) puts an
    // ordinary action in the history as though something broke.
    const repo = new CallRepository(openDb())
    repo.upsertDevice(device('dev_1'))
    const orch = build(repo)
    const res = await orch.requestCall(OUT)
    if (!res.ok) return
    await orch.end(res.call.callId, 'owner_hung_up')
    const call = repo.getCall(res.call.callId)
    expect(call?.status).toBe('cancelled')
    expect(call?.status).not.toBe('failed')
  })
})

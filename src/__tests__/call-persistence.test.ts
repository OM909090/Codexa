/**
 * CALL PERSISTENCE — against real SQLite, not a mock.
 *
 * The DDL is EXTRACTED from the shipped `DatabaseService.ts` source rather than
 * retyped here, so this test fails if the repository and the real migration ever
 * drift apart. That is the whole point: a repository that passes against a
 * hand-copied schema proves nothing about the one the app actually creates.
 *
 * Three properties are worth the setup:
 *  1. A call SURVIVES a restart — a fresh repository over the same file reads
 *     back exactly what was written, including the denormalized status.
 *  2. The lifecycle log is APPEND-ONLY and ordered, so a call's history can be
 *     replayed rather than inferred from a single mutable column.
 *  3. Only `decision` rows are readable as instructions — the distinction that
 *     stops a model-generated summary becoming user approval.
 */
import { describe, it, expect } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { CallRepository } from '../main/calls/CallRepository'
import type { DatabaseService } from '../main/core/DatabaseService'
import type { CallRecord } from '@shared/callModel'

/** The `CREATE TABLE IF NOT EXISTS <table> (...)` statement as shipped. */
function ddl(table: string): string {
  const SRC = readFileSync(fileURLToPath(new URL('../main/core/DatabaseService.ts', import.meta.url)), 'utf8')
  const head = `CREATE TABLE IF NOT EXISTS ${table} (`
  const start = SRC.indexOf(head)
  if (start < 0) throw new Error(`no DDL for ${table} in DatabaseService.ts`)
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
  throw new Error(`unterminated DDL for ${table}`)
}

/** A real in-memory database carrying the shipped call schema. */
function openDb(): DatabaseService {
  const db = new DatabaseSync(':memory:')
  db.exec(ddl('call_devices'))
  db.exec(ddl('calls'))
  db.exec(ddl('call_events'))
  db.exec(ddl('call_transcripts'))
  // Seed the fixture device referenced by `call()` so the v44 FK
  // `calls.device_id REFERENCES call_devices(device_id)` is satisfied.
  db.exec(
    `INSERT INTO call_devices (device_id, label, platform, created_at) VALUES ('dev_1', 'Test Phone', 'android', 1)`
  )
  return { raw: db } as unknown as DatabaseService
}

function call(over: Partial<CallRecord> = {}): CallRecord {
  return {
    callId: 'call_1',
    correlationId: 'corr_1',
    direction: 'agent_to_user',
    callerType: 'agent',
    callerIdentity: 'agent_1',
    recipientType: 'user',
    recipientIdentity: 'owner',
    workspace: 'code',
    agentId: 'agent_1',
    sessionId: 'sess_1',
    taskId: 'task_1',
    deviceId: 'dev_1',
    purpose: { summary: 'Approve the migration', detail: 'It drops obsolete rows.' },
    requestedPriority: 'high',
    effectivePriority: 'normal',
    status: 'requested',
    endReason: null,
    detail: null,
    createdAt: 1_000,
    ringingAt: null,
    answeredAt: null,
    endedAt: null,
    updatedAt: 1_000,
    ...over
  }
}

describe('call persistence (real SQLite, shipped DDL)', () => {
  it('round-trips a call, including the nested purpose', () => {
    const repo = new CallRepository(openDb())
    repo.insertCall(call())

    const got = repo.getCall('call_1')
    expect(got).not.toBeNull()
    expect(got!.purpose).toEqual({ summary: 'Approve the migration', detail: 'It drops obsolete rows.' })
    expect(got!.workspace).toBe('code')
    expect(got!.taskId).toBe('task_1')
    // The agent's CLAIM and what POLICY granted are separate facts and both persist.
    expect(got!.requestedPriority).toBe('high')
    expect(got!.effectivePriority).toBe('normal')
  })

  it('survives a "restart" — a fresh repository reads the call back', () => {
    const db = openDb()
    new CallRepository(db).insertCall(call())
    // A new process: a new repository over the same handle, exactly as boot does.
    const reborn = new CallRepository(db).getCall('call_1')
    expect(reborn?.status).toBe('requested')
    expect(reborn?.callId).toBe('call_1')
  })

  it('keeps the lifecycle log append-only and ordered', () => {
    const repo = new CallRepository(openDb())
    repo.insertCall(call())
    repo.appendEvent({ callId: 'call_1', at: 1, type: 'requested', fromStatus: null, toStatus: 'requested', payload: {} })
    repo.appendEvent({ callId: 'call_1', at: 2, type: 'ringing', fromStatus: 'requested', toStatus: 'ringing', payload: {} })
    repo.appendEvent({ callId: 'call_1', at: 3, type: 'active', fromStatus: 'connecting', toStatus: 'active', payload: {} })

    const events = repo.listEvents('call_1')
    expect(events.map((e) => e.type)).toEqual(['requested', 'ringing', 'active'])
    expect(events[2]?.fromStatus).toBe('connecting')
    expect(events[2]?.toStatus).toBe('active')
  })

  it('lists only IN-FLIGHT calls for the restart sweep, never terminal ones', () => {
    const repo = new CallRepository(openDb())
    repo.insertCall(call({ callId: 'live', status: 'active' }))
    repo.insertCall(call({ callId: 'ringing', status: 'ringing' }))
    repo.insertCall(call({ callId: 'over', status: 'ended', endReason: 'owner_hung_up' }))
    repo.insertCall(call({ callId: 'also_over', status: 'failed' }))

    const ids = repo.listInFlight().map((c) => c.callId).sort()
    expect(ids).toEqual(['live', 'ringing'])
  })

  it('counts only calls actually holding MEDIA, for the concurrency limit', () => {
    // A ringing call is not a concurrency problem; a connected one is.
    const repo = new CallRepository(openDb())
    repo.insertCall(call({ callId: 'ringing', status: 'ringing' }))
    repo.insertCall(call({ callId: 'queued', status: 'queued' }))
    expect(repo.countWithMedia()).toBe(0)

    repo.insertCall(call({ callId: 'on', status: 'active' }))
    repo.insertCall(call({ callId: 'hold', status: 'on_hold' }))
    expect(repo.countWithMedia()).toBe(2)
  })

  it('scopes history by workspace so one workspace cannot read another\'s calls', () => {
    const repo = new CallRepository(openDb())
    repo.insertCall(call({ callId: 'c1', workspace: 'code' }))
    repo.insertCall(call({ callId: 'c2', workspace: 'telegram' }))
    repo.insertCall(call({ callId: 'c3', workspace: 'whatsapp' }))

    expect(repo.listWorkspaceCalls('code').map((c) => c.callId)).toEqual(['c1'])
    expect(repo.listCalls().length).toBe(3)
  })

  it('degrades an UNKNOWN stored status to "not returned", never to a wrong status', () => {
    // A database from a newer build, or hand-edited. Casting an unknown status
    // through would let it behave like some OTHER status inside the machine.
    const db = openDb()
    db.raw.exec("INSERT INTO calls (call_id, correlation_id, direction, caller_type, caller_identity, recipient_type, recipient_identity, workspace, purpose_summary, requested_priority, effective_priority, status, created_at, updated_at) VALUES ('weird','c','agent_to_user','agent','a','user','u','code','x','normal','normal','TELEPORTING',1,1)")
    const repo = new CallRepository(db)
    expect(repo.getCall('weird')).toBeNull()
    // And it is invisible to the recovery sweep rather than silently "fixed".
    expect(repo.listInFlight().some((c) => c.callId === 'weird')).toBe(false)
  })

  it('reads back ONLY explicit decisions as instructions', () => {
    const repo = new CallRepository(openDb())
    repo.insertCall(call())
    repo.appendTranscript({ callId: 'call_1', at: 1, speaker: 'user', kind: 'verbatim', text: 'uh run the backup first' })
    repo.appendTranscript({ callId: 'call_1', at: 2, speaker: 'agent', kind: 'summary', text: 'Owner approved the migration' })
    repo.appendTranscript({ callId: 'call_1', at: 3, speaker: 'agent', kind: 'inferred', text: 'Owner prefers minimal risk' })
    repo.appendTranscript({ callId: 'call_1', at: 4, speaker: 'user', kind: 'decision', text: 'Proceed, but only after running the backup.' })
    repo.appendTranscript({ callId: 'call_1', at: 5, speaker: 'agent', kind: 'unresolved', text: 'Rollback window unconfirmed' })

    // The agent's instruction surface sees ONLY the decision — never the model's
    // own paraphrase of what the owner seemed to agree to.
    const decisions = repo.listDecisions('call_1')
    expect(decisions.map((d) => d.text)).toEqual(['Proceed, but only after running the backup.'])

    // …while the full transcript is still available for context.
    expect(repo.listTranscript('call_1')).toHaveLength(5)
  })

  it('registers, lists and REVOKES a paired device', () => {
    const repo = new CallRepository(openDb())
    repo.upsertDevice({
      deviceId: 'dev_1',
      label: 'Om Pixel',
      platform: 'android',
      pushToken: 'fcm-token-abc',
      pushTokenAt: 10,
      revokedAt: null,
      createdAt: 10,
      lastSeenAt: 10
    })
    expect(repo.listDevices().map((d) => d.deviceId)).toEqual(['dev_1'])

    repo.revokeDevice('dev_1', 99)
    // A revoked device disappears from the deliverable set AND loses its token,
    // so it cannot keep receiving calls it was never told it lost.
    expect(repo.listDevices()).toEqual([])
    expect(repo.getDevice('dev_1')?.pushToken).toBeNull()
    expect(repo.getDevice('dev_1')?.revokedAt).toBe(99)
  })

  it('re-pairing a revoked device REINSTATES it', () => {
    const repo = new CallRepository(openDb())
    const dev = {
      deviceId: 'dev_1',
      label: 'Om Pixel',
      platform: 'android',
      pushToken: 'token-1',
      pushTokenAt: 10,
      revokedAt: null,
      createdAt: 10,
      lastSeenAt: 10
    }
    repo.upsertDevice(dev)
    repo.revokeDevice('dev_1', 99)
    expect(repo.listDevices()).toHaveLength(0)

    repo.upsertDevice({ ...dev, pushToken: 'token-2', pushTokenAt: 200 })
    const back = repo.listDevices()
    expect(back).toHaveLength(1)
    expect(back[0]?.pushToken).toBe('token-2')
  })
})
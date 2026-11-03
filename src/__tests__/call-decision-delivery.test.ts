import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { EventBus } from '../main/core/EventBus'
import { CallRepository } from '../main/calls/CallRepository'
import { CallOrchestrator, type CallDelivery } from '../main/calls/CallOrchestrator'
import { createAgentDirectory } from '../main/calls/defaults'

const SRC = readFileSync(fileURLToPath(new URL('../main/core/DatabaseService.ts', import.meta.url)), 'utf8')
function ddl(table: string): string {
  const head = `CREATE TABLE IF NOT EXISTS ${table} (`
  const start = SRC.indexOf(head)
  let depth = 0, out = ''
  for (let i = start; i < SRC.length; i++) {
    if (SRC.startsWith('--', i)) { i = SRC.indexOf('\n', i); out += '\n'; continue }
    const ch = SRC[i]!; out += ch
    if (ch === '(') depth++
    if (ch === ')' && --depth === 0) return `${out};`
  }
  throw new Error('no DDL')
}
function repo() {
  const raw = new DatabaseSync(':memory:')
  for (const t of ['call_devices', 'calls', 'call_events', 'call_transcripts']) raw.exec(ddl(t))
  return new CallRepository({ raw } as any)
}
const delivery: CallDelivery = {
  ring: async () => true,
  cancelRing: async () => {},
  connect: async (call) => ({ sessionId: `s-${call.callId}`, established: true, end: async () => {} })
}

describe('decision recording and completion delivery', () => {
  it('records an explicit decision and reads it back as the only instruction', async () => {
    const r = repo()
    r.upsertDevice({ deviceId: 'd1', label: 'p', platform: 'android', pushToken: 't', pushTokenAt: 1, revokedAt: null, createdAt: 1, lastSeenAt: 1 })
    const orch = new CallOrchestrator(new EventBus() as any, r, createAgentDirectory(), delivery)
    const res = await orch.requestCall({ direction: 'agent_to_user', workspace: 'code', summary: 'approve?' })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(orch.recordDecision(res.call.callId, '  Proceed, but only after the backup.  ')).toBe(true)
    expect(orch.recordDecision(res.call.callId, '   ')).toBe(false)
    expect(orch.recordDecision('call_ghost', 'yes')).toBe(false)
    expect(orch.decisions(res.call.callId).map((d) => d.text)).toEqual(['Proceed, but only after the backup.'])
  })
  it('emits call:completed with taskId and decisions when the call ends', async () => {
    const r = repo()
    r.upsertDevice({ deviceId: 'd1', label: 'p', platform: 'android', pushToken: 't', pushTokenAt: 1, revokedAt: null, createdAt: 1, lastSeenAt: 1 })
    const bus = new EventBus() as any
    const seen: any[] = []
    bus.on('call:completed', (c: any) => seen.push(c))
    const orch = new CallOrchestrator(bus, r, createAgentDirectory(), delivery)
    const res = await orch.requestCall({ direction: 'agent_to_user', workspace: 'code', summary: 'approve?', taskId: 'task-1' })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    orch.recordDecision(res.call.callId, 'Ship it')
    await orch.onAnswered(res.call.callId)
    await orch.end(res.call.callId, 'owner_hung_up')
    expect(seen).toHaveLength(1)
    expect(seen[0].taskId).toBe('task-1')
    expect(seen[0].decisions).toEqual(['Ship it'])
    expect(seen[0].status).toBe('ended')
  })
  it('an empty decision list still completes (no answer to act on)', async () => {
    const r = repo()
    r.upsertDevice({ deviceId: 'd1', label: 'p', platform: 'android', pushToken: 't', pushTokenAt: 1, revokedAt: null, createdAt: 1, lastSeenAt: 1 })
    const bus = new EventBus() as any
    const seen: any[] = []
    bus.on('call:completed', (c: any) => seen.push(c))
    const orch = new CallOrchestrator(bus, r, createAgentDirectory(), delivery)
    const res = await orch.requestCall({ direction: 'agent_to_user', workspace: 'code', summary: 'approve?' })
    if (!res.ok) return
    await orch.onRejected(res.call.callId)
    expect(seen).toHaveLength(1)
    expect(seen[0].decisions).toEqual([])
    expect(seen[0].status).toBe('rejected')
  })
  it('retention-off refuses decisions', async () => {
    const r = repo()
    r.upsertDevice({ deviceId: 'd1', label: 'p', platform: 'android', pushToken: 't', pushTokenAt: 1, revokedAt: null, createdAt: 1, lastSeenAt: 1 })
    const orch = new CallOrchestrator(new EventBus() as any, r, createAgentDirectory(), delivery, { agentCallsEnabled: true, allowedWorkspaces: 'all', quietHours: null, allowUrgentBypassQuietHours: false, maxConcurrentCalls: 1, maxCallDurationMs: 900000, cooldownMs: 0, rateLimit: { max: 100, windowMs: 60000 }, ringTimeoutMs: 45000, retainTranscripts: false })
    const res = await orch.requestCall({ direction: 'agent_to_user', workspace: 'code', summary: 'approve?' })
    if (!res.ok) return
    expect(orch.recordDecision(res.call.callId, 'yes')).toBe(false)
  })
})

describe('decision HTTP endpoint', () => {
  it('records a decision over POST /v1/calls/:id/decision', async () => {
    const { CallGatewayServer } = await import('../main/calls/CallGatewayServer')
    const r = repo()
    r.upsertDevice({ deviceId: 'd1', label: 'p', platform: 'android', pushToken: 't', pushTokenAt: 1, revokedAt: null, createdAt: 1, lastSeenAt: 1 })
    const orch = new CallOrchestrator(new EventBus() as any, r, createAgentDirectory(), delivery)
    const gw = new CallGatewayServer({
      orchestrator: orch, repo: r, directory: createAgentDirectory(), bus: { emit: () => {} },
      host: '127.0.0.1', port: 0
    } as any)
    const { port } = await gw.start()
    try {
      const { code } = gw.createPairingCode('test')
      const pair = await (await fetch(`http://127.0.0.1:${port}/v1/devices/pair`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code })
      })).json() as any
      const auth = { 'x-codexa-device': pair.deviceId, authorization: `Bearer ${pair.token}`, 'content-type': 'application/json' }
      const created = await (await fetch(`http://127.0.0.1:${port}/v1/calls`, {
        method: 'POST', headers: auth,
        body: JSON.stringify({ workspaceId: 'code', agentId: 'main:code', purpose: 'decide?', idempotencyKey: 'dec-1' })
      })).json() as any
      const callId = created.call.callId
      const dec = await (await fetch(`http://127.0.0.1:${port}/v1/calls/${callId}/decision`, {
        method: 'POST', headers: auth, body: JSON.stringify({ text: 'Approved, with backup first' })
      })).json() as any
      expect(dec.decisions).toEqual(['Approved, with backup first'])
      const empty = await fetch(`http://127.0.0.1:${port}/v1/calls/${callId}/decision`, {
        method: 'POST', headers: auth, body: JSON.stringify({ text: '   ' })
      })
      expect(empty.status).toBe(400)
    } finally {
      await gw.stop()
      await orch.dispose()
    }
  })
})

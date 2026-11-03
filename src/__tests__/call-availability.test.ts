import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { EventBus } from '../main/core/EventBus'
import { CallRepository } from '../main/calls/CallRepository'
import { CallOrchestrator, type AgentDirectory, type CallDelivery } from '../main/calls/CallOrchestrator'
import { createAgentDirectory, probeAvailability } from '../main/calls/defaults'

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

describe('agent availability', () => {
  it('folds probes: approval > active run > background task > available', () => {
    expect(probeAvailability('code', null)).toBe('available')
    expect(probeAvailability('code', {})).toBe('available')
    expect(probeAvailability('code', { hasRunningBackgroundTask: () => true })).toBe('running_task')
    expect(probeAvailability('code', { hasActiveRun: () => true, hasRunningBackgroundTask: () => true })).toBe('busy')
    expect(probeAvailability('code', { hasPendingApproval: () => true, hasActiveRun: () => true })).toBe('waiting_for_approval')
  })
  it('a throwing probe degrades to available rather than breaking placement', () => {
    expect(probeAvailability('code', { hasActiveRun: () => { throw new Error('boom') } })).toBe('available')
  })
  it('a user call to a failed agent is refused honestly', async () => {
    const directory: AgentDirectory = {
      resolve: (ws, id) => id === 'dead' ? { agentId: 'dead', workspace: ws, displayName: 'dead', availability: 'failed' } : null,
      availability: () => 'failed',
      workspaces: () => ['code'],
      listAgents: () => []
    }
    const orch = new CallOrchestrator(new EventBus() as any, repo(), directory, delivery)
    const r = repo()
    r.upsertDevice({ deviceId: 'd1', label: 'p', platform: 'android', pushToken: 't', pushTokenAt: 1, revokedAt: null, createdAt: 1, lastSeenAt: 1 })
    const res = await orch.requestCall({ direction: 'user_to_agent', workspace: 'code', agentId: 'dead', summary: 'hi' })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toBe('agent_unavailable')
  })
  it('a live probe flows through createAgentDirectory', () => {
    const dir = createAgentDirectory(() => ({ hasPendingApproval: () => true }))
    expect(dir.resolve('code', 'main:code')?.availability).toBe('waiting_for_approval')
    const plain = createAgentDirectory()
    expect(plain.resolve('code', 'main:code')?.availability).toBe('available')
  })
})

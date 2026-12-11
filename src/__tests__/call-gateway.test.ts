/**
 * THE VOICE GATEWAY — the control plane a phone actually talks to.
 *
 * Three properties are worth proving, because each is a way a phone could
 * otherwise gain capabilities it was never granted:
 *
 *  1. PAIRING IS SINGLE-USE AND SHORT-LIVED. A code that lingers, or can be
 *     replayed, turns a screenshot of the QR into a permanent credential.
 *  2. AN UNAUTHENTICATED CALLER GETS NOTHING. Not "limited" — nothing.
 *  3. EVERY MUTATION IS IDEMPOTENT. A phone on flaky mobile data retries; a
 *     retried `answer` must not revive a call the owner already declined, and a
 *     retried `POST /v1/calls` with the same key must not ring twice.
 *
 * It runs a REAL http + ws server on an ephemeral port and is driven with real
 * fetch/socket calls — no mocked transport, because the things worth testing
 * here (auth headers, status codes, socket auth) are exactly what a mock hides.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { EventBus } from '../main/core/EventBus'
import { CallRepository } from '../main/calls/CallRepository'
import { CallGatewayServer } from '../main/calls/CallGatewayServer'
import { CallOrchestrator, DEFAULT_CALL_POLICY } from '../main/calls/CallOrchestrator'
import { createAgentDirectory } from '../main/calls/defaults'
import type { DatabaseService } from '../main/core/DatabaseService'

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

let port = 0
let repo: CallRepository
let orch: CallOrchestrator
let gateway: CallGatewayServer
let auth: { deviceId: string; token: string } | null = null

const base = (): string => `http://127.0.0.1:${port}`

async function api(
  path: string,
  init: RequestInit & { device?: boolean } = {}
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (init.device !== false && auth) {
    headers['x-codexa-device'] = auth.deviceId
    headers.authorization = `Bearer ${auth.token}`
  }
  const res = await fetch(`${base()}${path}`, { ...init, headers: { ...headers, ...(init.headers as object) } })
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> }
}

beforeAll(async () => {
  const raw = new DatabaseSync(':memory:')
  for (const t of ['call_devices', 'calls', 'call_events', 'call_transcripts']) raw.exec(ddl(t))
  const db = { raw } as unknown as DatabaseService
  repo = new CallRepository(db)
  repo.upsertDevice({
    deviceId: 'dev_gateway',
    label: 'test',
    platform: 'android',
    pushToken: 'tok',
    pushTokenAt: 1,
    revokedAt: null,
    createdAt: 1,
    lastSeenAt: 1
  })
  orch = new CallOrchestrator(new EventBus(), repo, createAgentDirectory(), {
    async ring() {
      return true
    },
    async cancelRing() {},
    async connect() {
      return { sessionId: 's', established: true, async end() {} }
    }
  }, DEFAULT_CALL_POLICY)
  gateway = new CallGatewayServer({
    orchestrator: orch,
    repo,
    directory: createAgentDirectory(),
    bus: new EventBus(),
    host: '127.0.0.1',
    port: 0
  })
  const started = await gateway.start()
  port = started.port
})

afterAll(async () => {
  await gateway.stop()
  await orch.dispose()
})

describe('pairing', () => {
  it('exchanges a short-lived code for a device credential', async () => {
    const { code } = gateway.createPairingCode('Om Pixel')
    const res = await api('/v1/devices/pair', { method: 'POST', body: JSON.stringify({ code }), device: false })
    expect(res.status).toBe(200)
    expect(typeof res.body.deviceId).toBe('string')
    expect(typeof res.body.token).toBe('string')
    // The credential is returned ONCE, by this response — never embedded in the
    // QR code itself.
    expect(code).not.toBe(res.body.token)
    auth = { deviceId: res.body.deviceId as string, token: res.body.token as string }
  })

  it('REFUSES to redeem the same code twice', async () => {
    const { code } = gateway.createPairingCode('Second phone')
    const first = await api('/v1/devices/pair', { method: 'POST', body: JSON.stringify({ code }), device: false })
    expect(first.status).toBe(200)
    const second = await api('/v1/devices/pair', { method: 'POST', body: JSON.stringify({ code }), device: false })
    expect(second.status).toBe(401)
    expect(second.body.error).toBe('pairing_code_invalid_or_used')
  })

  it('refuses an expired code', async () => {
    // Minted in the past, so it is already outside the 60s window.
    const { code } = gateway.createPairingCode('Stale phone', Date.now() - 120_000)
    const res = await api('/v1/devices/pair', { method: 'POST', body: JSON.stringify({ code }), device: false })
    expect(res.status).toBe(401)
  })

  it('refuses a made-up code', async () => {
    const res = await api('/v1/devices/pair', { method: 'POST', body: JSON.stringify({ code: 'nope' }), device: false })
    expect(res.status).toBe(401)
  })
})

describe('authorization — an unauthenticated caller gets nothing', () => {
  it('rejects a missing credential', async () => {
    const res = await api('/v1/me/workspaces', { device: false })
    expect(res.status).toBe(401)
  })

  it('rejects a wrong token', async () => {
    const res = await fetch(`${base()}/v1/me/workspaces`, {
      headers: { 'x-codexa-device': auth!.deviceId, authorization: 'Bearer wrong-token' }
    })
    expect(res.status).toBe(401)
  })

  it('rejects a device id that does not exist', async () => {
    const res = await fetch(`${base()}/v1/me/workspaces`, {
      headers: { 'x-codexa-device': 'dev_fake', authorization: `Bearer ${auth!.token}` }
    })
    expect(res.status).toBe(401)
  })

  it('leaves /v1/health open so a phone can tell "server down" from "not paired"', async () => {
    const res = await api('/v1/health', { device: false })
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
  })
})

describe('directory', () => {
  it('lists the authorised workspaces', async () => {
    const res = await api('/v1/me/workspaces')
    expect(res.status).toBe(200)
    expect(Array.isArray(res.body.workspaces)).toBe(true)
  })

  it('lists callable agents for a real workspace', async () => {
    const res = await api('/v1/workspaces/code/agents')
    expect(res.status).toBe(200)
    expect(Array.isArray(res.body.agents)).toBe(true)
  })

  it('404s an unknown workspace rather than guessing', async () => {
    const res = await api('/v1/workspaces/not-a-workspace/agents')
    expect(res.status).toBe(404)
  })
})

describe('calls', () => {
  it('creates a call and returns the AUTHORITATIVE record', async () => {
    const res = await api('/v1/calls', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: 'code',
        agentId: 'main:code',
        purpose: 'Choosing a rollback strategy',
        idempotencyKey: 'idem-1'
      })
    })
    expect(res.status).toBe(201)
    const call = res.body.call as Record<string, unknown>
    expect(call.status).toBe('ringing')
    expect(call.workspaceId).toBe('code')
    // Internal fields never cross the wire.
    expect(call.detail).toBeUndefined()
  })

  it('refuses an agent from ANOTHER workspace', async () => {
    const res = await api('/v1/calls', {
      method: 'POST',
      body: JSON.stringify({ workspaceId: 'code', agentId: 'main:assistant', purpose: 'x', idempotencyKey: 'idem-x' })
    })
    expect(res.status).toBe(400)
  })

  it('is IDEMPOTENT — the same key does not ring twice', async () => {
    const body = JSON.stringify({
      workspaceId: 'code',
      agentId: 'main:code',
      purpose: 'Retry after a dropped connection',
      idempotencyKey: 'idem-retry'
    })
    const first = await api('/v1/calls', { method: 'POST', body })
    const second = await api('/v1/calls', { method: 'POST', body })
    expect((first.body.call as { callId: string }).callId).toBe((second.body.call as { callId: string }).callId)
    const list = await api('/v1/calls')
    const matching = (list.body.calls as Array<{ correlationId: string }>).filter((c) => c.correlationId === 'idem-retry')
    expect(matching).toHaveLength(1)
  })

  it('404s a call id that does not exist, so ids cannot be probed', async () => {
    const res = await api('/v1/calls/call_does_not_exist')
    expect(res.status).toBe(404)
  })

  it('answers, then refuses a SECOND answer as a state change', async () => {
    const created = await api('/v1/calls', {
      method: 'POST',
      body: JSON.stringify({ workspaceId: 'code', agentId: 'main:code', purpose: 'Answer twice?', idempotencyKey: 'idem-ans' })
    })
    const callId = (created.body.call as { callId: string }).callId

    const answered = await api(`/v1/calls/${callId}/answer`, { method: 'POST' })
    expect((answered.body.call as { status: string }).status).toBe('active')

    // Re-answering must not restart or duplicate the call.
    const again = await api(`/v1/calls/${callId}/answer`, { method: 'POST' })
    expect((again.body.call as { callId: string }).callId).toBe(callId)
    expect((again.body.call as { status: string }).status).toBe('active')
  })

  it('a declined call stays declined when the phone retries after a timeout', async () => {
    const created = await api('/v1/calls', {
      method: 'POST',
      body: JSON.stringify({ workspaceId: 'code', agentId: 'main:code', purpose: 'Decline me', idempotencyKey: 'idem-dec' })
    })
    const callId = (created.body.call as { callId: string }).callId

    const declined = await api(`/v1/calls/${callId}/decline`, { method: 'POST' })
    expect((declined.body.call as { status: string }).status).toBe('rejected')

    // The classic mobile failure: the response is lost, the phone retries.
    const retried = await api(`/v1/calls/${callId}/answer`, { method: 'POST' })
    expect((retried.body.call as { status: string }).status).toBe('rejected')
    expect((retried.body.call as { endReason: string }).endReason).toBe('owner_rejected')
  })

  it('rejects an unknown action rather than silently ending the call', async () => {
    const created = await api('/v1/calls', {
      method: 'POST',
      body: JSON.stringify({ workspaceId: 'code', agentId: 'main:code', purpose: 'Bad action', idempotencyKey: 'idem-act' })
    })
    const callId = (created.body.call as { callId: string }).callId
    const res = await api(`/v1/calls/${callId}/teleport`, { method: 'POST' })
    expect(res.status).toBe(404)
  })
})

describe('realtime stream', () => {
  /**
   * End anything still holding a line.
   *
   * `maxConcurrentCalls` is 1, so an earlier test that answered a call leaves it
   * ACTIVE and every later call QUEUES — which is the concurrency limiter
   * working correctly, and also means this block cannot assume a free line.
   */
  async function freeTheLine(): Promise<void> {
    for (const c of repo.listInFlight()) await orch.end(c.callId, 'caller_cancelled')
  }

  it('refuses a socket with a bad credential', async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/stream?deviceId=dev_fake&token=nope`)
    const code = await new Promise<number>((resolve) => {
      socket.on('close', resolve)
      socket.on('error', () => resolve(-1))
    })
    expect(code).toBe(4001)
  })

  it('pushes a state change to a connected device', async () => {
    await freeTheLine()
    const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/stream`, {
      headers: {
        'x-codexa-device': auth!.deviceId,
        authorization: `Bearer ${auth!.token}`
      }
    })
    const seen: string[] = []
    socket.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { type: string; status?: string }
      seen.push(msg.type + (msg.status ? `:${msg.status}` : ''))
    })
    await new Promise((r) => socket.on('open', r))

    const created = await api('/v1/calls', {
      method: 'POST',
      body: JSON.stringify({ workspaceId: 'code', agentId: 'main:code', purpose: 'Stream me', idempotencyKey: 'idem-stream' })
    })
    const callId = (created.body.call as { callId: string }).callId
    await api(`/v1/calls/${callId}/answer`, { method: 'POST' })

    // POLL rather than sleep. A fixed delay makes a realtime assertion pass or
    // fail depending on how busy the loop is, which is a flaky test that will
    // eventually lie about a real regression.
    const deadline = Date.now() + 3_000
    while (Date.now() < deadline && !seen.includes('call.state_changed:active')) {
      await new Promise((r) => setTimeout(r, 25))
    }

    // The phone learns the call connected without asking.
    expect(seen).toContain('connected')
    expect(seen).toContain('call.state_changed:active')
    socket.close()
  })
})

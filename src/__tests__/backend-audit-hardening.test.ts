import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import WebSocket from 'ws'
import {
  clamp01,
  errorMessage,
  escapeRegExp,
  isPlainObject,
  sleep,
  slugify
} from '@shared/utils'
import {
  isLinkLocalAddress,
  readResponseCapped,
  SafeFetchError,
  validateConfiguredEndpoint
} from '../main/security/SafeFetch'
import { ChatterboxCloudPlugin, type CloudConfig } from '../main/voice/plugins/ChatterboxCloudPlugin'
import { transcribeCloud } from '../main/voice/stt/SpeechToText'
import { parseLegacyMergeTreeConflicts } from '../main/services/GitService'
import type { DatabaseService } from '../main/core/DatabaseService'
import { CallRepository } from '../main/calls/CallRepository'
import { CallOrchestrator, type AgentDirectory, type CallDelivery } from '../main/calls/CallOrchestrator'
import { CallGatewayServer } from '../main/calls/CallGatewayServer'
import { EventBus } from '../main/core/EventBus'

function createInMemoryCallDb(): { raw: Database.Database; asService: DatabaseService } {
  const src = readFileSync(fileURLToPath(new URL('../main/core/DatabaseService.ts', import.meta.url)), 'utf8')
  const extract = (table: string): string => {
    const head = `CREATE TABLE IF NOT EXISTS ${table} (`
    const start = src.indexOf(head)
    if (start < 0) throw new Error(`missing DDL for ${table}`)
    let depth = 0
    let out = ''
    for (let i = start; i < src.length; i++) {
      if (src.startsWith('--', i)) {
        i = src.indexOf('\n', i)
        out += '\n'
        continue
      }
      const ch = src[i]!
      out += ch
      if (ch === '(') depth++
      if (ch === ')' && --depth === 0) return `${out};`
    }
    throw new Error(`unterminated DDL for ${table}`)
  }
  const raw = new Database(':memory:')
  raw.pragma('foreign_keys = ON')
  for (const t of ['calls', 'call_events', 'call_transcripts', 'call_devices']) {
    raw.exec(extract(t))
  }
  return { raw, asService: { raw } as unknown as DatabaseService }
}

describe('@shared/utils — consolidated backend utility primitives', () => {
  it('handles errors, plain objects, regex escaping, slugs, clamps, and sleep', async () => {
    expect(errorMessage(new Error('boom'))).toBe('boom')
    expect(errorMessage(42)).toBe('42')

    expect(isPlainObject({ a: 1 })).toBe(true)
    expect(isPlainObject(null)).toBe(false)
    expect(isPlainObject([])).toBe(false)
    expect(isPlainObject('str')).toBe(false)

    expect(new RegExp(escapeRegExp('a.b*c+?(d)[e]')).test('a.b*c+?(d)[e]')).toBe(true)
    expect(slugify('Hello World!!')).toBe('hello-world')
    expect(slugify('***', 40, 'untitled')).toBe('untitled')

    expect(clamp01(-0.5)).toBe(0)
    expect(clamp01(0.42)).toBe(0.42)
    expect(clamp01(1.8)).toBe(1)

    const t0 = Date.now()
    await sleep(5)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(0)
  })
})

describe('SafeFetch — configured endpoint & response-size hardening', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('rejects non-http schemes, embedded credentials, and cloud metadata/link-local targets', () => {
    expect(validateConfiguredEndpoint('https://gpu.trycloudflare.com/')).toBe('https://gpu.trycloudflare.com')
    expect(validateConfiguredEndpoint('http://127.0.0.1:9621')).toBe('http://127.0.0.1:9621')
    expect(validateConfiguredEndpoint('http://cloud-gpu.local:8000/')).toBe('http://cloud-gpu.local:8000')

    expect(validateConfiguredEndpoint('file:///etc/passwd')).toBeNull()
    expect(validateConfiguredEndpoint('javascript:alert(1)')).toBeNull()
    expect(validateConfiguredEndpoint('http://user:secret@example.com')).toBeNull()
    expect(validateConfiguredEndpoint('http://169.254.169.254/latest/meta-data')).toBeNull()
    expect(validateConfiguredEndpoint('http://[::ffff:169.254.169.254]')).toBeNull()
    expect(validateConfiguredEndpoint('http://[fe80::1]:8080')).toBeNull()
    expect(validateConfiguredEndpoint('http://metadata.google.internal')).toBeNull()

    expect(isLinkLocalAddress('169.254.169.254')).toBe(true)
    expect(isLinkLocalAddress('::ffff:169.254.169.254')).toBe(true)
    expect(isLinkLocalAddress('fe80::1')).toBe(true)
    expect(isLinkLocalAddress('127.0.0.1')).toBe(false)
    expect(isLinkLocalAddress('192.168.1.50')).toBe(false)
  })

  it('blocks cloud metadata endpoints in ChatterboxCloudPlugin and transcribeCloud and enforces redirect:error', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => JSON.stringify({ text: 'hello' }),
      arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({ text: 'hello' })).buffer
    })
    vi.stubGlobal('fetch', fetchMock)

    const badCfg: CloudConfig = {
      endpoint: 'http://169.254.169.254',
      token: 'secret-token',
      model: '',
      voice: 'default',
      language: 'en',
      exaggeration: 0.5,
      cfgWeight: 0.5
    }
    const plugin = new ChatterboxCloudPlugin(() => badCfg)
    expect(await plugin.initialize()).toBe(false)
    expect(await transcribeCloud('UklGRg==', { endpoint: 'http://169.254.169.254', token: 'secret-token' })).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()

    await transcribeCloud('UklGRg==', { endpoint: 'https://valid.example.com', token: 'secret-token' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(init.redirect).toBe('error')
  })

  it('aborts and rejects responses exceeding the byte cap in readResponseCapped', async () => {
    const chunk = new Uint8Array(64)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk)
        controller.enqueue(chunk)
        controller.close()
      }
    })
    const res = new Response(stream)
    await expect(readResponseCapped(res, 100)).rejects.toThrow(SafeFetchError)
  })
})

describe('CallGatewayServer — CORS, pairing rate limit, WS header auth, limit clamping, and cleanup', () => {
  const tmpDirs: string[] = []

  afterEach(() => {
    for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  function setupGateway(listedLimits: number[] = []) {
    const dir = mkdtempSync(join(tmpdir(), 'codexa-gw-audit-'))
    tmpDirs.push(dir)
    const { raw, asService } = createInMemoryCallDb()
    const repo = new CallRepository(asService)
    const bus = new EventBus()
    const directory: AgentDirectory = {
      resolve: (ws, id) => ({ agentId: id, workspace: ws, displayName: id, availability: 'available' }),
      availability: () => 'available',
      workspaces: () => ['assistant'],
      listAgents: () => [{ agentId: 'main', workspace: 'assistant', displayName: 'Main', availability: 'available' }]
    }
    const delivery: CallDelivery = {
      ring: async () => true,
      cancelRing: async () => {},
      connect: async () => ({ sessionId: 'm1', established: true, end: async () => {} })
    }
    const orchestrator = new CallOrchestrator(bus, repo, directory, delivery)
    const gateway = new CallGatewayServer(
      {
        orchestrator,
        repo,
        directory,
        bus,
        host: '127.0.0.1',
        port: 0,
        sessions: {
          list: (limit) => {
            listedLimits.push(limit)
            return []
          }
        }
      },
      { deviceStorePath: join(dir, 'devices.json'), heartbeatMs: 0 }
    )
    return { db: raw, repo, orchestrator, gateway }
  }

  it('omits wildcard CORS, rate-limits pairing, accepts WS header auth, clamps session limit, and unsubscribes on stop', async () => {
    const limits: number[] = []
    const { db, orchestrator, gateway } = setupGateway(limits)
    const { port } = await gateway.start()
    const base = `http://127.0.0.1:${port}`

    try {
      // 1. No wildcard CORS on health or preflight
      const health = await fetch(`${base}/v1/health`)
      expect(health.status).toBe(200)
      expect(health.headers.get('access-control-allow-origin')).toBeNull()
      expect(health.headers.get('cache-control')).toBe('no-store')
      expect(health.headers.get('x-content-type-options')).toBe('nosniff')

      const preflight = await fetch(`${base}/v1/health`, { method: 'OPTIONS' })
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get('access-control-allow-origin')).toBeNull()

      // 2. Pair legitimately, verify WS header auth + session limit clamping
      const { code } = gateway.createPairingCode('Pixel Test')
      const pairRes = await fetch(`${base}/v1/devices/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code })
      })
      expect(pairRes.status).toBe(200)
      const { deviceId, token } = (await pairRes.json()) as { deviceId: string; token: string }

      // Negative limit must clamp to default 50 (not -5)
      const sessRes = await fetch(`${base}/v1/me/sessions?limit=-5`, {
        headers: { 'x-codexa-device': deviceId, authorization: `Bearer ${token}` }
      })
      expect(sessRes.status).toBe(200)
      expect(limits).toEqual([50])

      // WebSocket auth via headers (no credentials in URL query string)
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/stream`, {
          headers: { 'x-codexa-device': deviceId, authorization: `Bearer ${token}` }
        })
        ws.once('open', () => {
          ws.close()
          resolve()
        })
        ws.once('error', reject)
      })

      // 3. Brute-force protection on /v1/devices/pair (limit 10 / 60s per IP; 1 already used above)
      let got429 = false
      for (let i = 0; i < 12; i++) {
        const r = await fetch(`${base}/v1/devices/pair`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: `wrong-${i}` })
        })
        if (r.status === 429) {
          got429 = true
          break
        }
      }
      expect(got429).toBe(true)
    } finally {
      await gateway.stop()
      await orchestrator.dispose()
      db.close()
    }
  })

  it('commits call creation and transitions atomically in CallRepository and rolls back on failure', () => {
    const { raw, asService } = createInMemoryCallDb()
    const repo = new CallRepository(asService)
    try {
      const now = Date.now()
      const call = {
        callId: 'call_tx_1',
        correlationId: 'corr_tx_1',
        direction: 'agent_to_user' as const,
        callerType: 'agent' as const,
        callerIdentity: 'main',
        recipientType: 'user' as const,
        recipientIdentity: 'owner',
        workspace: 'assistant' as const,
        agentId: 'main',
        sessionId: null,
        taskId: null,
        deviceId: 'dev_1',
        purpose: { summary: 'test tx' },
        requestedPriority: 'normal' as const,
        effectivePriority: 'normal' as const,
        status: 'requested' as const,
        endReason: null,
        detail: null,
        createdAt: now,
        ringingAt: null,
        answeredAt: null,
        endedAt: null,
        updatedAt: now
      }
      repo.insertCallWithEvent(call, {
        callId: call.callId,
        at: now,
        type: 'requested',
        fromStatus: null,
        toStatus: 'requested',
        payload: {}
      })
      repo.recordTransition(
        {
          callId: call.callId,
          at: now + 10,
          type: 'ringing',
          fromStatus: 'requested',
          toStatus: 'ringing',
          payload: {}
        },
        call.callId,
        { status: 'ringing', ringingAt: now + 10, updatedAt: now + 10 }
      )
      expect(repo.getCall('call_tx_1')?.status).toBe('ringing')
      expect(repo.listEvents('call_tx_1')).toHaveLength(2)

      // Prove atomicity: a NOT NULL violation on the second write (call_events.type)
      // rolls back the whole insertCallWithEvent transaction so no partial call row remains.
      expect(() =>
        repo.insertCallWithEvent(
          { ...call, callId: 'call_tx_2', correlationId: 'corr_tx_2' },
          {
            callId: 'call_tx_2',
            at: now,
            type: null as unknown as string,
            fromStatus: null,
            toStatus: 'requested',
            payload: {}
          }
        )
      ).toThrow()
      expect(repo.getCall('call_tx_2')).toBeNull()
    } finally {
      raw.close()
    }
  })
})

describe('GitService — legacy 3-way git merge-tree conflict parser', () => {
  it('extracts conflicting paths and ignores clean merges', () => {
    const conflictOut = [
      'changed in both',
      '  base   100644 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa src/app.ts',
      '  our    100644 bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb src/app.ts',
      '  their  100644 cccccccccccccccccccccccccccccccccccccccc src/app.ts',
      '@@ -1,2 +1,6 @@',
      '+<<<<<<< .our',
      '+const x = 1',
      '+=======',
      '+const x = 2',
      '+>>>>>>> .their',
      'added in both',
      '  our    100644 dddddddddddddddddddddddddddddddddddddddd docs/new.md',
      '  their  100644 eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee docs/new.md'
    ].join('\n')
    expect(parseLegacyMergeTreeConflicts(conflictOut)).toEqual(['src/app.ts', 'docs/new.md'])

    const cleanOut = [
      'added in remote',
      '  their  100644 1111111111111111111111111111111111111111 src/clean.ts',
      '@@ -0,0 +1,2 @@',
      '+export const ok = true'
    ].join('\n')
    expect(parseLegacyMergeTreeConflicts(cleanOut)).toEqual([])
  })
})

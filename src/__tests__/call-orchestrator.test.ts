/**
 * THE CALL ORCHESTRATOR — authorization, policy and lifecycle.
 *
 * The orchestrator is where the spec's hard requirements actually live, so these
 * tests attack it from the angles that matter rather than the happy path:
 *
 *  • IMPERSONATION — an agent that names another workspace's agent, or invents a
 *    workspace, must get nowhere. Ids are resolved against a backend directory,
 *    never trusted because they arrived in a tool argument.
 *  • POLICY INDEPENDENCE — an agent that declares URGENT must not thereby escape
 *    rate limits, cooldowns or quiet hours. The declared priority is recorded but
 *    never consulted for a permission decision.
 *  • TRUTHFUL STATE — an unreachable phone, an answered call whose media never
 *    came up, and a ring nobody answered are three DIFFERENT outcomes, because
 *    they mean three different things to whoever is looking at the history.
 *  • HONEST RECOVERY — a restart terminates every in-flight call rather than
 *    restoring a row that claims audio is flowing.
 *
 * The delivery port is a plain function here, so the whole surface is exercised
 * without a phone, a server or a network.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { EventBus } from '../main/core/EventBus'
import { CallRepository, type CallDeviceRow } from '../main/calls/CallRepository'
import {
  CallOrchestrator,
  DEFAULT_CALL_POLICY,
  inQuietHours,
  type AgentDirectory,
  type CallDelivery,
  type CallPolicy,
  type CallRequestResult,
  type MediaSession,
  type ResolvedAgent
} from '../main/calls/CallOrchestrator'
import type { DatabaseService } from '../main/core/DatabaseService'
import type { CallStatus } from '@shared/callModel'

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

/** Agents that really exist, and really belong to the workspace they claim. */
const AGENTS: Record<string, ResolvedAgent> = {
  code_agent: { agentId: 'code_agent', workspace: 'code', displayName: 'Code agent', availability: 'available' },
  assist_agent: { agentId: 'assist_agent', workspace: 'assistant', displayName: 'Assistant', availability: 'available' }
}

const directory: AgentDirectory = {
  resolve: (ws, id) => {
    const a = AGENTS[id]
    return a && a.workspace === ws ? a : null
  },
  availability: (_ws, id) => AGENTS[id]?.availability ?? 'unreachable',
  workspaces: () => [],
  listAgents: () => []
}

interface DeliveryLog {
  rang: string[]
  cancelledRings: string[]
  connected: string[]
  ended: string[]
}

function makeDelivery(over: Partial<CallDelivery> = {}): { delivery: CallDelivery; log: DeliveryLog } {
  const log: DeliveryLog = { rang: [], cancelledRings: [], connected: [], ended: [] }
  const delivery: CallDelivery = {
    async ring(_d, call) {
      log.rang.push(call.callId)
      return true
    },
    async cancelRing(_d, callId) {
      log.cancelledRings.push(callId)
    },
    async connect(call): Promise<MediaSession | null> {
      log.connected.push(call.callId)
      return {
        sessionId: `sess_${call.callId}`,
        established: true,
        async end() {
          log.ended.push(call.callId)
        }
      }
    },
    ...over
  }
  return { delivery, log }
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

interface Harness {
  orch: CallOrchestrator
  repo: CallRepository
  log: DeliveryLog
  now: () => number
  setNow: (t: number) => void
}

let clock = 1_000_000

function harness(policy: Partial<CallPolicy> = {}, deliveryOver: Partial<CallDelivery> = {}): Harness {
  clock = 1_000_000
  const db = openDb()
  const repo = new CallRepository(db)
  repo.upsertDevice(DEVICE)
  const { delivery, log } = makeDelivery(deliveryOver)
  let t = clock
  const now = (): number => t
  const orch = new CallOrchestrator(new EventBus(), repo, directory, delivery, { ...DEFAULT_CALL_POLICY, ...policy }, now)
  return { orch, repo, log, now, setNow: (v: number) => { t = v } }
}

/** The denial reason, or null when the call was placed. */
function deniedReason(r: CallRequestResult): string | null {
  return r.ok ? null : r.reason
}

const REQ = {
  direction: 'agent_to_user',
  workspace: 'code',
  agentId: 'code_agent',
  summary: 'Approve the migration',
  detail: 'It may drop obsolete records.'
} as const

beforeEach(() => {
  clock = 1_000_000
})

describe('authorization — an agent cannot reach a call by inventing ids', () => {
  it('refuses an agent that does not exist in the workspace', async () => {
    const h = harness()
    const res = await h.orch.requestCall({ ...REQ, agentId: 'someone_elses_agent' })
    expect(res.ok).toBe(false)
    expect(deniedReason(res)).toBe('unknown_agent')
    expect(h.log.rang).toEqual([])
  })

  it("refuses an agent that belongs to ANOTHER workspace (cross-workspace leak)", async () => {
    // `assist_agent` is real — but it lives in `assistant`. Naming it from `code`
    // is exactly the impersonation the spec forbids.
    const h = harness()
    const res = await h.orch.requestCall({ ...REQ, agentId: 'assist_agent' })
    expect(res.ok).toBe(false)
    expect(deniedReason(res)).toBe('unknown_agent')
    expect(h.log.rang).toEqual([])
  })

  it('refuses a workspace that is not a real workspace', async () => {
    const h = harness()
    const res = await h.orch.requestCall({ ...REQ, workspace: 'not-a-workspace' })
    expect(res.ok).toBe(false)
    expect(deniedReason(res)).toBe('malformed')
  })

  it('refuses an empty summary — there would be nothing to show on the phone', async () => {
    const h = harness()
    const res = await h.orch.requestCall({ ...REQ, summary: '   ' })
    expect(res.ok).toBe(false)
    expect(deniedReason(res)).toBe('malformed')
  })

  it('caps a runaway summary so a lock screen is never handed a wall of text', async () => {
    const h = harness()
    const res = await h.orch.requestCall({ ...REQ, summary: 'x'.repeat(5000) })
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.call.purpose.summary.length).toBe(200)
  })

  it('refuses when no phone is paired, rather than silently doing nothing', async () => {
    const h = harness()
    h.repo.revokeDevice('dev_1', 999)
    const res = await h.orch.requestCall(REQ)
    expect(res.ok).toBe(false)
    expect(deniedReason(res)).toBe('no_paired_device')
  })

  it('refuses a device id that is not paired — an agent cannot ring a chosen phone', async () => {
    const h = harness()
    const res = await h.orch.requestCall({ ...REQ, deviceId: 'attacker_device' })
    expect(res.ok).toBe(false)
    expect(deniedReason(res)).toBe('no_paired_device')
  })

  it('leaves NO trace of a denied request in history', async () => {
    // A probing agent must not be able to fill the owner's call history.
    const h = harness()
    await h.orch.requestCall({ ...REQ, agentId: 'nope' })
    expect(h.repo.listCalls()).toEqual([])
  })
})

describe('policy — applied independently of the priority an agent declares', () => {
  it('refuses when agent-initiated calls are switched off', async () => {
    const h = harness({ agentCallsEnabled: false })
    const res = await h.orch.requestCall(REQ)
    expect(deniedReason(res)).toBe('agent_calls_disabled')
  })

  it('refuses a workspace outside the allow-list', async () => {
    const h = harness({ allowedWorkspaces: ['assistant'] })
    const res = await h.orch.requestCall(REQ)
    expect(deniedReason(res)).toBe('workspace_not_allowed')
  })

  it('an URGENT call does NOT escape quiet hours by default', async () => {
    // The whole reason priority is advisory: if URGENT could bypass quiet hours,
    // an agent would simply always say URGENT and quiet hours would mean nothing.
    const h = harness({ quietHours: { start: 0, end: 24 } })
    const res = await h.orch.requestCall({ ...REQ, priority: 'urgent' })
    expect(deniedReason(res)).toBe('quiet_hours')
  })

  it('lets URGENT through quiet hours ONLY when the owner opted in', async () => {
    const h = harness({ quietHours: { start: 0, end: 24 }, allowUrgentBypassQuietHours: true })
    const res = await h.orch.requestCall({ ...REQ, priority: 'urgent' })
    expect(res.ok).toBe(true)
  })

  it('records the requested priority AND the downgraded effective one separately', async () => {
    // An agent asking for URGENT during quiet hours must not be able to rewrite
    // the record of what it was actually permitted to do. The call is placed only
    // because the owner allowed the bypass — and it is recorded a tier down.
    const h = harness({ quietHours: { start: 0, end: 24 }, allowUrgentBypassQuietHours: true })
    const res = await h.orch.requestCall({ ...REQ, priority: 'urgent' })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.call.requestedPriority).toBe('urgent')
    expect(res.call.effectivePriority).toBe('high')
  })

  it('an URGENT call does NOT escape the rate limit', async () => {
    const h = harness({ rateLimit: { max: 1, windowMs: 60_000 }, cooldownMs: 0 })
    const first = await h.orch.requestCall({ ...REQ, correlationId: 'c1' })
    expect(first.ok).toBe(true)
    const second = await h.orch.requestCall({ ...REQ, correlationId: 'c2', priority: 'urgent' })
    expect(deniedReason(second)).toBe('rate_limited')
  })

  it('enforces a cooldown between successive calls', async () => {
    const h = harness({ rateLimit: { max: 10, windowMs: 60_000 }, cooldownMs: 30_000 })
    await h.orch.requestCall({ ...REQ, correlationId: 'c1' })
    h.setNow(clock + 5_000)
    const second = await h.orch.requestCall({ ...REQ, correlationId: 'c2' })
    expect(deniedReason(second)).toBe('cooldown')
    // …and it clears once the cooldown has genuinely elapsed.
    h.setNow(clock + 40_000)
    const third = await h.orch.requestCall({ ...REQ, correlationId: 'c3' })
    expect(third.ok).toBe(true)
  })

  it('treats a retry with the SAME correlation id as the same call, not a second ring', async () => {
    // An agent retrying after a tool error must not make the phone ring twice.
    const h = harness()
    const a = await h.orch.requestCall({ ...REQ, correlationId: 'same' })
    const b = await h.orch.requestCall({ ...REQ, correlationId: 'same' })
    expect(a.ok && b.ok).toBe(true)
    if (a.ok && b.ok) expect(b.call.callId).toBe(a.call.callId)
    expect(h.log.rang).toHaveLength(1)
  })
})

describe('quiet hours wrap around midnight', () => {
  it('treats [22, 7) as "22:00 through 06:59", not an empty window', () => {
    // A naive `start <= h && h < end` gets this exactly backwards, which would
    // make a night-time quiet window silently mean the middle of the day.
    const q = { start: 22, end: 7 }
    const at = (h: number): boolean => inQuietHours(q, new Date(2026, 0, 1, h))
    expect(at(23)).toBe(true)
    expect(at(2)).toBe(true)
    expect(at(6)).toBe(true)
    expect(at(7)).toBe(false)
    expect(at(12)).toBe(false)
    expect(at(21)).toBe(false)
  })

  it('handles a same-day window', () => {
    const q = { start: 9, end: 17 }
    const at = (h: number): boolean => inQuietHours(q, new Date(2026, 0, 1, h))
    expect(at(8)).toBe(false)
    expect(at(9)).toBe(true)
    expect(at(16)).toBe(true)
    expect(at(17)).toBe(false)
  })

  it('treats start === end as "no quiet hours" rather than "always quiet"', () => {
    expect(inQuietHours({ start: 3, end: 3 }, new Date(2026, 0, 1, 3))).toBe(false)
  })
})

describe('delivery and truthful state', () => {
  it('rings the paired device and records ringing', async () => {
    const h = harness()
    const res = await h.orch.requestCall(REQ)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(h.log.rang).toEqual([res.call.callId])
    expect(h.orch.getCall(res.call.callId)?.status).toBe('ringing')
  })

  it('reports an UNREACHABLE phone as device_unreachable, not "missed"', async () => {
    // The owner did nothing wrong; the handset was never reached. Collapsing this
    // into `missed` is what makes a broken push token look like an ignored call.
    const h = harness({}, { async ring() { return false } })
    const res = await h.orch.requestCall(REQ)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const call = h.orch.getCall(res.call.callId)
    expect(call?.status).toBe('failed')
    expect(call?.endReason).toBe('device_unreachable')
  })

  it('answers → connects media → goes ACTIVE', async () => {
    const h = harness()
    const res = await h.orch.requestCall(REQ)
    if (!res.ok) return
    await h.orch.onAnswered(res.call.callId)
    const call = h.orch.getCall(res.call.callId)
    expect(call?.status).toBe('active')
    expect(call?.answeredAt).not.toBeNull()
    expect(h.log.connected).toEqual([res.call.callId])
  })

  it('reports "answered but media never came up" as media_failed, not as a completed call', async () => {
    // The answer and the audio are different facts. A call that answers and then
    // cannot carry audio must never be recorded as connected — and it is a
    // FAILURE rather than a decline, because the owner did answer.
    const h = harness({}, { async connect() { return null } })
    const res = await h.orch.requestCall(REQ)
    if (!res.ok) return
    await h.orch.onAnswered(res.call.callId)
    const call = h.orch.getCall(res.call.callId)
    expect(call?.status).toBe('failed')
    expect(call?.endReason).toBe('media_failed')
  })

  it('does not accept a media session that reports itself as not established', async () => {
    const h = harness({}, {
      async connect() {
        return { sessionId: 's', established: false, async end() {} }
      }
    })
    const res = await h.orch.requestCall(REQ)
    if (!res.ok) return
    await h.orch.onAnswered(res.call.callId)
    expect(h.orch.getCall(res.call.callId)?.status).not.toBe('active')
  })

  it('records a declined call as REJECTED — not lumped in with ended or failed', async () => {
    // "I didn't want it" and "it broke" are different facts, and a call list that
    // cannot tell them apart cannot tell the owner whether to be worried.
    const h = harness()
    const res = await h.orch.requestCall(REQ)
    if (!res.ok) return
    await h.orch.onRejected(res.call.callId)
    const call = h.orch.getCall(res.call.callId)
    expect(call?.status).toBe('rejected')
    expect(call?.endReason).toBe('owner_rejected')
    expect(h.log.cancelledRings).toContain(res.call.callId)
  })

  it('records a withdrawn call as CANCELLED, distinct from a decline', async () => {
    const h = harness()
    const res = await h.orch.requestCall(REQ)
    if (!res.ok) return
    await h.orch.cancel(res.call.callId)
    const call = h.orch.getCall(res.call.callId)
    expect(call?.status).toBe('cancelled')
    expect(call?.endReason).toBe('caller_cancelled')
    expect(h.log.cancelledRings).toContain(res.call.callId)
  })

  it('closes the media session on hangup so no audio session is leaked', async () => {
    const h = harness()
    const res = await h.orch.requestCall(REQ)
    if (!res.ok) return
    await h.orch.onAnswered(res.call.callId)
    await h.orch.end(res.call.callId, 'owner_hung_up')
    expect(h.log.ended).toContain(res.call.callId)
  })

  it('releases the line and promotes a queued call when an active one ends', async () => {
    // cooldownMs: 0 — this test is about the CONCURRENCY limiter, and a cooldown
    // would deny the second call for an unrelated reason and mask the behaviour.
    const h = harness({ maxConcurrentCalls: 1, cooldownMs: 0, rateLimit: { max: 10, windowMs: 60_000 } })
    const first = await h.orch.requestCall({ ...REQ, correlationId: 'c1' })
    if (!first.ok) return
    await h.orch.onAnswered(first.call.callId)

    const second = await h.orch.requestCall({ ...REQ, correlationId: 'c2' })
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(h.orch.getCall(second.call.callId)?.status).toBe('queued')

    await h.orch.end(first.call.callId, 'owner_hung_up')
    // The queued call now gets the free line rather than sitting forever.
    expect(h.orch.getCall(second.call.callId)?.status).toBe('ringing')
  })

  it('leaves history scoped to one workspace', async () => {
    const h = harness()
    await h.orch.requestCall({ ...REQ, correlationId: 'c1' })
    await h.orch.requestCall({ ...REQ, direction: 'user_to_agent', agentId: 'assist_agent', workspace: 'assistant', correlationId: 'c2' })
    expect(h.orch.history('code')).toHaveLength(1)
    expect(h.orch.history('assistant')).toHaveLength(1)
    expect(h.orch.history()).toHaveLength(2)
  })
})

describe('restart recovery — never restore a call that was in flight', () => {
  it('terminates an ACTIVE call as failed and says why', async () => {
    const h = harness()
    const res = await h.orch.requestCall(REQ)
    if (!res.ok) return
    await h.orch.onAnswered(res.call.callId)
    expect(h.orch.getCall(res.call.callId)?.status).toBe('active')

    // A fresh orchestrator over the same store = the app having restarted.
    const revived = new CallOrchestrator(new EventBus(), h.repo, directory, makeDelivery().delivery, DEFAULT_CALL_POLICY, h.now)
    const recovered = revived.reconcile()

    expect(recovered).toHaveLength(1)
    const call = revived.getCall(res.call.callId)
    expect(call?.status).toBe('failed')
    expect(call?.endReason).toBe('desktop_restart')
    expect(call?.endedAt).not.toBeNull()
  })

  it('records a ring that was in progress as MISSED, because the phone really rang', async () => {
    const h = harness()
    const res = await h.orch.requestCall(REQ)
    if (!res.ok) return
    const revived = new CallOrchestrator(new EventBus(), h.repo, directory, makeDelivery().delivery, DEFAULT_CALL_POLICY, h.now)
    revived.reconcile()
    const call = revived.getCall(res.call.callId)
    expect(call?.status).toBe('missed')
    expect(call?.endReason).toBe('no_answer')
  })

  it('is idempotent — a second recovery pass changes nothing', async () => {
    const h = harness()
    const res = await h.orch.requestCall(REQ)
    if (!res.ok) return
    await h.orch.onAnswered(res.call.callId)
    const revived = new CallOrchestrator(new EventBus(), h.repo, directory, makeDelivery().delivery, DEFAULT_CALL_POLICY, h.now)
    revived.reconcile()
    const afterFirst = revived.getCall(res.call.callId)
    expect(revived.reconcile()).toEqual([])
    expect(revived.getCall(res.call.callId)).toEqual(afterFirst)
  })

  it('leaves an already-finished call untouched', async () => {
    const h = harness()
    const res = await h.orch.requestCall(REQ)
    if (!res.ok) return
    await h.orch.onRejected(res.call.callId)
    const revived = new CallOrchestrator(new EventBus(), h.repo, directory, makeDelivery().delivery, DEFAULT_CALL_POLICY, h.now)
    expect(revived.reconcile()).toEqual([])
    expect(revived.getCall(res.call.callId)?.endReason).toBe('owner_rejected')
  })

  it('appends a recovery EVENT, so the history explains the jump', async () => {
    const h = harness()
    const res = await h.orch.requestCall(REQ)
    if (!res.ok) return
    await h.orch.onAnswered(res.call.callId)
    const revived = new CallOrchestrator(new EventBus(), h.repo, directory, makeDelivery().delivery, DEFAULT_CALL_POLICY, h.now)
    revived.reconcile()
    const types = h.repo.listEvents(res.call.callId).map((e) => e.type)
    expect(types).toContain('recovered')
  })
})

describe('transcripts — only explicit decisions are readable as instructions', () => {
  it('honours the retention switch', async () => {
    const h = harness({ retainTranscripts: false })
    const res = await h.orch.requestCall(REQ)
    if (!res.ok) return
    h.orch.recordTranscript({ callId: res.call.callId, at: 1, speaker: 'user', kind: 'decision', text: 'Ship it' })
    expect(h.repo.listTranscript(res.call.callId)).toEqual([])
  })

  it('keeps a model summary OUT of the decision channel', async () => {
    const h = harness()
    const res = await h.orch.requestCall(REQ)
    if (!res.ok) return
    h.orch.recordTranscript({ callId: res.call.callId, at: 1, speaker: 'agent', kind: 'summary', text: 'Owner approved the migration' })
    h.orch.recordTranscript({ callId: res.call.callId, at: 2, speaker: 'user', kind: 'decision', text: 'Only in staging' })
    expect(h.repo.listDecisions(res.call.callId).map((d) => d.text)).toEqual(['Only in staging'])
  })
})

describe('statuses reached across the full lifecycle', () => {
  it('walks the happy path through every intermediate state in order', async () => {
    const h = harness()
    const res = await h.orch.requestCall(REQ)
    if (!res.ok) return
    await h.orch.onAnswered(res.call.callId)
    await h.orch.end(res.call.callId, 'owner_hung_up')
    const statuses = h.repo.listEvents(res.call.callId).map((e) => e.toStatus).filter(Boolean) as CallStatus[]
    expect(statuses).toEqual(['requested', 'ringing', 'connecting', 'active', 'ending', 'ended'])
  })

  it('emits every transition to the bus, so the UI can never drift', async () => {
    const db = openDb()
    const repo = new CallRepository(db)
    repo.upsertDevice(DEVICE)
    const bus = new EventBus()
    const seen: string[] = []
    bus.on('call:state', (...args) => {
      const s = args[0] as { status: CallStatus }
      seen.push(s.status)
    })
    const orch = new CallOrchestrator(bus, repo, directory, makeDelivery().delivery, DEFAULT_CALL_POLICY, () => 1)
    const res = await orch.requestCall(REQ)
    if (!res.ok) return
    await orch.onAnswered(res.call.callId)
    await orch.end(res.call.callId, 'owner_hung_up')
    expect(seen).toEqual(['requested', 'ringing', 'connecting', 'active', 'ending', 'ended'])
  })
})
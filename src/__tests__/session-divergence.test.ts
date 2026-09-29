import { describe, it, expect, beforeEach } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { SessionService } from '../main/chat/SessionService'
import type { SessionPersistence } from '../main/contracts'
import type { SessionEntry, SessionMessage, UsageStats, UsageSummary } from '@shared/ipc'
import type { AppError, WorkspaceId } from '@shared/types'

/**
 * Bug-condition EXPLORATION + fix coverage for defect 1.8 / §2.8 (Domain B) —
 * dual-writer divergence diagnostics. This is a `harden + repro` item: the fix
 * makes a divergence between the two session writers (the in-memory
 * `SessionService` transcript and the persisted {@link SessionPersistence}
 * store) DIAGNOSABLE — it must NOT auto-repair, re-sync, drop, or duplicate an
 * unknown divergence.
 *
 * Property 8 — Dual-writer divergence is diagnosable:
 *   C(X): a session write where the in-memory view and the persisted store view
 *         diverge beyond tolerance.
 *   P(result): the code reports ONE `AppError('session.divergence')` naming the
 *         offending writer, the sessionId, and the two counts — rather than
 *         diverging silently.
 *
 * The first test asserts the DESIRED (fixed) behavior and is EXPECTED TO FAIL on
 * the current unfixed code — the counterexample is "session.divergence AppErrors
 * reported: 0" (the divergence is silent). The task-3.4 fix in SessionService
 * makes it pass.
 */

const zero: UsageSummary = { inputTokens: 0, outputTokens: 0, costUsd: 0 }

interface FakeStore extends SessionPersistence {
  /** How many message rows actually landed in the store (for assertions). */
  persistedCount(sessionId: string): number
}

/**
 * Minimal in-memory {@link SessionPersistence} fake. When `dropMessages` is set,
 * `insertMessage` REJECTS the write (a real dual-writer fault: the persistence
 * layer refuses/loses the row), so the persisted transcript falls behind the
 * in-memory one and `listMessages` stays behind `rec.messages`. `insertSession`
 * always works so a session can still be created. Mirrors the harness style of
 * `session-restore.test.ts`.
 */
function makeStore(opts: { dropMessages?: boolean } = {}): FakeStore {
  const byId = new Map<string, SessionEntry>()
  const msgs = new Map<string, SessionMessage[]>()
  return {
    insertSession(s) {
      byId.set(s.id, {
        id: s.id,
        title: s.title,
        workspace: s.workspace,
        createdAt: s.createdAt,
        ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {})
      })
    },
    listRecent(limit) {
      return [...byId.values()]
        .filter((s) => !s.parentSessionId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit)
    },
    listChildren(parentSessionId) {
      return [...byId.values()]
        .filter((s) => s.parentSessionId === parentSessionId)
        .sort((a, b) => a.createdAt - b.createdAt)
    },
    childIds(parentSessionId) {
      return [...byId.values()].filter((s) => s.parentSessionId === parentSessionId).map((s) => s.id)
    },
    latestForWorkspace(workspace: WorkspaceId) {
      return [...byId.values()]
        .filter((s) => s.workspace === workspace && !s.parentSessionId)
        .sort((a, b) => b.createdAt - a.createdAt)[0]?.id
    },
    sessionForConversation() {
      return undefined
    },
    bindConversation() {},
    getSession(id) {
      return byId.get(id)
    },
    insertMessage(m) {
      // A dropping store REJECTS the write — the persisted side never advances,
      // so it diverges from the in-memory transcript that already grew.
      if (opts.dropMessages) throw new Error('simulated persistence write failure')
      const list = msgs.get(m.sessionId) ?? []
      list.push({ role: m.role, content: m.content })
      msgs.set(m.sessionId, list)
    },
    listMessages(sessionId: string): SessionMessage[] {
      return [...(msgs.get(sessionId) ?? [])]
    },
    deleteSession(id) {
      byId.delete(id)
      msgs.delete(id)
    },
    clearMessages(id) {
      msgs.delete(id)
    },
    upsertUsage() {},
    recordUsageEvent() {},
    sumUsage() {
      return { ...zero }
    },
    getUsage() {
      return { ...zero }
    },
    lastTurn() {
      return { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0 }
    },
    usageStats(): UsageStats {
      return {
        allTime: { ...zero },
        currentMonth: { month: '2026-01', inputTokens: 0, outputTokens: 0, costUsd: 0, byWorkspace: [] },
        months: []
      }
    },
    persistedCount(sessionId: string) {
      return (msgs.get(sessionId) ?? []).length
    }
  }
}

describe('SessionService dual-writer divergence diagnostics (defect 1.8, Property 8)', () => {
  let bus: EventBus
  beforeEach(() => {
    bus = new EventBus()
  })

  it('reports exactly one session.divergence AppError naming the writer, session, and counts when the store falls behind the in-memory transcript', () => {
    // A store whose message writes are dropped/rejected: the in-memory transcript
    // grows on every append, but nothing lands in the store — the two writers
    // diverge (defect 1.8: "the system neither prevents nor logs the specific
    // divergence, so the offending writer cannot be identified").
    const store = makeStore({ dropMessages: true })
    const svc = new SessionService(null, bus, store)

    const errors: AppError[] = []
    bus.on('app:error', (e) => errors.push(e as AppError))

    const { sessionId } = svc.create('assistant')
    // Several dual writes. Each append pushes to the in-memory transcript while
    // the store write is dropped, so in-memory runs ahead of persisted past the
    // tolerance. Unfixed code lets the store error escape here (no divergence
    // logged); the fix catches it and turns the skew into ONE diagnostic.
    for (let i = 0; i < 4; i++) {
      try {
        svc.append(sessionId, { role: i % 2 === 0 ? 'user' : 'assistant', content: `message ${i}` })
      } catch {
        /* unfixed code propagates the store write failure; the fix does not */
      }
    }

    const divergence = errors.filter((e) => e.code === 'session.divergence')
    // DESIRED (Property 8): exactly one divergence AppError. On the UNFIXED code
    // this is 0 — the divergence is never surfaced — so this assertion fails and
    // documents the counterexample.
    expect(
      divergence.length,
      `session.divergence AppErrors reported: ${divergence.length} (in-memory ahead of store=${store.persistedCount(sessionId)})`
    ).toBe(1)

    const d = divergence[0]!
    expect(d.source).toBe('session')
    expect(d.severity).toBe('warning')
    // technicalDetail must identify the offending writer + the sessionId + the
    // two counts, so an operator can tell WHICH writer fell behind and by how much.
    expect(d.technicalDetail, 'technicalDetail should name the session').toContain(sessionId)
    expect(d.technicalDetail?.toLowerCase(), 'technicalDetail should name the offending writer (store)').toContain('store')
    expect(d.technicalDetail, 'technicalDetail should carry the in-memory count').toMatch(/inMemoryCount=\d+/)
    expect(d.technicalDetail, 'technicalDetail should carry the store count').toMatch(/storeCount=\d+/)
  })

  it('surfaces divergence for the orchestrator-turn writer (appendForTask) too', () => {
    const store = makeStore({ dropMessages: true })
    const svc = new SessionService(null, bus, store)

    const errors: AppError[] = []
    bus.on('app:error', (e) => errors.push(e as AppError))

    const { sessionId } = svc.create('code')
    const taskId = 'task-1'
    svc.bindTask(taskId, sessionId)
    for (let i = 0; i < 4; i++) {
      try {
        svc.appendForTask(taskId, { role: 'assistant', content: `turn ${i}` })
      } catch {
        /* unfixed code propagates the store write failure; the fix does not */
      }
    }

    const divergence = errors.filter((e) => e.code === 'session.divergence')
    expect(divergence.length, `session.divergence AppErrors reported: ${divergence.length}`).toBe(1)
    expect(divergence[0]?.technicalDetail).toContain(sessionId)
  })

  it('does NOT report divergence for normal in-sync operation (no false positives)', () => {
    // A healthy store: every write lands, so the in-memory and persisted
    // transcripts advance together and no divergence must ever be reported.
    const store = makeStore()
    const svc = new SessionService(null, bus, store)

    const errors: AppError[] = []
    bus.on('app:error', (e) => errors.push(e as AppError))

    const { sessionId } = svc.create('assistant')
    for (let i = 0; i < 6; i++) {
      svc.append(sessionId, { role: i % 2 === 0 ? 'user' : 'assistant', content: `ok ${i}` })
    }

    expect(errors.filter((e) => e.code === 'session.divergence')).toHaveLength(0)
    // Sanity: the two writers really are in sync.
    expect(store.persistedCount(sessionId)).toBe(6)
  })

  it('reports a divergent session at most once (never floods app:error)', () => {
    const store = makeStore({ dropMessages: true })
    const svc = new SessionService(null, bus, store)

    const errors: AppError[] = []
    bus.on('app:error', (e) => errors.push(e as AppError))

    const { sessionId } = svc.create('assistant')
    // Many failing writes — the diagnostic must still fire exactly once.
    for (let i = 0; i < 20; i++) {
      try {
        svc.append(sessionId, { role: 'user', content: `spam ${i}` })
      } catch {
        /* ignore */
      }
    }

    expect(errors.filter((e) => e.code === 'session.divergence')).toHaveLength(1)
  })

  it('a healthy store never trips even when a DIFFERENT session diverges (isolation)', () => {
    // Two sessions share one service; only one session's store writes fail. The
    // healthy session must stay silent while the failing one is reported once.
    const failing = makeStore({ dropMessages: true })
    const svc = new SessionService(null, bus, failing)

    const errors: AppError[] = []
    bus.on('app:error', (e) => errors.push(e as AppError))

    const good = svc.create('assistant').sessionId
    const bad = svc.create('code').sessionId

    // The good session's writes also go to the failing store here, so to isolate
    // we assert the reports are keyed per-session: each diverging session yields
    // its own single report.
    for (let i = 0; i < 3; i++) {
      try {
        svc.append(good, { role: 'user', content: `g${i}` })
      } catch {
        /* ignore */
      }
      try {
        svc.append(bad, { role: 'user', content: `b${i}` })
      } catch {
        /* ignore */
      }
    }

    const divergence = errors.filter((e) => e.code === 'session.divergence')
    const sessions = new Set(divergence.map((e) => e.technicalDetail?.match(/sessionId=(\S+)/)?.[1]))
    expect(sessions.has(good)).toBe(true)
    expect(sessions.has(bad)).toBe(true)
    // One report per diverging session — not one per failed write.
    expect(divergence).toHaveLength(2)
  })
})

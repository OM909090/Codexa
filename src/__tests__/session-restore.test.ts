import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { EventBus } from '../main/core/EventBus'
import { SessionService } from '../main/chat/SessionService'
import { LifecycleManager } from '../main/core/LifecycleManager'
import type { SessionPersistence } from '../main/contracts'
import type { SessionEntry, SessionMessage, UsageStats, UsageSummary } from '@shared/ipc'
import { WORKSPACE_IDS, type ActivitySnapshot, type AgentEvent, type WorkspaceId } from '@shared/types'

/**
 * Regression coverage for the Phase 1 / S4 fix: after a restart the in-memory
 * session registries are empty, so `listState()` (the frontend's live/fleet
 * snapshot) returned nothing and the UI showed no attached session even though
 * a session was persisted. `restoreActiveSessions()` must re-register the
 * most-recent persisted session per workspace and publish its status.
 */

const zero: UsageSummary = { inputTokens: 0, outputTokens: 0, costUsd: 0 }

/**
 * Minimal in-memory SessionPersistence fake. An optional per-session transcript
 * map lets a test seed a persisted transcript, so a restored session can be
 * asserted to hydrate its timeline (used by the Property 6 exploration test).
 */
function makeStore(seed: SessionEntry[], messagesById: Record<string, SessionMessage[]> = {}): SessionPersistence {
  const byId = new Map<string, SessionEntry>(seed.map((s) => [s.id, s]))
  const msgs = new Map<string, SessionMessage[]>(Object.entries(messagesById))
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
    insertMessage() {},
    listMessages(sessionId: string): SessionMessage[] {
      return [...(msgs.get(sessionId) ?? [])]
    },
    deleteSession() {},
    clearMessages() {},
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
      return { allTime: { ...zero }, currentMonth: { month: '2026-01', inputTokens: 0, outputTokens: 0, costUsd: 0, byWorkspace: [] }, months: [] }
    }
  }
}

describe('SessionService.restoreActiveSessions (S4)', () => {
  let bus: EventBus
  beforeEach(() => {
    bus = new EventBus()
  })

  it('registers the latest persisted session per workspace so listState is non-empty after a restart', () => {
    const store = makeStore([
      { id: 'ws:telegram-old', title: 'old', workspace: 'telegram', createdAt: 100 },
      { id: 'ws:telegram-new', title: 'Telegram chat', workspace: 'telegram', createdAt: 200 },
      { id: 'ws:assistant-a', title: 'Assistant chat', workspace: 'assistant', createdAt: 150 }
    ])
    const svc = new SessionService(null, bus, store)

    // Fresh boot: nothing active yet (this is the bug S4 describes).
    expect(svc.listState()).toEqual([])

    svc.restoreActiveSessions()

    const state = svc.listState()
    const byWs = Object.fromEntries(state.map((s) => [s.workspace, s.sessionId]))
    // Latest telegram session wins; assistant is restored; workspaces with no
    // persisted session (code/whatsapp) are absent.
    expect(byWs.telegram).toBe('ws:telegram-new')
    expect(byWs.assistant).toBe('ws:assistant-a')
    expect(byWs.code).toBeUndefined()
    expect(byWs.whatsapp).toBeUndefined()
  })

  it('publishes a session_status event per restored session so a mounted renderer attaches', () => {
    const store = makeStore([{ id: 'ws:telegram-1', title: 'T', workspace: 'telegram', createdAt: 1 }])
    const svc = new SessionService(null, bus, store)
    const seen: AgentEvent[] = []
    bus.on('agent:event', (ev) => seen.push(ev as AgentEvent))

    svc.restoreActiveSessions()

    const statuses = seen.filter((e) => e.type === 'session_status')
    expect(statuses.some((e) => e.type === 'session_status' && e.workspace === 'telegram')).toBe(true)
  })

  it('is idempotent: does not clobber a session already made active', () => {
    const store = makeStore([
      { id: 'ws:telegram-old', title: 'old', workspace: 'telegram', createdAt: 100 },
      { id: 'ws:telegram-new', title: 'new', workspace: 'telegram', createdAt: 200 }
    ])
    const svc = new SessionService(null, bus, store)
    // Simulate voice/an inbound turn having already opened a specific session.
    svc.ensure('ws:telegram-old', 'telegram')

    svc.restoreActiveSessions()

    const tg = svc.listState().find((s) => s.workspace === 'telegram')
    expect(tg?.sessionId).toBe('ws:telegram-old') // not overwritten by the newer one
  })

  it('no-ops without a store', () => {
    const svc = new SessionService(null, bus, null)
    expect(() => svc.restoreActiveSessions()).not.toThrow()
    expect(svc.listState()).toEqual([])
  })
})

/**
 * Bug-condition EXPLORATION coverage for defect 1.6 / §2.6 (Domain B) — the
 * S4-RESIDUAL gap on top of the Phase 1 restore hook.
 *
 * Phase 1's `restoreActiveSessions()` re-registers the latest persisted session
 * per workspace and republishes `session_status` for the fleet, but it never
 * emits `session:history`. `session:history` is the ONLY event that rebuilds a
 * visible timeline (`ChatService.adoptRestored` + `useAgentStream`), and today
 * it fires only on an explicit `restore()` (a manual restore click). So after a
 * restart the viewed workspace's conversation appears EMPTY until the user
 * manually restores it.
 *
 * Property 6 — Restored session timeline auto-hydrates:
 *   C(X): app just restarted AND a persisted session exists for the viewed
 *         workspace AND the user has NOT clicked restore.
 *   P(result): the active view's timeline equals the persisted transcript —
 *         i.e. `restoreActiveSessions()` emits `session:history` for the viewed
 *         workspace's restored session, so the resumed conversation is visible
 *         with no manual restore.
 *
 * This test asserts the DESIRED (fixed) behavior and is EXPECTED TO FAIL on the
 * current unfixed code — the counterexample is "session:history events emitted
 * during restoreActiveSessions: 0". The task-3.2 fix makes it pass.
 */
describe('SessionService.restoreActiveSessions — timeline auto-hydrate (defect 1.6, Property 6)', () => {
  let bus: EventBus
  beforeEach(() => {
    bus = new EventBus()
  })

  it('emits session:history for the viewed workspace so the restored timeline hydrates without a manual restore', () => {
    // The main window views the `assistant` workspace on boot (WORKSPACE_IDS[0];
    // `parseSessionWorkspace` also defaults here) — that is the "viewed
    // workspace" whose restored session the fix must hydrate. Its transcript is
    // seeded into the store so we can assert the emitted history carries it.
    const transcript: SessionMessage[] = [
      { role: 'user', content: 'remember this from before the restart', createdAt: 10 },
      { role: 'assistant', content: 'noted — resuming right where we left off', createdAt: 20 }
    ]
    const store = makeStore(
      [{ id: 'ws:assistant-1', title: 'Assistant chat', workspace: 'assistant', createdAt: 100 }],
      { 'ws:assistant-1': transcript }
    )
    const svc = new SessionService(null, bus, store)

    // Capture every session:history emit during the boot restore.
    const histories: Array<{ sessionId: string; messages: SessionMessage[] }> = []
    bus.on('session:history', (sessionId, messages) =>
      histories.push({ sessionId: sessionId as string, messages: messages as SessionMessage[] })
    )

    // Fresh boot restore — called exactly as the `sessions.restore` post-init
    // hook calls it in createBackend.ts, with NO manual restore click.
    svc.restoreActiveSessions()

    // DESIRED (Property 6): history emitted for the viewed workspace's restored
    // session, carrying the persisted transcript — so the active view is not
    // empty. On the unfixed code this fails with 0 session:history events.
    expect(
      histories.length,
      `session:history events emitted during restoreActiveSessions: ${histories.length}`
    ).toBeGreaterThan(0)
    const hydrated = histories.find((h) => h.sessionId === 'ws:assistant-1')
    expect(hydrated, 'no session:history emitted for the viewed assistant workspace').toBeDefined()
    expect(hydrated?.messages).toEqual(transcript)
  })
})

/**
 * Coverage for the live activity snapshot (defect 1.7 / §2.7, Domain B) — the
 * frontend's binding for "which session is live per workspace/channel and what
 * it's doing". `activitySnapshot()` derives one entry per active workspace from
 * the SAME session state `listState()` reads, and `activity:changed` fires over
 * the bus when a workspace's status/activity changes (debounced-by-change).
 * Channel HEALTH is intentionally NOT part of this — `channel` is just the
 * workspace-derived channel id for telegram/whatsapp.
 */
describe('SessionService.activitySnapshot (live per-workspace activity, 2.7)', () => {
  let bus: EventBus
  beforeEach(() => {
    bus = new EventBus()
  })

  it('returns one entry per active workspace matching the seeded session state', () => {
    const store = makeStore([
      { id: 'ws:telegram-new', title: 'Telegram chat', workspace: 'telegram', createdAt: 200 },
      { id: 'ws:assistant-a', title: 'Assistant chat', workspace: 'assistant', createdAt: 150 },
      { id: 'ws:whatsapp-x', title: 'WhatsApp chat', workspace: 'whatsapp', createdAt: 120 }
    ])
    const svc = new SessionService(null, bus, store)
    svc.restoreActiveSessions()

    const snap = svc.activitySnapshot()
    // One entry per active workspace (code has no persisted session → absent),
    // mirroring listState()'s attached fleet.
    expect(snap.map((s) => s.workspace).sort()).toEqual(['assistant', 'telegram', 'whatsapp'])

    const tg = snap.find((s) => s.workspace === 'telegram')
    expect(tg?.sessionId).toBe('ws:telegram-new')
    expect(tg?.title).toBe('Telegram chat')
    expect(tg?.status).toBe('idle')
    expect(tg?.channel).toBe('telegram') // channel = workspace id for channel workspaces (NOT health)
    expect(typeof tg?.updatedAt).toBe('number')

    const wa = snap.find((s) => s.workspace === 'whatsapp')
    expect(wa?.channel).toBe('whatsapp')

    const asst = snap.find((s) => s.workspace === 'assistant')
    expect(asst?.sessionId).toBe('ws:assistant-a')
    expect(asst?.channel).toBeUndefined() // non-channel workspace → no channel id
    expect(asst?.activity).toBeUndefined() // nothing running → no fabricated activity
  })

  it('emits activity:changed on status/activity changes, debounced when nothing changed', () => {
    const store = makeStore([{ id: 'ws:assistant-1', title: 'Assistant chat', workspace: 'assistant', createdAt: 100 }])
    const svc = new SessionService(null, bus, store)
    svc.ensure('ws:assistant-1', 'assistant')

    const seen: ActivitySnapshot[] = []
    bus.on('activity:changed', (a) => seen.push(a as ActivitySnapshot))

    // status idle → running fires exactly one snapshot for the workspace.
    // Bound first, exactly as ChatService.bindTask does before every real run —
    // per-session attribution comes only from the task→session binding, never
    // from the workspace-active fallback.
    svc.bindTask('t1', 'ws:assistant-1')
    bus.emit('agent:event', {
      type: 'started',
      taskId: 't1',
      workspace: 'assistant',
      title: 'Assistant chat'
    } satisfies AgentEvent)
    expect(seen.length).toBe(1)
    expect(seen[0]?.status).toBe('running')
    expect(seen[0]?.workspace).toBe('assistant')
    expect(seen[0]?.sessionId).toBe('ws:assistant-1')

    // a tool call sets the live activity (genuine tool name) → fires again.
    bus.emit('agent:event', {
      type: 'tool_call',
      taskId: 't1',
      workspace: 'assistant',
      toolId: 'c1',
      name: 'read_file',
      input: {}
    } satisfies AgentEvent)
    expect(seen.length).toBe(2)
    expect(seen[1]?.activity).toBe('read_file')

    // the SAME tool again changes nothing → debounced (no new event emitted).
    bus.emit('agent:event', {
      type: 'tool_call',
      taskId: 't1',
      workspace: 'assistant',
      toolId: 'c2',
      name: 'read_file',
      input: {}
    } satisfies AgentEvent)
    expect(seen.length).toBe(2)

    // turn ends → status idle + activity cleared → fires once more.
    bus.emit('agent:event', {
      type: 'done',
      taskId: 't1',
      workspace: 'assistant',
      reason: 'end_turn'
    } satisfies AgentEvent)
    expect(seen.length).toBe(3)
    expect(seen[2]?.status).toBe('idle')
    expect(seen[2]?.activity).toBeUndefined()
  })
})

/**
 * Deterministic seeded PRNG (mulberry32) — property-style domain coverage
 * without a PBT dependency (fast-check is not installed), mirroring the style
 * used in system-hardening.test.ts. Same seed → same sequence, so any failure
 * is deterministically reproducible.
 */
function makeRng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Inclusive integer in [min, max] from the seeded RNG. */
function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1))
}

/**
 * PRESERVATION coverage for Property 7 (Requirement 3.4) — boot restore stays
 * idempotent AND ordered.
 *
 * Property 7 — Preservation: Boot restore stays idempotent and ordered:
 *   For any boot where a workspace already has an active session (e.g. a
 *   voice/inbound session opened first), the fixed restore SHALL NOT clobber it,
 *   SHALL run before channel start, and SHALL no-op without a store — identical
 *   to the Phase 1 hook.
 *
 * These are ¬C(X) preservation tests — they run on the FIXED code and MUST
 * PASS. They strengthen the single-example idempotency + no-op cases above into
 * (1) a domain-blanketing property over many randomized fleet configurations
 * and (2) explicit ordering guards, so a future change to
 * `restoreActiveSessions` (e.g. the 2.6 timeline auto-hydrate already added)
 * can never silently start clobbering a live session, reorder itself after
 * channel start, or throw when running store-less.
 */
describe('SessionService.restoreActiveSessions — Property 7 preservation (idempotent + ordered)', () => {
  /**
   * Idempotency across the whole domain. For many randomized fleets — a random
   * subset of workspaces pre-activated (via `ensure`) to a SPECIFIC persisted
   * session (frequently an OLDER one, not the latest), plus random extra
   * persisted sessions per workspace — assert that after
   * `restoreActiveSessions()`:
   *   (a) every pre-active workspace KEEPS exactly its session id (never
   *       clobbered by a newer persisted session for the same workspace),
   *   (b) every workspace with persisted sessions but no pre-active one gets its
   *       LATEST persisted session registered, and
   *   (c) a second restore call changes nothing (idempotent across calls).
   */
  it('never clobbers a pre-active session, registers the latest for the rest, across randomized fleets', () => {
    for (let iter = 0; iter < 200; iter++) {
      const rng = makeRng(0xc0de + iter * 7919)
      const bus = new EventBus()

      const seed: SessionEntry[] = []
      // Expected active session id per workspace after restore; undefined means
      // "no persisted session for this workspace → must stay absent".
      const expected = new Map<WorkspaceId, string | undefined>()
      const preActive = new Map<WorkspaceId, string>()
      let clock = 1 // strictly-increasing createdAt → unique ids + an unambiguous "latest"

      for (const ws of WORKSPACE_IDS) {
        const count = randInt(rng, 0, 3) // 0..3 persisted sessions for this workspace
        const ids: Array<{ id: string; createdAt: number }> = []
        for (let i = 0; i < count; i++) {
          const createdAt = clock++
          const id = `ws:${ws}-${createdAt}`
          seed.push({ id, title: `${ws} #${i}`, workspace: ws, createdAt })
          ids.push({ id, createdAt })
        }
        if (count === 0) {
          expected.set(ws, undefined) // nothing persisted → absent after restore
          continue
        }
        const latest = ids.reduce((a, b) => (b.createdAt > a.createdAt ? b : a)).id
        // Pre-activate ~half the eligible workspaces, choosing a RANDOM persisted
        // session (often NOT the latest) so a clobber regression would flip it to
        // `latest` and fail assertion (a).
        if (rng() < 0.5) {
          const chosen = ids[randInt(rng, 0, ids.length - 1)]!.id
          preActive.set(ws, chosen)
          expected.set(ws, chosen)
        } else {
          expected.set(ws, latest)
        }
      }

      const svc = new SessionService(null, bus, makeStore(seed))
      // Simulate sessions that opened BEFORE boot restore (a voice/inbound turn).
      for (const [ws, sid] of preActive) svc.ensure(sid, ws)

      svc.restoreActiveSessions()
      const first: Record<string, string> = Object.fromEntries(
        svc.listState().map((s) => [s.workspace, s.sessionId])
      )

      for (const ws of WORKSPACE_IDS) {
        const want = expected.get(ws)
        if (want === undefined) {
          expect(first[ws], `iter ${iter}: ${ws} should be absent (no persisted session)`).toBeUndefined()
        } else {
          expect(first[ws], `iter ${iter}: ${ws} active session`).toBe(want)
        }
      }
      // (a) restated explicitly: every pre-active id survived verbatim.
      for (const [ws, sid] of preActive) {
        expect(first[ws], `iter ${iter}: pre-active ${ws} was clobbered`).toBe(sid)
      }

      // (c) idempotent across calls: a second restore changes the fleet not at all.
      svc.restoreActiveSessions()
      const second: Record<string, string> = Object.fromEntries(
        svc.listState().map((s) => [s.workspace, s.sessionId])
      )
      expect(second, `iter ${iter}: restore not idempotent across repeated calls`).toEqual(first)
    }
  })

  it('stays a no-op without a store: repeated restore never throws and attaches nothing', () => {
    const svc = new SessionService(null, new EventBus(), null)
    expect(() => {
      svc.restoreActiveSessions()
      svc.restoreActiveSessions() // repeated calls stay safe
    }).not.toThrow()
    expect(svc.listState()).toEqual([])
    expect(svc.activitySnapshot()).toEqual([])
  })

  /**
   * Ordering (Requirement 3.4): restore must run BEFORE the channels start so an
   * inbound Telegram/WhatsApp message finds its session already registered.
   * Behavioral guard — the LifecycleManager runs `post-init` hooks in
   * REGISTRATION order (the mechanism the boot ordering relies on), so an
   * earlier-registered `sessions.restore` provably runs before the channel
   * `start` hooks.
   */
  it('LifecycleManager runs post-init hooks in registration order (restore before channels)', async () => {
    const lifecycle = new LifecycleManager()
    const order: string[] = []
    // Registered in the SAME order createBackend.ts wires them.
    lifecycle.on('post-init', 'sessions.restore', () => { order.push('sessions.restore') })
    lifecycle.on('post-init', 'telegram.start', () => { order.push('telegram.start') })
    lifecycle.on('post-init', 'whatsapp.start', () => { order.push('whatsapp.start') })
    await lifecycle.boot()
    expect(order.indexOf('sessions.restore')).toBeLessThan(order.indexOf('telegram.start'))
    expect(order.indexOf('sessions.restore')).toBeLessThan(order.indexOf('whatsapp.start'))
  })

  /**
   * Ordering (Requirement 3.4), structural guard. Because the LifecycleManager
   * preserves registration order (behavioral test above), the ORDER these hooks
   * are registered in createBackend.ts IS the order they run at boot.
   * `createBackend` builds real Electron windows + a native SQLite db, so it
   * cannot be constructed in the node test env — we assert the wiring's source
   * order instead, which is exactly the ordering half of Requirement 3.4.
   */
  it('registers sessions.restore before telegram/whatsapp start in createBackend.ts (source-order guard)', () => {
    const src = readFileSync(
      fileURLToPath(new URL('../main/backend/createBackend.ts', import.meta.url)),
      'utf8'
    )
    const restoreIdx = src.indexOf("'sessions.restore'")
    const telegramIdx = src.indexOf("'telegram.start'")
    const whatsappIdx = src.indexOf("'whatsapp.start'")
    expect(restoreIdx, 'sessions.restore hook registration not found').toBeGreaterThan(-1)
    expect(telegramIdx, 'telegram.start hook registration not found').toBeGreaterThan(-1)
    expect(whatsappIdx, 'whatsapp.start hook registration not found').toBeGreaterThan(-1)
    expect(restoreIdx, 'sessions.restore must be registered before telegram.start').toBeLessThan(telegramIdx)
    expect(restoreIdx, 'sessions.restore must be registered before whatsapp.start').toBeLessThan(whatsappIdx)
  })
})

/**
 * Coverage for the Telegram session-persistence fix. The desktop channel view
 * must re-surface the ONE continuing conversation authoritatively on mount,
 * regardless of the renderer's created_at-ordered `listRecent`. `restoreWorkspace`
 * resolves the session the BACKEND owns for the workspace (attached active →
 * `latestForWorkspace`, the SAME activity-ordered lookup the bridge resumes
 * with) and emits `session:history` for it — so switching workspaces, or
 * receiving turns on the device while the view was unmounted, never loses the
 * transcript and never appears to "start a new session".
 */
describe('SessionService.restoreWorkspace (Telegram continuity)', () => {
  let bus: EventBus
  beforeEach(() => {
    bus = new EventBus()
  })

  it('emits session:history with the continuing transcript on a cold restore (no prior activation)', () => {
    const transcript: SessionMessage[] = [
      { role: 'user', content: 'hi from the device', createdAt: 10 },
      { role: 'assistant', content: 'hello — I remember our chat', createdAt: 20 }
    ]
    const store = makeStore(
      [{ id: 'ws:telegram-1', title: 'Telegram', workspace: 'telegram', createdAt: 100 }],
      { 'ws:telegram-1': transcript }
    )
    const svc = new SessionService(null, bus, store)
    const histories: Array<{ sessionId: string; messages: SessionMessage[] }> = []
    bus.on('session:history', (sid, msgs) =>
      histories.push({ sessionId: sid as string, messages: msgs as SessionMessage[] })
    )

    const restored = svc.restoreWorkspace('telegram')

    expect(restored).toBe('ws:telegram-1')
    expect(histories).toHaveLength(1)
    expect(histories[0]?.sessionId).toBe('ws:telegram-1')
    expect(histories[0]?.messages).toEqual(transcript)
    // Side effect: the restored session is now the attached active one for the ws.
    expect(svc.listState().find((s) => s.workspace === 'telegram')?.sessionId).toBe('ws:telegram-1')
  })

  it('prefers the attached active session over the persisted latest lookup', () => {
    const store = makeStore(
      [
        { id: 'ws:telegram-old', title: 'old', workspace: 'telegram', createdAt: 100 },
        { id: 'ws:telegram-new', title: 'new', workspace: 'telegram', createdAt: 200 }
      ],
      { 'ws:telegram-old': [{ role: 'user', content: 'older but active', createdAt: 1 }] }
    )
    const svc = new SessionService(null, bus, store)
    // A live turn already attached the OLDER session (what the bridge writes to).
    svc.ensure('ws:telegram-old', 'telegram')
    const histories: string[] = []
    bus.on('session:history', (sid) => histories.push(sid as string))

    const restored = svc.restoreWorkspace('telegram')

    // Restores the ATTACHED session, not the created_at-newer idle one.
    expect(restored).toBe('ws:telegram-old')
    expect(histories).toEqual(['ws:telegram-old'])
  })

  it('returns undefined and emits nothing when the workspace has no session yet', () => {
    const store = makeStore([{ id: 'ws:telegram-1', title: 'T', workspace: 'telegram', createdAt: 1 }])
    const svc = new SessionService(null, bus, store)
    const histories: string[] = []
    bus.on('session:history', (sid) => histories.push(sid as string))

    const restored = svc.restoreWorkspace('code') // nothing persisted for code

    expect(restored).toBeUndefined()
    expect(histories).toEqual([])
  })

  it('no-ops without a store', () => {
    const svc = new SessionService(null, bus, null)
    const histories: string[] = []
    bus.on('session:history', (sid) => histories.push(sid as string))
    expect(svc.restoreWorkspace('telegram')).toBeUndefined()
    expect(histories).toEqual([])
  })
})

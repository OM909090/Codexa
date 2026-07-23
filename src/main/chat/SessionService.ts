import crypto from 'node:crypto'
import { createLogger } from '@shared/logger'
import type { LastTurnUsage, SessionEntry, SessionMessage, SessionStateEntry, UsageStats, UsageSummary } from '@shared/ipc'
import { makeSessionId, WORKSPACE_IDS, type ActivitySnapshot, type AgentEvent, type ChatMessage, type WorkspaceId } from '@shared/types'
import type { IDatabaseService, IEventBus, ISessionService, SessionPersistence } from '../contracts'
import { reportError } from '../core/ErrorReporter'

const log = createLogger('chat:session')

/**
 * How far the in-memory transcript may run ahead of the count we believe was
 * persisted before it is treated as a genuine dual-writer divergence rather
 * than a single in-flight write. Deliberately small: a sustained gap means one
 * or more store writes were lost, which is exactly what defect 1.8 / Property 8
 * wants surfaced — while a lone transient hiccup stays quiet.
 */
const DIVERGENCE_TOLERANCE = 1

type SessionStatus = SessionStateEntry['status']

interface SessionRecord {
  entry: SessionEntry
  messages: SessionMessage[]
  status: SessionStatus
  toolCount: number
  usage: UsageSummary
}

/**
 * Owns chat sessions, their transcripts, and per-workspace status.
 *
 * Persistence is delegated to an injected {@link SessionPersistence} adapter
 * (SQLite repositories) when available; otherwise everything lives in memory.
 * SessionService also subscribes to the agent event stream and records the
 * streamed assistant text + token usage into the active session, and emits
 * `session_status` so the dashboard fleet reflects live activity.
 */
export class SessionService implements ISessionService {
  private readonly records = new Map<string, SessionRecord>()
  private readonly activeByWorkspace = new Map<WorkspaceId, string>()
  private readonly taskSession = new Map<string, string>()
  private usage: UsageSummary = { inputTokens: 0, outputTokens: 0, costUsd: 0 }
  /**
   * Latest human-readable activity per workspace (e.g. the tool the session is
   * currently running), derived ONLY from real agent events — never fabricated.
   * Absent when nothing is actively running for that workspace.
   */
  private readonly activityByWorkspace = new Map<WorkspaceId, string>()
  /**
   * Last-emitted `activity:changed` signature per workspace, so the event fires
   * only when a field the frontend cares about actually changed
   * (debounce-by-change) — never on every internal event tick.
   */
  private readonly lastActivitySig = new Map<WorkspaceId, string>()
  /**
   * Per-session count of messages we BELIEVE landed in the store — incremented
   * only after a store write returns WITHOUT throwing. Compared O(1) against the
   * in-memory transcript length after each dual write to detect a persistence
   * writer that has fallen behind (defect 1.8 / Property 8). Seeded to the
   * in-memory length whenever a record is created/hydrated so a freshly restored
   * session starts perfectly in sync (guards against false positives).
   */
  private readonly expectedPersisted = new Map<string, number>()
  /**
   * Sessions already reported as divergent, so `session.divergence` is surfaced
   * at most once per session — a persistent gap never floods `app:error`.
   */
  private readonly divergenceReported = new Set<string>()

  constructor(
    private readonly db: IDatabaseService | null,
    private readonly bus: IEventBus,
    private readonly store: SessionPersistence | null = null
  ) {
    if (!this.db) log.warn('no database; sessions are in-memory only')
    this.bus.on('agent:event', (ev) => this.record(ev as AgentEvent))
  }

  list(limit: number): SessionEntry[] {
    const safe = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 50
    if (this.store) return this.store.listRecent(safe)
    return Array.from(this.records.values(), (r) => r.entry)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, safe)
  }

  /** Most recent session id for a workspace (used to resume the single
   *  Telegram session across restarts). Scans a generous window so the one
   *  Telegram session is still found after many assistant/code/whatsapp
   *  sessions have accumulated on top of it. */
  latestForWorkspace(workspace: WorkspaceId): string | undefined {
    // Targeted, indexed query when a store is wired — no more pulling 500 rows
    // into JS to scan for the first workspace match. Falls back to the
    // in-memory records when running store-less.
    if (this.store) return this.store.latestForWorkspace(workspace)
    return Array.from(this.records.values(), (r) => r.entry)
      .sort((a, b) => b.createdAt - a.createdAt)
      .find((s) => s.workspace === workspace)?.id
  }

  sessionForConversation(key: string): string | undefined {
    return this.store?.sessionForConversation(key)
  }

  bindConversation(key: string, sessionId: string, workspace: WorkspaceId): void {
    this.store?.bindConversation(key, sessionId, workspace)
  }

  listState(): SessionStateEntry[] {
    const out: SessionStateEntry[] = []
    for (const [workspace, sessionId] of this.activeByWorkspace) {
      const rec = this.records.get(sessionId)
      if (!rec) continue
      out.push({ sessionId, workspace, status: rec.status, title: rec.entry.title, toolCount: rec.toolCount })
    }
    return out
  }

  /**
   * Live per-workspace/channel activity snapshot (fixes S4/S11, defect 1.7):
   * one entry per ACTIVE workspace, derived from the SAME session state
   * `listState()` reads (activeByWorkspace + records) plus the latest agent-
   * event activity. Lets the frontend bind a "what's live and what's it doing"
   * view without polling. For a channel workspace (telegram/whatsapp) `channel`
   * is that workspace id; other workspaces leave it undefined. Nothing is
   * fabricated — `activity` is present only while a real tool is running, and
   * channel HEALTH (connected/degraded/…) is intentionally NOT derived here
   * (that arrives with the channel-health registry, a later task).
   */
  activitySnapshot(): ActivitySnapshot[] {
    const out: ActivitySnapshot[] = []
    for (const [workspace, sessionId] of this.activeByWorkspace) {
      const rec = this.records.get(sessionId)
      if (!rec) continue
      out.push(this.buildActivity(workspace, sessionId, rec))
    }
    return out
  }

  /**
   * Boot-time restore (fixes S4). On a fresh start the in-memory registries are
   * empty, so `listState()` — the frontend's live/fleet snapshot — returns
   * nothing until a new turn runs, and the UI shows no attached session even
   * though the backend has one persisted. This re-registers the most-recent
   * persisted session per workspace as the active one, using {@link ensure}
   * (hydrate-from-store + activate, WITHOUT emitting `session:created`), so a
   * restart never resets memory or spawns a phantom "New session". Idempotent:
   * a workspace that already has an active session (e.g. voice opened it) is
   * left untouched. No-op without a store.
   */
  restoreActiveSessions(): void {
    if (!this.store) return
    for (const workspace of WORKSPACE_IDS) {
      if (this.activeByWorkspace.has(workspace)) continue
      const latest = this.latestForWorkspace(workspace)
      if (latest) this.ensure(latest, workspace)
    }
    // Publish the freshly-restored fleet so any renderer that already mounted
    // (and got an empty snapshot before this ran) reflects the resumed sessions.
    for (const [workspace, sessionId] of this.activeByWorkspace) {
      const rec = this.records.get(sessionId)
      if (!rec) continue
      this.bus.emit('agent:event', {
        type: 'session_status',
        workspace,
        status: rec.status,
        title: rec.entry.title,
        toolCount: rec.toolCount
      } satisfies AgentEvent)
      // Seed the live activity snapshot for any renderer that mounted before
      // this ran (additive; debounced-by-change). The hook also seeds via
      // getActivitySnapshot, so this is belt-and-suspenders, never required.
      this.emitActivity(workspace)
    }
    // Auto-hydrate the VIEWED workspace's restored timeline (fixes S4-residual /
    // defect 1.6, Property 6). The fleet republish above only re-attaches the
    // `session_status` indicators; the visible transcript is rebuilt SOLELY by
    // `session:history` (via ChatService.adoptRestored + useAgentStream). Phase
    // 1 never emitted it here, so the boot view showed an EMPTY conversation
    // until a manual restore click. Emit history for the viewed workspace ONLY
    // — the default the renderer shows on launch (WORKSPACE_IDS[0]) — so we do
    // NOT clobber the desktop renderer's open transcript for a background
    // channel (telegram/whatsapp/code), which keeps only its fleet indicator.
    // Reuses the manual restore's exact hydrate + emit path (emitHistory).
    const viewed: WorkspaceId = 'assistant'
    const viewedSession = this.activeByWorkspace.get(viewed)
    if (viewedSession) this.emitHistory(viewedSession)
  }

  messages(sessionId: string): SessionMessage[] {
    const rec = this.records.get(sessionId)
    if (rec) return [...rec.messages]
    return this.store ? this.store.listMessages(sessionId) : []
  }

  create(workspace: WorkspaceId): { sessionId: string } {
    const sessionId = makeSessionId(workspace, crypto.randomUUID())
    const entry: SessionEntry = { id: sessionId, title: 'New session', workspace, createdAt: Date.now() }
    this.records.set(sessionId, { entry, messages: [], status: 'idle', toolCount: 0, usage: zeroUsage() })
    this.expectedPersisted.set(sessionId, 0)
    this.activeByWorkspace.set(workspace, sessionId)
    this.store?.insertSession({ id: sessionId, title: entry.title, workspace, createdAt: entry.createdAt })
    this.bus.emit('session:created', sessionId)
    return { sessionId }
  }

  ensure(sessionId: string, workspace: WorkspaceId): void {
    if (this.records.has(sessionId)) {
      this.activeByWorkspace.set(workspace, sessionId)
      // Seed the expected-persisted baseline if we somehow don't have one yet,
      // so the divergence check starts in sync with the existing transcript.
      if (!this.expectedPersisted.has(sessionId)) {
        this.expectedPersisted.set(sessionId, this.records.get(sessionId)?.messages.length ?? 0)
      }
      return
    }
    // Hydrate a previously-persisted permanent session (transcript + usage) so
    // it resumes across restarts and never loses its history.
    if (this.store) {
      const entry = this.store.getSession(sessionId)
      if (entry) {
        const messages = this.store.listMessages(sessionId)
        this.records.set(sessionId, {
          entry,
          messages,
          status: 'idle',
          toolCount: 0,
          usage: this.store.getUsage(sessionId)
        })
        // Restored transcript IS the persisted state — start the divergence
        // check perfectly in sync so later appends compare against a true baseline.
        this.expectedPersisted.set(sessionId, messages.length)
        this.activeByWorkspace.set(workspace, sessionId)
        return
      }
    }
    // First run ever: create it with the fixed id. No `session:created` emit —
    // this is a durable, self-managed conversation, not a user "New session".
    const entry: SessionEntry = { id: sessionId, title: 'Voice', workspace, createdAt: Date.now() }
    this.records.set(sessionId, { entry, messages: [], status: 'idle', toolCount: 0, usage: zeroUsage() })
    this.expectedPersisted.set(sessionId, 0)
    this.activeByWorkspace.set(workspace, sessionId)
    this.store?.insertSession({ id: sessionId, title: entry.title, workspace, createdAt: entry.createdAt })
  }

  bindTask(taskId: string, sessionId: string): void {
    this.taskSession.set(taskId, sessionId)
  }

  sessionForTask(taskId: string): string | undefined {
    return this.taskSession.get(taskId)
  }

  /**
   * Persist an orchestrator-produced turn (assistant tool_use turn OR compact
   * tool_result turn) for a running task, including its tool trail in
   * `messages.meta`. This is what lets the agent's ACTIONS + RESULTS — not just
   * its narration — survive a restart, so "continue" resumes exactly where it
   * left off. Always updates the in-memory transcript; persists to the store
   * when one is wired. No-op if the task has no bound session.
   */
  appendForTask(taskId: string, message: ChatMessage): void {
    const sid = this.taskSession.get(taskId)
    if (!sid) return
    const rec = this.records.get(sid)
    const sm: SessionMessage = { role: message.role, content: message.content, createdAt: Date.now() }
    if (message.images && message.images.length > 0) sm.images = message.images
    if (message.reasoning) sm.reasoning = message.reasoning
    if (message.toolUses && message.toolUses.length > 0) sm.toolUses = message.toolUses
    if (message.toolResults && message.toolResults.length > 0) sm.toolResults = message.toolResults
    if (rec) rec.messages.push(sm)
    const meta = buildMeta(message)
    this.persistMessage({
      sessionId: sid,
      role: message.role,
      content: message.content,
      ...(meta ? { meta } : {})
    })
  }

  append(sessionId: string, message: ChatMessage): void {
    const rec = this.records.get(sessionId)
    const msg: SessionMessage = { role: message.role, content: message.content, createdAt: Date.now() }
    if (message.images && message.images.length > 0) msg.images = message.images
    if (rec) {
      rec.messages.push(msg)
      // First user line becomes the session title.
      if (rec.entry.title === 'New session' && message.role === 'user' && message.content.trim()) {
        rec.entry.title = message.content.trim().slice(0, 60)
        this.store?.insertSession({
          id: sessionId,
          title: rec.entry.title,
          workspace: rec.entry.workspace,
          createdAt: rec.entry.createdAt
        })
      }
    }
    const meta = buildMeta(message)
    this.persistMessage({
      sessionId,
      role: message.role,
      content: message.content,
      ...(meta ? { meta } : {})
    })
  }

  /**
   * Permanently delete a session + its messages, from both the in-memory
   * registry and the store. Callers MUST ensure the session is mapped into the
   * knowledge graph first (done in the IPC handler), so nothing the agent
   * learned is lost with the transcript.
   */
  deleteSession(sessionId: string): void {
    this.records.delete(sessionId)
    this.expectedPersisted.delete(sessionId)
    this.divergenceReported.delete(sessionId)
    for (const [workspace, sid] of this.activeByWorkspace) {
      if (sid === sessionId) this.activeByWorkspace.delete(workspace)
    }
    for (const [taskId, sid] of this.taskSession) {
      if (sid === sessionId) this.taskSession.delete(taskId)
    }
    this.store?.deleteSession(sessionId)
    // Tell the rest of the app the session is gone so anything caching its id
    // (ChatService's conversation→session map) can drop it. Without this, a
    // channel bridge (telegram/whatsapp) whose active session was deleted would
    // keep the stale id and, on the next inbound message, try to bind a
    // conversation to a non-existent session row → FOREIGN KEY constraint failed
    // → the bridge silently stops replying.
    this.bus.emit('session:deleted', sessionId)
    log.info('deleted session', sessionId)
  }

  /**
   * Clear a session's transcript (all messages) while KEEPING the session row
   * and its conversation binding. This is how a reused single-session channel
   * (Telegram `/new`) rolls to a fresh conversation WITHOUT spawning a new
   * session id — the durable knowledge has already been mapped into the graph
   * by the caller, so wiping the disposable transcript loses nothing. The
   * in-memory record + divergence baseline are reset in lockstep with the store.
   */
  clearTranscript(sessionId: string): void {
    const rec = this.records.get(sessionId)
    if (rec) rec.messages = []
    this.expectedPersisted.set(sessionId, 0)
    this.divergenceReported.delete(sessionId)
    try {
      this.store?.clearMessages(sessionId)
    } catch (err) {
      log.warn('clearTranscript store write failed', sessionId, err)
    }
    log.info('cleared session transcript', sessionId)
  }

  async restore(sessionId: string): Promise<void> {
    // The manual restore path (a user reopening an old session) is unchanged —
    // it hydrates + emits `session:history` through the shared path below.
    this.emitHistory(sessionId)
  }

  /**
   * Restore a workspace's CONTINUING conversation authoritatively (fixes the
   * Telegram "fresh session on every switch / background turns never surface"
   * bug). Resolves the session the BACKEND actually owns for the workspace —
   * the attached active session if any, else the most-recently-ACTIVE persisted
   * session ({@link latestForWorkspace}, the SAME activity-ordered lookup the
   * Telegram bridge uses to resume) — and emits `session:history` for it via the
   * shared {@link emitHistory} path. This deliberately does NOT depend on the
   * renderer's `listRecent` (created_at) ordering, which diverges from the
   * bridge's activity ordering when more than one channel session row exists and
   * made the desktop view restore the wrong (often empty) session while the bot
   * silently accumulated turns in another.
   *
   * Channel views (Telegram) call this on mount so switching workspaces — or
   * receiving turns on the DEVICE while the view was unmounted — always
   * re-surfaces the one continuing transcript. No-op (returns undefined) when
   * the workspace has no session yet, so a brand-new channel stays cleanly
   * empty. Returns the restored session id for the IPC caller.
   */
  restoreWorkspace(workspace: WorkspaceId): string | undefined {
    const sessionId = this.activeByWorkspace.get(workspace) ?? this.latestForWorkspace(workspace)
    if (!sessionId) return undefined
    this.emitHistory(sessionId)
    return sessionId
  }

  /**
   * Single source of truth for rebuilding a session's visible timeline: hydrate
   * the record (from cache, or the store on a miss so older chats can be
   * reopened), mark it active for its workspace, and emit `session:history` —
   * the ONLY event `ChatService.adoptRestored` + `useAgentStream` use to
   * rebuild the transcript. Reused by BOTH the explicit `restore(sessionId)`
   * (manual restore click) and the boot-time auto-hydrate in
   * {@link restoreActiveSessions}, so there is no duplicated message-loading
   * logic and no second event. Synchronous so a fire-and-forget boot restore
   * emits within the same tick.
   */
  private emitHistory(sessionId: string): void {
    let rec = this.records.get(sessionId)
    // Hydrate from the store on a cache miss so older chats can be reopened.
    if (!rec && this.store) {
      const entry = this.store.getSession(sessionId)
      if (entry) {
        rec = {
          entry,
          messages: this.store.listMessages(sessionId),
          status: 'idle',
          toolCount: 0,
          usage: this.store.getUsage(sessionId)
        }
        this.records.set(sessionId, rec)
        // Hydrated transcript = persisted state; keep the divergence baseline in sync.
        this.expectedPersisted.set(sessionId, rec.messages.length)
      }
    }
    const messages = rec ? [...rec.messages] : []
    if (rec) this.activeByWorkspace.set(rec.entry.workspace, sessionId)
    else log.warn('restore: unknown session', sessionId)
    this.bus.emit('session:history', sessionId, messages)
  }

  /**
   * Second half of a dual write: persist ONE message to the store (when wired),
   * track how many writes we believe landed, then run the O(1) divergence check.
   * The in-memory push (the first half) has already been done by the caller
   * (`append`/`appendForTask`), so at this point the in-memory transcript has
   * already advanced.
   *
   * A store write that throws is caught — NOT rethrown — so a persistence
   * failure cannot cascade into the turn that was mid-persist (same fail-loud-
   * but-never-cascade contract as {@link reportError}). The failure instead
   * leaves the expected-persisted count behind the in-memory count, which
   * {@link checkDivergence} turns into a loud, identifiable diagnostic. This is
   * detect + report ONLY: the message is neither retried nor dropped from memory
   * (defect 1.8 is `harden + repro` — no guess-repair of an unknown divergence).
   */
  private persistMessage(row: { sessionId: string; role: 'user' | 'assistant' | 'system'; content: string; meta?: string }): void {
    if (!this.store) return
    try {
      this.store.insertMessage(row)
      this.expectedPersisted.set(row.sessionId, (this.expectedPersisted.get(row.sessionId) ?? 0) + 1)
    } catch (err) {
      // Swallow (do not cascade); the check below surfaces the resulting skew.
      log.warn('session store write failed', row.sessionId, err)
    }
    this.checkDivergence(row.sessionId)
  }

  /**
   * O(1) post-write consistency check between the two session writers (defect
   * 1.8 / §2.8 / Property 8, harden + repro). Compares the in-memory transcript
   * length to the count we believe was persisted; when the in-memory side has
   * run ahead of the store beyond {@link DIVERGENCE_TOLERANCE} (one or more
   * writes did not land), it reports ONE `session.divergence` AppError naming
   * the offending writer, the session, and the counts — then marks the session
   * so it never floods. It does NOT repair, re-sync, drop, or duplicate
   * anything: an unknown divergence is made diagnosable, not guess-fixed.
   *
   * Cost: the hot path is pure integer bookkeeping (no store scan). The single
   * `listMessages` read below runs at most ONCE per session — only on the branch
   * that has already decided to report — purely to enrich the diagnostic with
   * the store's actual row count, so it adds no per-append cost.
   */
  private checkDivergence(sessionId: string): void {
    if (!this.store) return
    if (this.divergenceReported.has(sessionId)) return
    const rec = this.records.get(sessionId)
    if (!rec) return // nothing in-memory to compare against — skip (no false positive)
    const inMemoryCount = rec.messages.length
    const expected = this.expectedPersisted.get(sessionId) ?? inMemoryCount
    if (inMemoryCount - expected <= DIVERGENCE_TOLERANCE) return // in sync (within slack)
    this.divergenceReported.add(sessionId)
    // Enrich the diagnostic with the store's ACTUAL count (one-time, off the hot
    // path). Never let this read cascade either.
    let storeCount = -1
    try {
      storeCount = this.store.listMessages(sessionId).length
    } catch {
      storeCount = -1
    }
    reportError(this.bus, {
      code: 'session.divergence',
      source: 'session',
      severity: 'warning',
      userMessage: 'A conversation may not have been fully saved; some recent messages could be missing after a restart.',
      // `reportError` derives AppError.technicalDetail from `error` (a string is
      // kept verbatim), so the offending writer + session + both counts land in
      // the surfaced diagnostic.
      error:
        `dual-writer divergence: the persisted store fell behind the in-memory transcript ` +
        `(offending writer = SessionPersistence store) sessionId=${sessionId} ` +
        `inMemoryCount=${inMemoryCount} expectedPersistedCount=${expected}` +
        (storeCount >= 0 ? ` storeCount=${storeCount}` : ''),
      recoverable: true
    })
  }

  usageTotal(): UsageSummary {
    return this.store ? this.store.sumUsage() : { ...this.usage }
  }

  usageForSession(sessionId: string): UsageSummary {
    // Prefer the persisted figure (survives restarts / restore); fall back to
    // the in-memory record when there's no store.
    if (this.store) return this.store.getUsage(sessionId)
    return { ...(this.records.get(sessionId)?.usage ?? zeroUsage()) }
  }

  /**
   * The most recent turn's per-turn token counts for a session, from the
   * persisted usage ledger. This is what the composer context gauge hydrates
   * from when restoring an existing session — the cumulative figure from
   * {@link usageForSession} would wrongly peg the window fill near 100%. Returns
   * zeros when there's no store or the session has no ledger row yet.
   */
  lastTurnUsage(sessionId: string): LastTurnUsage {
    if (this.store) return this.store.lastTurn(sessionId)
    return { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0 }
  }

  /**
   * Persistent, cross-workspace usage stats (all-time totals + monthly buckets
   * with a per-workspace breakdown for the current month). Backed by SQLite so
   * the figures survive restarts; returns zeros when no store is wired.
   */
  usageStats(): UsageStats {
    if (this.store) return this.store.usageStats()
    const zero = zeroUsage()
    const month = localMonthKey(Date.now())
    return {
      allTime: { ...zero },
      currentMonth: { month, inputTokens: 0, outputTokens: 0, costUsd: 0, byWorkspace: [] },
      months: []
    }
  }

  // ── live recording from the agent event stream ─────────────────────────────
  private record(ev: AgentEvent): void {
    if (ev.type === 'session_status') return
    const sid = this.taskSession.get(ev.taskId) ?? this.activeByWorkspace.get(ev.workspace)

    switch (ev.type) {
      case 'started':
        if (sid) this.taskSession.set(ev.taskId, sid)
        this.setStatus(ev.workspace, sid, 'running')
        break
      case 'tool_call': {
        const rec = sid ? this.records.get(sid) : undefined
        if (rec) rec.toolCount += 1
        // The tool the workspace's session is now running IS its live activity
        // (genuine data — the tool name straight off the event). Push it over
        // the activity spine so a "what's it doing" view updates in real time.
        this.activityByWorkspace.set(ev.workspace, ev.name)
        this.emitActivity(ev.workspace)
        break
      }
      case 'usage': {
        this.usage = {
          inputTokens: this.usage.inputTokens + ev.inputTokens,
          outputTokens: this.usage.outputTokens + ev.outputTokens,
          costUsd: (this.usage.costUsd ?? 0) + (ev.costUsd ?? 0)
        }
        // Attribute per-session/persistent usage ONLY to a REAL task→session
        // binding — never the workspace-active fallback. A late `usage` event
        // (e.g. arriving after `done` unbound the task) would otherwise be
        // charged to whatever session is currently active for the workspace,
        // corrupting per-session + monthly figures.
        const boundSid = this.taskSession.get(ev.taskId)
        if (boundSid) {
          const rec = this.records.get(boundSid)
          if (rec) {
            rec.usage = {
              inputTokens: rec.usage.inputTokens + ev.inputTokens,
              outputTokens: rec.usage.outputTokens + ev.outputTokens,
              costUsd: (rec.usage.costUsd ?? 0) + (ev.costUsd ?? 0)
            }
          }
          this.store?.upsertUsage({ sessionId: boundSid, inputTokens: ev.inputTokens, outputTokens: ev.outputTokens, costUsd: ev.costUsd })
          // Also append to the month/workspace ledger so persistent monthly and
          // per-workspace stats can be aggregated later. Keyed by the event's
          // own workspace (not the session's), which is always correct here.
          this.store?.recordUsageEvent({
            sessionId: boundSid,
            workspace: ev.workspace,
            inputTokens: ev.inputTokens,
            outputTokens: ev.outputTokens,
            costUsd: ev.costUsd,
            // Provider-conditional per-call detail (model attribution, cached/
            // reasoning tokens, latency). Present on the enriched usage event;
            // omitted fields record as NULL/0 (back-compat).
            ...(ev.model ? { model: ev.model } : {}),
            ...(typeof ev.cachedTokens === 'number' ? { cachedTokens: ev.cachedTokens } : {}),
            ...(typeof ev.reasoningTokens === 'number' ? { reasoningTokens: ev.reasoningTokens } : {}),
            ...(typeof ev.latencyMs === 'number' ? { latencyMs: ev.latencyMs } : {})
          })
        }
        break
      }
      case 'done': {
        // The assistant turns (narration + tool trail) are persisted by the
        // orchestrator via appendForTask as they happen, so nothing to append
        // here — just unbind the task and update status.
        this.taskSession.delete(ev.taskId)
        // A finished turn is no longer running a tool — clear its live activity
        // BEFORE the status emit so the pushed snapshot reflects idle, not a
        // stale tool name.
        this.activityByWorkspace.delete(ev.workspace)
        this.setStatus(ev.workspace, sid, ev.reason === 'error' ? 'error' : 'idle')
        break
      }
      default:
        break
    }
  }

  private setStatus(workspace: WorkspaceId, sid: string | undefined, status: SessionStatus): void {
    const rec = sid ? this.records.get(sid) : undefined
    if (rec) rec.status = status
    this.bus.emit('agent:event', {
      type: 'session_status',
      workspace,
      status,
      title: rec?.entry.title,
      toolCount: rec?.toolCount ?? 0
    } satisfies AgentEvent)
    // Mirror the status change onto the live activity snapshot spine (additive
    // to the session_status emit above; debounced-by-change so it only fires
    // when the snapshot really changed).
    this.emitActivity(workspace)
  }

  /** Build the {@link ActivitySnapshot} for one workspace's active session. */
  private buildActivity(workspace: WorkspaceId, sessionId: string, rec: SessionRecord): ActivitySnapshot {
    return {
      workspace,
      sessionId,
      status: rec.status,
      title: rec.entry.title,
      activity: this.activityByWorkspace.get(workspace),
      channel: workspace === 'telegram' || workspace === 'whatsapp' ? workspace : undefined,
      updatedAt: Date.now()
    }
  }

  /**
   * Emit `activity:changed` for a workspace over the existing bus/fanout spine,
   * but ONLY when the snapshot's meaningful fields (session/status/title/
   * activity/channel) actually changed since the last emit — so a burst of
   * internal events never floods the renderer. No-op when the workspace has no
   * active session to describe. `updatedAt` is deliberately excluded from the
   * change check so its per-emit timestamp can't defeat the debounce.
   */
  private emitActivity(workspace: WorkspaceId): void {
    const sessionId = this.activeByWorkspace.get(workspace)
    const rec = sessionId ? this.records.get(sessionId) : undefined
    if (!sessionId || !rec) return
    const snap = this.buildActivity(workspace, sessionId, rec)
    const sig = `${snap.sessionId}|${snap.status}|${snap.title ?? ''}|${snap.activity ?? ''}|${snap.channel ?? ''}`
    if (this.lastActivitySig.get(workspace) === sig) return
    this.lastActivitySig.set(workspace, sig)
    this.bus.emit('activity:changed', snap)
  }
}

function zeroUsage(): UsageSummary {
  return { inputTokens: 0, outputTokens: 0, costUsd: 0 }
}

/**
 * JSON tool trail for the `messages.meta` column: an assistant turn carries the
 * `toolUses` it requested; a user turn carries the compact `toolResults`.
 * Returns undefined for plain-text turns (stored as NULL meta → back-compat).
 */
function buildMeta(message: ChatMessage): string | undefined {
  const meta: {
    images?: ChatMessage['images']
    reasoning?: ChatMessage['reasoning']
    toolUses?: ChatMessage['toolUses']
    toolResults?: ChatMessage['toolResults']
  } = {}
  if (message.images && message.images.length > 0) meta.images = message.images
  if (message.reasoning) meta.reasoning = message.reasoning
  if (message.toolUses && message.toolUses.length > 0) meta.toolUses = message.toolUses
  if (message.toolResults && message.toolResults.length > 0) meta.toolResults = message.toolResults
  return meta.images || meta.reasoning || meta.toolUses || meta.toolResults ? JSON.stringify(meta) : undefined
}

/** Local `YYYY-MM` key for a timestamp (used only for the empty-store fallback). */
function localMonthKey(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${`${d.getMonth() + 1}`.padStart(2, '0')}`
}

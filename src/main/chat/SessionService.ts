import crypto from 'node:crypto'
import { createLogger } from '@shared/logger'
import type { LastTurnUsage, SessionEntry, SessionMessage, SessionStateEntry, UsageStats, UsageSummary } from '@shared/ipc'
import { makeSessionId, WORKSPACE_IDS, type ActivitySnapshot, type AgentEvent, type ChatMessage, type WorkspaceId } from '@shared/types'
import type { IDatabaseService, IEventBus, ISessionService, MessageRef, NewSessionOptions, SessionPersistence } from '../contracts'
import { reportError } from '../core/ErrorReporter'
import type { SessionJournal } from './SessionJournal'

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
  /**
   * Optional durable-ingestion hook (see {@link ISessionService.onPersistedTurn}).
   * Set post-construction by the composition root; null/absent ⇒ no-op.
   * Implemented as a plain mutable field (not a constructor param) so the
   * dozens of existing test doubles keep compiling unchanged.
   */
  onPersistedTurn: ISessionService['onPersistedTurn'] = null
  /** Task ids that originated from the hands-free voice island. `appendForTask`
   *  stamps their persisted assistant turns with `source: 'voice-island'` so the
   *  transcript can show which stretch of a conversation was spoken. */
  private readonly islandTasks = new Set<string>()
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
    private readonly store: SessionPersistence | null = null,
    /**
     * Crash-safe append-only history journal. When wired, every persisted
     * message is FIRST written here (durable regardless of the SQLite write), so
     * a swallowed store failure is recoverable: {@link checkDivergence} re-drives
     * the missing tail from the journal into the store instead of only warning.
     * Optional — absent ⇒ the previous detect-only behaviour, so in-memory tests
     * are unaffected and never touch the filesystem.
     */
    private readonly journal: SessionJournal | null = null
  ) {
    if (!this.db) log.warn('no database; sessions are in-memory only')
    this.bus.on('agent:event', (ev) => this.record(ev))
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

  /**
   * The session currently attached to a workspace (what the UI is showing), or
   * undefined. Live in-memory state — updated by `create()`, `ensure()` and every
   * restore — as opposed to {@link latestForWorkspace}'s persisted-recency query.
   */
  activeFor(workspace: WorkspaceId): string | undefined {
    return this.activeByWorkspace.get(workspace)
  }
  /**
   * The workspace that OWNS a session (probe 4 — adoption isolation gate).
   * Reads the live record first, then the durable store; undefined when the
   * session is unknown on both (deleted, or never existed). Pure read — never
   * creates, binds, or mutates. ChatService uses it to refuse adopting a
   * session from another workspace into this conversation (fail-closed).
   */
  workspaceForSession(sessionId: string): WorkspaceId | undefined {
    const live = this.records.get(sessionId)?.entry.workspace
    if (live) return live
    return this.store?.getSession(sessionId)?.workspace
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

  create(workspace: WorkspaceId, opts?: NewSessionOptions): { sessionId: string } {
    const sessionId = makeSessionId(workspace, crypto.randomUUID())
    const parentSessionId = opts?.parentSessionId
    const child = Boolean(parentSessionId)
    const entry: SessionEntry = {
      id: sessionId,
      title: opts?.title?.trim() || 'New session',
      workspace,
      createdAt: Date.now(),
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(opts?.agentId ? { agentId: opts.agentId } : {}),
      ...(opts?.agentRole ? { agentRole: opts.agentRole } : {})
    }
    this.records.set(sessionId, { entry, messages: [], status: 'idle', toolCount: 0, usage: zeroUsage() })
    this.expectedPersisted.set(sessionId, 0)
    // A CHILD session must not become the workspace's active session. That slot
    // drives status, live activity, `listState()` and the usage attribution
    // fallback in `record()` — handing it to a subagent would make the master's
    // own turn report against its helper, and the dashboard would show the
    // workspace running whatever the last-launched subagent was doing.
    if (!child) this.activeByWorkspace.set(workspace, sessionId)
    this.store?.insertSession({
      id: sessionId,
      title: entry.title,
      workspace,
      createdAt: entry.createdAt,
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(opts?.agentId ? { agentId: opts.agentId } : {}),
      ...(opts?.agentRole ? { agentRole: opts.agentRole } : {})
    })
    // `session:created` means "the user started a new conversation" to every
    // listener (ChatService rebinds the workspace and WIPES its memory + todo
    // plan). A subagent's session is not that, so it is announced on its own
    // channel instead — the master's live context must survive its own dispatch.
    if (parentSessionId) this.bus.emit('session:childCreated', sessionId, parentSessionId)
    else this.bus.emit('session:created', sessionId)
    return { sessionId }
  }

  /** The subagent sessions launched by one master session, in dispatch order. */
  listChildren(parentSessionId: string, limit = 64): SessionEntry[] {
    if (this.store) return this.store.listChildren(parentSessionId, limit)
    return Array.from(this.records.values(), (r) => r.entry)
      .filter((e) => e.parentSessionId === parentSessionId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, limit)
  }

  /**
   * The master session a subagent session belongs to, or undefined at top level.
   *
   * Checks the in-memory record first so a just-created child is recognised
   * without a store round-trip, then falls back to the store for a session that
   * existed before this process started.
   */
  parentOf(sessionId: string): string | undefined {
    const cached = this.records.get(sessionId)?.entry.parentSessionId
    if (cached) return cached
    return this.store?.getSession(sessionId)?.parentSessionId
  }

  /** Child session ids from the store, unioned with any not yet persisted. */
  private childSessionIds(parentSessionId: string): string[] {
    const ids = new Set<string>(this.store?.childIds(parentSessionId) ?? [])
    for (const rec of this.records.values()) {
      if (rec.entry.parentSessionId === parentSessionId) ids.add(rec.entry.id)
    }
    return [...ids]
  }

  ensure(sessionId: string, workspace: WorkspaceId, activate = true): void {
    if (this.records.has(sessionId)) {
      if (activate) this.activeByWorkspace.set(workspace, sessionId)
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
        if (activate) this.activeByWorkspace.set(workspace, sessionId)
        return
      }
    }
    // First run ever: create it with the fixed id. No `session:created` emit —
    // this is a durable, self-managed conversation, not a user "New session".
    const entry: SessionEntry = { id: sessionId, title: 'Voice', workspace, createdAt: Date.now() }
    this.records.set(sessionId, { entry, messages: [], status: 'idle', toolCount: 0, usage: zeroUsage() })
    this.expectedPersisted.set(sessionId, 0)
    if (activate) this.activeByWorkspace.set(workspace, sessionId)
    this.store?.insertSession({ id: sessionId, title: entry.title, workspace, createdAt: entry.createdAt })
  }

  bindTask(taskId: string, sessionId: string): void {
    this.taskSession.set(taskId, sessionId)
  }

  sessionForTask(taskId: string): string | undefined {
    return this.taskSession.get(taskId)
  }

  /** Mark a task as a voice-island turn so {@link appendForTask} stamps its
   *  persisted assistant messages with `source: 'voice-island'`. */
  markVoiceIslandTask(taskId: string): void {
    this.islandTasks.add(taskId)
  }

  /**
   * Persist an orchestrator-produced turn (assistant tool_use turn OR compact
   * tool_result turn) for a running task, including its tool trail in
   * `messages.meta`. This is what lets the agent's ACTIONS + RESULTS — not just
   * its narration — survive a restart, so "continue" resumes exactly where it
   * left off. Always updates the in-memory transcript; persists to the store
   * when one is wired. No-op if the task has no bound session.
   */
  appendForTask(taskId: string, message: ChatMessage, sourceOverride?: string): MessageRef | undefined {
    const sid = this.taskSession.get(taskId)
    if (!sid) return undefined
    const source = sourceOverride ?? (this.islandTasks.has(taskId) ? 'voice-island' : undefined)
    const rec = this.records.get(sid)
    const sm: SessionMessage = { role: message.role, content: message.content, createdAt: Date.now() }
    if (message.images && message.images.length > 0) sm.images = message.images
    if (message.reasoning) sm.reasoning = message.reasoning
    if (message.toolUses && message.toolUses.length > 0) sm.toolUses = message.toolUses
    if (message.toolResults && message.toolResults.length > 0) sm.toolResults = message.toolResults
    if (source) sm.source = source
    // The agent run this turn belongs to. The restored timeline is rebuilt
    // from these rows, and the per-generation file REVERT is keyed by exactly
    // this id — without it a reopened session lost the Revert control (the
    // rebuilt task ids were synthetic) and a revert call would target a
    // bogus generation.
    sm.taskId = taskId
    if (rec) rec.messages.push(sm)
    const meta = buildMeta(message, source, taskId)
    const id = this.persistMessage({
      sessionId: sid,
      role: message.role,
      content: message.content,
      ...(meta ? { meta } : {})
    })
    // The row id rides on the in-memory transcript too, so a re-adoption from
    // the live record (not just from the store) can honour the watermark.
    if (id !== undefined) sm.id = id
    return id !== undefined ? { sessionId: sid, id } : undefined
  }

  append(sessionId: string, message: ChatMessage, source?: string): MessageRef | undefined {
    const rec = this.records.get(sessionId)
    const msg: SessionMessage = { role: message.role, content: message.content, createdAt: Date.now() }
    if (message.images && message.images.length > 0) msg.images = message.images
    if (source) msg.source = source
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
    const meta = buildMeta(message, source)
    const id = this.persistMessage({
      sessionId,
      role: message.role,
      content: message.content,
      ...(meta ? { meta } : {})
    })
    if (id !== undefined) msg.id = id
    return id !== undefined ? { sessionId, id } : undefined
  }

  /**
   * Permanently delete a session + its messages, from both the in-memory
   * registry and the store. Callers MUST ensure the session is mapped into the
   * knowledge graph first (done in the IPC handler), so nothing the agent
   * learned is lost with the transcript.
   */
  deleteSession(sessionId: string): void {
    // CASCADE to subagent sessions. `sessions.parent_session_id` could not be
    // declared as a real FK (SQLite cannot ALTER a table to add a constraint
    // without rebuilding it, and rebuilding `sessions` would copy every user's
    // chat history for a nullable pointer), so the cascade lives here — the one
    // place that already owns multi-table session cleanup. Without it, deleting a
    // master would leave its helpers' rows behind, unreachable from any list.
    const children = this.childSessionIds(sessionId)
    for (const child of children) {
      if (child === sessionId) continue // paranoia: never recurse into self
      this.deleteSession(child)
    }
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
    // Drop the durable journal too — the session is gone, so its recovery log
    // should not linger (and its disk space is reclaimed).
    this.journal?.clear(sessionId)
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
   * Durable rename / pin / archive (schema v42). Each writes the store (when
   * one is wired) AND the in-memory record, so the live status and a re-list
   * agree. The stored `title` is NEVER rewritten by a rename — only the
   * display override (`custom_title`) — and an empty title clears the
   * override so the stored title shows again. A store write that throws is
   * caught (same fail-loud-but-never-cascade contract as `persistMessage`):
   * the in-memory record still carries the change for this process, and the
   * renderer falls back to its local metadata on the next list. Unknown
   * sessions are a no-op (the store UPDATE matches no row; the record lookup
   * misses), matching `deleteSession`'s tolerance.
   */
  renameSession(sessionId: string, title: string): void {
    const customTitle = typeof title === 'string' && title.trim() ? title.trim() : null
    const rec = this.records.get(sessionId)
    if (rec) {
      if (customTitle) rec.entry.customTitle = customTitle
      else delete rec.entry.customTitle
    }
    try {
      this.store?.renameSession?.(sessionId, customTitle)
    } catch (err) {
      log.warn('renameSession store write failed', sessionId, err)
    }
  }

  setSessionPinned(sessionId: string, pinned: boolean): void {
    const rec = this.records.get(sessionId)
    if (rec) rec.entry.pinned = pinned
    try {
      this.store?.setSessionPinned?.(sessionId, pinned)
    } catch (err) {
      log.warn('setSessionPinned store write failed', sessionId, err)
    }
  }

  setSessionArchived(sessionId: string, archived: boolean): void {
    const rec = this.records.get(sessionId)
    if (rec) rec.entry.archived = archived
    try {
      this.store?.setSessionArchived?.(sessionId, archived)
    } catch (err) {
      log.warn('setSessionArchived store write failed', sessionId, err)
    }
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
    // The transcript is authoritatively empty now; reset the journal so it
    // rebuilds from fresh appends and its count stays aligned with the store.
    this.journal?.clear(sessionId)
    log.info('cleared session transcript', sessionId)
  }

  /**
   * Truncate a session's transcript to its first `index` messages — dropping the
   * message at `index` and everything after it — while KEEPING the session row
   * and its binding. The durable half of a conversation REVERT.
   *
   * Mirrors {@link clearTranscript}'s divergence bookkeeping (the persisted count
   * is reset to the surviving length in lockstep with the store delete), removes
   * the newest N rows from the store, then re-emits `session:history` with the
   * surviving prefix so every open view rebuilds to it. Returns the surviving
   * prefix so the caller (ChatService) can rebuild the live memory window from it.
   */
  truncateAfter(sessionId: string, index: number): SessionMessage[] {
    const rec = this.records.get(sessionId)
    const current = rec ? rec.messages : (this.store?.listMessages(sessionId) ?? [])
    const keep = Math.max(0, Math.min(Math.floor(index), current.length))
    const removeCount = current.length - keep
    const surviving = current.slice(0, keep)
    if (removeCount <= 0) return surviving
    if (rec) rec.messages = surviving
    // Persisted count is now the surviving length — keep the divergence detector
    // in sync so this truncation never trips a false `session.divergence`.
    this.expectedPersisted.set(sessionId, surviving.length)
    this.divergenceReported.delete(sessionId)
    try {
      this.store?.deleteMessagesFromEnd?.(sessionId, removeCount)
    } catch (err) {
      log.warn('truncateAfter store write failed', sessionId, err)
    }
    // The store is now authoritatively truncated to the surviving prefix. Reset
    // the journal so its recovery log doesn't still describe the reverted turns
    // (the surviving prefix remains safely persisted in the store).
    this.journal?.clear(sessionId)
    // Rebuild every open timeline to the surviving prefix (same event the manual
    // restore + boot hydrate use). The reason matters: a normal restore MERGES
    // persisted rows with the live cache, while a revert must REPLACE it — else
    // the reverted turn survives in memory and reappears in the chat.
    this.bus.emit('session:history', sessionId, [...surviving], 'revert')
    log.info('truncated session transcript', { sessionId, keep, removed: removeCount })
    return surviving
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
  /**
   * Fire the unified-ingestion hook with the exact persisted row. Never throws:
   * ingestion is best-effort and must not break persistence (durability of the
   * transcript outranks the index). Shared by the stored and store-less paths.
   */
  private firePersistedHook(
    row: { sessionId: string; role: 'user' | 'assistant' | 'system'; content: string; meta?: string },
    id: number | undefined
  ): void {
    const hook = this.onPersistedTurn
    if (!hook) return
    try {
      hook({
        sessionId: row.sessionId,
        role: row.role,
        content: row.content,
        ...(row.meta ? { meta: row.meta } : {}),
        ...(typeof id === 'number' && id > 0 ? { messageId: id } : {}),
      })
    } catch {
      // Swallowed by design.
    }
  }

  private persistMessage(row: { sessionId: string; role: 'user' | 'assistant' | 'system'; content: string; meta?: string }): number | undefined {
    // DURABILITY FIRST: append to the crash-safe journal BEFORE the store write.
    // This does not depend on SQLite succeeding, so even if every store attempt
    // below fails, the message survives a restart and can be re-driven into the
    // store by `checkDivergence`. No-op when no journal is wired (tests).
    this.journal?.append(row)

    if (!this.store) {
      // Store-less (tests / in-memory mode): the transcript row above IS the
      // record. Fire the ingestion hook so the archive path is identical —
      // ingestion.archive() writes to its OWN durable store when a db exists.
      this.firePersistedHook(row, undefined)
      return undefined
    }
    let persisted = false
    let id: number | undefined
    const rowId = (v: number | void): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined
    try {
      id = rowId(this.store.insertMessage(row))
      persisted = true
    } catch (err) {
      // Do not cascade into the running turn. Try ONCE more — the dominant real
      // failure is a transient SQLite busy/lock, which a single retry clears —
      // before falling back to the journal-backed self-heal in checkDivergence.
      log.warn('session store write failed; retrying once', row.sessionId, err)
      try {
        id = rowId(this.store.insertMessage(row))
        persisted = true
      } catch (err2) {
        log.warn('session store write failed after retry', row.sessionId, err2)
      }
    }
    if (persisted) {
      this.expectedPersisted.set(row.sessionId, (this.expectedPersisted.get(row.sessionId) ?? 0) + 1)
    }
    // UNIFIED INGESTION HOOK (§4): after the durable write, hand the exact
    // persisted row to the ingestion coordinator (archive-first, synchronous).
    // Fires for every text path that reaches this choke point — desktop,
    // Telegram, voice, browser, CUA, calls, scheduler — covering E2–E14.
    // WhatsApp's store path is separate (see WhatsAppBridge.emitMessage).
    this.firePersistedHook(row, id)
    this.checkDivergence(row.sessionId)
    return id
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

    // SELF-HEAL before warning: the durable journal holds every message in order,
    // so re-drive the store's missing suffix from it. This turns "detect + warn"
    // into "detect + repair", which is the whole point of the journal — a
    // swallowed store write is no longer permanent data loss. Only if the repair
    // cannot bring the store back in sync do we fall through to the diagnostic.
    if (this.repairFromJournal(sessionId)) return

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

  /**
   * Self-heal a store that has fallen behind the in-memory transcript by
   * re-driving its MISSING SUFFIX from the durable journal.
   *
   * Aligns by COUNT against the store's real row count (not the believed-expected
   * counter): the journal is the full ordered log, so `journal[storeCount..]` is
   * exactly the suffix the store is missing. Re-inserting it is duplicate-free
   * for the realistic failure (a contiguous tail of writes that threw) and, in
   * every case, resyncs `expectedPersisted` to the store's true count so the
   * detector reflects reality afterward. Returns true when the store is brought
   * back within tolerance. No-op (false) without a journal, so the previous
   * detect-only path is preserved when none is wired.
   */
  private repairFromJournal(sessionId: string): boolean {
    if (!this.store || !this.journal) return false
    const rec = this.records.get(sessionId)
    if (!rec) return false
    let storeCount: number
    try {
      storeCount = this.store.listMessages(sessionId).length
    } catch (err) {
      log.warn('divergence repair: store read failed', sessionId, err)
      return false
    }
    const target = rec.messages.length
    const journalRows = this.journal.readAll(sessionId)

    // The journal has the missing suffix — re-insert everything past the store's
    // current count. If the journal is not actually ahead of the store (e.g. it
    // was cleared by a revert), there is nothing to replay; just resync the
    // counter so a stale `expectedPersisted` stops tripping the detector.
    let inserted = 0
    if (journalRows.length > storeCount) {
      for (const jr of journalRows.slice(storeCount)) {
        try {
          this.store.insertMessage({ sessionId, role: jr.role, content: jr.content, ...(jr.meta ? { meta: jr.meta } : {}) })
          inserted++
        } catch (err) {
          log.warn('divergence repair: re-insert failed', sessionId, err)
          break
        }
      }
    }
    const newCount = storeCount + inserted
    this.expectedPersisted.set(sessionId, newCount)
    const ok = newCount >= target - DIVERGENCE_TOLERANCE
    if (ok) {
      this.divergenceReported.delete(sessionId)
      if (inserted > 0) {
        log.info('session persistence self-healed from journal', { sessionId, storeCount, inserted, target })
      }
    }
    return ok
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
    // A migrated session's handover is a WORKSPACE-level event (it carries no
    // task): it is context that was injected, not a turn of the conversation,
    // so none of the per-task bookkeeping below applies to it.
    if (ev.type === 'migrated_session') return
    // Per-session attribution comes ONLY from the task→session binding made at
    // turn start (ChatService.bindTask + the `started` handler below) — NEVER
    // from the workspace-active session. The active session is workspace-global
    // while assistant/code multiplex several sessions, so falling back to
    // it attributed one session's tool counts, titles and error states to
    // whichever session happened to be active: a background run in session A
    // incremented session B's toolCount and flipped B's status. An event for an
    // unknown task still drives the workspace-level liveness below (activity +
    // status emit), it just never mutates a session it cannot name.
    const sid = this.taskSession.get(ev.taskId)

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
        // One exception: the compaction SUMMARIZER of a voice turn runs detached
        // and can land after `done` unbound the task. Its event carries the
        // session it was captured for explicitly, so it is still charged to that
        // session (never to a guessed active one).
        const boundSid =
          this.taskSession.get(ev.taskId) ?? (ev.purpose && ev.sessionId ? ev.sessionId : undefined)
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
            ...(typeof ev.latencyMs === 'number' ? { latencyMs: ev.latencyMs } : {}),
            ...(ev.purpose ? { purpose: ev.purpose } : {})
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
        // EVERY abnormal stop is an error, not just the one literally named
        // 'error'. Checking `reason === 'error'` alone reported
        // `context_exhausted`, `rate_limited`, `tool_failure`, `model_error` and
        // `crashed` as a clean `idle` — so a turn that died because it ran out of
        // context or the provider rejected it looked, in the session list, exactly
        // like one that finished successfully.
        //
        // `cancelled` and `max_steps` stay idle on purpose: the user stopped it, or
        // it hit its own configured ceiling. Neither is a failure of the system.
        const failed = ev.reason !== 'end_turn' && ev.reason !== 'cancelled' && ev.reason !== 'max_steps'
        this.setStatus(ev.workspace, sid, failed ? 'error' : 'idle')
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
function buildMeta(message: ChatMessage, source?: string, taskId?: string): string | undefined {
  const meta: {
    images?: ChatMessage['images']
    reasoning?: ChatMessage['reasoning']
    toolUses?: ChatMessage['toolUses']
    toolResults?: ChatMessage['toolResults']
    source?: string
    taskId?: string
  } = {}
  if (message.images && message.images.length > 0) meta.images = message.images
  if (message.reasoning) meta.reasoning = message.reasoning
  if (message.toolUses && message.toolUses.length > 0) meta.toolUses = message.toolUses
  if (message.toolResults && message.toolResults.length > 0) meta.toolResults = message.toolResults
  if (source) meta.source = source
  // The agent run this turn belongs to — the id the per-generation revert is
  // keyed by, so a restored transcript stays addressable.
  if (taskId) meta.taskId = taskId
  return meta.images || meta.reasoning || meta.toolUses || meta.toolResults || meta.source || meta.taskId
    ? JSON.stringify(meta)
    : undefined
}

/** Local `YYYY-MM` key for a timestamp (used only for the empty-store fallback). */
function localMonthKey(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${`${d.getMonth() + 1}`.padStart(2, '0')}`
}

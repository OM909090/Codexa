import crypto from 'node:crypto'
import { createLogger } from '@shared/logger'
import type { SessionEntry, SessionMessage, SessionStateEntry, UsageStats, UsageSummary } from '@shared/ipc'
import { makeSessionId, type AgentEvent, type ChatMessage, type WorkspaceId } from '@shared/types'
import type { IDatabaseService, IEventBus, ISessionService, SessionPersistence } from '../contracts'

const log = createLogger('chat:session')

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

  listState(): SessionStateEntry[] {
    const out: SessionStateEntry[] = []
    for (const [workspace, sessionId] of this.activeByWorkspace) {
      const rec = this.records.get(sessionId)
      if (!rec) continue
      out.push({ sessionId, workspace, status: rec.status, title: rec.entry.title, toolCount: rec.toolCount })
    }
    return out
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
    this.activeByWorkspace.set(workspace, sessionId)
    this.store?.insertSession({ id: sessionId, title: entry.title, workspace, createdAt: entry.createdAt })
    this.bus.emit('session:created', sessionId)
    return { sessionId }
  }

  ensure(sessionId: string, workspace: WorkspaceId): void {
    if (this.records.has(sessionId)) {
      this.activeByWorkspace.set(workspace, sessionId)
      return
    }
    // Hydrate a previously-persisted permanent session (transcript + usage) so
    // it resumes across restarts and never loses its history.
    if (this.store) {
      const entry = this.store.getSession(sessionId)
      if (entry) {
        this.records.set(sessionId, {
          entry,
          messages: this.store.listMessages(sessionId),
          status: 'idle',
          toolCount: 0,
          usage: this.store.getUsage(sessionId)
        })
        this.activeByWorkspace.set(workspace, sessionId)
        return
      }
    }
    // First run ever: create it with the fixed id. No `session:created` emit —
    // this is a durable, self-managed conversation, not a user "New session".
    const entry: SessionEntry = { id: sessionId, title: 'Voice', workspace, createdAt: Date.now() }
    this.records.set(sessionId, { entry, messages: [], status: 'idle', toolCount: 0, usage: zeroUsage() })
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
    if (message.toolUses && message.toolUses.length > 0) sm.toolUses = message.toolUses
    if (message.toolResults && message.toolResults.length > 0) sm.toolResults = message.toolResults
    if (rec) rec.messages.push(sm)
    const meta = buildMeta(message)
    this.store?.insertMessage({
      sessionId: sid,
      role: message.role,
      content: message.content,
      ...(meta ? { meta } : {})
    })
  }

  append(sessionId: string, message: ChatMessage): void {
    const rec = this.records.get(sessionId)
    const msg: SessionMessage = { role: message.role, content: message.content, createdAt: Date.now() }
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
    this.store?.insertMessage({ sessionId, role: message.role, content: message.content })
  }

  async restore(sessionId: string): Promise<void> {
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
      }
    }
    const messages = rec ? [...rec.messages] : []
    if (rec) this.activeByWorkspace.set(rec.entry.workspace, sessionId)
    else log.warn('restore: unknown session', sessionId)
    this.bus.emit('session:history', sessionId, messages)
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
            costUsd: ev.costUsd
          })
        }
        break
      }
      case 'done': {
        // The assistant turns (narration + tool trail) are persisted by the
        // orchestrator via appendForTask as they happen, so nothing to append
        // here — just unbind the task and update status.
        this.taskSession.delete(ev.taskId)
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
  const meta: { toolUses?: ChatMessage['toolUses']; toolResults?: ChatMessage['toolResults'] } = {}
  if (message.toolUses && message.toolUses.length > 0) meta.toolUses = message.toolUses
  if (message.toolResults && message.toolResults.length > 0) meta.toolResults = message.toolResults
  return meta.toolUses || meta.toolResults ? JSON.stringify(meta) : undefined
}

/** Local `YYYY-MM` key for a timestamp (used only for the empty-store fallback). */
function localMonthKey(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${`${d.getMonth() + 1}`.padStart(2, '0')}`
}

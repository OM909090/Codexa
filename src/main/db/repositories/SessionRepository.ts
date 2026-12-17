import type { Statement } from 'better-sqlite3'
import type { SessionEntry } from '@shared/ipc'
import { isWorkspaceId, type WorkspaceId, type PlatformId } from '@shared/types'
import type { DatabaseService } from '../../core/DatabaseService'

/** Row shape as stored in the `sessions` table. */
interface SessionRow {
  id: string
  title: string | null
  workspace: string | null
  platform: string | null
  created_at: number | null
  parent_session_id: string | null
  agent_id: string | null
  agent_role: string | null
  /** Display-only rename (schema v42). NULL = no override; the agent's
   *  auto-titling writes `title`, never this column. */
  custom_title: string | null
  /** 0/1 pin + archive flags (schema v42). NULL on pre-v42 rows reads as 0. */
  pinned: number | null
  archived: number | null
}

export interface NewSession {
  id: string
  title: string
  workspace: WorkspaceId
  platform?: PlatformId
  createdAt?: number
  /** Parent session id — set only for a subagent's nested session. */
  parentSessionId?: string
  agentId?: string
  agentRole?: string
}

/** Columns every read returns, so `toEntry` always has what it needs. */
const COLUMNS = 'id, title, workspace, platform, created_at, parent_session_id, agent_id, agent_role, custom_title, pinned, archived'

/**
 * Thin prepared-statement wrapper over the `sessions` table. All statements are
 * prepared once against the shared connection from {@link DatabaseService}.
 */
export class SessionRepository {
  private readonly insertStmt: Statement
  private readonly listRecentStmt: Statement
  private readonly getStmt: Statement
  private readonly latestForWorkspaceStmt: Statement
  private readonly sessionForConversationStmt: Statement
  private readonly bindConversationStmt: Statement
  private readonly deleteStmt: Statement
  private readonly listChildrenStmt: Statement
  private readonly childIdsStmt: Statement
  private readonly renameStmt: Statement
  private readonly setPinnedStmt: Statement
  private readonly setArchivedStmt: Statement
  private readonly conversationForSessionStmt: Statement
  private readonly listConversationSessionsStmt: Statement
  private readonly setTitleStmt: Statement

  constructor(db: DatabaseService) {
    this.insertStmt = db.raw.prepare(
      `INSERT INTO sessions (id, title, workspace, platform, created_at, parent_session_id, agent_id, agent_role)
       VALUES (@id, @title, @workspace, @platform, @createdAt, @parentSessionId, @agentId, @agentRole)
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title,
         workspace = excluded.workspace,
         -- Don't clobber a stored platform with NULL: callers that only update
         -- the title (SessionService.append) pass platform=null, which would
         -- otherwise wipe a previously-tagged session's platform.
         platform = COALESCE(excluded.platform, sessions.platform),
         -- Same reasoning for the parent link and agent identity: a title-only
         -- re-insert must not orphan a child session from its master.
         parent_session_id = COALESCE(excluded.parent_session_id, sessions.parent_session_id),
         agent_id = COALESCE(excluded.agent_id, sessions.agent_id),
         agent_role = COALESCE(excluded.agent_role, sessions.agent_role)`
    )
    // TOP-LEVEL ONLY. Subagent sessions are reached by drilling into the master
    // that launched them; listing them here would put twenty helper rows in the
    // sidebar for one piece of work and bury the conversation the user started.
    this.listRecentStmt = db.raw.prepare(
      `SELECT ${COLUMNS}
       FROM sessions
       WHERE parent_session_id IS NULL
       ORDER BY created_at DESC
       LIMIT ?`
    )
    this.getStmt = db.raw.prepare(`SELECT ${COLUMNS} FROM sessions WHERE id = ?`)
    // A master's subagents, oldest first — this is dispatch order, which is the
    // order the master reasoned about them in.
    this.listChildrenStmt = db.raw.prepare(
      `SELECT ${COLUMNS}
       FROM sessions
       WHERE parent_session_id = ?
       ORDER BY created_at ASC
       LIMIT ?`
    )
    this.childIdsStmt = db.raw.prepare(`SELECT id FROM sessions WHERE parent_session_id = ?`)
    // "Most recently ACTIVE session in this workspace" — ordered by the latest
    // message time (falling back to created_at for an empty session), NOT by
    // created_at alone. A permanent session (e.g. the voice session) is created
    // once with an old timestamp but used continuously; ordering by created_at
    // wrongly buried it beneath newer-but-idle sessions, so the workspace
    // resumed the wrong session after restart. Activity-based ordering makes the
    // session the user was actually last working in the one that resumes.
    //
    // Restricted to top-level sessions. A subagent typically writes far more
    // turns, far faster, than the master supervising it, so without the
    // `parent_session_id IS NULL` guard the activity ordering would hand the
    // workspace's "resume this" slot to a helper agent — the user would reopen
    // the app inside a subagent's transcript instead of their own conversation.
    this.latestForWorkspaceStmt = db.raw.prepare(
      `SELECT s.id AS id
       FROM sessions s
       WHERE s.workspace = ? AND s.parent_session_id IS NULL
       ORDER BY COALESCE((SELECT MAX(m.created_at) FROM messages m WHERE m.session_id = s.id), s.created_at) DESC
       LIMIT 1`
    )
    this.sessionForConversationStmt = db.raw.prepare(
      `SELECT session_id AS sessionId
       FROM conversation_sessions
       WHERE conversation_key = ?`
    )
    this.bindConversationStmt = db.raw.prepare(
      `INSERT INTO conversation_sessions (conversation_key, session_id, workspace, updated_at)
       VALUES (@key, @sessionId, @workspace, @updatedAt)
       ON CONFLICT(conversation_key) DO UPDATE SET
         session_id = excluded.session_id,
         workspace = excluded.workspace,
         updated_at = excluded.updated_at`
    )
    this.deleteStmt = db.raw.prepare(`DELETE FROM sessions WHERE id = ?`)
    // Session metadata (schema v42). Plain UPDATEs: they touch ONLY their own
    // column, so a rename never disturbs pin/archive state and vice versa —
    // and the `insert` upsert above deliberately does NOT mention these
    // columns, so a title-only re-insert (auto-titling) can never clobber them.
    this.renameStmt = db.raw.prepare(`UPDATE sessions SET custom_title = ? WHERE id = ?`)
    this.setPinnedStmt = db.raw.prepare(`UPDATE sessions SET pinned = ? WHERE id = ?`)
    this.setArchivedStmt = db.raw.prepare(`UPDATE sessions SET archived = ? WHERE id = ?`)
    this.conversationForSessionStmt = db.raw.prepare(
      `SELECT conversation_key AS conversationKey
       FROM conversation_sessions
       WHERE session_id = ?
       ORDER BY updated_at DESC
       LIMIT 1`
    )
    // Sessions bound under a conversation-key prefix for ONE workspace (e.g.
    // all WhatsApp master sessions under `whatsapp#wa-master`), newest message
    // activity first. `substr` avoids LIKE escaping surprises on prefixes.
    this.listConversationSessionsStmt = db.raw.prepare(
      `SELECT cs.conversation_key AS conversationKey, cs.session_id AS sessionId,
              cs.workspace AS conversationWorkspace, cs.updated_at AS updatedAt,
              (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS messageCount,
              COALESCE((SELECT MAX(m.created_at) FROM messages m WHERE m.session_id = s.id), s.created_at) AS lastActivityAt,
              s.id, s.title, s.workspace, s.platform, s.created_at, s.parent_session_id, s.agent_id, s.agent_role, s.custom_title, s.pinned, s.archived
       FROM conversation_sessions cs
       JOIN sessions s ON s.id = cs.session_id
       WHERE cs.workspace = ? AND substr(cs.conversation_key, 1, ?) = ?
       ORDER BY lastActivityAt DESC, cs.updated_at DESC`
    )
    this.setTitleStmt = db.raw.prepare(`UPDATE sessions SET title = ? WHERE id = ?`)
  }

  insert(session: NewSession): void {
    this.insertStmt.run({
      id: session.id,
      title: session.title,
      workspace: session.workspace,
      platform: session.platform ?? null,
      createdAt: session.createdAt ?? Date.now(),
      parentSessionId: session.parentSessionId ?? null,
      agentId: session.agentId ?? null,
      agentRole: session.agentRole ?? null
    })
  }

  /** Top-level sessions only — subagent sessions are reached through their parent. */
  listRecent(limit = 50): SessionEntry[] {
    const rows = this.listRecentStmt.all(limit) as SessionRow[]
    return rows.map(toEntry)
  }

  /** The subagent sessions launched by one master session, in dispatch order. */
  listChildren(parentSessionId: string, limit = 64): SessionEntry[] {
    const rows = this.listChildrenStmt.all(parentSessionId, limit) as SessionRow[]
    return rows.map(toEntry)
  }

  /** Ids of every child session, for cascading a parent's deletion. */
  childIds(parentSessionId: string): string[] {
    return (this.childIdsStmt.all(parentSessionId) as Array<{ id: string }>).map((r) => r.id)
  }

  get(id: string): SessionEntry | undefined {
    const row = this.getStmt.get(id) as SessionRow | undefined
    return row ? toEntry(row) : undefined
  }

  /** Most recently ACTIVE session id for a workspace (or undefined if none). */
  latestForWorkspace(workspace: WorkspaceId): string | undefined {
    const row = this.latestForWorkspaceStmt.get(workspace) as { id: string } | undefined
    return row?.id
  }

  sessionForConversation(key: string): string | undefined {
    const row = this.sessionForConversationStmt.get(key) as { sessionId: string } | undefined
    return row?.sessionId
  }

  bindConversation(key: string, sessionId: string, workspace: WorkspaceId): void {
    this.bindConversationStmt.run({ key, sessionId, workspace, updatedAt: Date.now() })
  }

  conversationForSession(sessionId: string): string | undefined {
    const row = this.conversationForSessionStmt.get(sessionId) as { conversationKey: string } | undefined
    return row?.conversationKey
  }

  listConversationSessions(
    workspace: WorkspaceId,
    keyPrefix: string
  ): Array<{
    conversationKey: string
    sessionId: string
    workspace: WorkspaceId
    updatedAt: number
    messageCount: number
    lastActivityAt: number
    session: SessionEntry
  }> {
    if (!keyPrefix) return []
    type Row = SessionRow & {
      conversationKey: string
      sessionId: string
      conversationWorkspace: string | null
      updatedAt: number | null
      messageCount: number | null
      lastActivityAt: number | null
    }
    const rows = this.listConversationSessionsStmt.all(workspace, keyPrefix.length, keyPrefix) as Row[]
    return rows.map((row) => ({
      conversationKey: row.conversationKey,
      sessionId: row.sessionId,
      workspace: isWorkspaceId(row.conversationWorkspace) ? row.conversationWorkspace : workspace,
      updatedAt: row.updatedAt ?? row.created_at ?? 0,
      messageCount: row.messageCount ?? 0,
      lastActivityAt: row.lastActivityAt ?? row.created_at ?? 0,
      session: toEntry(row)
    }))
  }

  setTitle(id: string, title: string): void {
    this.setTitleStmt.run(title, id)
  }

  /** Delete a session row. Message rows are removed separately (MessageRepository). */
  delete(id: string): void {
    this.deleteStmt.run(id)
  }

  /**
   * Set the display-only rename for a session. `null` (or an empty title)
   * clears the override so the session shows its stored `title` again.
   * Never touches `title` itself — the agent's auto-titling keeps working on
   * the underlying title while the owner's rename survives it.
   */
  rename(id: string, customTitle: string | null): void {
    const title = typeof customTitle === 'string' && customTitle.trim() ? customTitle.trim() : null
    this.renameStmt.run(title, id)
  }

  /** Set the pin flag for a session (1 = pinned, 0 = not pinned). */
  setPinned(id: string, pinned: boolean): void {
    this.setPinnedStmt.run(pinned ? 1 : 0, id)
  }

  /** Set the archive flag for a session (1 = archived, 0 = not archived). */
  setArchived(id: string, archived: boolean): void {
    this.setArchivedStmt.run(archived ? 1 : 0, id)
  }
}

function toEntry(row: SessionRow): SessionEntry {
  return {
    id: row.id,
    title: row.title ?? '',
    workspace: isWorkspaceId(row.workspace) ? row.workspace : 'assistant',
    platform: (row.platform as PlatformId | null) ?? undefined,
    createdAt: row.created_at ?? 0,
    ...(row.parent_session_id ? { parentSessionId: row.parent_session_id } : {}),
    ...(row.agent_id ? { agentId: row.agent_id } : {}),
    ...(row.agent_role ? { agentRole: row.agent_role } : {}),
    // Session metadata (schema v42). `pinned` / `archived` are emitted
    // whenever the row carries a definite value (true AND false): the
    // renderer merges backend fields over its local fallback, so an explicit
    // backend `false` must be able to clear a stale local `true` — emitting
    // only `true` would make an unpin/unarchive never stick in the UI.
    // NULL (a row read before the v42 migration ran) is omitted, so the
    // local fallback still applies for it.
    ...(row.custom_title ? { customTitle: row.custom_title } : {}),
    ...(row.pinned === null ? {} : { pinned: row.pinned === 1 }),
    ...(row.archived === null ? {} : { archived: row.archived === 1 })
  }
}

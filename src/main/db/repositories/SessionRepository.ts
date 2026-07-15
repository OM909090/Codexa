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
}

export interface NewSession {
  id: string
  title: string
  workspace: WorkspaceId
  platform?: PlatformId
  createdAt?: number
}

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

  constructor(db: DatabaseService) {
    this.insertStmt = db.raw.prepare(
      `INSERT INTO sessions (id, title, workspace, platform, created_at)
       VALUES (@id, @title, @workspace, @platform, @createdAt)
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title,
         workspace = excluded.workspace,
         -- Don't clobber a stored platform with NULL: callers that only update
         -- the title (SessionService.append) pass platform=null, which would
         -- otherwise wipe a previously-tagged session's platform.
         platform = COALESCE(excluded.platform, sessions.platform)`
    )
    this.listRecentStmt = db.raw.prepare(
      `SELECT id, title, workspace, platform, created_at
       FROM sessions
       ORDER BY created_at DESC
       LIMIT ?`
    )
    this.getStmt = db.raw.prepare(
      `SELECT id, title, workspace, platform, created_at FROM sessions WHERE id = ?`
    )
    // "Most recently ACTIVE session in this workspace" — ordered by the latest
    // message time (falling back to created_at for an empty session), NOT by
    // created_at alone. A permanent session (e.g. the voice session) is created
    // once with an old timestamp but used continuously; ordering by created_at
    // wrongly buried it beneath newer-but-idle sessions, so the workspace
    // resumed the wrong session after restart. Activity-based ordering makes the
    // session the user was actually last working in the one that resumes.
    this.latestForWorkspaceStmt = db.raw.prepare(
      `SELECT s.id AS id
       FROM sessions s
       WHERE s.workspace = ?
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
  }

  insert(session: NewSession): void {
    this.insertStmt.run({
      id: session.id,
      title: session.title,
      workspace: session.workspace,
      platform: session.platform ?? null,
      createdAt: session.createdAt ?? Date.now()
    })
  }

  listRecent(limit = 50): SessionEntry[] {
    const rows = this.listRecentStmt.all(limit) as SessionRow[]
    return rows.map(toEntry)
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

  /** Delete a session row. Message rows are removed separately (MessageRepository). */
  delete(id: string): void {
    this.deleteStmt.run(id)
  }
}

function toEntry(row: SessionRow): SessionEntry {
  return {
    id: row.id,
    title: row.title ?? '',
    workspace: isWorkspaceId(row.workspace) ? row.workspace : 'assistant',
    platform: (row.platform as PlatformId | null) ?? undefined,
    createdAt: row.created_at ?? 0
  }
}

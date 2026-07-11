import type { Statement } from 'better-sqlite3'
import type { SessionEntry } from '@shared/ipc'
import type { WorkspaceId, PlatformId } from '@shared/types'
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
    // Targeted "most recent session in this workspace" — pushes the filter +
    // ordering into SQLite (indexed on created_at) instead of pulling hundreds
    // of rows into JS just to scan for the first workspace match.
    this.latestForWorkspaceStmt = db.raw.prepare(
      `SELECT id, title, workspace, platform, created_at
       FROM sessions
       WHERE workspace = ?
       ORDER BY created_at DESC
       LIMIT 1`
    )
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

  /** Most recent session id for a workspace (or undefined if none). */
  latestForWorkspace(workspace: WorkspaceId): string | undefined {
    const row = this.latestForWorkspaceStmt.get(workspace) as SessionRow | undefined
    return row?.id
  }
}

function toEntry(row: SessionRow): SessionEntry {
  return {
    id: row.id,
    title: row.title ?? '',
    workspace: (row.workspace as WorkspaceId | null) ?? 'assistant',
    platform: (row.platform as PlatformId | null) ?? undefined,
    createdAt: row.created_at ?? 0
  }
}

import type Database from 'better-sqlite3'
import type { PlatformId } from '@shared/types'

export interface SessionRow {
  id: string
  title: string
  workspace: string
  platform: string
  model: string | null
  created_at: number
}

export interface SessionWithUsage extends SessionRow {
  input_tokens: number
  output_tokens: number
}

export class SessionRepository {
  constructor(private readonly db: Database.Database) {}

  create(
    id: string,
    title: string,
    workspace = 'assistant',
    model?: string,
    platform: PlatformId = 'desktop'
  ): void {
    try {
      this.db.prepare(
        `INSERT INTO sessions (id, title, workspace, platform, model, created_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title, model = excluded.model, created_at = excluded.created_at`
      ).run(id, title, workspace, platform, model ?? null, Date.now())
    } catch (e) {
      console.error('SessionRepository.create:', e)
    }
  }

  exists(id: string): boolean {
    try {
      return this.db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(id) !== undefined
    } catch {
      return false
    }
  }

  getRecent(limit = 20, platform?: string): SessionWithUsage[] {
    try {
      const where = platform ? 'WHERE s.platform = ?' : ''
      const params = platform ? [platform, limit] : [limit]
      return this.db.prepare(
        `SELECT s.id, s.title, s.workspace, s.platform, s.model, s.created_at,
                COALESCE(u.input_tokens, 0) as input_tokens,
                COALESCE(u.output_tokens, 0) as output_tokens
         FROM sessions s
         LEFT JOIN usage u ON u.session_id = s.id
         ${where}
         ORDER BY s.created_at DESC LIMIT ?`
      ).all(...params) as SessionWithUsage[]
    } catch {
      return []
    }
  }
}

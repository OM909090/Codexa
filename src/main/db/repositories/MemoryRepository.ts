import type Database from 'better-sqlite3'
import type { WorkspaceId } from '@shared/types'

export interface MemoryRow {
  id: string
  session_id: string | null
  type: string
  content: string
  tags: string | null
  importance: number
  created_at: number
}

export interface MemorySearchResult {
  id: string
  type: string
  content: string
  tags: string | null
  importance: number
  session_id: string | null
  workspace?: WorkspaceId
}

export class MemoryRepository {
  constructor(private readonly db: Database.Database) {}

  add(entry: {
    id?: string
    session_id?: string | null
    type: string
    content: string
    tags?: string
    importance?: number
  }): string {
    const id = entry.id ?? `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    try {
      this.db.prepare(
        'INSERT INTO long_term_memory (id, session_id, type, content, tags, importance, created_at) VALUES (?,?,?,?,?,?,?)'
      ).run(id, entry.session_id ?? null, entry.type, entry.content, entry.tags ?? null, entry.importance ?? 3, Date.now())
    } catch (e) {
      console.error('MemoryRepository.add:', e)
    }
    return id
  }

  search(query: string, limit = 5, workspace?: WorkspaceId): MemorySearchResult[] {
    try {
      const pattern = `%${query.replace(/[%_]/g, (m) => '\\' + m)}%`
      let sql = 'SELECT id, session_id, type, content, tags, importance FROM long_term_memory WHERE content LIKE ? ESCAPE \'\\\''
      const params: unknown[] = [pattern]
      if (workspace) {
        sql += ' AND (session_id LIKE ? OR session_id IS NULL)'
        params.push(`ws:${workspace}%`)
      }
      sql += ' ORDER BY importance DESC, created_at DESC LIMIT ?'
      params.push(limit)
      const rows = this.db.prepare(sql).all(...params) as Array<Omit<MemoryRow, 'created_at'>>
      return rows.map((r) => ({
        id: r.id,
        type: r.type,
        content: r.content,
        tags: r.tags,
        importance: r.importance,
        session_id: r.session_id,
        workspace,
      }))
    } catch {
      return []
    }
  }

  delete(id: string): void {
    try {
      this.db.prepare('DELETE FROM long_term_memory WHERE id = ?').run(id)
    } catch (e) {
      console.error('MemoryRepository.delete:', e)
    }
  }

  deleteBySession(sessionId: string): void {
    try {
      this.db.prepare('DELETE FROM long_term_memory WHERE session_id = ?').run(sessionId)
    } catch (e) {
      console.error('MemoryRepository.deleteBySession:', e)
    }
  }

  count(): number {
    try {
      const row = this.db.prepare('SELECT COUNT(*) as count FROM long_term_memory').get() as { count: number }
      return row.count
    } catch {
      return 0
    }
  }
}

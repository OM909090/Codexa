import type Database from 'better-sqlite3'

export interface TodoRow {
  id: string
  session_id: string
  text: string
  status: 'pending' | 'in_progress' | 'done'
  created_at: number
  updated_at: number
}

export class TodoRepository {
  constructor(private readonly db: Database.Database) {}

  add(sessionId: string, text: string, status: TodoRow['status'] = 'pending'): string {
    const id = `${sessionId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const now = Date.now()
    try {
      this.db.prepare(
        'INSERT INTO todos (id, session_id, text, status, created_at, updated_at) VALUES (?,?,?,?,?,?)'
      ).run(id, sessionId, text, status, now, now)
    } catch (e) {
      console.error('TodoRepository.add:', e)
    }
    return id
  }

  getBySession(sessionId: string): TodoRow[] {
    try {
      return this.db.prepare(
        'SELECT id, session_id, text, status, created_at, updated_at FROM todos WHERE session_id = ? ORDER BY created_at ASC'
      ).all(sessionId) as TodoRow[]
    } catch {
      return []
    }
  }

  updateStatus(id: string, status: TodoRow['status']): void {
    try {
      this.db.prepare(
        'UPDATE todos SET status = ?, updated_at = ? WHERE id = ?'
      ).run(status, Date.now(), id)
    } catch (e) {
      console.error('TodoRepository.updateStatus:', e)
    }
  }

  deleteBySession(sessionId: string): void {
    try {
      this.db.prepare('DELETE FROM todos WHERE session_id = ?').run(sessionId)
    } catch (e) {
      console.error('TodoRepository.deleteBySession:', e)
    }
  }
}

import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'

export interface MessageRow {
  id: string
  session_id: string
  role: string
  content_json: string
  created_at: number
}

export interface ChatMessage {
  role: string
  content: string
  created_at: number
}

export class MessageRepository {
  constructor(private readonly db: Database.Database) {}

  add(sessionId: string, role: string, content: string): void {
    try {
      const exists = this.db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId)
      if (!exists) {
        console.error(`MessageRepository.add: session ${sessionId} does not exist`)
        return
      }
      const id = `${sessionId}-${Date.now()}-${randomUUID().slice(0, 8)}`
      this.db.prepare(
        'INSERT INTO messages (id, session_id, role, content_json, created_at) VALUES (?,?,?,?,?)'
      ).run(id, sessionId, role, JSON.stringify({ text: content }), Date.now())
    } catch (e) {
      console.error('MessageRepository.add:', e)
    }
  }

  getBySession(sessionId: string, limit = 200): ChatMessage[] {
    try {
      const rows = this.db.prepare(
        'SELECT role, content_json, created_at FROM messages WHERE session_id = ? ORDER BY created_at ASC LIMIT ?'
      ).all(sessionId, limit) as Array<{ role: string; content_json: string; created_at: number }>
      return rows.map((r) => {
        let content = ''
        try {
          content = (JSON.parse(r.content_json) as { text?: string }).text ?? ''
        } catch {
          content = r.content_json
        }
        return { role: r.role, content, created_at: r.created_at }
      })
    } catch {
      return []
    }
  }
}

// src/agent/memory/LongTermMemory.ts
// SQLite-backed persistent memory across sessions

import Database from 'better-sqlite3'
import path from 'path'
import { MemoryEntry } from '../types'
import { v4 as uuid } from 'uuid'
import { AGENT_DATA_DIR, ensureDir } from '../../utils/constants'

export class LongTermMemory {
  private db: Database.Database

  constructor(dataDir: string = AGENT_DATA_DIR) {
    ensureDir(dataDir)
    this.db = new Database(path.join(dataDir, 'long_term_memory.db'))
    this.db.pragma('journal_mode = WAL')
    this.init()
  }

  private init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        type TEXT NOT NULL,
        content TEXT NOT NULL,
        tags TEXT NOT NULL,
        importance INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_agent ON memories(agent_id);
      CREATE INDEX IF NOT EXISTS idx_importance ON memories(importance DESC);
    `)
  }

  store(entry: Omit<MemoryEntry, 'id'>): MemoryEntry {
    const id = uuid()
    this.db.prepare(`
      INSERT INTO memories (id, agent_id, conversation_id, type, content, tags, importance, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, entry.agentId, entry.conversationId, entry.type,
      entry.content, JSON.stringify(entry.tags),
      entry.importance, entry.createdAt, entry.expiresAt ?? null,
    )
    return { id, ...entry }
  }

  recall(agentId: string, query: string, limit = 10): MemoryEntry[] {
    const now = Date.now()
    const rows = this.db.prepare(`
      SELECT * FROM memories
      WHERE agent_id = ?
        AND (expires_at IS NULL OR expires_at > ?)
        AND content LIKE ?
      ORDER BY importance DESC, created_at DESC
      LIMIT ?
    `).all(agentId, now, `%${query}%`, limit) as any[]

    return rows.map((r) => ({
      id: r.id,
      agentId: r.agent_id,
      conversationId: r.conversation_id,
      type: r.type,
      content: r.content,
      tags: JSON.parse(r.tags),
      importance: r.importance,
      createdAt: r.created_at,
      expiresAt: r.expires_at ?? undefined,
    }))
  }

  recallByTags(agentId: string, tags: string[]): MemoryEntry[] {
    const seen = new Set<string>()
    const out: MemoryEntry[] = []
    for (const tag of tags) {
      for (const m of this.recall(agentId, tag)) {
        if (!seen.has(m.id)) {
          seen.add(m.id)
          out.push(m)
        }
      }
    }
    return out
  }

  forget(memoryId: string): void {
    this.db.prepare('DELETE FROM memories WHERE id = ?').run(memoryId)
  }

  forgetAll(agentId: string): void {
    this.db.prepare('DELETE FROM memories WHERE agent_id = ?').run(agentId)
  }

  pruneExpired(): number {
    const result = this.db.prepare('DELETE FROM memories WHERE expires_at IS NOT NULL AND expires_at < ?').run(Date.now())
    return result.changes
  }

  close(): void {
    this.db.close()
  }
}

export const longTermMemory = new LongTermMemory()

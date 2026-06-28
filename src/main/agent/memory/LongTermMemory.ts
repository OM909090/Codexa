import { randomUUID } from 'node:crypto'
import type { DatabaseService } from '../../core/DatabaseService'
import type { WorkspaceId } from '@shared/types'
import { createLogger } from '@shared/logger'

const log = createLogger('ltm')

export interface MemoryEntry {
  id: string
  sessionId: string
  type: 'observation' | 'decision' | 'fact' | 'error' | 'user_preference'
  content: string
  tags: string[]
  importance: number
  createdAt: number
}

/**
 * SQLite-backed long-term memory. Stores facts, decisions, observations, and
 * user preferences across sessions. The orchestrator can query relevant
 * memories to inject as context into future turns.
 *
 * Uses FTS5 when available for relevance-ranked search; falls back to LIKE
 * for older SQLite builds.
 */
export class LongTermMemory {
  /** Cached at construction. */
  private readonly ftsAvailable: boolean

  constructor(private readonly db: DatabaseService) {
    try {
      const row = this.db.db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='long_term_memory_fts'"
      ).get() as unknown
      this.ftsAvailable = !!row && typeof row === 'object' && 'name' in row
    } catch {
      this.ftsAvailable = false
    }
  }

  // M-4: cap LTM table size. Keep the top N by (importance * recency).
  private static readonly MAX_ROWS = 5_000

  store(entry: Omit<MemoryEntry, 'id' | 'createdAt'>): void {
    const id = randomUUID() // M-2: collision-free id (was Date+Math.random)
    const now = Date.now()
    // Sanitise content before persisting: strip control chars, cap length,
    // and escape backtick fences that could break out of system-prompt context.
    const content = entry.content
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\u200B-\u200F\uFEFF]/g, '')
      .slice(0, 5_000)
      .replace(/(?<!\\)```/g, '\\```')
    const tags = entry.tags.map((t) =>
      t.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\u200B-\u200F\uFEFF]/g, '').slice(0, 200)
    )
    try {
      this.db.db.prepare(
        `INSERT INTO long_term_memory (id, session_id, type, content, tags, importance, created_at)
         VALUES (?,?,?,?,?,?,?)`
      ).run(id, entry.sessionId, entry.type, content, JSON.stringify(tags), entry.importance, now)
      // M-4: prune if over cap. Delete the lowest-priority old entries.
      const count = (this.db.db.prepare('SELECT COUNT(*) as n FROM long_term_memory').get() as { n: number })?.n ?? 0
      if (count > LongTermMemory.MAX_ROWS) {
        const excess = count - LongTermMemory.MAX_ROWS
        try {
          this.db.db.prepare(
            `DELETE FROM long_term_memory
             WHERE id IN (
               SELECT id FROM long_term_memory
               ORDER BY (importance ASC, created_at ASC)
               LIMIT ?
             )`
          ).run(excess)
          if (this.ftsAvailable) {
            try {
              this.db.db.prepare(
                `DELETE FROM long_term_memory_fts
                 WHERE rowid NOT IN (SELECT rowid FROM long_term_memory)`
              ).run()
            } catch { /* FTS rebuild is best-effort */ }
          }
        } catch { /* prune failed — ignore */ }
      }
      if (this.ftsAvailable) {
        try {
          this.db.db.prepare(
            `INSERT INTO long_term_memory_fts (rowid, content, tags) VALUES ((SELECT rowid FROM long_term_memory WHERE id=?), ?, ?)`
          ).run(id, content, tags.join(' '))
        } catch { /* FTS insert failed — base table still has it */ }
      }
    } catch (e) {
      log.warn('store failed:', (e as Error).message)
    }
  }

  // H-9: sanitize the FTS5 query. The raw query is user-influenced; an
  // unescaped `NEAR`, `:`, `"`, or `^` lets an LLM (or a prompt-injected
  // page) pivot the search in ways we don't want.
  private sanitizeFtsQuery(q: string): string {
    const cleaned = q
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200)
    if (!cleaned) return ''
    // Prefix-match the last token so partial words still hit.
    const tokens = cleaned.split(' ').filter(Boolean)
    if (tokens.length === 0) return ''
    const last = tokens.pop()
    if (!last) return ''
    return `${tokens.map((t) => `"${t}"`).join(' ')} "${last}"*`.trim()
  }

  search(query: string, limit = 10, workspace?: WorkspaceId): MemoryEntry[] {
    // E: empty query would otherwise match everything via LIKE '%%'.
    if (!query || !query.trim()) return []
    const wsFilter = workspace ? `AND m.session_id LIKE 'ws:${workspace}-%'` : ''
    const wsFilterBase = workspace ? `AND session_id LIKE 'ws:${workspace}-%'` : ''
    if (this.ftsAvailable) {
      const ftsQuery = this.sanitizeFtsQuery(query)
      if (ftsQuery) {
        try {
          const raw = this.db.db.prepare(
            `SELECT m.* FROM long_term_memory_fts f
               JOIN long_term_memory m ON m.rowid = f.rowid
              WHERE long_term_memory_fts MATCH ? ${wsFilter}
              ORDER BY rank, m.importance DESC, m.created_at DESC
              LIMIT ?`
          ).all(ftsQuery, limit)
          const rows = this.toRecordArray(raw)
          return rows.map((r) => this.rowToEntry(r))
        } catch {
          // fall through to LIKE
        }
      }
    }
    try {
      const escaped = query.replace(/[%_]/g, '\\$&')
      const raw = this.db.db.prepare(
        `SELECT * FROM long_term_memory
         WHERE (content LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\') ${wsFilterBase}
         ORDER BY importance DESC, created_at DESC
         LIMIT ?`
      ).all(`%${escaped}%`, `%${escaped}%`, limit)
      const rows = this.toRecordArray(raw)
      return rows.map((r) => this.rowToEntry(r))
    } catch {
      return []
    }
  }

  getRecent(sessionId: string, limit = 5): MemoryEntry[] {
    try {
      const raw = this.db.db.prepare(
        `SELECT * FROM long_term_memory WHERE session_id = ? ORDER BY created_at DESC LIMIT ?`
      ).all(sessionId, limit)
      const rows = this.toRecordArray(raw)
      return rows.map((r) => this.rowToEntry(r))
    } catch {
      return []
    }
  }

  /** Safely cast better-sqlite3 `.all()` results to Record<string, unknown>[]. */
  private toRecordArray(raw: unknown): Array<Record<string, unknown>> {
    if (!Array.isArray(raw)) return []
    return raw.filter((r): r is Record<string, unknown> =>
      typeof r === 'object' && r !== null
    )
  }

  private rowToEntry(r: Record<string, unknown>): MemoryEntry {
    let tags: string[] = []
    try {
      const raw = r.tags
      tags = typeof raw === 'string' ? JSON.parse(raw) : Array.isArray(raw) ? (raw as string[]) : []
    } catch {
      tags = []
    }
    return {
      id: String(r.id ?? ''),
      sessionId: String(r.session_id ?? ''),
      type: (typeof r.type === 'string' ? r.type : 'observation') as MemoryEntry['type'],
      content: String(r.content ?? ''),
      tags,
      importance: typeof r.importance === 'number' ? r.importance : 0,
      createdAt: typeof r.created_at === 'number' ? r.created_at : 0
    }
  }
}

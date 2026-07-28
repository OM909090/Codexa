import type { Statement } from 'better-sqlite3'
import type { SessionMessage } from '@shared/ipc'
import type { ChatRole } from '@shared/types'
import type { DatabaseService } from '../../core/DatabaseService'
import { corruptRow } from './rowGuard'

/** Hard cap on a single persisted message's content — mirrors the in-memory
 *  MAX_MESSAGE_CONTENT bound MemoryService applies to its sliding window, so
 *  the durable DB write path has the same guarantee (an unbounded write here
 *  previously had no cap at all). */
const MAX_MESSAGE_CONTENT_BYTES = 512 * 1024 // 512 KiB

/** Cap on the JSON tool-trail `meta` column. Tool results (file dumps, search
 *  output) can be large, so without this the row is effectively unbounded even
 *  though `content` is capped — the cap was just moved to another column. */
const MAX_META_BYTES = 256 * 1024 // 256 KiB

/** Row shape as stored in the `messages` table. */
interface MessageRow {
  role: string | null
  content: string | null
  meta: string | null
  created_at: number | null
}

export interface NewMessage {
  sessionId: string
  role: ChatRole
  content: string
  /** Optional JSON tool trail (toolUses / compact toolResults) for this turn. */
  meta?: string
  createdAt?: number
}

/**
 * Thin prepared-statement wrapper over the `messages` table.
 */
export class MessageRepository {
  private readonly insertStmt: Statement
  private readonly listBySessionStmt: Statement
  private readonly deleteBySessionStmt: Statement

  constructor(db: DatabaseService) {
    this.insertStmt = db.raw.prepare(
      `INSERT INTO messages (session_id, role, content, meta, created_at)
       VALUES (@sessionId, @role, @content, @meta, @createdAt)`
    )
    this.listBySessionStmt = db.raw.prepare(
      `SELECT role, content, meta, created_at
       FROM messages
       WHERE session_id = ?
       ORDER BY id ASC`
    )
    this.deleteBySessionStmt = db.raw.prepare(`DELETE FROM messages WHERE session_id = ?`)
  }

  /** Delete every message belonging to a session (used on session delete). */
  deleteBySession(sessionId: string): void {
    this.deleteBySessionStmt.run(sessionId)
  }

  insert(message: NewMessage): void {
    this.insertStmt.run({
      sessionId: message.sessionId,
      role: message.role,
      content: clampContent(message.content),
      meta: clampMeta(message.meta),
      createdAt: message.createdAt ?? Date.now()
    })
  }

  listBySession(sessionId: string): SessionMessage[] {
    const rows = this.listBySessionStmt.all(sessionId) as MessageRow[]
    return rows.map((row) => {
      const msg: SessionMessage = {
        role: normalizeRole(row.role),
        content: row.content ?? ''
      }
      if (row.created_at != null) msg.createdAt = row.created_at
      // Rehydrate the tool trail from meta when present. Malformed/absent meta
      // silently degrades to a plain-text turn (back-compat).
      const trail = parseMeta(row.meta)
      if (trail?.images?.length) msg.images = trail.images
      if (trail?.reasoning) msg.reasoning = trail.reasoning
      if (trail?.toolUses?.length) msg.toolUses = trail.toolUses
      if (trail?.toolResults?.length) msg.toolResults = trail.toolResults
      return msg
    })
  }
}

interface MessageMeta {
  images?: SessionMessage['images']
  reasoning?: SessionMessage['reasoning']
  toolUses?: SessionMessage['toolUses']
  toolResults?: SessionMessage['toolResults']
}

function parseMeta(raw: string | null): MessageMeta | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as MessageMeta) : undefined
  } catch (err) {
    // `meta` carries the turn's tool trail. Losing it silently is exactly why a
    // restored session could look like plain narration with its actions missing.
    return corruptRow('messages.meta', err, undefined)
  }
}

/** Keep the tool-trail meta bounded. Oversized meta is dropped to NULL (the
 *  turn then rehydrates as plain text — back-compat) rather than persisting an
 *  unbounded blob or a truncated-invalid JSON string. */
function clampMeta(meta: string | undefined): string | null {
  if (meta == null) return null
  return Buffer.byteLength(meta, 'utf8') <= MAX_META_BYTES ? meta : null
}

function normalizeRole(role: string | null): ChatRole {
  return role === 'user' || role === 'assistant' || role === 'system' ? role : 'assistant'
}

/** Truncate at the byte-size cap (not char count) so multi-byte content is
 *  measured accurately, avoiding an unbounded persisted row. */
function clampContent(content: string): string {
  if (Buffer.byteLength(content, 'utf8') <= MAX_MESSAGE_CONTENT_BYTES) return content
  let buf = Buffer.from(content, 'utf8').subarray(0, MAX_MESSAGE_CONTENT_BYTES)
  // Avoid splitting a multi-byte UTF-8 sequence at the boundary.
  while (buf.length > 0 && (buf[buf.length - 1]! & 0xc0) === 0x80) buf = buf.subarray(0, buf.length - 1)
  return `${buf.toString('utf8')}\n… [truncated]`
}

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

/**
 * Ceiling on rows returned for one session.
 *
 * `messages` has no retention policy and some sessions are permanent (the
 * Telegram bridge and the voice assistant each keep ONE session for the life of
 * the install), so an unbounded `listBySession` grew without limit — reading and
 * deserializing every turn ever sent on every restore. Generous enough that a
 * normal conversation is returned whole; the oldest turns of a very long one are
 * dropped, and their gist is already carried by the conversation digest.
 */
export const MAX_TRANSCRIPT_ROWS = 2_000

/** Row shape as stored in the `messages` table. */
interface MessageRow {
  role: string | null
  content: string | null
  meta: string | null
  created_at: number | null
  id?: number | null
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
  private readonly deleteFromEndStmt: Statement

  constructor(db: DatabaseService) {
    this.insertStmt = db.raw.prepare(
      `INSERT INTO messages (session_id, role, content, meta, created_at)
       VALUES (@sessionId, @role, @content, @meta, @createdAt)`
    )
    // BOUNDED. There is no retention policy on `messages`, so a long-lived
    // conversation (the Telegram bridge and the voice session each run ONE session
    // forever) grows without limit — and this was an unbounded read of every row,
    // each deserializing its tool trail, into memory. It is called on session
    // restore and on every history request.
    //
    // Reads the NEWEST `limit` rows and re-orders them ascending, so the caller
    // still gets a chronological transcript; the oldest turns are the ones dropped,
    // and their gist already lives in the conversation digest.
    this.listBySessionStmt = db.raw.prepare(
      `SELECT * FROM (
         SELECT role, content, meta, created_at, id
         FROM messages
         WHERE session_id = ?
         ORDER BY id DESC
         LIMIT ?
       ) ORDER BY id ASC`
    )
    this.deleteBySessionStmt = db.raw.prepare(`DELETE FROM messages WHERE session_id = ?`)
    // Remove the NEWEST `count` rows of a session — the durable half of a
    // conversation REVERT (truncate a turn and everything after it). Selects the
    // top `count` ids in descending order and deletes exactly those, so the older
    // prefix is untouched. Deleting by id (insertion order) matches the ascending
    // order `listBySession` returns, so "newest N" here == "the tail" there.
    this.deleteFromEndStmt = db.raw.prepare(
      `DELETE FROM messages WHERE id IN (
         SELECT id FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT ?
       )`
    )
  }

  /** Delete every message belonging to a session (used on session delete). */
  deleteBySession(sessionId: string): void {
    this.deleteBySessionStmt.run(sessionId)
  }

  /**
   * Delete the newest `count` messages of a session (conversation revert). A
   * `count` ≤ 0 is a no-op. Used to truncate a session's transcript back to a
   * chosen prefix without disturbing the older rows.
   */
  deleteFromEnd(sessionId: string, count: number): void {
    const n = Math.floor(count)
    if (!Number.isFinite(n) || n <= 0) return
    this.deleteFromEndStmt.run(sessionId, n)
  }

  /** Insert one row and return its `messages.id` (the compaction-watermark anchor). */
  insert(message: NewMessage): number {
    const info = this.insertStmt.run({
      sessionId: message.sessionId,
      role: message.role,
      content: clampContent(message.content),
      meta: clampMeta(message.meta),
      createdAt: message.createdAt ?? Date.now()
    }) as { lastInsertRowid?: number | bigint } | undefined
    // 0 = unknown (a driver/double that reports no rowid): the caller then simply
    // has no watermark anchor for this row, which is safe (never skips a row).
    const id = Number(info?.lastInsertRowid)
    return Number.isFinite(id) && id > 0 ? id : 0
  }

  listBySession(sessionId: string, limit = MAX_TRANSCRIPT_ROWS): SessionMessage[] {
    const rows = this.listBySessionStmt.all(sessionId, Math.max(1, Math.floor(limit))) as MessageRow[]
    return rows.map((row) => {
      const msg: SessionMessage = {
        role: normalizeRole(row.role),
        content: row.content ?? ''
      }
      if (typeof row.id === 'number' && Number.isFinite(row.id)) msg.id = row.id
      if (row.created_at != null) msg.createdAt = row.created_at
      // Rehydrate the tool trail from meta when present. Malformed/absent meta
      // silently degrades to a plain-text turn (back-compat).
      const trail = parseMeta(row.meta)
      if (trail?.images?.length) msg.images = trail.images
      if (trail?.imageRefs?.length) msg.imageRefs = trail.imageRefs
      if (trail?.reasoning) msg.reasoning = trail.reasoning
      if (trail?.toolUses?.length) msg.toolUses = trail.toolUses
      if (trail?.toolResults?.length) {
        msg.toolResults = trail.toolResults
          .filter((r): r is NonNullable<SessionMessage['toolResults']>[number] => Boolean(r) && typeof r === 'object')
          .map((r) => ({
            ...r,
            toolUseId: typeof r.toolUseId === 'string' ? r.toolUseId : String(r.toolUseId ?? ''),
            content:
              typeof r.content === 'string'
                ? r.content
                : r.content == null
                  ? ''
                  : typeof r.content === 'object'
                    ? JSON.stringify(r.content)
                    : String(r.content)
          }))
      }
      if (typeof trail?.source === 'string') msg.source = trail.source
      if (typeof trail?.taskId === 'string' && trail.taskId) msg.taskId = trail.taskId
      return msg
    })
  }
}

interface MessageMeta {
  images?: SessionMessage['images']
  imageRefs?: SessionMessage['imageRefs']
  reasoning?: SessionMessage['reasoning']
  toolUses?: SessionMessage['toolUses']
  toolResults?: SessionMessage['toolResults']
  source?: string
  /** The agent run (task id) this turn belongs to — see `SessionMessage.taskId`. */
  taskId?: string
}

function parseMeta(raw: string | null): MessageMeta | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' ? (parsed) : undefined
  } catch (err) {
    // `meta` carries the turn's tool trail. Losing it silently is exactly why a
    // restored session could look like plain narration with its actions missing.
    return corruptRow('messages.meta', err, undefined)
  }
}

/** Keep the tool-trail meta bounded. Oversized meta is DEGRADED, not dropped:
 *  the two sides of a diff and then the inline images are shed first, and the
 *  trail itself (which tools ran, which files they changed, and by how much)
 *  is kept whenever it can be made to fit.
 *
 *  WHY: the old answer was "over the cap ⇒ store NULL", which turned the
 *  turn into plain text on restore. The tool rows lost their results AND
 *  their line-change counts — so after a restart the green +N / red -M
 *  badges (and the whole tool trail) simply vanished, even though the agent
 *  had made the edits. A cap must never delete the evidence.
 */
export function clampMeta(meta: string | undefined): string | null {
  if (meta == null) return null
  if (Buffer.byteLength(meta, 'utf8') <= MAX_META_BYTES) return meta
  return slimMeta(meta)
}

/**
 * Strip the heavy parts of a tool-trail meta until it fits, keeping the trail.
 *
 * Shed in order of expendability:
 *   1. the two sides of a diff (the file text — the COUNTS are what the card
 *      shows, and the diff view can re-read the file);
 *   2. the inline images (base64 data URLs — megabytes, and already dropped
 *      from the durable copy of a tool result);
 *   3. the images of the turn itself.
 *   4. oversized argument/result bodies, with an explicit omission marker.
 * The journal already receives the original metadata before this projection.
 */
function slimMeta(meta: string): string | null {
  let parsed: Record<string, unknown>
  try {
    const raw = JSON.parse(meta) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    parsed = raw as Record<string, unknown>
  } catch (err) {
    // A meta blob that does not parse is a corrupt row — report it like every
    // other undecodable row instead of dropping it silently.
    return corruptRow('messages.meta', err, null)
  }
  const results = parsed.toolResults
  if (Array.isArray(results)) {
    for (const r of results) {
      if (!r || typeof r !== 'object') continue
      const row = r as Record<string, unknown>
      const diffs = row.diffs
      if (Array.isArray(diffs)) {
        for (const d of diffs) {
          if (!d || typeof d !== 'object') continue
          const diff = d as Record<string, unknown>
          delete diff.before
          delete diff.after
        }
      }
      delete row.images
    }
  }
  const withoutImages = { ...parsed }
  delete withoutImages.images
  const fits = (candidate: unknown): string | null => {
    const out = JSON.stringify(candidate)
    return Buffer.byteLength(out, 'utf8') <= MAX_META_BYTES ? out : null
  }
  const stripped = fits(withoutImages)
  if (stripped) return stripped

  // A batch of individually bounded tool outputs can still exceed the row
  // budget. Keep every pairing and failure flag, shrinking previews together.
  const { taskId, source, toolUses, toolResults } = withoutImages
  if (Array.isArray(toolResults)) {
    for (const chars of [4096, 1024, 256, 0]) {
      const compact = toolResults.map(r => {
        if (!r || typeof r !== 'object') return r
        const body = typeof r.content === 'string' ? r.content : JSON.stringify(r.content ?? '')
        const content = body.length <= chars ? body :
          `${body.slice(0, chars)}\n[truncated on restore: ${body.length - chars} characters omitted; verify before relying on this result]`
        return chars ? { ...r, content } : { toolUseId: r.toolUseId, isError: r.isError, execution: r.execution, content }
      })
      const candidate = fits({ taskId, source, toolResults: compact })
      if (candidate) return candidate
    }
  }
  if (Array.isArray(toolUses)) {
    return fits({ taskId, source, toolUses }) ?? fits({
      taskId, source,
      toolUses: toolUses.map(t => ({
        id: t?.id, name: t?.name,
        input: { omitted: 'Oversized historical arguments. Do not replay.' }
      }))
    })
  }
  return null
}

function normalizeRole(role: string | null): ChatRole {
  return role === 'user' || role === 'assistant' || role === 'system' ? role : 'assistant'
}

/** Truncate at the byte-size cap (not char count) so multi-byte content is
 *  measured accurately, avoiding an unbounded persisted row. */
function clampContent(content: string): string {
  if (Buffer.byteLength(content, 'utf8') <= MAX_MESSAGE_CONTENT_BYTES) return content
  let buf = Buffer.from(content, 'utf8').subarray(0, MAX_MESSAGE_CONTENT_BYTES)
  // Avoid splitting a multi-byte UTF-8 sequence at the boundary. `?? 0` rather
  // than a non-null assertion: the loop condition already guarantees the index is
  // in range, so the assertion was only silencing the checker — and `0` fails the
  // continuation-byte test, which is the correct behaviour if it ever were out of
  // range.
  while (buf.length > 0 && ((buf[buf.length - 1] ?? 0) & 0xc0) === 0x80) buf = buf.subarray(0, buf.length - 1)
  return `${buf.toString('utf8')}\n… [truncated]`
}

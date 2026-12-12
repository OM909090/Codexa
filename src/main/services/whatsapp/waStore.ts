import Database from 'better-sqlite3'
import { existsSync } from 'node:fs'
import { createLogger } from '@shared/logger'

const log = createLogger('whatsapp:store-reader')

export interface WaStoreChat {
  jid: string
  name: string
  /** Epoch ms (0 when unparseable). */
  lastMessageTime: number
}

export interface WaStoreMessage {
  id: string
  sender: string
  content: string
  fromMe: boolean
  /** Epoch ms (0 when unparseable). */
  timestamp: number
  mediaType: string
  /** Original filename for a media/document message (empty when none). */
  filename: string
  /**
   * Who produced a message THIS device sent: 'agent' (the Codexa auto-reply
   * agent, on the owner's behalf) or 'owner' (the owner typing in the desktop
   * app). '' for inbound messages AND for messages the owner typed on his own
   * phone — so `fromMe && origin !== 'agent'` is "the owner's own words".
   */
  origin: string
  /**
   * The message this one quotes (WhatsApp "reply"), as stored by the Go
   * bridge (`messages.quoted_id/quoted_text/quoted_sender`). `sender` is the
   * quoted message's sender JID — the bridge re-resolves the display name
   * at read time. Absent on old rows and non-replies.
   */
  quoted?: { id: string; text?: string; sender?: string }
  /** This message's current reactions, aggregated per emoji (first-reacted
   *  order), from the bridge's `reactions` table. Absent = none known. */
  reactions?: Array<{ emoji: string; count: number }>
}

/**
 * Who a stored message is from, from the agent's point of view. WhatsApp marks
 * both the owner's own phone messages and the agent's replies as "from me", so
 * this is the one place the two are told apart (via the bridge's `origin`).
 */
export type WaAuthor = 'agent' | 'owner' | 'contact'

/** Archive search filters (see {@link WhatsAppStoreReader.searchMessages}). */
export interface WaStoreSearch {
  /** One chat only (a worker's scope). Omitted = all chats (master scope). */
  chatJid?: string
  query?: string
  /** Sender JID / user fragment (group participant, contact). */
  sender?: string
  author?: WaAuthor
  /** Epoch ms bounds (inclusive). */
  after?: number
  before?: number
  /** 'image' | 'video' | 'audio' | 'document' | 'sticker' | 'any'. */
  mediaType?: string
  limit?: number
  oldestFirst?: boolean
}

export interface WaStoreHit extends WaStoreMessage {
  chatJid: string
  chatName?: string
}

/**
 * The read-only archive the master and the workers search. Implemented by
 * {@link WhatsAppStoreReader} over the bridge's synced messages.db; an empty
 * implementation answers "no archive yet" when WhatsApp has never been linked.
 */
export interface WaArchive {
  search(opts: WaStoreSearch): WaStoreHit[]
  window(chatJid: string, id: string, before: number, after: number): WaStoreMessage[]
  heads(limit: number): Array<{ chatJid: string; chatName?: string; last: WaStoreMessage }>
  /** Every chat that has messages, with its name (for finding a chat by name, at any age). */
  chats(): WaStoreChat[]
  /** Look up a single message across all chats by exact message id. */
  getMessageById?(id: string): WaStoreHit | null
}

/**
 * The {@link WaArchive} view over the bridge's store reader. The reader is created
 * lazily, only once the store file exists, so the lookup happens on every call: an
 * archive handed out before the store opens answers empty, then fills in.
 */
export function archiveOver(reader: () => WhatsAppStoreReader | null): WaArchive {
  return {
    search: (opts) => reader()?.searchMessages(opts) ?? [],
    window: (chatJid, id, before, after) => reader()?.messageWindow(chatJid, id, before, after) ?? [],
    heads: (limit) => reader()?.chatHeads(limit) ?? [],
    chats: () => reader()?.listChats({ withMessagesOnly: true }) ?? [],
    getMessageById: (id) => reader()?.getMessageById(id) ?? null
  }
}

export function authorOf(m: Pick<WaStoreMessage, 'fromMe' | 'origin'>): WaAuthor {
  if (!m.fromMe) return 'contact'
  return m.origin === 'agent' ? 'agent' : 'owner'
}

type MessageRow = {
  id: string
  sender: string | null
  content: string | null
  is_from_me: unknown
  timestamp: unknown
  media_type: string | null
  filename: string | null
  origin?: string | null
  quoted_id?: string | null
  quoted_text?: string | null
  quoted_sender?: string | null
}

function mapRow(r: MessageRow): WaStoreMessage {
  return {
    id: r.id,
    sender: r.sender ?? '',
    content: r.content ?? '',
    fromMe: r.is_from_me === 1 || r.is_from_me === true || r.is_from_me === '1',
    timestamp: parseGoTime(r.timestamp),
    mediaType: r.media_type ?? '',
    filename: r.filename ?? '',
    origin: r.origin ?? '',
    // The stored quote (absent on old rows and non-replies — never invented).
    ...(r.quoted_id
      ? {
          quoted: {
            id: r.quoted_id,
            ...(r.quoted_text ? { text: r.quoted_text } : {}),
            ...(r.quoted_sender ? { sender: r.quoted_sender } : {})
          }
        }
      : {})
  }
}

/**
 * Lenient parse of a go-sqlite3 TIMESTAMP value → epoch ms.
 *
 * go-sqlite3 serialises `time.Time` as a string like
 * "2026-01-02 15:04:05.999999999+00:00" (space-separated, nanosecond fraction).
 * JS `Date.parse` wants a 'T' separator and at most millisecond precision, so we
 * normalise before parsing. Returns 0 on any failure (callers order by row id
 * as a fallback), so a timestamp quirk never throws.
 */
export function parseGoTime(v: unknown): number {
  if (typeof v === 'number') return v
  if (typeof v !== 'string' || !v.trim()) return 0
  let s = v.trim().replace(' ', 'T')
  s = s.replace(/(\.\d{3})\d+/, '$1')
  const t = Date.parse(s)
  return Number.isFinite(t) ? t : 0
}

/**
 * Read-only view over the Go bridge's `messages.db` (chats + messages tables).
 *
 * This is the SOURCE OF TRUTH for the synced address book + history that the Go
 * bridge (whatsmeow) writes. The desktop workspace reads it to build the contact
 * list and to backfill per-JID history into its own tables. Opened read-only per
 * call (reads are infrequent — connect, periodic contact refresh, backfill) so a
 * stale handle can never outlive an unlink that deletes the file, and a write by
 * the Go process is never blocked by us.
 */
export class WhatsAppStoreReader {
  constructor(private readonly dbPath: string) {}

  private open(): Database.Database | null {
    if (!existsSync(this.dbPath)) return null
    try {
      return new Database(this.dbPath, { readonly: true, fileMustExist: true, timeout: 4_000 })
    } catch (err) {
      log.warn('open messages.db failed', err)
      return null
    }
  }

  /**
   * Chats (DMs and groups), most-recently-active first.
   *
   * With `withMessagesOnly` the result is restricted to chats that actually hold
   * at least one message. whatsmeow's HistorySync writes a `chats` row for many
   * threads it has only *metadata* for (status feeds, never-opened contacts,
   * privacy-`@lid` aliases), so the raw table is far larger than the owner's
   * real conversations — the "hundreds of random numbers" the contact list was
   * showing. Filtering to chats with real history yields the actual address book.
   */
  listChats(opts?: { withMessagesOnly?: boolean }): WaStoreChat[] {
    const db = this.open()
    if (!db) return []
    try {
      const sql = opts?.withMessagesOnly
        ? `SELECT c.jid AS jid, c.name AS name, c.last_message_time AS last_message_time
             FROM chats c
             WHERE EXISTS (SELECT 1 FROM messages m WHERE m.chat_jid = c.jid)
             ORDER BY c.last_message_time DESC`
        : 'SELECT jid, name, last_message_time FROM chats ORDER BY last_message_time DESC'
      const rows = db.prepare(sql).all() as Array<{ jid: string; name: string | null; last_message_time: unknown }>
      return rows.map((r) => ({
        jid: r.jid,
        name: (r.name ?? '').trim(),
        lastMessageTime: parseGoTime(r.last_message_time)
      }))
    } catch (err) {
      log.warn('listChats failed', err)
      return []
    } finally {
      try {
        db.close()
      } catch (err) {
        log.debug('listChats db.close failed', err)
      }
    }
  }

  /** The select list, with `origin` only when this store has the column (a store
   *  written by a pre-origin bridge build does not). The quoted columns are
   *  detected the same way (a pre-quotes store has none); reactions ride a
   *  separate query (see {@link reactionsByChat}) because one message can
   *  carry many reactions and a join would duplicate its row. */
  private columns(db: Database.Database): string {
    let hasOrigin = false
    let hasQuoted = false
    try {
      const names = (db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>).map((c) => c.name)
      hasOrigin = names.includes('origin')
      hasQuoted = names.includes('quoted_id')
    } catch (err) {
      log.debug('columns pragma check failed', err)
      hasOrigin = false
      hasQuoted = false
    }
    return `id, sender, content, is_from_me, timestamp, media_type, filename${hasOrigin ? ', origin' : ''}${hasQuoted ? ', quoted_id, quoted_text, quoted_sender' : ''}`
  }

  /** Stored reactions for one chat, aggregated per (message, emoji) in
   *  first-reacted order. Empty when the store predates the `reactions` table
   *  (a pre-quotes bridge build) — an absent table reads as "no reactions",
   *  never as an error. */
  private reactionsByChat(db: Database.Database, chatJid: string): Map<string, Array<{ emoji: string; count: number }>> {
    const out = new Map<string, Array<{ emoji: string; count: number }>>()
    try {
      const hasTable = (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'reactions'").get() as { n?: number } | undefined)?.n === 1
      if (!hasTable) return out
      const rows = db
        .prepare(
          `SELECT message_id, emoji, COUNT(*) AS n FROM reactions WHERE chat_jid = ? GROUP BY message_id, emoji ORDER BY MIN(timestamp) ASC`
        )
        .all(chatJid) as Array<{ message_id: string; emoji: string; n: number }>
      for (const r of rows) {
        const chips = out.get(r.message_id) ?? []
        chips.push({ emoji: r.emoji, count: r.n })
        out.set(r.message_id, chips)
      }
    } catch (err) {
      log.warn('reactionsByChat failed', err)
    }
    return out
  }

  /** Stored reactions for a few message ids (the single-message reads). */
  private reactionsByIds(db: Database.Database, ids: string[]): Map<string, Array<{ emoji: string; count: number }>> {
    const out = new Map<string, Array<{ emoji: string; count: number }>>()
    const wanted = [...new Set(ids.filter(Boolean))]
    if (wanted.length === 0) return out
    try {
      const hasTable = (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'reactions'").get() as { n?: number } | undefined)?.n === 1
      if (!hasTable) return out
      const CHUNK_SIZE = 500
      for (let i = 0; i < wanted.length; i += CHUNK_SIZE) {
        const chunk = wanted.slice(i, i + CHUNK_SIZE)
        const placeholders = chunk.map(() => '?').join(', ')
        const rows = db
          .prepare(
            `SELECT message_id, emoji, COUNT(*) AS n FROM reactions WHERE message_id IN (${placeholders}) GROUP BY message_id, emoji ORDER BY MIN(timestamp) ASC`
          )
          .all(...chunk) as Array<{ message_id: string; emoji: string; n: number }>
        for (const r of rows) {
          const chips = out.get(r.message_id) ?? []
          chips.push({ emoji: r.emoji, count: r.n })
          out.set(r.message_id, chips)
        }
      }
    } catch (err) {
      log.warn('reactionsByIds failed', err)
    }
    return out
  }

  /** Attach stored reaction chips to already-mapped rows (no-op when none). */
  private attachReactions(rows: WaStoreMessage[], byId: Map<string, Array<{ emoji: string; count: number }>>): WaStoreMessage[] {
    if (byId.size === 0) return rows
    for (const m of rows) {
      const chips = byId.get(m.id)
      if (chips) m.reactions = chips
    }
    return rows
  }

  private withDb<T>(fallback: T, label: string, fn: (db: Database.Database) => T): T {
    const db = this.open()
    if (!db) return fallback
    try {
      return fn(db)
    } catch (err) {
      log.warn(`${label} failed`, err)
      return fallback
    } finally {
      try {
        db.close()
      } catch (err) {
        log.debug(`${label} db.close failed`, err)
      }
    }
  }

  /** Recent messages for one chat, oldest → newest (chronological). */
  listMessages(chatJid: string, limit = 200): WaStoreMessage[] {
    return this.withDb([], 'listMessages', (db) => {
      const rows = db
        .prepare(`SELECT ${this.columns(db)} FROM messages WHERE chat_jid = ? ORDER BY timestamp DESC LIMIT ?`)
        .all(chatJid, limit) as MessageRow[]
      return this.attachReactions(rows.map(mapRow).reverse(), this.reactionsByChat(db, chatJid))
    })
  }

  /**
   * EVERY stored message of one chat, oldest → newest, streamed in pages so a
   * very long thread never needs one giant result set. Used to write the full
   * per-chat transcript into the chat's workspace folder.
   */
  listAllMessages(chatJid: string, pageSize = 2_000): WaStoreMessage[] {
    return this.withDb([], 'listAllMessages', (db) => {
      const stmt = db.prepare(
        `SELECT ${this.columns(db)} FROM messages WHERE chat_jid = ? ORDER BY timestamp ASC LIMIT ? OFFSET ?`
      )
      const out: WaStoreMessage[] = []
      for (let offset = 0; ; offset += pageSize) {
        const rows = stmt.all(chatJid, pageSize, offset) as MessageRow[]
        for (const r of rows) out.push(mapRow(r))
        if (rows.length < pageSize) break
      }
      return this.attachReactions(out, this.reactionsByChat(db, chatJid))
    })
  }

  /**
   * The OWNER's own typed text messages (from his phone or the desktop app —
   * never the agent's), newest-last. Scoped to one chat, or across all chats
   * when `chatJid` is omitted. This is the sample the agent learns his voice from.
   */
  listOwnerMessages(limit: number, chatJid?: string): WaStoreMessage[] {
    return this.withDb([], 'listOwnerMessages', (db) => {
      const cols = this.columns(db)
      const notAgent = cols.includes('origin') ? "AND COALESCE(origin, '') != 'agent'" : ''
      const where = `is_from_me = 1 AND COALESCE(content, '') != '' ${notAgent}${chatJid ? ' AND chat_jid = ?' : ''}`
      const stmt = db.prepare(`SELECT ${cols} FROM messages WHERE ${where} ORDER BY timestamp DESC LIMIT ?`)
      const rows = (chatJid ? stmt.all(chatJid, limit) : stmt.all(limit)) as MessageRow[]
      return rows.map(mapRow).reverse()
    })
  }

  /** Distinct full sender JIDs observed in the synced store for one bare user
   *  (group participants carry a user part only). Read-only, per call. */
  lookupSenderJidsByUser(user: string, limit = 4): string[] {
    const u = (user ?? '').trim()
    if (!u) return []
    return this.withDb([], 'lookupSenderJidsByUser', (db) => {
      const rows = db
        .prepare(`SELECT DISTINCT sender FROM messages WHERE sender LIKE ? LIMIT ?`)
        .all(`${u}@%`, limit) as Array<{ sender: string | null }>
      return rows.map((r) => (r.sender ?? '').trim()).filter(Boolean)
    })
  }

  /**
   * Search the COMPLETE archive. With `chatJid` it is one chat's history (a
   * worker's scope); without, every chat (the master's scope). Keywords are
   * AND-matched against text and media filenames; dates are epoch ms. Results
   * carry their chat and are newest-first unless `oldestFirst`.
   */
  searchMessages(opts: WaStoreSearch): WaStoreHit[] {
    return this.withDb([] as WaStoreHit[], 'searchMessages', (db) => {
      const cols = this.columns(db)
        .split(',')
        .map((c) => `m.${c.trim()}`)
        .join(', ')
      const where: string[] = []
      const params: unknown[] = []
      if (opts.chatJid) {
        where.push('m.chat_jid = ?')
        params.push(opts.chatJid)
      }
      const terms = (opts.query ?? '')
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length > 0)
        .slice(0, 8)
      for (const t of terms) {
        const like = `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
        where.push(`(COALESCE(m.content, '') LIKE ? ESCAPE '\\' OR COALESCE(m.filename, '') LIKE ? ESCAPE '\\')`)
        params.push(like, like)
      }
      if (opts.sender) {
        where.push('m.sender LIKE ?')
        params.push(`%${opts.sender.replace(/[%_]/g, '')}%`)
      }
      if (opts.author === 'contact') where.push('m.is_from_me = 0')
      else if (opts.author === 'owner' || opts.author === 'agent') {
        where.push('m.is_from_me = 1')
        if (cols.includes('origin')) where.push(opts.author === 'agent' ? "COALESCE(m.origin, '') = 'agent'" : "COALESCE(m.origin, '') != 'agent'")
      }
      if (opts.mediaType) {
        if (opts.mediaType === 'any') where.push("COALESCE(m.media_type, '') != ''")
        else {
          where.push('m.media_type = ?')
          params.push(opts.mediaType)
        }
      }
      // Dates: go-sqlite3 writes "YYYY-MM-DD HH:MM:SS.fffffffff±HH:MM", which
      // SQLite's julianday() parses (offset-normalized). Rows it cannot parse are
      // kept here and decided by the exact JS check below.
      const epoch = "((julianday(m.timestamp) - 2440587.5) * 86400000.0)"
      if (opts.after) {
        where.push(`(julianday(m.timestamp) IS NULL OR ${epoch} >= ?)`)
        params.push(opts.after)
      }
      if (opts.before) {
        where.push(`(julianday(m.timestamp) IS NULL OR ${epoch} <= ?)`)
        params.push(opts.before)
      }
      const limit = Math.max(1, Math.min(opts.limit ?? 30, 500))
      params.push(limit * 2)
      const rows = db
        .prepare(
          `SELECT ${cols}, m.chat_jid AS chat_jid, c.name AS chat_name
             FROM messages m LEFT JOIN chats c ON c.jid = m.chat_jid
            ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
            ORDER BY m.timestamp ${opts.oldestFirst ? 'ASC' : 'DESC'} LIMIT ?`
        )
        .all(...params) as Array<MessageRow & { chat_jid: string; chat_name: string | null }>
      const out: WaStoreHit[] = []
      for (const r of rows) {
        const m = mapRow(r)
        if (opts.after && m.timestamp > 0 && m.timestamp < opts.after) continue
        if (opts.before && m.timestamp > 0 && m.timestamp > opts.before) continue
        out.push({ ...m, chatJid: r.chat_jid, ...(r.chat_name ? { chatName: r.chat_name } : {}) })
        if (out.length >= limit) break
      }
      return out
    })
  }

  /** The messages around one message of a chat, oldest → newest. */
  messageWindow(chatJid: string, id: string, before = 6, after = 6): WaStoreMessage[] {
    return this.withDb([] as WaStoreMessage[], 'messageWindow', (db) => {
      const cols = this.columns(db)
      const anchor = db.prepare(`SELECT timestamp FROM messages WHERE chat_jid = ? AND id = ?`).get(chatJid, id) as
        | { timestamp: unknown }
        | undefined
      if (!anchor) return []
      const b = Math.max(0, Math.min(before, 50))
      const a = Math.max(0, Math.min(after, 50))
      const older = db
        .prepare(`SELECT ${cols} FROM messages WHERE chat_jid = ? AND timestamp < ? ORDER BY timestamp DESC LIMIT ?`)
        .all(chatJid, anchor.timestamp, b) as MessageRow[]
      const self = db.prepare(`SELECT ${cols} FROM messages WHERE chat_jid = ? AND id = ?`).all(chatJid, id) as MessageRow[]
      const newer = db
        .prepare(`SELECT ${cols} FROM messages WHERE chat_jid = ? AND timestamp > ? ORDER BY timestamp ASC LIMIT ?`)
        .all(chatJid, anchor.timestamp, a) as MessageRow[]
      return this.attachReactions([...older.reverse(), ...self, ...newer].map(mapRow), this.reactionsByChat(db, chatJid))
    })
  }

  /**
   * The latest message of every chat (newest chat first) — the master's
   * "who is waiting for me" view: a chat whose latest message is the CONTACT's
   * has an unanswered message.
   */
  chatHeads(limit = 200): Array<{ chatJid: string; chatName?: string; last: WaStoreMessage }> {
    return this.withDb([] as Array<{ chatJid: string; chatName?: string; last: WaStoreMessage }>, 'chatHeads', (db) => {
      const cols = this.columns(db)
        .split(',')
        .map((c) => `m.${c.trim()}`)
        .join(', ')
      const rows = db
        .prepare(
          `SELECT ${cols}, m.chat_jid AS chat_jid, c.name AS chat_name
             FROM messages m
             JOIN (SELECT chat_jid, MAX(timestamp) AS ts FROM messages GROUP BY chat_jid) last
               ON last.chat_jid = m.chat_jid AND last.ts = m.timestamp
             LEFT JOIN chats c ON c.jid = m.chat_jid
            ORDER BY m.timestamp DESC LIMIT ?`
        )
        .all(Math.max(1, Math.min(limit, 2000))) as Array<MessageRow & { chat_jid: string; chat_name: string | null }>
      const seen = new Set<string>()
      const out: Array<{ chatJid: string; chatName?: string; last: WaStoreMessage }> = []
      for (const r of rows) {
        if (seen.has(r.chat_jid)) continue
        seen.add(r.chat_jid)
        out.push({ chatJid: r.chat_jid, ...(r.chat_name ? { chatName: r.chat_name } : {}), last: mapRow(r) })
      }
      return out
    })
  }

  /** How many messages the store holds for one chat. */
  countMessages(chatJid: string): number {
    return this.withDb(0, 'countMessages', (db) => {
      const row = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_jid = ?').get(chatJid) as { n?: number } | undefined
      return Number(row?.n ?? 0)
    })
  }

  /**
   * One message of THIS chat, by id, or null. A message id that belongs to another
   * chat is never returned: callers scope media and history reads by chat.
   */
  getMessage(chatJid: string, id: string): WaStoreMessage | null {
    return this.withDb(null as WaStoreMessage | null, 'getMessage', (db) => {
      const row = db.prepare(`SELECT ${this.columns(db)} FROM messages WHERE chat_jid = ? AND id = ?`).get(chatJid, id) as
        | MessageRow
        | undefined
      if (!row) return null
      const [m] = this.attachReactions([mapRow(row)], this.reactionsByIds(db, [id]))
      return m ?? null
    })
  }

  /** Look up one message by exact id across all chats (used by master media lookup). */
  getMessageById(id: string): WaStoreHit | null {
    return this.withDb(null as WaStoreHit | null, 'getMessageById', (db) => {
      const cols = this.columns(db).split(',').map((c) => `m.${c.trim()}`).join(', ')
      const row = db
        .prepare(
          `SELECT ${cols}, m.chat_jid AS chat_jid, c.name AS chat_name
             FROM messages m LEFT JOIN chats c ON c.jid = m.chat_jid
            WHERE m.id = ? LIMIT 1`
        )
        .get(id) as (MessageRow & { chat_jid: string; chat_name: string | null }) | undefined
      if (!row) return null
      const [m] = this.attachReactions([mapRow(row)], this.reactionsByIds(db, [id]))
      return m ? { ...m, chatJid: row.chat_jid, ...(row.chat_name ? { chatName: row.chat_name } : {}) } : null
    })
  }
}

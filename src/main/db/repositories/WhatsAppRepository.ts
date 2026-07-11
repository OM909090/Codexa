import type { Statement, Transaction } from 'better-sqlite3'
import type { WhatsAppContact, WhatsAppContactStatus, WhatsAppMessage } from '@shared/types'
import type { DatabaseService } from '../../core/DatabaseService'

/** Row shapes as stored. */
interface ContactRow {
  jid: string
  name: string | null
  status: string | null
  phone: string | null
  country: string | null
  flag: string | null
  paused: number | null
  last_active_at: number | null
}

interface MessageRow {
  jid: string
  direction: string | null
  text: string | null
  created_at: number | null
}

/** How many messages to retain (and return) per WhatsApp thread. */
const MAX_PER_JID = 500

/**
 * Persistence for the WhatsApp workspace: the contact registry and per-thread
 * message log. Keeping these in SQLite means the contact list and live
 * conversations survive an app restart — the owner no longer has to unlink and
 * relink just to repopulate everything.
 */
export class WhatsAppRepository {
  private readonly upsertContactStmt: Statement
  private readonly listContactsStmt: Statement
  private readonly insertMessageStmt: Statement
  private readonly listMessagesStmt: Statement
  private readonly pruneMessagesStmt: Statement
  private readonly clearContactsStmt: Statement
  private readonly clearMessagesStmt: Statement
  private readonly insertMessageTxn: Transaction
  private readonly clearAllTxn: Transaction

  constructor(db: DatabaseService) {
    this.upsertContactStmt = db.raw.prepare(
      `INSERT INTO whatsapp_contacts (jid, name, status, phone, country, flag, paused, last_active_at, updated_at)
       VALUES (@jid, @name, @status, @phone, @country, @flag, @paused, @lastActiveAt, @updatedAt)
       ON CONFLICT(jid) DO UPDATE SET
         name = excluded.name,
         status = excluded.status,
         phone = excluded.phone,
         country = excluded.country,
         flag = excluded.flag,
         paused = excluded.paused,
         last_active_at = excluded.last_active_at,
         updated_at = excluded.updated_at`
    )
    this.listContactsStmt = db.raw.prepare(
      `SELECT jid, name, status, phone, country, flag, paused, last_active_at
       FROM whatsapp_contacts
       ORDER BY last_active_at DESC`
    )
    this.insertMessageStmt = db.raw.prepare(
      `INSERT INTO whatsapp_messages (jid, direction, text, created_at)
       VALUES (@jid, @direction, @text, @createdAt)`
    )
    this.listMessagesStmt = db.raw.prepare(
      `SELECT jid, direction, text, created_at
       FROM whatsapp_messages
       WHERE jid = ?
       ORDER BY id ASC
       LIMIT ?`
    )
    this.pruneMessagesStmt = db.raw.prepare(
      `DELETE FROM whatsapp_messages
       WHERE jid = @jid AND id NOT IN (
         SELECT id FROM whatsapp_messages WHERE jid = @jid ORDER BY id DESC LIMIT @keep
       )`
    )
    this.clearContactsStmt = db.raw.prepare(`DELETE FROM whatsapp_contacts`)
    this.clearMessagesStmt = db.raw.prepare(`DELETE FROM whatsapp_messages`)
    // Insert + ring-buffer prune atomically (a prune failure must not leave the
    // row written under a thrown error).
    this.insertMessageTxn = db.raw.transaction((m: WhatsAppMessage) => {
      this.insertMessageStmt.run({ jid: m.jid, direction: m.direction, text: m.text, createdAt: m.createdAt })
      this.pruneMessagesStmt.run({ jid: m.jid, keep: MAX_PER_JID })
    })
    // Wipe messages + contacts atomically so unlink can't leave contacts
    // without messages (or vice-versa) if it's interrupted mid-way.
    this.clearAllTxn = db.raw.transaction(() => {
      this.clearMessagesStmt.run()
      this.clearContactsStmt.run()
    })
  }

  upsertContact(c: WhatsAppContact): void {
    this.upsertContactStmt.run({
      jid: c.jid,
      name: c.name,
      status: c.status,
      phone: c.phone ?? null,
      country: c.country ?? null,
      flag: c.flag ?? null,
      paused: c.paused ? 1 : 0,
      lastActiveAt: c.lastActiveAt ?? null,
      updatedAt: Date.now()
    })
  }

  listContacts(): WhatsAppContact[] {
    const rows = this.listContactsStmt.all() as ContactRow[]
    return rows.map((r) => ({
      jid: r.jid,
      name: r.name ?? r.jid,
      status: (r.status as WhatsAppContactStatus | null) ?? 'known_unchatted',
      lastActiveAt: r.last_active_at ?? undefined,
      paused: r.paused === 1,
      phone: r.phone ?? undefined,
      country: r.country ?? undefined,
      flag: r.flag ?? undefined
    }))
  }

  /** Wipe all persisted WhatsApp contacts + messages (used on unlink). */
  clearAll(): void {
    this.clearAllTxn()
  }

  insertMessage(m: WhatsAppMessage): void {
    this.insertMessageTxn(m)
  }

  listMessages(jid: string, limit = MAX_PER_JID): WhatsAppMessage[] {
    const rows = this.listMessagesStmt.all(jid, limit) as MessageRow[]
    return rows.map((r) => ({
      jid: r.jid,
      direction: r.direction === 'outbound' ? 'outbound' : 'inbound',
      text: r.text ?? '',
      createdAt: r.created_at ?? 0
    }))
  }
}

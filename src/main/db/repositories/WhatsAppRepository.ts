import type { Statement, Transaction } from 'better-sqlite3'
import type { WhatsAppContact, WhatsAppContactStatus, WhatsAppDeadLetter, WhatsAppMessage } from '@shared/types'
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
  quarantined: number | null
  last_active_at: number | null
  kind: string | null
  lid: string | null
  display: string | null
  participant_count: number | null
}

interface MessageRow {
  jid: string
  direction: string | null
  text: string | null
  created_at: number | null
  wa_id?: string | null
}

interface OutboundRow {
  jid: string
  text: string
  position: number
}

interface AnchorRow {
  jid: string
  waId: string
  direction: string | null
  createdAt: number | null
  cnt: number
}

/**
 * Per-thread anchor for WhatsApp's ON-DEMAND history sync: the OLDEST stored
 * message that still carries a WhatsApp message id, plus how many such messages
 * the thread holds. WhatsApp pushes its bulk history bundle only ONCE, when a
 * device is first linked; afterwards older messages must be REQUESTED per chat,
 * anchored on the oldest message the client already has.
 */
export interface WhatsAppHistoryAnchor {
  jid: string
  /** WhatsApp id of the oldest stored message (the request anchor). */
  waId: string
  /** Whether that anchor message was sent by us (part of the anchor key). */
  fromMe: boolean
  /** Anchor timestamp in ms. */
  createdAt: number
  /** How many WhatsApp-id'd messages this thread currently holds. */
  count: number
}

interface DeadLetterRow {
  jid: string
  text: string | null
  reason: string | null
  attempts: number | null
  created_at: number | null
}

/** How many messages to retain (and return) per WhatsApp thread. */
const MAX_PER_JID = 2000

/** Global cap on retained dead-lettered inbound turns. They hold inbound PII and
 *  were previously append-only with no bound, so keep only the newest N as a
 *  ring buffer (mirrors the per-thread message prune). */
const MAX_DEAD_LETTERS = 500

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
  private readonly historyAnchorsStmt: Statement
  private readonly pruneMessagesStmt: Statement
  private readonly clearContactsStmt: Statement
  private readonly clearMessagesStmt: Statement
  private readonly listOutboundStmt: Statement
  private readonly clearOutboundJidStmt: Statement
  private readonly insertOutboundStmt: Statement
  private readonly clearOutboundStmt: Statement
  private readonly insertDeadLetterStmt: Statement
  private readonly pruneDeadLettersStmt: Statement
  private readonly listDeadLettersStmt: Statement
  private readonly clearDeadLettersStmt: Statement
  private readonly insertMessageTxn: Transaction
  private readonly insertDeadLetterTxn: Transaction
  private readonly replaceOutboundTxn: Transaction
  private readonly clearAllTxn: Transaction

  constructor(db: DatabaseService) {
    this.upsertContactStmt = db.raw.prepare(
      `INSERT INTO whatsapp_contacts (jid, name, status, phone, country, flag, paused, quarantined, last_active_at, updated_at, kind, lid, display, participant_count)
       VALUES (@jid, @name, @status, @phone, @country, @flag, @paused, @quarantined, @lastActiveAt, @updatedAt, @kind, @lid, @display, @participantCount)
       ON CONFLICT(jid) DO UPDATE SET
         name = excluded.name,
         status = excluded.status,
         phone = excluded.phone,
         country = excluded.country,
         flag = excluded.flag,
         -- USER DECISIONS, not synced facts. "paused" is stop-the-agent-replying
         -- for one chat and "quarantined" is a safety hold; neither exists in
         -- WhatsApp own roster data, so nothing upstream can reconstruct them.
         --
         -- COALESCE (the pattern SessionRepository uses for the same class of
         -- column) means an upsert that OMITS the flag preserves it, instead of
         -- writing 0 and silently un-pausing a chat the user muted. Today every
         -- caller supplies the live value from the bridge rehydrated paused /
         -- quarantined sets, so this is not a behaviour change - it removes the
         -- requirement that they all keep remembering to. An explicit false binds
         -- 0 rather than NULL, so un-pausing still works.
         paused = COALESCE(excluded.paused, whatsapp_contacts.paused),
         quarantined = COALESCE(excluded.quarantined, whatsapp_contacts.quarantined),
         last_active_at = excluded.last_active_at,
         updated_at = excluded.updated_at,
         kind = excluded.kind,
         lid = excluded.lid,
         display = excluded.display,
         participant_count = excluded.participant_count`
    )
    this.listContactsStmt = db.raw.prepare(
      `SELECT jid, name, status, phone, country, flag, paused, quarantined, last_active_at, kind, lid, display, participant_count
       FROM whatsapp_contacts
       ORDER BY last_active_at DESC`
    )
    this.insertMessageStmt = db.raw.prepare(
      `INSERT INTO whatsapp_messages (jid, direction, text, created_at, wa_id)
       VALUES (@jid, @direction, @text, @createdAt, @waId)
       ON CONFLICT(jid, wa_id) DO NOTHING`
    )
    // NEWEST rows, re-ordered ascending — so the result is the RECENT tail in
    // chronological order, which is what every caller wants.
    //
    // `ORDER BY id ASC LIMIT ?` returned the OLDEST N instead. Both callers then
    // apply `.slice(-depth)` expecting recent history, so on a thread longer than
    // the limit they were handed the tail of the ARCHIVE: `buildGroupContext` fed
    // the model messages from the start of the conversation as if they were the
    // latest, and the UI's thread view showed the oldest page.
    this.listMessagesStmt = db.raw.prepare(
      `SELECT jid, direction, text, created_at, wa_id FROM (
         SELECT jid, direction, text, created_at, wa_id, id
         FROM whatsapp_messages
         WHERE jid = ?
         ORDER BY id DESC
         LIMIT ?
       ) ORDER BY id ASC`
    )
    // Oldest wa_id'd message per thread + that thread's depth, ordered by the
    // thread's most recent activity. One statement: the inner aggregate picks
    // each thread's first qualifying row id, the outer join reads that row.
    this.historyAnchorsStmt = db.raw.prepare(
      `SELECT m.jid AS jid, m.wa_id AS waId, m.direction AS direction, m.created_at AS createdAt, t.cnt AS cnt
       FROM whatsapp_messages m
       JOIN (
         SELECT jid, MIN(id) AS firstId, MAX(created_at) AS newest, COUNT(*) AS cnt
         FROM whatsapp_messages
         WHERE wa_id IS NOT NULL
         GROUP BY jid
       ) t ON t.jid = m.jid AND t.firstId = m.id
       ORDER BY t.newest DESC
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
    this.listOutboundStmt = db.raw.prepare(
      `SELECT jid, text, position
       FROM whatsapp_outbox
       ORDER BY id ASC`
    )
    this.clearOutboundJidStmt = db.raw.prepare(`DELETE FROM whatsapp_outbox WHERE jid = ?`)
    this.insertOutboundStmt = db.raw.prepare(
      `INSERT INTO whatsapp_outbox (jid, text, position, created_at)
       VALUES (@jid, @text, @position, @createdAt)`
    )
    this.clearOutboundStmt = db.raw.prepare(`DELETE FROM whatsapp_outbox`)
    this.insertDeadLetterStmt = db.raw.prepare(
      `INSERT INTO whatsapp_dead_letters (jid, text, reason, attempts, created_at)
       VALUES (@jid, @text, @reason, @attempts, @createdAt)`
    )
    this.pruneDeadLettersStmt = db.raw.prepare(
      `DELETE FROM whatsapp_dead_letters
       WHERE id NOT IN (SELECT id FROM whatsapp_dead_letters ORDER BY id DESC LIMIT @keep)`
    )
    this.listDeadLettersStmt = db.raw.prepare(
      `SELECT jid, text, reason, attempts, created_at
       FROM whatsapp_dead_letters
       ORDER BY id ASC`
    )
    this.clearDeadLettersStmt = db.raw.prepare(`DELETE FROM whatsapp_dead_letters`)
    // Insert + ring-buffer prune atomically (a prune failure must not leave the
    // row written under a thrown error).
    this.insertMessageTxn = db.raw.transaction((m: WhatsAppMessage, waId: string | null) => {
      const info = this.insertMessageStmt.run({ jid: m.jid, direction: m.direction, text: m.text, createdAt: m.createdAt, waId })
      if (info.changes > 0) this.pruneMessagesStmt.run({ jid: m.jid, keep: MAX_PER_JID })
      return info.changes > 0
    })
    // Insert + newest-N ring-buffer prune atomically (same pattern as messages).
    this.insertDeadLetterTxn = db.raw.transaction(
      (entry: { jid: string; text: string; reason: string; attempts: number }) => {
        this.insertDeadLetterStmt.run({
          jid: entry.jid,
          text: entry.text,
          reason: entry.reason,
          attempts: entry.attempts,
          createdAt: Date.now()
        })
        this.pruneDeadLettersStmt.run({ keep: MAX_DEAD_LETTERS })
      }
    )
    this.replaceOutboundTxn = db.raw.transaction((jid: string, texts: string[]) => {
      this.clearOutboundJidStmt.run(jid)
      texts.forEach((text, position) => {
        this.insertOutboundStmt.run({ jid, text, position, createdAt: Date.now() })
      })
    })
    // Wipe messages + contacts atomically so unlink can't leave contacts
    // without messages (or vice-versa) if it's interrupted mid-way. Dead
    // letters carry inbound message text (PII), so they are wiped on unlink too.
    this.clearAllTxn = db.raw.transaction(() => {
      this.clearMessagesStmt.run()
      this.clearOutboundStmt.run()
      this.clearDeadLettersStmt.run()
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
      // `undefined` binds to NULL, which the COALESCE in the ON CONFLICT clause
      // reads as "leave the stored value alone". `c.paused ? 1 : 0` collapsed
      // undefined to 0, so a caller that simply did not know the flag CLEARED it.
      // An explicit `false` still binds 0 and still un-pauses (COALESCE only
      // skips NULL), so `setPaused(jid, false)` is unaffected.
      paused: c.paused === undefined ? null : c.paused ? 1 : 0,
      quarantined: c.quarantined === undefined ? null : c.quarantined ? 1 : 0,
      lastActiveAt: c.lastActiveAt ?? null,
      updatedAt: Date.now(),
      kind: c.kind ?? 'dm',
      lid: c.lid ?? null,
      display: c.display ?? null,
      participantCount: c.participantCount ?? null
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
      quarantined: r.quarantined === 1,
      phone: r.phone ?? undefined,
      country: r.country ?? undefined,
      flag: r.flag ?? undefined,
      kind: r.kind === 'group' ? 'group' : 'dm',
      lid: r.lid ?? undefined,
      display: r.display ?? undefined,
      participantCount: r.participant_count ?? undefined
    }))
  }

  /** Wipe all persisted WhatsApp contacts + messages (used on unlink). */
  clearAll(): void {
    this.clearAllTxn()
  }

  /** Insert a message, returning true when a NEW row was written. When `waId`
   *  is provided it dedups against a prior insert of the same id in this thread
   *  (ON CONFLICT DO NOTHING → returns false); a null/absent waId always inserts
   *  (outbound/agent sends, legacy rows). Lets callers emit/reply only for
   *  genuinely-new messages so an offline/history re-sync never duplicates the
   *  chat log or re-triggers a reply. */
  insertMessage(m: WhatsAppMessage, waId?: string | null): boolean {
    return this.insertMessageTxn(m, waId ?? null) as boolean
  }

  /**
   * Backfill anchors for the most-recently-active threads (newest activity
   * first). Only rows with a `wa_id` qualify: the agent's own sends have none
   * and cannot anchor a server-side history request.
   */
  historyAnchors(limit = 25): WhatsAppHistoryAnchor[] {
    const rows = this.historyAnchorsStmt.all(limit) as AnchorRow[]
    return rows.map((r) => ({
      jid: r.jid,
      waId: r.waId,
      fromMe: r.direction === 'outbound',
      createdAt: r.createdAt ?? 0,
      count: r.cnt ?? 0
    }))
  }

  listMessages(jid: string, limit = MAX_PER_JID): WhatsAppMessage[] {
    const rows = this.listMessagesStmt.all(jid, limit) as MessageRow[]
    return rows.map((r) => ({
      jid: r.jid,
      direction: r.direction === 'outbound' ? 'outbound' : 'inbound',
      text: r.text ?? '',
      createdAt: r.created_at ?? 0,
      ...(r.wa_id ? { waId: r.wa_id } : {})
    }))
  }

  listOutbound(): Array<{ jid: string; texts: string[] }> {
    return groupOutboundRows(this.listOutboundStmt.all() as OutboundRow[])
  }

  replaceOutbound(jid: string, texts: string[]): void {
    this.replaceOutboundTxn(jid, texts)
  }

  /** Persist a dead-lettered inbound turn (crash/timeout before a reply),
   *  bounding the table to the newest {@link MAX_DEAD_LETTERS} entries. */
  insertDeadLetter(entry: { jid: string; text: string; reason: string; attempts: number }): void {
    this.insertDeadLetterTxn(entry)
  }

  /** All dead-lettered inbound turns (oldest → newest) for inspection/retry. */
  listDeadLetters(): WhatsAppDeadLetter[] {
    const rows = this.listDeadLettersStmt.all() as DeadLetterRow[]
    return rows.map((r) => ({
      jid: r.jid,
      text: r.text ?? '',
      reason: r.reason ?? '',
      attempts: r.attempts ?? 1,
      createdAt: r.created_at ?? 0
    }))
  }
}

/** Fold ordered SQL rows into isolated per-contact FIFO queues. Exported as a
 * pure function so queue restoration can be regression-tested without loading
 * Electron's native SQLite build in the Node test process. */
export function groupOutboundRows(rows: OutboundRow[]): Array<{ jid: string; texts: string[] }> {
  const grouped = new Map<string, string[]>()
  for (const row of rows) {
    const texts = grouped.get(row.jid) ?? []
    texts.push(row.text)
    grouped.set(row.jid, texts)
  }
  return [...grouped].map(([jid, texts]) => ({ jid, texts }))
}

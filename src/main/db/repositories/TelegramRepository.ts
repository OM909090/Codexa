import type { Statement, Transaction } from 'better-sqlite3'
import type { DatabaseService } from '../../core/DatabaseService'

/** Row shapes as stored. */
interface OutboundRow {
  chat_id: string
  text: string
  position: number
}

/**
 * Durable relay outbox for the Telegram bridge — messages that exhausted
 * their retries and are waiting out a Telegram outage. Previously in-memory
 * only, so a restart mid-outage silently dropped a reply the owner had been
 * waiting on (F-12). Mirrors the WhatsApp durable outbox, scoped to Telegram's
 * numeric chat-id FIFO queues.
 */
export class TelegramRepository {
  private readonly listOutboundStmt: Statement
  private readonly clearOutboundChatStmt: Statement
  private readonly insertOutboundStmt: Statement
  private readonly clearOutboundStmt: Statement
  private readonly replaceOutboundTxn: Transaction

  constructor(db: DatabaseService) {
    this.listOutboundStmt = db.raw.prepare(
      `SELECT chat_id, text, position
       FROM telegram_outbox
       ORDER BY id ASC`
    )
    this.clearOutboundChatStmt = db.raw.prepare('DELETE FROM telegram_outbox WHERE chat_id = ?')
    this.insertOutboundStmt = db.raw.prepare(
      `INSERT INTO telegram_outbox (chat_id, text, position, created_at)
       VALUES (@chatId, @text, @position, @createdAt)`
    )
    this.clearOutboundStmt = db.raw.prepare('DELETE FROM telegram_outbox')
    this.replaceOutboundTxn = db.raw.transaction((chatId: string, texts: string[]) => {
      this.clearOutboundChatStmt.run(chatId)
      texts.forEach((text, position) => {
        this.insertOutboundStmt.run({ chatId, text, position, createdAt: Date.now() })
      })
    })
  }

  /** Pending replies grouped by chat id, in FIFO order. */
  listOutbound(): Array<{ chatId: string; texts: string[] }> {
    return groupTelegramOutboundRows(this.listOutboundStmt.all() as OutboundRow[])
  }

  /** Replace one chat's durable pending-reply queue atomically. */
  replaceOutbound(chatId: string, texts: string[]): void {
    this.replaceOutboundTxn(chatId, texts)
  }

  /** Test helper: wipe every outbox row (never called in production paths). */
  clearAll(): void {
    this.clearOutboundStmt.run()
  }
}

/** Fold ordered SQL rows into isolated per-chat FIFO queues. Exported as a
 * pure function so queue restoration can be regression-tested without loading
 * the native SQLite build in the Node test process. */
export function groupTelegramOutboundRows(rows: OutboundRow[]): Array<{ chatId: string; texts: string[] }> {
  const grouped = new Map<string, string[]>()
  for (const row of rows) {
    const texts = grouped.get(row.chat_id) ?? []
    texts.push(row.text)
    grouped.set(row.chat_id, texts)
  }
  return [...grouped].map(([chatId, texts]) => ({ chatId, texts }))
}

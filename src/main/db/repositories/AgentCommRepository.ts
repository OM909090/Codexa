import type { Statement, Transaction } from 'better-sqlite3'
import type { AgentCommRecord, AgentCommStatus, WorkspaceId } from '@shared/types'
import type { DatabaseService } from '../../core/DatabaseService'

/** Row shape as stored. */
interface AgentCommRow {
  id: string
  from_workspace: string
  to_workspace: string
  to_conversation: string | null
  intent: string
  provenance: string | null
  status: string
  response: string | null
  error: string | null
  created_at: number
  resolved_at: number | null
}

/** Global cap on retained inter-agent relay rows (ring buffer). Bounds the table
 *  so a long-running install can't grow it without limit, while keeping enough
 *  history for the network log to be auditable across restarts. */
const MAX_RECORDS = 1000

/**
 * Persistence for the inter-agent communication network: one row per relay
 * exchange between workspace agents. Keeping it in SQLite means the "who asked
 * whom, when, and what came back" log survives an app restart instead of living
 * only in {@link AgentCommService}'s in-memory ring.
 *
 * The relay correlation id is the primary key, so the dispatch row ('sent') and
 * its settled state ('responded'/'failed'/'timeout'/'declined') are the SAME row
 * — {@link record} upserts, updating status/response/error/resolved_at in place.
 */
export class AgentCommRepository {
  private readonly upsertStmt: Statement
  private readonly listStmt: Statement
  private readonly pruneStmt: Statement
  private readonly recordTxn: Transaction

  constructor(db: DatabaseService) {
    this.upsertStmt = db.raw.prepare(
      `INSERT INTO agent_comm (id, from_workspace, to_workspace, to_conversation, intent, provenance, status, response, error, created_at, resolved_at)
       VALUES (@id, @fromWorkspace, @toWorkspace, @toConversation, @intent, @provenance, @status, @response, @error, @createdAt, @resolvedAt)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         response = excluded.response,
         error = excluded.error,
         resolved_at = excluded.resolved_at`
    )
    this.listStmt = db.raw.prepare(
      `SELECT id, from_workspace, to_workspace, to_conversation, intent, provenance, status, response, error, created_at, resolved_at
       FROM agent_comm
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`
    )
    this.pruneStmt = db.raw.prepare(
      `DELETE FROM agent_comm
       WHERE id NOT IN (SELECT id FROM agent_comm ORDER BY created_at DESC, rowid DESC LIMIT @keep)`
    )
    // Upsert + newest-N ring-buffer prune atomically (a prune failure must not
    // leave the row written under a thrown error).
    this.recordTxn = db.raw.transaction((rec: AgentCommRecord) => {
      this.upsertStmt.run({
        id: rec.id,
        fromWorkspace: rec.fromWorkspace,
        toWorkspace: rec.toWorkspace,
        toConversation: rec.toConversation ?? null,
        intent: rec.intent,
        provenance: rec.provenance ?? null,
        status: rec.status,
        response: rec.response ?? null,
        error: rec.error ?? null,
        createdAt: rec.createdAt,
        resolvedAt: rec.resolvedAt ?? null
      })
      this.pruneStmt.run({ keep: MAX_RECORDS })
    })
  }

  /** Persist (insert or update) one relay record, keyed by its correlation id. */
  record(rec: AgentCommRecord): void {
    this.recordTxn(rec)
  }

  /** The most recent relay records, NEWEST FIRST (matches the UI seed + the
   *  service's own recent() ordering). */
  recent(limit = 100): AgentCommRecord[] {
    const n = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 100
    const rows = this.listStmt.all(n) as AgentCommRow[]
    return rows.map(rowToRecord)
  }
}

/** Map a stored row back to the domain record (drop nulls to match the optional
 *  fields on {@link AgentCommRecord}). Exported so ordering/shape can be
 *  regression-tested without loading Electron's native SQLite build. */
export function rowToRecord(r: AgentCommRow): AgentCommRecord {
  return {
    id: r.id,
    fromWorkspace: r.from_workspace as WorkspaceId,
    toWorkspace: r.to_workspace as WorkspaceId,
    ...(r.to_conversation ? { toConversation: r.to_conversation } : {}),
    intent: r.intent,
    ...(r.provenance ? { provenance: r.provenance } : {}),
    status: r.status as AgentCommStatus,
    ...(r.response !== null ? { response: r.response } : {}),
    ...(r.error !== null ? { error: r.error } : {}),
    createdAt: r.created_at,
    ...(r.resolved_at !== null ? { resolvedAt: r.resolved_at } : {})
  }
}

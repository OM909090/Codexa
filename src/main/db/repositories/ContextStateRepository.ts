import type { Statement } from 'better-sqlite3'
import type { ContextState } from '@shared/types'
import type { DatabaseService } from '../../core/DatabaseService'
import type { MessageRef, PersistedContextLedger } from '../../contracts'
import { corruptRow } from './rowGuard'

/**
 * Prepared-statement wrapper over the `context_state` table (schema v32): one row
 * per conversation SCOPE holding the three things that must outlive the process
 * for the context meter and the compaction pipeline to stay truthful:
 *
 *   • the compaction WATERMARK — the last transcript row already folded into the
 *     session summary (so a restored conversation replays only what came after);
 *   • the LEDGER — calibration ratio, peak and compaction count;
 *   • the last SNAPSHOT — the reading the gauge showed when the scope was last used.
 *
 * Each writer touches only its own columns (UPSERT with a narrow SET), so a
 * watermark write can never clobber the ledger and vice versa.
 */
export class ContextStateRepository {
  private readonly getWatermarkStmt: Statement
  private readonly setWatermarkStmt: Statement
  private readonly clearWatermarkStmt: Statement
  private readonly getLedgerStmt: Statement
  private readonly saveLedgerStmt: Statement
  private readonly snapshotBySessionStmt: Statement
  private readonly snapshotByScopeStmt: Statement
  private readonly deleteScopeStmt: Statement
  private readonly deleteBySessionStmt: Statement

  constructor(db: DatabaseService) {
    this.getWatermarkStmt = db.raw.prepare(
      'SELECT watermark_session, watermark_id FROM context_state WHERE scope = ?'
    )
    this.setWatermarkStmt = db.raw.prepare(
      `INSERT INTO context_state (scope, watermark_session, watermark_id, updated_at)
       VALUES (@scope, @session, @id, @updatedAt)
       ON CONFLICT(scope) DO UPDATE SET
         watermark_session = @session, watermark_id = @id, updated_at = @updatedAt`
    )
    this.clearWatermarkStmt = db.raw.prepare(
      'UPDATE context_state SET watermark_session = NULL, watermark_id = NULL, updated_at = ? WHERE scope = ?'
    )
    this.getLedgerStmt = db.raw.prepare('SELECT ledger FROM context_state WHERE scope = ?')
    this.saveLedgerStmt = db.raw.prepare(
      `INSERT INTO context_state (scope, session_id, ledger, snapshot, updated_at)
       VALUES (@scope, @sessionId, @ledger, @snapshot, @updatedAt)
       ON CONFLICT(scope) DO UPDATE SET
         session_id = COALESCE(@sessionId, session_id),
         ledger = @ledger,
         snapshot = COALESCE(@snapshot, snapshot),
         updated_at = @updatedAt`
    )
    // Newest reading for a session. Several scopes can be bound to one session
    // (Telegram keeps a bare key and a per-chat key), so the latest write wins.
    this.snapshotBySessionStmt = db.raw.prepare(
      `SELECT snapshot FROM context_state
        WHERE session_id = ? AND snapshot IS NOT NULL
        ORDER BY updated_at DESC
        LIMIT 1`
    )
    this.snapshotByScopeStmt = db.raw.prepare('SELECT snapshot FROM context_state WHERE scope = ?')
    this.deleteScopeStmt = db.raw.prepare('DELETE FROM context_state WHERE scope = ?')
    this.deleteBySessionStmt = db.raw.prepare(
      'DELETE FROM context_state WHERE session_id = ? OR watermark_session = ?'
    )
  }

  getWatermark(scope: string): MessageRef | null {
    const row = this.getWatermarkStmt.get(scope) as
      | { watermark_session: string | null; watermark_id: number | null }
      | undefined
    if (!row?.watermark_session || typeof row.watermark_id !== 'number' || !Number.isFinite(row.watermark_id)) return null
    return { sessionId: row.watermark_session, id: row.watermark_id }
  }

  setWatermark(scope: string, ref: MessageRef): void {
    this.setWatermarkStmt.run({ scope, session: ref.sessionId, id: Math.floor(ref.id), updatedAt: Date.now() })
  }

  clearWatermark(scope: string): void {
    this.clearWatermarkStmt.run(Date.now(), scope)
  }

  getLedger(scope: string): PersistedContextLedger | null {
    const row = this.getLedgerStmt.get(scope) as { ledger: string | null } | undefined
    if (!row?.ledger) return null
    return parseJson<PersistedContextLedger>(row.ledger, 'context_state.ledger', isLedger)
  }

  saveLedger(
    scope: string,
    sessionId: string | undefined,
    ledger: PersistedContextLedger,
    snapshot: ContextState | null
  ): void {
    this.saveLedgerStmt.run({
      scope,
      sessionId: sessionId ?? null,
      ledger: JSON.stringify(ledger),
      snapshot: snapshot ? JSON.stringify(snapshot) : null,
      updatedAt: Date.now()
    })
  }

  snapshotForSession(sessionId: string): ContextState | null {
    const row = this.snapshotBySessionStmt.get(sessionId) as { snapshot: string | null } | undefined
    if (!row?.snapshot) return null
    return parseJson<ContextState>(row.snapshot, 'context_state.snapshot', isSnapshot)
  }

  snapshotForScope(scope: string): ContextState | null {
    const row = this.snapshotByScopeStmt.get(scope) as { snapshot: string | null } | undefined
    if (!row?.snapshot) return null
    return parseJson<ContextState>(row.snapshot, 'context_state.snapshot', isSnapshot)
  }

  deleteScope(scope: string): void {
    this.deleteScopeStmt.run(scope)
  }

  deleteBySession(sessionId: string): void {
    this.deleteBySessionStmt.run(sessionId, sessionId)
  }
}

function isLedger(v: unknown): v is PersistedContextLedger {
  const o = v as Partial<PersistedContextLedger> | null
  return !!o && typeof o === 'object' && typeof o.calibration === 'number' && Number.isFinite(o.calibration)
}

function isSnapshot(v: unknown): v is ContextState {
  const o = v as Partial<ContextState> | null
  return (
    !!o &&
    typeof o === 'object' &&
    typeof o.contextTokens === 'number' &&
    typeof o.usableContext === 'number' &&
    typeof o.scope === 'string'
  )
}

/** Parse a stored JSON column defensively: an undecodable row reads as absent
 *  (the meter then derives a fresh reading) and is reported once via rowGuard. */
function parseJson<T>(raw: string, what: string, valid: (v: unknown) => v is T): T | null {
  try {
    const v = JSON.parse(raw) as unknown
    return valid(v) ? v : null
  } catch (err) {
    return corruptRow(what, err, null)
  }
}

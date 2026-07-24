import type { Statement, Transaction } from 'better-sqlite3'
import type { DatabaseService } from '../../core/DatabaseService'

/** One long-term profile entry (a frequent command OR a coding-style note). */
export interface ProfileEntry {
  id: string
  scope: string
  kind: string
  text: string
  norm: string
  count: number
  updatedAt: number
}

/** Ring-buffer cap per (scope, kind) so capture can't grow the table forever. */
const MAX_PER_KIND = 300

/**
 * Prepared-statement wrapper over the `profile` table (mirrors the other
 * db/repositories). Backs Tier-2 long-term memory: frequency-counted command
 * stems and coding-style notes, keyed by (scope, kind, norm) with count-on-
 * conflict semantics. Synchronous better-sqlite3, invoked off the ReAct loop.
 */
export class ProfileRepository {
  private readonly recordStmt: Statement
  private readonly topStmt: Statement
  private readonly pruneStmt: Statement
  private readonly recordTxn: Transaction

  constructor(db: DatabaseService) {
    this.recordStmt = db.raw.prepare(
      `INSERT INTO profile (id, scope, kind, text, norm, count, created_at, updated_at)
       VALUES (@id, @scope, @kind, @text, @norm, 1, @now, @now)
       ON CONFLICT(scope, kind, norm) DO UPDATE SET
         count = count + 1, text = @text, updated_at = @now`
    )
    this.topStmt = db.raw.prepare(
      'SELECT * FROM profile WHERE scope = ? AND kind = ? ORDER BY count DESC, updated_at DESC LIMIT ?'
    )
    this.pruneStmt = db.raw.prepare(
      `DELETE FROM profile WHERE scope = @scope AND kind = @kind AND id NOT IN (
         SELECT id FROM profile WHERE scope = @scope AND kind = @kind ORDER BY count DESC, updated_at DESC LIMIT @keep
       )`
    )
    this.recordTxn = db.raw.transaction((e: { id: string; scope: string; kind: string; text: string; norm: string; now: number }) => {
      this.recordStmt.run(e)
      this.pruneStmt.run({ scope: e.scope, kind: e.kind, keep: MAX_PER_KIND })
    })
  }

  record(entry: { id: string; scope: string; kind: string; text: string; norm: string; now: number }): void {
    this.recordTxn(entry)
  }

  topByKind(scope: string, kind: string, limit: number): ProfileEntry[] {
    const safe = Math.min(Math.max(1, Math.floor(limit) || 10), 100)
    const rows = this.topStmt.all(scope, kind, safe) as Array<{
      id: string
      scope: string
      kind: string
      text: string
      norm: string
      count: number | null
      updated_at: number | null
    }>
    return rows.map((r) => ({
      id: r.id,
      scope: r.scope,
      kind: r.kind,
      text: r.text ?? '',
      norm: r.norm ?? '',
      count: r.count ?? 0,
      updatedAt: r.updated_at ?? 0
    }))
  }
}

import type { Statement } from 'better-sqlite3'
import type { MonthlyUsage, UsageStats, UsageSummary, WorkspaceUsage } from '@shared/ipc'
import { WORKSPACE_IDS, type WorkspaceId } from '@shared/types'
import type { DatabaseService } from '../../core/DatabaseService'

/** Row shape returned by the usage sum query. */
interface UsageSumRow {
  input_tokens: number | null
  output_tokens: number | null
  cost_usd: number | null
}

/** Row shape returned by the per-workspace monthly aggregate query. */
interface WorkspaceUsageRow extends UsageSumRow {
  workspace: string | null
}

/** Row shape returned by the month-bucketed aggregate query. */
interface MonthUsageRow extends UsageSumRow {
  month: string | null
}

export interface UsageDelta {
  sessionId: string
  inputTokens: number
  outputTokens: number
  costUsd?: number
}

/** A single ledger entry: a usage delta stamped with its workspace + time. */
export interface UsageEvent extends UsageDelta {
  workspace: WorkspaceId
  createdAt?: number
}

/** How long a raw usage-event ledger row is kept before pruning (~2 years) —
 *  far beyond the 12-month window `stats()` ever reads, so this is pure
 *  unbounded growth with no consumer past this age. */
const RETENTION_MS = 2 * 365 * 24 * 60 * 60 * 1000

/**
 * Thin prepared-statement wrapper over the `usage` table. `upsert` accumulates
 * token/cost deltas per session; `sum` aggregates across all sessions.
 */
export class UsageRepository {
  private readonly upsertStmt: Statement
  private readonly sumStmt: Statement
  private readonly getStmt: Statement
  private readonly insertEventStmt: Statement
  private readonly monthWorkspaceStmt: Statement
  private readonly monthsStmt: Statement
  private readonly pruneEventsStmt: Statement

  constructor(db: DatabaseService) {
    this.upsertStmt = db.raw.prepare(
      `INSERT INTO usage (session_id, input_tokens, output_tokens, cost_usd, updated_at)
       VALUES (@sessionId, @inputTokens, @outputTokens, @costUsd, @updatedAt)
       ON CONFLICT(session_id) DO UPDATE SET
         input_tokens = input_tokens + excluded.input_tokens,
         output_tokens = output_tokens + excluded.output_tokens,
         cost_usd = cost_usd + excluded.cost_usd,
         updated_at = excluded.updated_at`
    )
    this.sumStmt = db.raw.prepare(
      `SELECT
         COALESCE(SUM(input_tokens), 0) AS input_tokens,
         COALESCE(SUM(output_tokens), 0) AS output_tokens,
         COALESCE(SUM(cost_usd), 0) AS cost_usd
       FROM usage`
    )
    this.getStmt = db.raw.prepare(
      `SELECT input_tokens, output_tokens, cost_usd FROM usage WHERE session_id = ?`
    )
    this.insertEventStmt = db.raw.prepare(
      `INSERT INTO usage_events (session_id, workspace, input_tokens, output_tokens, cost_usd, created_at)
       VALUES (@sessionId, @workspace, @inputTokens, @outputTokens, @costUsd, @createdAt)`
    )
    // Per-workspace totals for a single local `YYYY-MM` bucket. created_at is
    // stored in epoch-millis, so divide by 1000 for the unixepoch modifier.
    this.monthWorkspaceStmt = db.raw.prepare(
      `SELECT workspace,
         COALESCE(SUM(input_tokens), 0) AS input_tokens,
         COALESCE(SUM(output_tokens), 0) AS output_tokens,
         COALESCE(SUM(cost_usd), 0) AS cost_usd
       FROM usage_events
       WHERE strftime('%Y-%m', created_at / 1000, 'unixepoch', 'localtime') = ?
       GROUP BY workspace`
    )
    // Recent months (most-recent-first), totals only.
    this.monthsStmt = db.raw.prepare(
      `SELECT strftime('%Y-%m', created_at / 1000, 'unixepoch', 'localtime') AS month,
         COALESCE(SUM(input_tokens), 0) AS input_tokens,
         COALESCE(SUM(output_tokens), 0) AS output_tokens,
         COALESCE(SUM(cost_usd), 0) AS cost_usd
       FROM usage_events
       GROUP BY month
       ORDER BY month DESC
       LIMIT ?`
    )
    this.pruneEventsStmt = db.raw.prepare(
      `DELETE FROM usage_events WHERE created_at < ?`
    )
    // Best-effort retention sweep on construction: `usage_events` is an
    // append-only ledger with one row per usage delta (potentially every
    // streamed chunk) and previously had no pruning anywhere in the codebase.
    // The `stats()` UI only ever reads the last `monthLimit` (default 12)
    // months, so anything older than ~2 years is pure unbounded growth with no
    // consumer — safe to drop. Cheap no-op when there's nothing old enough.
    try {
      this.pruneEventsStmt.run(Date.now() - RETENTION_MS)
    } catch {
      /* best-effort — never block startup on a prune failure */
    }
  }

  upsert(delta: UsageDelta): void {
    this.upsertStmt.run({
      sessionId: delta.sessionId,
      inputTokens: delta.inputTokens,
      outputTokens: delta.outputTokens,
      costUsd: delta.costUsd ?? 0,
      updatedAt: Date.now()
    })
  }

  /** Append a usage delta to the ledger for month/workspace bucketing. */
  insertEvent(ev: UsageEvent): void {
    this.insertEventStmt.run({
      sessionId: ev.sessionId,
      workspace: ev.workspace,
      inputTokens: ev.inputTokens,
      outputTokens: ev.outputTokens,
      costUsd: ev.costUsd ?? 0,
      createdAt: ev.createdAt ?? Date.now()
    })
  }

  sum(): UsageSummary {
    const row = this.sumStmt.get() as UsageSumRow | undefined
    return toSummary(row)
  }

  get(sessionId: string): UsageSummary {
    const row = this.getStmt.get(sessionId) as UsageSumRow | undefined
    return toSummary(row)
  }

  /**
   * Persistent, cross-workspace usage statistics. All-time totals come from the
   * cumulative `usage` table (so pre-existing installs keep their history);
   * monthly buckets + the per-workspace breakdown come from the append-only
   * `usage_events` ledger.
   */
  stats(now: number, monthLimit = 12): UsageStats {
    const allTime = this.sum()
    const monthKey = localMonthKey(now)

    const wsRows = this.monthWorkspaceStmt.all(monthKey) as WorkspaceUsageRow[]
    const byWorkspaceMap = new Map<string, WorkspaceUsage>()
    for (const row of wsRows) {
      const workspace = normalizeWorkspace(row.workspace)
      byWorkspaceMap.set(workspace, {
        workspace,
        inputTokens: row.input_tokens ?? 0,
        outputTokens: row.output_tokens ?? 0,
        costUsd: row.cost_usd ?? 0
      })
    }
    // Emit a stable row per workspace (zeroed when it hasn't spent this month)
    // so the UI can render a consistent breakdown.
    const byWorkspace: WorkspaceUsage[] = WORKSPACE_IDS.map(
      (w) => byWorkspaceMap.get(w) ?? { workspace: w, inputTokens: 0, outputTokens: 0, costUsd: 0 }
    )

    const monthRows = this.monthsStmt.all(monthLimit) as MonthUsageRow[]
    const months: MonthlyUsage[] = monthRows.map((row) => ({
      month: row.month ?? monthKey,
      inputTokens: row.input_tokens ?? 0,
      outputTokens: row.output_tokens ?? 0,
      costUsd: row.cost_usd ?? 0,
      byWorkspace: []
    }))

    const currentTotals = byWorkspace.reduce(
      (acc, w) => {
        acc.inputTokens += w.inputTokens
        acc.outputTokens += w.outputTokens
        acc.costUsd += w.costUsd
        return acc
      },
      { inputTokens: 0, outputTokens: 0, costUsd: 0 }
    )
    const currentMonth: MonthlyUsage = {
      month: monthKey,
      inputTokens: currentTotals.inputTokens,
      outputTokens: currentTotals.outputTokens,
      costUsd: currentTotals.costUsd,
      byWorkspace
    }

    return { allTime, currentMonth, months }
  }
}

/** Local `YYYY-MM` key for a timestamp (matches SQLite's localtime bucketing). */
function localMonthKey(ts: number): string {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = `${d.getMonth() + 1}`.padStart(2, '0')
  return `${y}-${m}`
}

/** Coerce a stored workspace string back to a known WorkspaceId. */
function normalizeWorkspace(w: string | null): WorkspaceId {
  return (WORKSPACE_IDS as readonly string[]).includes(w ?? '') ? (w as WorkspaceId) : 'assistant'
}

function toSummary(row: UsageSumRow | undefined): UsageSummary {
  return {
    inputTokens: row?.input_tokens ?? 0,
    outputTokens: row?.output_tokens ?? 0,
    costUsd: row?.cost_usd ?? 0
  }
}

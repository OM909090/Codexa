import type { Statement } from 'better-sqlite3'
import type { LastTurnUsage, ModelUsage, MonthlyUsage, UsageStats, UsageSummary, WorkspaceUsage } from '@shared/ipc'
import { WORKSPACE_IDS, type WorkspaceId } from '@shared/types'
import type { DatabaseService } from '../../core/DatabaseService'
import { maintenanceFailed } from './rowGuard'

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

/** Row shape returned by the per-model monthly aggregate query. */
interface ModelUsageRow extends UsageSumRow {
  model: string | null
  requests: number | null
}

/** Row shape returned by the monthly detail-metrics query. */
interface MetricsRow {
  requests: number | null
  cached_tokens: number | null
  reasoning_tokens: number | null
  avg_output: number | null
  avg_latency: number | null
}

/** Row shape returned by the last-turn ledger query. */
interface LastTurnRow {
  input_tokens: number | null
  output_tokens: number | null
  cached_tokens: number | null
  reasoning_tokens: number | null
  model: string | null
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
  /** Absent on legacy events; false for provider counts, true for local estimates. */
  estimated?: boolean
  createdAt?: number
  /** Resolved model id that produced the response (per-model metrics). */
  model?: string
  /** Prompt tokens served from a provider cache (provider-conditional). */
  cachedTokens?: number
  /** Reasoning/thinking tokens (provider-conditional). */
  reasoningTokens?: number
  /** Response generation latency in milliseconds. */
  latencyMs?: number
  /** `compaction` tags the compaction summarizer's own call. */
  purpose?: 'compaction' | 'narration'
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
  private readonly monthModelStmt: Statement
  private readonly monthMetricsStmt: Statement
  private readonly pruneEventsStmt: Statement
  private readonly lastTurnStmt: Statement
  private readonly peakInputStmt: Statement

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
    // Most recent ledger row for a session — the per-turn token counts that
    // approximate the live context-window fill (the cumulative `usage` table
    // would wrongly peg the gauge near 100% on a long conversation).
    // `id DESC` breaks ties on created_at. Several provider calls inside one ReAct
    // step can land in the same millisecond, and with created_at alone SQLite was
    // free to return ANY of them — so the gauge could hydrate a restored session
    // from an earlier, smaller turn. `id` is the AUTOINCREMENT insertion order, so
    // it is the exact "most recent" the doc claims.
    //
    // AUXILIARY rows (any `purpose`) are skipped. The compaction summarizer sends
    // the EVICTED transcript, so its input is neither the conversation's context
    // nor a turn — seeding the gauge from it would show a restored session at the
    // size of the history it just compacted away; a voice narration line is a
    // small side prompt, which would show it nearly empty.
    this.lastTurnStmt = db.raw.prepare(
      `SELECT input_tokens, output_tokens, cached_tokens, reasoning_tokens, model
         FROM usage_events
        WHERE session_id = ? AND purpose IS NULL
        ORDER BY created_at DESC, id DESC
        LIMIT 1`
    )
    // The largest single-turn prompt this session has ever sent. Restored as the
    // gauge's high-water mark so the "compacted from X%" marker survives a
    // restart — the last-turn row alone only knows the CURRENT (post-compaction)
    // fill, so seeding the peak from it would erase the pre-compaction level.
    this.peakInputStmt = db.raw.prepare(
      `SELECT COALESCE(MAX(input_tokens), 0) AS peak FROM usage_events
        WHERE session_id = ? AND purpose IS NULL`
    )
    this.insertEventStmt = db.raw.prepare(
      `INSERT INTO usage_events
         (session_id, workspace, input_tokens, output_tokens, cost_usd, model, cached_tokens, reasoning_tokens, latency_ms, purpose, estimated, created_at)
       VALUES
         (@sessionId, @workspace, @inputTokens, @outputTokens, @costUsd, @model, @cachedTokens, @reasoningTokens, @latencyMs, @purpose, @estimated, @createdAt)`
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
    // Per-model distribution for a single local `YYYY-MM` bucket (model
    // attribution + request count). A NULL model (pre-v15 rows) is grouped as
    // its own bucket and mapped to 'unknown' in stats().
    this.monthModelStmt = db.raw.prepare(
      `SELECT model,
         COALESCE(SUM(input_tokens), 0) AS input_tokens,
         COALESCE(SUM(output_tokens), 0) AS output_tokens,
         COALESCE(SUM(cost_usd), 0) AS cost_usd,
         COUNT(*) AS requests
       FROM usage_events
       WHERE strftime('%Y-%m', created_at / 1000, 'unixepoch', 'localtime') = ?
       GROUP BY model
       ORDER BY (COALESCE(SUM(input_tokens), 0) + COALESCE(SUM(output_tokens), 0)) DESC`
    )
    // Aggregate detail metrics for a single local `YYYY-MM` bucket: request
    // count, cached/reasoning token sums, average response (output) tokens, and
    // average NON-ZERO latency. AVG(NULLIF(latency_ms,0)) ignores pre-v15 rows
    // (latency_ms = 0) so the average reflects only measured latencies.
    this.monthMetricsStmt = db.raw.prepare(
      `SELECT
         COUNT(*) AS requests,
         COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
         COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
         COALESCE(AVG(output_tokens), 0) AS avg_output,
         COALESCE(AVG(NULLIF(latency_ms, 0)), 0) AS avg_latency
       FROM usage_events
       WHERE strftime('%Y-%m', created_at / 1000, 'unixepoch', 'localtime') = ?`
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
    } catch (err) {
      // Never block startup on a prune failure — but a prune that has been
      // failing for months is precisely how `usage_events` grows without bound
      // unnoticed, so the failure is reported rather than absorbed.
      maintenanceFailed('usage_events retention prune', err)
    }
  }

  upsert(delta: UsageDelta): void {
    this.upsertStmt.run({
      sessionId: delta.sessionId,
      inputTokens: safeTokens(delta.inputTokens),
      outputTokens: safeTokens(delta.outputTokens),
      costUsd: safeCost(delta.costUsd),
      updatedAt: Date.now()
    })
  }

  /** Append a usage delta to the ledger for month/workspace/model bucketing. */
  insertEvent(ev: UsageEvent): void {
    this.insertEventStmt.run({
      sessionId: ev.sessionId,
      workspace: ev.workspace,
      inputTokens: safeTokens(ev.inputTokens),
      outputTokens: safeTokens(ev.outputTokens),
      costUsd: safeCost(ev.costUsd),
      // model is nullable (pre-v15 rows / providers that don't report it);
      // the numeric dimensions reuse safeTokens (non-negative finite integer,
      // 0 on absence) — latency_ms is also a non-negative integer of ms.
      model: ev.model ?? null,
      cachedTokens: safeTokens(ev.cachedTokens),
      reasoningTokens: safeTokens(ev.reasoningTokens),
      latencyMs: safeTokens(ev.latencyMs),
      purpose: ev.purpose ?? null,
      estimated: ev.estimated === undefined ? null : Number(ev.estimated),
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
   * The most recent turn's per-turn token counts for a session, read from the
   * append-only `usage_events` ledger (NOT the cumulative `usage` table). This
   * is the correct source for the composer context gauge's window fill on a
   * restored session: cumulative input tokens would wrongly peg the bar near
   * 100%. Returns zeros when the session has no ledger row yet.
   */
  lastTurn(sessionId: string): LastTurnUsage {
    const row = this.lastTurnStmt.get(sessionId) as LastTurnRow | undefined
    // Peak is a separate aggregate over the whole session, not a field of the
    // last row — the last turn is usually SMALLER than the peak (that is the
    // point of compaction). One extra cheap indexed read, on restore only.
    const peak = (this.peakInputStmt.get(sessionId) as { peak: number | null } | undefined)?.peak ?? 0
    return {
      inputTokens: row?.input_tokens ?? 0,
      outputTokens: row?.output_tokens ?? 0,
      cachedTokens: row?.cached_tokens ?? 0,
      reasoningTokens: row?.reasoning_tokens ?? 0,
      ...(row?.model ? { model: row.model } : {}),
      peakInputTokens: peak > 0 ? peak : (row?.input_tokens ?? 0)
    }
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
    // Per-model distribution + detailed metrics for the current month (Req 4).
    const modelRows = this.monthModelStmt.all(monthKey) as ModelUsageRow[]
    const byModel: ModelUsage[] = modelRows.map((r) => ({
      model: r.model ?? 'unknown',
      inputTokens: r.input_tokens ?? 0,
      outputTokens: r.output_tokens ?? 0,
      costUsd: r.cost_usd ?? 0,
      requests: r.requests ?? 0
    }))
    const metrics = this.monthMetricsStmt.get(monthKey) as MetricsRow | undefined

    const currentMonth: MonthlyUsage = {
      month: monthKey,
      inputTokens: currentTotals.inputTokens,
      outputTokens: currentTotals.outputTokens,
      costUsd: currentTotals.costUsd,
      byWorkspace,
      requests: metrics?.requests ?? 0,
      cachedTokens: metrics?.cached_tokens ?? 0,
      reasoningTokens: metrics?.reasoning_tokens ?? 0,
      avgResponseTokens: Math.round(metrics?.avg_output ?? 0),
      avgLatencyMs: Math.round(metrics?.avg_latency ?? 0),
      byModel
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

/** Sanitize an accumulating token delta. `upsert` does `col = col + delta`, so a
 *  NaN/Infinity delta would poison the running total (SUM becomes NULL/garbage)
 *  and a negative delta would silently subtract usage — neither is a valid token
 *  count. Coerce to a non-negative finite integer (floor of 0). */
function safeTokens(v: number | undefined): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return 0
  return Math.floor(v)
}

/** Sanitize an accumulating cost delta. Same accumulation hazard as tokens, but
 *  cost is fractional so it isn't floored. Non-finite or negative → 0. */
function safeCost(v: number | undefined): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return 0
  return v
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

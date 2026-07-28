import type { Statement, Transaction } from 'better-sqlite3'
import type { Episode, EpisodeOutcome } from '@shared/ipc'

/** Known episode outcomes (mirrors EpisodeOutcome in src/shared/ipc.ts). A row
 *  whose stored outcome isn't one of these degrades to 'end_turn' rather than
 *  surfacing an unchecked cast. */
const EPISODE_OUTCOMES: readonly EpisodeOutcome[] = ['end_turn', 'max_steps', 'cancelled', 'error']

function toOutcome(v: string | null): EpisodeOutcome {
  return (EPISODE_OUTCOMES as readonly string[]).includes(v ?? '') ? (v as EpisodeOutcome) : 'end_turn'
}
import { isWorkspaceId, type WorkspaceId } from '@shared/types'
import type { DatabaseService } from '../../core/DatabaseService'
import { corruptRow } from './rowGuard'

/** Row shape as stored in the `episodes` table. */
interface EpisodeRow {
  id: string
  session_id: string | null
  workspace: string | null
  scope: string | null
  goal: string | null
  started_at: number | null
  ended_at: number | null
  outcome: string | null
  step_count: number | null
  tools_used: string | null
  files_touched: string | null
  errors: string | null
  summary: string | null
  created_at: number | null
}

/**
 * Prepared-statement wrapper over the `episodes` table (mirrors the other
 * db/repositories). Stores completed task episodes and serves the procedural
 * recall queries: recent-by-workspace, lexical relevance, and past failures.
 * All reads/writes are synchronous better-sqlite3 calls invoked off the ReAct
 * loop (on task end / boot), so they never block agent turns.
 */
/** Ring-buffer cap: keep only the most recent N episodes PER WORKSPACE. The
 *  table had no pruning at all — every substantive task adds a row forever.
 *  Recall (recentByWorkspace/searchRelevant) only ever reads a small recent
 *  window anyway, so trimming old rows loses no functionality. */
const MAX_EPISODES_PER_WORKSPACE = 2_000

export class EpisodeRepository {
  private readonly insertStmt: Statement
  private readonly recentStmt: Statement
  private readonly recentAllStmt: Statement
  private readonly relevantStmt: Statement
  private readonly failuresStmt: Statement
  private readonly pruneStmt: Statement
  private readonly insertTxn: Transaction

  constructor(db: DatabaseService) {
    this.insertStmt = db.raw.prepare(
      `INSERT INTO episodes
         (id, session_id, workspace, scope, goal, started_at, ended_at, outcome,
          step_count, tools_used, files_touched, errors, summary, created_at)
       VALUES
         (@id, @sessionId, @workspace, @scope, @goal, @startedAt, @endedAt, @outcome,
          @stepCount, @toolsUsed, @filesTouched, @errors, @summary, @createdAt)`
    )
    this.pruneStmt = db.raw.prepare(
      `DELETE FROM episodes
       WHERE workspace = @workspace AND id NOT IN (
         SELECT id FROM episodes WHERE workspace = @workspace ORDER BY ended_at DESC LIMIT @keep
       )`
    )
    this.recentStmt = db.raw.prepare(
      `SELECT * FROM episodes WHERE workspace = ? ORDER BY ended_at DESC LIMIT ?`
    )
    this.recentAllStmt = db.raw.prepare(
      `SELECT * FROM episodes ORDER BY ended_at DESC LIMIT ?`
    )
    // Candidate pool for lexical relevance ranking (done in the service in JS).
    // A LIKE pre-filter keeps the pool small when the goal has a strong term.
    this.relevantStmt = db.raw.prepare(
      `SELECT * FROM episodes
       WHERE workspace = ?
         AND (goal LIKE @like ESCAPE '\\' OR summary LIKE @like ESCAPE '\\' OR files_touched LIKE @like ESCAPE '\\')
       ORDER BY ended_at DESC LIMIT @limit`
    )
    this.failuresStmt = db.raw.prepare(
      `SELECT * FROM episodes
       WHERE workspace = ? AND outcome IN ('error', 'max_steps')
       ORDER BY ended_at DESC LIMIT ?`
    )
    // Insert + ring-buffer prune as ONE atomic unit: a prune failure must not
    // leave the row written while the caller sees an exception (partial effect).
    this.insertTxn = db.raw.transaction((ep: Episode) => {
      this.insertStmt.run({
        id: ep.id,
        sessionId: ep.sessionId ?? null,
        workspace: ep.workspace,
        scope: ep.scope,
        goal: ep.goal,
        startedAt: ep.startedAt,
        endedAt: ep.endedAt,
        outcome: ep.outcome,
        stepCount: ep.stepCount,
        toolsUsed: JSON.stringify(ep.toolsUsed ?? []),
        filesTouched: JSON.stringify(ep.filesTouched ?? []),
        errors: JSON.stringify(ep.errors ?? []),
        summary: ep.summary,
        createdAt: ep.createdAt
      })
      this.pruneStmt.run({ workspace: ep.workspace, keep: MAX_EPISODES_PER_WORKSPACE })
    })
  }

  insert(ep: Episode): void {
    this.insertTxn(ep)
  }

  recentByWorkspace(workspace: WorkspaceId | undefined, limit: number): Episode[] {
    const safe = clamp(limit, 20)
    const rows = (workspace ? this.recentStmt.all(workspace, safe) : this.recentAllStmt.all(safe)) as EpisodeRow[]
    return rows.map(toEpisode)
  }

  /** Lexically relevant episodes for a goal (LIKE pre-filter; rank in service). */
  searchRelevant(workspace: WorkspaceId, goalText: string, limit: number): Episode[] {
    const term = strongestTerm(goalText)
    const safe = clamp(limit, 12)
    if (!term) return this.recentByWorkspace(workspace, safe)
    const rows = this.relevantStmt.all(workspace, { like: `%${escapeLike(term)}%`, limit: safe }) as EpisodeRow[]
    return rows.map(toEpisode)
  }

  /** Past failures (error / max_steps) for a workspace, most-recent-first. */
  failuresRelevant(workspace: WorkspaceId, _goalText: string, limit: number): Episode[] {
    const rows = this.failuresStmt.all(workspace, clamp(limit, 12)) as EpisodeRow[]
    return rows.map(toEpisode)
  }
}

function clamp(v: number, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return fallback
  return Math.min(Math.floor(v), 200)
}

/** Longest alphanumeric token in the goal — a cheap LIKE seed for candidates. */
function strongestTerm(goal: string): string {
  const tokens = (goal || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/i)
    .filter((t) => t.length >= 4)
  return tokens.sort((a, b) => b.length - a.length)[0] ?? ''
}

function escapeLike(s: string): string {
  return s.replace(/[%_]/g, (m) => `\\${m}`)
}

function toEpisode(row: EpisodeRow): Episode {
  return {
    id: row.id,
    sessionId: row.session_id ?? undefined,
    workspace: (isWorkspaceId(row.workspace) ? row.workspace : 'assistant') as WorkspaceId,
    scope: row.scope ?? '',
    goal: row.goal ?? '',
    startedAt: row.started_at ?? 0,
    endedAt: row.ended_at ?? 0,
    outcome: toOutcome(row.outcome),
    stepCount: row.step_count ?? 0,
    toolsUsed: parseArr(row.tools_used),
    filesTouched: parseArr(row.files_touched),
    errors: parseErrs(row.errors),
    summary: row.summary ?? '',
    createdAt: row.created_at ?? 0
  }
}

function parseArr(raw: string | null): string[] {
  if (!raw) return []
  try {
    const v = JSON.parse(raw) as unknown
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch (err) {
    return corruptRow('episodes.tools_used/files_touched', err, [])
  }
}

function parseErrs(raw: string | null): { tool: string; message: string }[] {
  if (!raw) return []
  try {
    const v = JSON.parse(raw) as unknown
    if (!Array.isArray(v)) return []
    return v
      .filter((x): x is { tool: string; message: string } => !!x && typeof x === 'object')
      .map((x) => ({ tool: String(x.tool ?? ''), message: String(x.message ?? '') }))
  } catch (err) {
    return corruptRow('episodes.errors', err, [])
  }
}

import { randomUUID } from 'node:crypto'
import type { Statement } from 'better-sqlite3'
import type { SubAgentResultRecord } from '../../contracts'
import type { DatabaseService } from '../../core/DatabaseService'
import { corruptRow } from './rowGuard'

/** Row shape as stored in `subagent_results`. */
interface SubAgentResultRow {
  id: string
  parent_task_id: string
  sub_agent_id: string
  role: string | null
  title: string | null
  status: string | null
  summary: string | null
  files_touched: string | null
  error: string | null
  created_at: number | null
}

/** Input for persisting one settled subagent result. */
export interface SubAgentResultInput {
  parentTaskId: string
  subAgentId: string
  role: string
  title: string
  status: 'completed' | 'failed'
  summary: string
  filesTouched: string[]
  error?: string
}

/**
 * Prepared-statement wrapper over the `subagent_results` table (§6, §2.18).
 * Each row is ONE subagent's final outcome from a settled `spawn_subagents`
 * batch, keyed by `parent_task_id` so a parent's per-node results survive
 * beyond the aggregate summary string and can be audited later. `files_touched`
 * is stored as a JSON array. Append-only: {@link insert} adds a row per result;
 * {@link listByParent} reads a parent's rows in insertion order. All calls are
 * synchronous better-sqlite3 and run off the ReAct loop (after a batch settles).
 */
export class SubAgentResultsRepository {
  private readonly insertStmt: Statement
  private readonly listByParentStmt: Statement

  constructor(db: DatabaseService) {
    this.insertStmt = db.raw.prepare(
      `INSERT INTO subagent_results
         (id, parent_task_id, sub_agent_id, role, title, status, summary, files_touched, error, created_at)
       VALUES (@id, @parentTaskId, @subAgentId, @role, @title, @status, @summary, @filesTouched, @error, @createdAt)`
    )
    // Order by settle time (created_at), NOT the random UUID primary key — an
    // `ORDER BY id` over a UUIDv4 PK is effectively random, which broke the
    // documented "oldest → newest" contract. `id` is only a stable tiebreak.
    this.listByParentStmt = db.raw.prepare(
      `SELECT * FROM subagent_results WHERE parent_task_id = ? ORDER BY created_at ASC, id ASC`
    )
  }

  insert(input: SubAgentResultInput): void {
    this.insertStmt.run({
      id: randomUUID(),
      parentTaskId: input.parentTaskId,
      subAgentId: input.subAgentId,
      role: input.role,
      title: input.title,
      status: input.status,
      summary: input.summary,
      filesTouched: JSON.stringify(input.filesTouched ?? []),
      error: input.error ?? null,
      createdAt: Date.now()
    })
  }

  listByParent(parentTaskId: string): SubAgentResultRecord[] {
    const rows = this.listByParentStmt.all(parentTaskId) as SubAgentResultRow[]
    return rows.map(toRecord)
  }
}

function toRecord(row: SubAgentResultRow): SubAgentResultRecord {
  return {
    id: row.id,
    parentTaskId: row.parent_task_id,
    subAgentId: row.sub_agent_id,
    role: row.role ?? '',
    title: row.title ?? '',
    status: row.status === 'failed' ? 'failed' : 'completed',
    summary: row.summary ?? '',
    filesTouched: parseFilesTouched(row.files_touched),
    ...(row.error ? { error: row.error } : {}),
    createdAt: row.created_at ?? 0
  }
}

/** Decode the stored JSON `files_touched` array, tolerating NULL/legacy values. */
function parseFilesTouched(raw: string | null): string[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch (err) {
    return corruptRow('subagent_results.files_touched', err, [])
  }
}

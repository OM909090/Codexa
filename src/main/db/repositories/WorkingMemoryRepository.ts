import type { Statement } from 'better-sqlite3'
import type { TodoItem } from '@shared/types'
import type { DatabaseService } from '../../core/DatabaseService'
import { corruptRow } from './rowGuard'

/**
 * Prepared-statement wrapper over the `working_memory` table (mirrors the other
 * db/repositories). Stores the agent's CURRENT PLAN — the `write_todos`
 * checklist — per conversation scope so it survives a restart and can be
 * re-pinned into the next turn's system prompt. Overwrite semantics: exactly
 * one row per scope. All calls are synchronous better-sqlite3 and run off the
 * ReAct loop (on a plan write / on context assembly), so they never block a turn.
 */
export class WorkingMemoryRepository {
  private readonly getStmt: Statement
  private readonly upsertStmt: Statement
  private readonly deleteStmt: Statement
  // The NOTES lane lives in its own table (see the v30 migration): decoupled
  // from the plan so an emptied-plan clear never drops the scratchpad.
  private readonly getNotesStmt: Statement
  private readonly upsertNotesStmt: Statement
  private readonly deleteNotesStmt: Statement

  constructor(db: DatabaseService) {
    this.getStmt = db.raw.prepare('SELECT plan FROM working_memory WHERE scope = ?')
    this.upsertStmt = db.raw.prepare(
      `INSERT INTO working_memory (scope, plan, updated_at)
       VALUES (@scope, @plan, @updatedAt)
       ON CONFLICT(scope) DO UPDATE SET plan = @plan, updated_at = @updatedAt`
    )
    this.deleteStmt = db.raw.prepare('DELETE FROM working_memory WHERE scope = ?')
    this.getNotesStmt = db.raw.prepare('SELECT notes FROM working_notes WHERE scope = ?')
    this.upsertNotesStmt = db.raw.prepare(
      `INSERT INTO working_notes (scope, notes, updated_at)
       VALUES (@scope, @notes, @updatedAt)
       ON CONFLICT(scope) DO UPDATE SET notes = @notes, updated_at = @updatedAt`
    )
    this.deleteNotesStmt = db.raw.prepare('DELETE FROM working_notes WHERE scope = ?')
  }

  getPlan(scope: string): TodoItem[] | null {
    const row = this.getStmt.get(scope) as { plan: string | null } | undefined
    if (!row?.plan) return null
    return parsePlan(row.plan)
  }

  setPlan(scope: string, items: TodoItem[]): void {
    this.upsertStmt.run({ scope, plan: JSON.stringify(items ?? []), updatedAt: Date.now() })
  }

  clear(scope: string): void {
    this.deleteStmt.run(scope)
  }

  getNotes(scope: string): string | null {
    const row = this.getNotesStmt.get(scope) as { notes: string | null } | undefined
    return row?.notes ?? null
  }

  setNotes(scope: string, notes: string): void {
    this.upsertNotesStmt.run({ scope, notes: notes ?? '', updatedAt: Date.now() })
  }

  clearNotes(scope: string): void {
    this.deleteNotesStmt.run(scope)
  }
}

/** Parse the stored JSON plan defensively — a corrupt/partial row degrades to
 *  an empty plan rather than throwing into the memory read path. */
function parsePlan(raw: string): TodoItem[] {
  try {
    const v = JSON.parse(raw) as unknown
    if (!Array.isArray(v)) return []
    return v
      .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
      .map((x) => ({ text: String(x.text ?? '').trim(), status: coerceStatus(x.status) }))
      .filter((t) => t.text.length > 0)
  } catch (err) {
    // The agent's persisted plan. An undecodable row silently looked like "no
    // plan", so the agent would re-plan from scratch after a restart.
    return corruptRow('working_memory.plan', err, [])
  }
}

function coerceStatus(v: unknown): TodoItem['status'] {
  return v === 'in_progress' || v === 'completed' ? v : 'pending'
}

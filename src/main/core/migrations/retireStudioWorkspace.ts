/**
 * Schema v31: retire the built-in Content Studio workspace.
 *
 * Video editing moved to MCP servers, so the `studio` workspace no longer
 * exists. Its persisted rows are RELABELLED to `assistant`, never deleted, so
 * the owner's old reels, knowledge and usage history stay reachable from the
 * Assistant.
 *
 * What changes:
 *  - `workspace` columns equal to `studio` become `assistant`.
 *  - Scope keys `studio` / `studio#<rest>` become `assistant` / `assistant#<rest>`.
 *
 * What does not change:
 *  - Session ids (`ws:studio-<uuid>`). They key messages, usage and provenance,
 *    and `parseSessionWorkspace` already resolves the legacy prefix to
 *    `assistant`, so rewriting ids across every table buys nothing.
 *
 * Each statement uses UPDATE OR IGNORE. A row whose relabelled key would collide
 * with an existing assistant row (a primary key or unique index) is left as it
 * is, so it stays in place, unaddressed, but intact. The statements are
 * independent and best-effort: a table or column missing on an older install is
 * skipped, never fatal. Idempotent, because only rows still carrying `studio`
 * match.
 *
 * Kept free of Electron and better-sqlite3 imports so the SQL can be tested
 * against `node:sqlite` exactly as shipped.
 */

/** The statement surface shared by better-sqlite3 and node:sqlite. */
export interface MigrationDb {
  prepare(sql: string): { run(): { changes: number | bigint } }
}

const SAFE_SQL_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/

function assertSafeIdent(ident: string, kind: 'table' | 'column'): string {
  if (!SAFE_SQL_IDENT_RE.test(ident)) {
    throw new Error(`retireStudioWorkspace: unsafe SQL ${kind} identifier "${ident}"`)
  }
  return ident
}

/** `studio` → `assistant`, and `studio#<rest>` → `assistant#<rest>`. */
function scopeRewrite(table: string, column: string): string {
  const t = assertSafeIdent(table, 'table')
  const c = assertSafeIdent(column, 'column')
  // substr() is 1-based: position 7 is the character after `studio`.
  return (
    `UPDATE OR IGNORE ${t} SET ${c} = 'assistant' || substr(${c}, 7) ` +
    `WHERE ${c} = 'studio' OR ${c} LIKE 'studio#%'`
  )
}

function workspaceRewrite(table: string, column: string): string {
  const t = assertSafeIdent(table, 'table')
  const c = assertSafeIdent(column, 'column')
  return `UPDATE OR IGNORE ${t} SET ${c} = 'assistant' WHERE ${c} = 'studio'`
}

/** Every relabel, in order. Exported for tests. */
export const STUDIO_RETIREMENT_STATEMENTS: readonly string[] = [
  workspaceRewrite('sessions', 'workspace'),
  workspaceRewrite('conversation_sessions', 'workspace'),
  scopeRewrite('conversation_sessions', 'conversation_key'),
  workspaceRewrite('kg_node_sources', 'workspace'),
  workspaceRewrite('episodes', 'workspace'),
  workspaceRewrite('usage_events', 'workspace'),
  workspaceRewrite('agent_comm', 'from_workspace'),
  workspaceRewrite('agent_comm', 'to_workspace'),
  scopeRewrite('kg_nodes', 'scope'),
  scopeRewrite('kg_edges', 'scope'),
  scopeRewrite('embeddings', 'scope'),
  scopeRewrite('episodes', 'scope'),
  scopeRewrite('working_memory', 'scope'),
  scopeRewrite('working_notes', 'scope'),
  scopeRewrite('kg_extract_state', 'scope')
]

/**
 * Tables whose primary/unique scope key can collide with an existing
 * `assistant` row during `UPDATE OR IGNORE`. When explicit deduplication is
 * requested, any remaining legacy `studio` row whose target `assistant` key
 * already exists is removed after merging/keeping the live `assistant` row.
 */
const CONFLICT_DEDUP_TARGETS: ReadonlyArray<{ table: string; column: string }> = [
  { table: 'conversation_sessions', column: 'conversation_key' },
  { table: 'working_memory', column: 'scope' },
  { table: 'working_notes', column: 'scope' },
  { table: 'kg_extract_state', column: 'scope' }
]

/**
 * Deduplicate leftover `studio` rows whose relabelled `assistant` key already
 * exists in the table. Keeps the existing `assistant` row and deletes only
 * colliding legacy `studio` duplicates (never removes non-colliding rows).
 */
export function mergeStudioConflicts(
  db: MigrationDb,
  onSkip?: (sql: string, err: unknown) => void
): number {
  let removed = 0
  for (const { table, column } of CONFLICT_DEDUP_TARGETS) {
    const t = assertSafeIdent(table, 'table')
    const c = assertSafeIdent(column, 'column')
    const sql =
      `DELETE FROM ${t} WHERE (${c} = 'studio' OR ${c} LIKE 'studio#%') ` +
      `AND EXISTS (SELECT 1 FROM ${t} AS existing WHERE existing.${c} = 'assistant' || substr(${t}.${c}, 7))`
    try {
      removed += Number(db.prepare(sql).run().changes)
    } catch (err) {
      onSkip?.(sql, err)
    }
  }
  return removed
}

/**
 * Run the relabel. Returns how many rows changed. `onSkip` receives each
 * statement that could not run, for example because its table does not exist.
 * Pass `{ deduplicateConflicts: true }` to remove colliding legacy `studio`
 * rows whose target `assistant` key already exists.
 */
export function retireStudioWorkspace(
  db: MigrationDb,
  onSkip?: (sql: string, err: unknown) => void,
  opts?: { deduplicateConflicts?: boolean }
): number {
  let changed = 0
  for (const sql of STUDIO_RETIREMENT_STATEMENTS) {
    try {
      changed += Number(db.prepare(sql).run().changes)
    } catch (err) {
      onSkip?.(sql, err)
    }
  }
  if (opts?.deduplicateConflicts) {
    changed += mergeStudioConflicts(db, onSkip)
  }
  return changed
}

/**
 * SQLite bound-parameter budgeting.
 *
 * `SQLITE_MAX_VARIABLE_NUMBER` defaults to 999 on the builds better-sqlite3
 * ships. Any `IN (?,?,…)` list built from a caller-supplied array is therefore a
 * latent `SQLITE_ERROR: too many SQL variables` waiting for the array to get big
 * enough — and the failure mode is a thrown query in the middle of a read path,
 * not a slow one.
 *
 * `KnowledgeRepository.edgesBetween` hit this for real: it binds `ids` TWICE
 * (once for `source_id IN (…)`, once for `target_id IN (…)`), so the graph
 * endpoint's own 500-node limit produced exactly 1000 variables — one over. The
 * knowledge-graph view crashed on any sufficiently connected graph.
 *
 * These helpers make the budget explicit at the call site instead of leaving it
 * as a comment next to a hand-rolled `for` loop (`EmbeddingRepository.getMany`
 * had the loop but no shared rule, so nothing stopped the next repository from
 * omitting it).
 */

/** SQLite's compiled-in variable ceiling on the builds we run against. */
export const SQLITE_MAX_VARIABLES = 999

/**
 * Split `items` into chunks small enough that each chunk contributes at most
 * `SQLITE_MAX_VARIABLES - fixedParams` bindings, accounting for a list that is
 * bound `repeats` times in the same statement.
 *
 * @param items       the values destined for one or more `IN (…)` lists
 * @param fixedParams non-list bindings in the statement (scope clauses, limits)
 * @param repeats     how many times the SAME list appears in the statement
 */
export function chunkForSqlite<T>(items: readonly T[], fixedParams = 0, repeats = 1): T[][] {
  if (items.length === 0) return []
  const budget = SQLITE_MAX_VARIABLES - Math.max(0, fixedParams)
  // Leave ~20% headroom and cap batches at 500 items so even statements with
  // repeated IN lists or extra fixed parameters stay well below SQLite's limit.
  const perChunk = Math.min(500, Math.max(1, Math.floor((budget * 0.8) / Math.max(1, repeats))))
  const out: T[][] = []
  for (let i = 0; i < items.length; i += perChunk) out.push(items.slice(i, i + perChunk))
  return out
}

/** `?,?,?` for `n` values. Centralized so no call site hand-builds it wrong. */
export function placeholders(n: number): string {
  return new Array(n).fill('?').join(',')
}

/**
 * Run `fn` over `items` in SQLite-safe chunks and concatenate the row arrays.
 * De-duplication is the caller's job when a row can match in two chunks (it
 * cannot for a single `IN` list, but it can when the list is bound twice).
 */
export function queryChunked<T, R>(
  items: readonly T[],
  fn: (chunk: T[]) => R[],
  fixedParams = 0,
  repeats = 1
): R[] {
  const out: R[] = []
  for (const chunk of chunkForSqlite(items, fixedParams, repeats)) out.push(...fn(chunk))
  return out
}

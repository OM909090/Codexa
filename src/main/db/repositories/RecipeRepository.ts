import type { Statement, Transaction } from 'better-sqlite3'
import type { Recipe } from '../../contracts'
import type { DatabaseService } from '../../core/DatabaseService'
import { corruptRow } from './rowGuard'

/** Row shape as stored in the `recipes` table. */
interface RecipeRow {
  id: string
  name: string
  norm_name: string
  description: string | null
  steps: string | null
  tags: string | null
  scope: string
  use_count: number | null
  created_at: number | null
  updated_at: number | null
}

/** Ring-buffer cap per scope so a runaway save loop can't grow the table
 *  unbounded. Recall only ever reads a small recent/most-used window. */
const MAX_RECIPES_PER_SCOPE = 500

/**
 * Prepared-statement wrapper over the `recipes` table (mirrors the other
 * db/repositories). Stores the agent's reusable PROCEDURES — named, ordered
 * step lists it can recall + re-run — keyed by (scope, normalized name) with
 * overwrite semantics. All calls are synchronous better-sqlite3 invoked off the
 * ReAct loop (on a save / recall), so they never block a turn.
 */
export class RecipeRepository {
  private readonly upsertStmt: Statement
  private readonly getStmt: Statement
  private readonly listStmt: Statement
  private readonly incrStmt: Statement
  private readonly pruneStmt: Statement
  private readonly upsertTxn: Transaction

  constructor(db: DatabaseService) {
    this.upsertStmt = db.raw.prepare(
      `INSERT INTO recipes
         (id, name, norm_name, description, steps, tags, scope, use_count, created_at, updated_at)
       VALUES
         (@id, @name, @normName, @description, @steps, @tags, @scope, @useCount, @createdAt, @updatedAt)
       ON CONFLICT(scope, norm_name) DO UPDATE SET
         name = @name, description = @description, steps = @steps, tags = @tags, updated_at = @updatedAt`
    )
    this.getStmt = db.raw.prepare('SELECT * FROM recipes WHERE scope = ? AND norm_name = ?')
    this.listStmt = db.raw.prepare(
      'SELECT * FROM recipes WHERE scope = ? ORDER BY use_count DESC, updated_at DESC LIMIT ?'
    )
    this.incrStmt = db.raw.prepare(
      'UPDATE recipes SET use_count = use_count + 1, updated_at = @updatedAt WHERE scope = @scope AND norm_name = @normName'
    )
    this.pruneStmt = db.raw.prepare(
      `DELETE FROM recipes WHERE scope = @scope AND id NOT IN (
         SELECT id FROM recipes WHERE scope = @scope ORDER BY use_count DESC, updated_at DESC LIMIT @keep
       )`
    )
    // Upsert + ring-buffer prune as ONE atomic unit (a prune failure must not
    // leave the row written while the caller sees an exception).
    this.upsertTxn = db.raw.transaction((recipe: Recipe) => {
      this.upsertStmt.run({
        id: recipe.id,
        name: recipe.name,
        normName: normName(recipe.name),
        description: recipe.description || null,
        steps: JSON.stringify(recipe.steps ?? []),
        tags: JSON.stringify(recipe.tags ?? []),
        scope: recipe.scope,
        useCount: recipe.useCount,
        createdAt: recipe.createdAt,
        updatedAt: recipe.updatedAt
      })
      this.pruneStmt.run({ scope: recipe.scope, keep: MAX_RECIPES_PER_SCOPE })
    })
  }

  upsert(recipe: Recipe): void {
    this.upsertTxn(recipe)
  }

  getByName(scope: string, name: string): Recipe | null {
    const row = this.getStmt.get(scope, normName(name)) as RecipeRow | undefined
    return row ? toRecipe(row) : null
  }

  list(scope: string, limit: number): Recipe[] {
    const safe = Math.min(Math.max(1, Math.floor(limit) || 20), 200)
    const rows = this.listStmt.all(scope, safe) as RecipeRow[]
    return rows.map(toRecipe)
  }

  incrementUse(scope: string, name: string): void {
    this.incrStmt.run({ scope, normName: normName(name), updatedAt: Date.now() })
  }
}

function normName(name: string): string {
  return (name || '').trim().toLowerCase()
}

function toRecipe(row: RecipeRow): Recipe {
  return {
    id: row.id,
    name: row.name ?? '',
    description: row.description ?? '',
    steps: parseArr(row.steps),
    tags: parseArr(row.tags),
    scope: row.scope ?? 'global',
    useCount: row.use_count ?? 0,
    createdAt: row.created_at ?? 0,
    updatedAt: row.updated_at ?? 0
  }
}

function parseArr(raw: string | null): string[] {
  if (!raw) return []
  try {
    const v = JSON.parse(raw) as unknown
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch (err) {
    return corruptRow('recipes.steps/tags', err, [])
  }
}

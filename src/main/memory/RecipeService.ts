import { randomUUID } from 'node:crypto'
import { report } from '../core/ErrorReporter'
import { createLogger } from '@shared/logger'
import { isOwnerWorkspace, type WorkspaceId } from '@shared/types'
import type { IRecipeService, Recipe, RecipeDraft, RecipePersistence, RecipeSummary } from '../contracts'
import { tokenService } from '../provider/TokenService'

const log = createLogger('memory:recipes')

const MAX_NAME = 80
const MAX_DESC = 500
const MAX_STEP_CHARS = 500
const MAX_STEPS = 30
const MAX_TAGS = 10
const MAX_TAG_CHARS = 40
/** Token budget for the injected "saved procedures" discovery block. */
const RECIPE_CONTEXT_TOKEN_BUDGET = 400
/** Max recipes listed in the injected block (most-used + most-recent first). */
const MAX_LISTED = 10

/** Heading the recipe discovery block is pinned under (kept stable for tests). */
export const RECIPE_HEADING = '## Saved procedures you can run (recall full steps with run_recipe)'

/** Owner surfaces that may author/see recipes — procedural automation is the
 *  owner's tool; an external WhatsApp contact never authors/runs automation.
 *  Uses the SHARED owner predicate so this gate cannot drift from the knowledge
 *  ones (it previously omitted `studio`). */
const ownerFacing = isOwnerWorkspace

/**
 * Tier-4 PROCEDURAL memory: reusable, named PROCEDURES ("recipes") the agent
 * authors from work it has done and re-runs later.
 *
 * The gap this fills: EpisodeService recalls PAST runs (read-only), but there
 * was no way to save a successful multi-step procedure as a named, replayable
 * playbook. A recipe is a `name` + `description` + ordered `steps` the agent
 * saves via `save_recipe`; later it lists them (`list_recipes`) or pulls one
 * (`run_recipe`) and FOLLOWS the steps, adapting each to the current state.
 *
 * Recall, NOT auto-execution: `run_recipe` returns the steps as a directive the
 * agent executes with its normal tools (re-deriving arguments from the live
 * context) — never a magic replay of stale tool inputs, which would be fragile
 * and unsafe. A small discovery block (names + descriptions only, not full
 * steps) is pinned into owner workspaces so the agent KNOWS what it can run.
 *
 * Recipes are GLOBAL to the owner (shared across assistant/code/telegram),
 * keyed by name. Degrades to a safe no-op without a database (store === null).
 */
export class RecipeService implements IRecipeService {
  constructor(private readonly store: RecipePersistence | null = null) {
    if (!store) log.warn('no database; procedural recipes disabled')
  }

  save(draft: RecipeDraft): RecipeSummary {
    const name = (draft.name || '').trim().slice(0, MAX_NAME)
    const description = (draft.description || '').trim().slice(0, MAX_DESC)
    const steps = (draft.steps ?? [])
      .map((s) => String(s ?? '').trim())
      .filter((s) => s.length > 0)
      .slice(0, MAX_STEPS)
      .map((s) => s.slice(0, MAX_STEP_CHARS))
    const tags = (draft.tags ?? [])
      .map((t) => String(t ?? '').trim().slice(0, MAX_TAG_CHARS))
      .filter((t) => t.length > 0)
      .slice(0, MAX_TAGS)
    const summary: RecipeSummary = { name, description, tags, steps: steps.length, useCount: 0 }
    if (!this.store || !name || steps.length === 0) return summary
    const scope = (draft.scope || 'global').trim() || 'global'
    const existing = this.store.getByName(scope, name)
    const now = Date.now()
    const recipe: Recipe = {
      id: existing?.id ?? randomUUID(),
      name,
      description,
      steps,
      tags,
      scope,
      useCount: existing?.useCount ?? 0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    }
    try {
      this.store.upsert(recipe)
    } catch (err) {
      // NOTE: the success-shaped return below is deliberately unchanged (fixing
      // that is a tool-contract change, not this wave) — which is exactly why
      // this must be reported: the caller is told the recipe was saved when it
      // was not.
      report({
        code: 'memory.recipe_save_failed',
        source: 'memory',
        severity: 'error',
        userMessage: `The recipe "${name}" could not be saved.`,
        error: err,
        recoverable: false
      })
    }
    return { name, description, tags, steps: steps.length, useCount: recipe.useCount }
  }

  list(opts?: { scope?: string; query?: string; limit?: number }): RecipeSummary[] {
    if (!this.store) return []
    const scope = opts?.scope?.trim() || 'global'
    let recipes: Recipe[]
    try {
      recipes = this.store.list(scope, 50)
    } catch (err) {
      log.error('recipe list failed', err)
      return []
    }
    const q = (opts?.query || '').trim().toLowerCase()
    if (q) {
      recipes = recipes.filter(
        (r) =>
          r.name.toLowerCase().includes(q) ||
          r.description.toLowerCase().includes(q) ||
          r.tags.some((t) => t.toLowerCase().includes(q))
      )
    }
    const limit = Math.min(Math.max(1, opts?.limit ?? 20), 50)
    return recipes.slice(0, limit).map(toSummary)
  }

  get(name: string, scope?: string): Recipe | null {
    if (!this.store) return null
    const clean = (name || '').trim()
    if (!clean) return null
    try {
      return this.store.getByName(scope?.trim() || 'global', clean)
    } catch (err) {
      log.error('recipe get failed', err)
      return null
    }
  }

  markUsed(name: string, scope?: string): void {
    if (!this.store) return
    const clean = (name || '').trim()
    if (!clean) return
    try {
      this.store.incrementUse(scope?.trim() || 'global', clean)
    } catch (err) {
      // Usage bookkeeping only — no toast, but counted so a store that has
      // stopped accepting writes shows up as a number instead of nothing.
      report({
        code: 'memory.recipe_mark_used_failed',
        source: 'memory',
        severity: 'warning',
        userMessage: 'Recipe usage could not be recorded.',
        error: err,
        recoverable: true,
        notify: false
      })
    }
  }

  contextFor(workspace: WorkspaceId): string {
    // Owner surfaces only — a whatsapp contact never sees the owner's procedures.
    if (!this.store || !ownerFacing(workspace)) return ''
    let recipes: Recipe[]
    try {
      recipes = this.store.list('global', MAX_LISTED)
    } catch {
      return ''
    }
    if (recipes.length === 0) return ''
    const lines = [RECIPE_HEADING]
    let used = tokenService.countText(RECIPE_HEADING)
    for (const r of recipes) {
      const desc = r.description ? ` — ${r.description}` : ''
      const plural = r.steps.length === 1 ? '' : 's'
      const line = `- ${r.name}${desc} [${r.steps.length} step${plural}]`
      const cost = tokenService.countText(line)
      if (used + cost > RECIPE_CONTEXT_TOKEN_BUDGET) break
      lines.push(line)
      used += cost
    }
    return lines.length > 1 ? lines.join('\n') : ''
  }
}

function toSummary(r: Recipe): RecipeSummary {
  return { name: r.name, description: r.description, tags: r.tags, steps: r.steps.length, useCount: r.useCount }
}

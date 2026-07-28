import { report } from '../core/ErrorReporter'
import type { TodoItem } from '@shared/types'
import type { IWorkingMemoryService, WorkingMemoryPersistence } from '../contracts'

/** Max plan items rendered into the prompt block (mirrors write_todos' cap). */
const MAX_PLAN_ITEMS = 30
/** Max scopes cached in memory before LRU eviction (the durable copy stays in
 *  the db, so an evicted scope simply re-hydrates on next read). */
const MAX_SCOPES = 200

/** Heading the current-plan block is pinned under (kept stable for tests). */
export const PLAN_HEADING = '## Current plan (your live checklist for this task)'

/**
 * Report a plan-persistence failure (Wave 2.2).
 *
 * All four call sites used to be `catch (err) { log.error(...) }`, so a store
 * that had stopped accepting writes looked exactly like one that was working:
 * the in-memory plan still rendered into the prompt, and only after a restart
 * did the checklist silently come back empty.
 *
 * Reported WITHOUT a toast: persistence of a derived artifact, written on every
 * `write_todos` call, and the live copy still functions — so it belongs in the
 * counters and the diagnostics drawer, not in the user's face.
 */
function reportPlanFailure(code: string, userMessage: string, err: unknown): void {
  report({ code, source: 'memory', severity: 'warning', userMessage, error: err, recoverable: true, notify: false })
}

/**
 * Tier-1 WORKING memory: the agent's CURRENT PLAN — its `write_todos` checklist
 * — per conversation scope.
 *
 * `write_todos` already streams the plan to the UI, but it used to EVAPORATE:
 * never persisted, never fed back to the model, so across a context compaction
 * or an app restart the agent lost its own checklist and would re-plan or drop
 * steps. This service keeps the latest plan per scope (overwrite semantics,
 * matching the tool), persists it (survives a restart), and renders a compact,
 * status-marked block the ContextAssembler pins into the next turn's system
 * prompt — right after identity, so the agent always sees what it set out to do
 * and what's left.
 *
 * The plan's lifecycle mirrors the rolling DIGEST (not the live window): a mere
 * workspace switch keeps it; only a genuine conversation RESET (`/new`, "New
 * Task") clears it. Degrades to a safe in-memory-only cache when there is no
 * database (store === null), exactly like the other memory services.
 */
export class WorkingMemoryService implements IWorkingMemoryService {
  private readonly plans = new Map<string, TodoItem[]>()
  private readonly hydrated = new Set<string>()
  private readonly accessOrder: string[] = []

  constructor(private readonly store: WorkingMemoryPersistence | null = null) {}

  setPlan(scope: string, items: TodoItem[]): void {
    if (!scope) return
    const clean = (items ?? [])
      .filter((t) => t && typeof t.text === 'string' && t.text.trim().length > 0)
      .slice(0, MAX_PLAN_ITEMS)
    this.hydrated.add(scope)
    // An empty plan is a clear (the model sent an all-cleared / empty list).
    if (clean.length === 0) {
      this.plans.delete(scope)
      try {
        this.store?.clear(scope)
      } catch (err) {
        reportPlanFailure('memory.plan_clear_failed', 'The agent plan could not be cleared on disk.', err)
      }
      return
    }
    this.touch(scope)
    this.plans.set(scope, clean)
    try {
      this.store?.setPlan(scope, clean)
    } catch (err) {
      reportPlanFailure('memory.plan_persist_failed', 'The agent plan could not be saved.', err)
    }
  }

  planFor(scope: string): string {
    this.hydrate(scope)
    const items = this.plans.get(scope)
    if (!items || items.length === 0) return ''
    const done = items.filter((t) => t.status === 'completed').length
    const lines = items.map((t) => `- ${mark(t.status)} ${t.text}`)
    return `${PLAN_HEADING} (${done}/${items.length} done)\n${lines.join('\n')}`
  }

  clear(scope: string): void {
    if (!scope) return
    this.plans.delete(scope)
    this.hydrated.add(scope)
    try {
      this.store?.clear(scope)
    } catch (err) {
      reportPlanFailure('memory.plan_clear_failed', 'The agent plan could not be cleared on disk.', err)
    }
  }

  /** Load a persisted plan into memory the first time a scope is read. */
  private hydrate(scope: string): void {
    if (this.hydrated.has(scope)) return
    this.hydrated.add(scope)
    if (this.plans.has(scope) || !this.store) return
    try {
      const saved = this.store.getPlan(scope)
      if (saved && saved.length > 0) {
        this.touch(scope)
        this.plans.set(scope, saved.slice(0, MAX_PLAN_ITEMS))
      }
    } catch (err) {
      reportPlanFailure('memory.plan_hydrate_failed', 'A saved agent plan could not be loaded.', err)
    }
  }

  private touch(scope: string): void {
    const i = this.accessOrder.indexOf(scope)
    if (i >= 0) this.accessOrder.splice(i, 1)
    this.accessOrder.push(scope)
    while (this.accessOrder.length > MAX_SCOPES) {
      const evict = this.accessOrder.shift()
      if (evict && evict !== scope) {
        this.plans.delete(evict) // durable copy stays in the db
        // ...and forget that it was hydrated, or it can never come BACK from the
        // db: `hydrate()` returns early on `hydrated.has(scope)`, so an evicted
        // scope kept its "already loaded" mark while its plan was gone. The
        // comment above ("simply re-hydrates on next read") was false — `planFor`
        // returned '' for that scope permanently, silently losing the agent's
        // to-do list on a long-running install after 200 scopes.
        this.hydrated.delete(evict)
      }
    }
  }
}

function mark(status: TodoItem['status']): string {
  return status === 'completed' ? '[x]' : status === 'in_progress' ? '[~]' : '[ ]'
}

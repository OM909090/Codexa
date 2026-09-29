import { report } from '../core/ErrorReporter'
import type { TodoItem } from '@shared/types'
import type { IWorkingMemoryService, WorkingMemoryPersistence } from '../contracts'

/** Max plan items rendered into the prompt block (mirrors write_todos' cap). */
const MAX_PLAN_ITEMS = 30
/** Max scopes cached in memory before LRU eviction (the durable copy stays in
 *  the db, so an evicted scope simply re-hydrates on next read). */
const MAX_SCOPES = 200

/**
 * Hard cap (characters) on the durable NOTES scratchpad per scope. Notes are
 * re-pinned into EVERY turn's prompt, so they must be bounded exactly like the
 * plan — ~4k chars is ≈1k tokens, a comfortable priority-3 block that cannot
 * bloat the volatile budget (12k-token ceiling) even when full. An append that
 * would exceed it keeps the most RECENT content (trimmed to a line boundary):
 * notes are chronological working state, and recency is what matters after a
 * compaction — the same reasoning the digest/history tail uses.
 */
export const MAX_NOTES_CHARS = 4_000

/** Heading the current-plan block is pinned under (kept stable for tests). */
export const PLAN_HEADING = '## Current plan (your live checklist for this task)'

/** Heading the durable-notes block is pinned under (kept stable for tests). */
export const NOTES_HEADING = '## Session notes (your durable scratchpad — decisions, state, and gotchas for this task)'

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
function reportWorkingMemoryFailure(code: string, userMessage: string, err: unknown): void {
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
  /** NOTES lane — the durable free-form scratchpad, per scope. Tracked with its
   *  OWN hydration set so a notes read hydrates notes without touching the plan
   *  (and vice-versa); both lanes share the LRU accessOrder below. */
  private readonly notes = new Map<string, string>()
  private readonly notesHydrated = new Set<string>()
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
        reportWorkingMemoryFailure('memory.plan_clear_failed', 'The agent plan could not be cleared on disk.', err)
      }
      return
    }
    this.touch(scope)
    this.plans.set(scope, clean)
    try {
      this.store?.setPlan(scope, clean)
    } catch (err) {
      reportWorkingMemoryFailure('memory.plan_persist_failed', 'The agent plan could not be saved.', err)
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
      reportWorkingMemoryFailure('memory.plan_clear_failed', 'The agent plan could not be cleared on disk.', err)
    }
    // A genuine reset drops the NOTES lane too — the scratchpad belongs to the
    // conversation, so /new (or "New Task") starts the agent with a clean sheet.
    this.clearNotes(scope)
  }

  // ── NOTES lane — the durable free-form scratchpad (update_notes) ──────────

  appendNote(scope: string, text: string): number {
    if (!scope) return 0
    const addition = (text ?? '').trim()
    if (!addition) return this.notesFor(scope).length
    const current = this.notesFor(scope)
    const merged = current ? `${current}\n${addition}` : addition
    return this.writeNotes(scope, merged)
  }

  setNotes(scope: string, text: string): number {
    if (!scope) return 0
    return this.writeNotes(scope, (text ?? '').trim())
  }

  notesFor(scope: string): string {
    this.hydrateNotes(scope)
    return this.notes.get(scope) ?? ''
  }

  notesBlockFor(scope: string): string {
    const text = this.notesFor(scope)
    return text ? `${NOTES_HEADING}\n${text}` : ''
  }

  clearNotes(scope: string): void {
    if (!scope) return
    this.notes.delete(scope)
    this.notesHydrated.add(scope)
    try {
      this.store?.clearNotes(scope)
    } catch (err) {
      reportWorkingMemoryFailure('memory.notes_clear_failed', 'The agent notes could not be cleared on disk.', err)
    }
  }

  /** Cap, store (in memory + durably), and return the resulting length. An empty
   *  result clears the lane. Shared by append + replace so both cap identically. */
  private writeNotes(scope: string, text: string): number {
    const capped = capNotes(text)
    if (!capped) {
      this.clearNotes(scope)
      return 0
    }
    this.hydrateNotes(scope)
    this.touch(scope)
    this.notes.set(scope, capped)
    try {
      this.store?.setNotes(scope, capped)
    } catch (err) {
      reportWorkingMemoryFailure('memory.notes_persist_failed', 'The agent notes could not be saved.', err)
    }
    return capped.length
  }

  /** Load persisted notes into memory the first time a scope's notes are read. */
  private hydrateNotes(scope: string): void {
    if (this.notesHydrated.has(scope)) return
    this.notesHydrated.add(scope)
    if (this.notes.has(scope) || !this.store) return
    try {
      const saved = this.store.getNotes(scope)
      const capped = saved ? capNotes(saved) : ''
      if (capped) {
        this.touch(scope)
        this.notes.set(scope, capped)
      }
    } catch (err) {
      reportWorkingMemoryFailure('memory.notes_hydrate_failed', 'Saved agent notes could not be loaded.', err)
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
      reportWorkingMemoryFailure('memory.plan_hydrate_failed', 'A saved agent plan could not be loaded.', err)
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
        this.notes.delete(evict) // durable copy stays in the db (working_notes)
        // ...and forget that it was hydrated, or it can never come BACK from the
        // db: `hydrate()` returns early on `hydrated.has(scope)`, so an evicted
        // scope kept its "already loaded" mark while its plan was gone. The
        // comment above ("simply re-hydrates on next read") was false — `planFor`
        // returned '' for that scope permanently, silently losing the agent's
        // to-do list on a long-running install after 200 scopes. The notes lane
        // has the identical hazard, so its hydration mark is cleared too.
        this.hydrated.delete(evict)
        this.notesHydrated.delete(evict)
      }
    }
  }
}

function mark(status: TodoItem['status']): string {
  return status === 'completed' ? '[x]' : status === 'in_progress' ? '[~]' : '[ ]'
}

/**
 * Bound the notes to {@link MAX_NOTES_CHARS}, keeping the most RECENT content.
 * When over the cap we slice to the trailing window and then drop the leading
 * partial line (everything up to the first newline) so the block never opens
 * mid-sentence. Under the cap it is returned unchanged. Empty in ⇒ empty out.
 */
function capNotes(text: string): string {
  const t = (text ?? '').trim()
  if (t.length <= MAX_NOTES_CHARS) return t
  const tail = t.slice(t.length - MAX_NOTES_CHARS)
  const nl = tail.indexOf('\n')
  // Prefer a clean line boundary; if the tail is one giant line, keep the slice.
  return (nl >= 0 && nl < tail.length - 1 ? tail.slice(nl + 1) : tail).trim()
}

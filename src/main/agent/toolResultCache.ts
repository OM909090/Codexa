/**
 * Per-run TOOL-RESULT CACHING (audit R2) — the dedup half.
 *
 * Two pieces live here because they share one idea — "is this the same call
 * again?" — and must never disagree about it:
 *
 *   1. `stableFingerprint` — the canonical fingerprint of a tool call's
 *      arguments, moved verbatim from Orchestrator.ts. The loop detector's
 *      `noteLoopAttempt` and this cache both key off it, so a dedup key and a
 *      loop fingerprint are the same string for the same call.
 *   2. `ToolResultDedupCache` — the per-run result cache for identical pure
 *      reads. An identical call inside one run returns the cached result
 *      instead of re-executing.
 *
 * SCOPE. Per RUN (taskId), never per session and never shared across runs.
 * The Orchestrator owns one instance and clears the run's entries in
 * `finish()`; entries are also bounded per run (oldest evicted) so a
 * long-lived process cannot grow the map without bound.
 *
 * WHAT IS DEDUPED — the allowlist rule. A call is dedup-eligible iff ALL of:
 *   (a) its name is in `DEDUP_ALLOWLIST` — `search_files` or `list_dir`;
 *   (b) the registry reports it non-destructive for THIS input
 *       (`destructive === false` and `destructiveFor(input) !== true`);
 *   (c) the registry reports it `parallelSafe` — its own "pure read with no
 *       shared-state side effects" flag;
 *   (d) the first execution succeeded and returned a plain text result
 *       (no error, no images, no posted media, no diffs).
 *
 * Deliberately NOT in the allowlist:
 *   • `read_file` — it has its own, SAFER mechanism: the revision-aware read
 *     cache in FileTools (stat + content-hash revision, invalidated by any
 *     write). Deduping it here would re-send the full cached content on a
 *     repeat (defeating the token saving) and would bypass revision
 *     invalidation. The read cache is the read_file mechanism; dedup is not.
 *   • polling / status / wait / state tools (`render_status`,
 *     `get_window_state`, `wait`, …) — their result is EXPECTED to change
 *     between calls; returning a cached one would report a stale status and
 *     defeat the loop detector's progress check. The loop detector classifies
 *     these as `poll` for exactly this reason.
 *   • wall-clock tools (`get_time`, …) and every `mcp__*` tool — the
 *     fingerprint cannot capture wall-clock or external state, and an MCP
 *     tool's purity is asserted by a third-party server, not this codebase.
 *   • every destructive / mutating tool — never deduped, by rule (b).
 *
 * INVALIDATION. A cached search/list describes the filesystem as it was. A
 * successful mutation in the same run may have changed it, so the Orchestrator
 * drops the run's dedup entries after ANY successful destructive call
 * (`write_file`, `edit_file`, `edit_many`, `run_command`, …) and after ANY
 * successful `mcp__*` call (an MCP server may have mutated state its
 * `destructive` flag does not describe). The next identical call then
 * re-executes against current state. External writers (another agent, the
 * user, a watcher) are NOT visible to this cache — the same limitation as any
 * in-memory cache — and are the reason the allowlist stays this narrow.
 *
 * LOOP DETECTION. A dedup hit is NOT a fresh execution, but it must still
 * count as a repeat for the loop detector — otherwise a stuck agent repeating
 * one search would never trip the guard. Two things keep it honest:
 *   • the loop detector's `check()` runs in the pre-pass BEFORE the dedup
 *     lookup, so the call still increments the consecutive-identical count;
 *   • the verdict is settled with the marker STRIPPED (`stripDedupMarker`),
 *     so the settled result fingerprint is byte-identical to the original
 *     execution's. A dedup hit therefore reads to the detector exactly like
 *     a re-execution returning the same result — no progress — and the loop
 *     fires at the same threshold as without dedup.
 *
 * The Code Mode MCP index is a PROMPT block, not a tool call, and is never
 * routed through this cache (nor through any tool-result cache).
 */

import { revisionOf } from '@shared/fileRevision'
import type { ToolResult } from '../contracts'

/**
 * Tools whose repeat call is safe to answer from the per-run cache.
 * See the module doc for why `read_file`, polling tools, wall-clock tools,
 * MCP tools and every mutating tool are excluded.
 */
export const DEDUP_ALLOWLIST: ReadonlySet<string> = new Set(['search_files', 'list_dir'])

/** Max cached results kept per run (oldest evicted). Each entry is already
 *  ceiling-capped by the registry (≤ ~16k chars), so the bound is ~1.6M chars
 *  worst case per concurrent run. */
const MAX_DEDUP_ENTRIES_PER_TASK = 100

/**
 * A stable fingerprint of a tool call's arguments.
 *
 * The arguments are CANONICALISED before hashing:
 *   * object keys are sorted at EVERY level, so two semantically identical
 *     calls whose nested objects have different key order are the SAME
 *     attempt. `edit_many` is where this bites — its `edits` array is an array
 *     of objects, and `JSON.stringify` preserves insertion order, so two
 *     identical edits were counted as two DIFFERENT attempts and the loop was
 *     never detected;
 *   * the value is HASHED, not truncated. The old 64-char prefix made two
 *     different large file contents that shared a prefix collide — a false
 *     POSITIVE that counted legitimate work as a repeat.
 *
 * `__`-prefixed keys are stripped: they are orchestrator-injected internals
 * (`__scope`, `__taskId`, `__step`, …), never model arguments, and must not
 * distinguish two otherwise-identical calls.
 */
export function stableFingerprint(input: Record<string, unknown>): string {
  const entries = Object.keys(input)
    .filter((k) => !k.startsWith('__'))
    .sort()
    .map((k) => `${k}=${revisionOf(canonicalize(input[k]))}`)
  return entries.join('|')
}

/**
 * A canonical, order-independent form of a value: object keys sorted at every
 * level, arrays left in order (their order is meaningful).
 */
function canonicalize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([k]) => !k.startsWith('__'))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/**
 * The dedup key for one call: the canonical tool name plus the stable
 * fingerprint of its model-supplied arguments. Two calls share a key iff
 * they are the same tool with semantically identical arguments.
 */
export function dedupKeyFor(toolName: string, input: Record<string, unknown>): string {
  return `${toolName}:${stableFingerprint(input)}`
}

/**
 * Whether a call may be answered from (and stored into) the per-run dedup
 * cache. The caller supplies the registry's per-input destructive verdict —
 * this module does not reach into the registry itself, so it stays pure and
 * unit-testable.
 *
 * `parallelSafe` is the registry's own purity signal ("pure READ with no
 * shared-state side effects"); the allowlist is the explicit name gate. Both
 * must agree — a future flag change on an allowlisted tool fails SAFE (no
 * dedup) rather than silently widening the cache.
 */
export function isDedupEligible(
  toolName: string,
  isDestructive: boolean,
  isParallelSafe: boolean
): boolean {
  if (!DEDUP_ALLOWLIST.has(toolName)) return false
  if (isDestructive) return false
  if (!isParallelSafe) return false
  return true
}

/**
 * Whether a fresh result may be STORED in the dedup cache. Only plain
 * successful text results: an error may be transient (a retry could succeed),
 * and a result carrying images / posted media / diffs would re-emit its
 * side effects (media event, diff rows, retained frame) on a cache hit.
 * The allowlisted tools return plain text today; the guard is future-proofing.
 */
export function isDedupCacheable(result: ToolResult): boolean {
  if (result.isError) return false
  if (result.images && result.images.length > 0) return false
  if (result.media && result.media.length > 0) return false
  if (result.diffs && result.diffs.length > 0) return false
  return true
}

/** One cached result: the exact `ToolResult` the first execution returned,
 *  plus the step that ran it (for the "cached result from step N" marker). */
export interface DedupedResult {
  result: ToolResult
  step: number
}

/**
 * Per-run cache of identical pure-read results, keyed by taskId then by
 * {@link dedupKeyFor}. Created once per Orchestrator (process lifetime);
 * entries live only for their run — `clearTask` drops them when the run
 * finishes, and the Orchestrator also calls it after a successful mutation
 * (see the module doc's INVALIDATION section).
 */
export class ToolResultDedupCache {
  private readonly byTask = new Map<string, Map<string, DedupedResult>>()

  get(taskId: string, key: string): DedupedResult | undefined {
    return this.byTask.get(taskId)?.get(key)
  }

  set(taskId: string, key: string, result: ToolResult, step: number): void {
    let entries = this.byTask.get(taskId)
    if (!entries) {
      entries = new Map<string, DedupedResult>()
      this.byTask.set(taskId, entries)
    }
    entries.delete(key)
    entries.set(key, { result, step })
    while (entries.size > MAX_DEDUP_ENTRIES_PER_TASK) {
      const oldest = entries.keys().next()
      if (oldest.done) break
      entries.delete(oldest.value)
    }
  }

  /** Drop a run's entries — run end, or invalidation after a mutation. */
  clearTask(taskId: string): void {
    this.byTask.delete(taskId)
  }
}

/**
 * The one-line marker a dedup hit prepends to the cached result text, so the
 * model (and the transcript) can see the result was NOT freshly executed.
 * The step named is the step that ORIGINALLY ran the call.
 */
export function dedupMarker(step: number): string {
  return `[cached result from step ${step} — identical call, not re-executed]`
}

/**
 * Strip a dedup marker line from result text. The loop detector settles a
 * dedup hit through this, so the settled fingerprint is the ORIGINAL result's
 * — a cached repeat reads to the detector exactly like a re-execution
 * returning the same result. A no-op on text that carries no marker.
 */
const DEDUP_MARKER_RE = /^\[cached result from step \d+ — identical call, not re-executed\]\n/
export function stripDedupMarker(text: string): string {
  return text.replace(DEDUP_MARKER_RE, '')
}

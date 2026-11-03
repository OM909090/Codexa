/**
 * Batch file-read planning — the PURE, shared contract behind "read many files
 * at once" so the backend tool, the renderer reconcile path, and the tests all
 * agree on the SAME numbers.
 *
 * Mirrors `src/main/agent/tools/builtin/FileTools.ts`:
 *   • at most 20 files per call (the model-facing `paths` cap);
 *   • at most 6 concurrent reads per wave (bounds peak memory);
 *   • 5 MiB cumulative decoded-text budget (stops building a blob the wire
 *     would only trim downstream).
 *
 * Pure (no fs, no IPC) so it is exhaustively unit-testable. The actual read
 * function is injected by the caller (FileTools uses fs, the renderer uses
 * `codexa.readFile`); this module only decides WHAT to read and IN WHAT WAVES.
 */

/** Max files accepted in one batch call (model-facing `paths` cap). */
export const BATCH_READ_MAX_FILES = 20
/** Files read concurrently per wave (bounds peak memory). */
export const BATCH_READ_CONCURRENCY = 6
/** Cumulative decoded-text budget across one batch (bytes). */
export const MAX_BATCH_TOTAL_BYTES = 5 * 1024 * 1024

export interface BatchReadPlan {
  /** Files that will actually be read (capped to MAX_FILES, order preserved). */
  accepted: string[]
  /** Paths dropped purely because they exceeded the per-call cap. */
  omittedForCount: string[]
  /** accepted.length + omittedForCount.length vs input length helper. */
  omittedCount: number
  /** accepted split into bounded-concurrency waves. */
  waves: string[][]
  /** waves.length (0 when accepted is empty). */
  waveCount: number
}

/**
 * Plan a batch read: cap the list, then split the survivors into waves of at
 * most `concurrency` (default {@link BATCH_READ_CONCURRENCY}).
 *
 * Non-string / empty entries are dropped (they can never be read); duplicates
 * are kept — dedupe is the caller's policy, not the planner's.
 */
export function planBatchRead(
  paths: readonly unknown[],
  concurrency: number = BATCH_READ_CONCURRENCY,
  maxFiles: number = BATCH_READ_MAX_FILES
): BatchReadPlan {
  const clean = (paths ?? []).filter(
    (p): p is string => typeof p === 'string' && p.trim().length > 0
  )
  const accepted = clean.slice(0, Math.max(0, Math.floor(maxFiles)))
  const omittedForCount = clean.slice(accepted.length)
  const waves = splitWaves(accepted, concurrency)
  return {
    accepted,
    omittedForCount,
    omittedCount: omittedForCount.length,
    waves,
    waveCount: waves.length
  }
}

/** Split `paths` into consecutive chunks of at most `concurrency`. */
export function splitWaves(
  paths: readonly string[],
  concurrency: number = BATCH_READ_CONCURRENCY
): string[][] {
  const limit =
    Number.isFinite(concurrency) && concurrency > 0
      ? Math.floor(concurrency)
      : BATCH_READ_CONCURRENCY
  const out: string[][] = []
  for (let i = 0; i < paths.length; i += limit) {
    out.push(paths.slice(i, i + limit))
  }
  return out
}

/**
 * Human note appended to a batch result when files were omitted — mirrors the
 * two notes FileTools appends so the renderer can render the same wording for
 * its own batched re-reads.
 */
export function batchOmittedNote(plan: BatchReadPlan): string {
  const parts: string[] = []
  if (plan.omittedCount > 0) {
    parts.push(
      `… ${plan.omittedCount} more path(s) omitted (max ${BATCH_READ_MAX_FILES} per call).`
    )
  }
  return parts.join('\n')
}

/**
 * Whether `totalBytes` has reached the cumulative batch budget — the caller
 * stops starting new waves once this is true and notes the remainder as
 * budget-skipped (same shape as FileTools' budget short-circuit).
 */
export function batchBudgetReached(totalBytes: number): boolean {
  return totalBytes >= MAX_BATCH_TOTAL_BYTES
}

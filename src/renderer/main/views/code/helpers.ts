/**
 * Pure helpers shared by the Code workspace surface. No React, no IPC — every
 * export here is safe for unit tests and safe to import anywhere.
 */
/** Clamp a panel width to sane min/max bounds. */
export function clampW(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min
  return Math.max(min, Math.min(max, v))
}
/** Parent directory of a path (the segment before the basename). */
export function parentDir(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, '')
  const cut = trimmed.search(/[\\/][^\\/]*$/)
  return cut > 0 ? trimmed.slice(0, cut) : ''
}
/** Last path segment. */
export function basename(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? p
}
/** A path's buffer-base epoch. */
export function epochOf(epochs: Map<string, number>, path: string): number {
  return epochs.get(path) ?? 0
}
export function bumpEpoch(epochs: Map<string, number>, path: string): void {
  epochs.set(path, epochOf(epochs, path) + 1)
}
/** Monaco model URIs for one agent-diff's two sides. */
export function diffModelPaths(id: number): { original: string; modified: string } {
  return { original: `inmemory://codexa-diff/${id}/original`, modified: `inmemory://codexa-diff/${id}/modified` }
}
/** Open editor tabs retained. */
export const MAX_OPEN_FILES = 40
/** How long to wait before re-checking open tabs against disk. */
export const RECONCILE_DEBOUNCE_MS = 150
/** Pending agent writes retained (each holds a file's full text twice). */
export const MAX_PENDING_WRITES = 40
/** Total bytes of buffered `after` text kept for release. */
export const MAX_PENDING_WRITE_BYTES = 8 * 1024 * 1024
/** Bounded taskId → pinned-project-root map for in-flight turns. */
export const MAX_TASK_ROOTS = 64
/** Coalesce window for the reconcile debounce. */
export const CAP_OPEN_FILES_MAX = 40
export interface PendingWrite {
  path: string
  after: string
  afterBytes: number
  reread: boolean
}
export function totalPendingWriteBytes(map: Map<string, PendingWrite>): number {
  let total = 0
  for (const v of map.values()) total += v.afterBytes
  return total
}
export function evictOldestPendingWrite(map: Map<string, PendingWrite>): void {
  const oldest = map.keys().next().value
  if (oldest !== undefined) map.delete(oldest)
}
export function dropOldestPendingWriteText(map: Map<string, PendingWrite>): boolean {
  for (const value of map.values()) {
    if (value.afterBytes > 0) {
      value.after = ''
      value.afterBytes = 0
      return true
    }
  }
  return false
}

/**
 * Monaco diff ids for the Git and team views. The Code workspace counts its own
 * diffs from 0, so these draw from a separate range: two live DiffPanes can never
 * share the same `inmemory://codexa-diff/<id>/…` model URIs.
 */
let diffIdSeq = 1_000_000
export function nextDiffId(): number {
  diffIdSeq += 1
  return diffIdSeq
}

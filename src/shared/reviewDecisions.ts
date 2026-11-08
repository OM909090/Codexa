/**
 * REVIEW DECISIONS — the human's verdict on the agent's edits.
 *
 * PURE TYPES (no implementation): shared between `main` (persistence + IPC) and
 * the renderer (review UI). A `pending` file was touched but the owner has not
 * ruled on it yet; `approved` keeps the change; `rejected` means the owner
 * wants the pre-generation content back.
 *
 * Granularity is always FILE-level in storage (the review unit is the file),
 * with an optional per-hunk breakdown for the hunk-level reject flow.
 */
export type ReviewStatus = 'pending' | 'approved' | 'rejected'
/** One hunk decision within a file. */
export interface HunkDecision {
  /** The hunk's index in the file's computed hunks list (stable per before/after pair). */
  index: number
  status: 'approved' | 'rejected'
}
/** Per-file review state, persisted in the generation snapshot. */
export interface ReviewDecision {
  status: ReviewStatus
  /** ISO-8601 of the last decision write. */
  decidedAt?: number
  /** Per-hunk decisions (only meaningful when hunks were computed). */
  hunks?: HunkDecision[]
}
/** Wire summary surfaced to the renderer (includes the before/after text needed to render the diff). */
export interface ReviewFile {
  /** Absolute path as captured. */
  absPath: string
  /** Relative path for display. */
  rel: string
  status: ReviewStatus
  /** The hunks of this file, computed on demand from before/after. */
  hunkCount: number
  added: number
  removed: number
  /** True when the whole file was captured as one hunk (safety guard). */
  fileWhole: boolean
  /** True when a binary/uncapturable pre-image means revert would REFUSE, not restore. */
  revertRefuses: boolean
}
export interface ReviewGeneration {
  generationId: string
  createdAt: number
  fileCount: number
  status: 'pending' | 'approved' | 'rejected' | 'partial'
  files: ReviewFile[]
  incomplete: boolean
}

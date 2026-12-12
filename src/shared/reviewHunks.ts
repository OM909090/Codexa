/**
 * Line-level diff into review HUNKS — the atoms of per-hunk approve/reject.
 *
 * PURE (no fs, no IPC). Files in the review flow are small (capped at ~256 KB
 * upstream); an O(n·m) LCS with a size guard is fine and far easier to verify
 * than a Myers implementation. For anything over the guard, the whole file is
 * one hunk — honest, not silently wrong.
 */
export interface ReviewHunk {
  index: number
  /** 1-based header line, e.g. `@@ -12,4 +18,9 @@`. */
  header: string
  /** Lines from the BEFORE text (1-based inclusive range). */
  oldStart: number
  oldLines: number
  /** Lines from the AFTER text (1-based inclusive range). */
  newStart: number
  newLines: number
  /** Old lines + their markers (' ' context, '-' removed, '+' added). */
  lines: HunkLine[]
  /** Total added/removed line counts for the +N/-M badge. */
  added: number
  removed: number
}
export interface HunkLine {
  /** ' ' context unchanged, '-' removed, '+' added. */
  marker: ' ' | '-' | '+'
  text: string
}
export interface ComputedHunks {
  hunks: ReviewHunk[]
  added: number
  removed: number
  /** True when the file was too big and the whole file is one hunk. */
  fileWhole: boolean
}
const MAX_LINES = 20000
const MAX_BYTES = 256 * 1024
/** Cap on LCS DP matrix cells (n * m) so large diffs fall back to oneHunk instead of OOM/stalling. */
const MAX_LCS_CELLS = 4_000_000
/**
 * Compute review hunks from two texts. Returns [] when identical.
 * `fileWhole` is set only when the file exceeded the safety guard — in that
 * case everything is one hunk spanning it.
 */
export function computeHunks(before: string, after: string): ComputedHunks {
  if (before === after) return { hunks: [], added: 0, removed: 0, fileWhole: false }
  if (Buffer.byteLength(after, 'utf8') > MAX_BYTES || Buffer.byteLength(before, 'utf8') > MAX_BYTES) {
    return oneHunk(before, after)
  }
  const a = before.split('\n')
  const b = after.split('\n')
  if (a.length > MAX_LINES || b.length > MAX_LINES || a.length * b.length > MAX_LCS_CELLS) {
    return oneHunk(before, after)
  }
  const lcs = lcsRows(a, b)
  const ops: Array<{ kind: 'ctx' | '-' | '+'; a?: number; b?: number }> = []
  let i = a.length
  let j = b.length
  while (i > 0 && j > 0 && lcs[i]?.[j] !== undefined) {
    if (a[i - 1] === b[j - 1]) {
      ops.push({ kind: 'ctx', a: i - 1, b: j - 1 })
      i--; j--
    } else if ((lcs[i - 1]?.[j] ?? 0) >= (lcs[i]?.[j - 1] ?? 0)) {
      ops.push({ kind: '-', a: i - 1 })
      i--
    } else {
      ops.push({ kind: '+', b: j - 1 })
      j--
    }
  }
  while (i > 0) { ops.push({ kind: '-', a: i - 1 }); i-- }
  while (j > 0) { ops.push({ kind: '+', b: j - 1 }); j-- }
  ops.reverse()
  // Group into hunks with 3 lines of context, merging close groups.
  // Walk the op list and group into hunks: a hunk opens at the first changed
  // line, carries up to CONTEXT of surrounding unchanged lines, and closes
  // after CONTEXT unchanged lines with no pending change.
  const CONTEXT = 3
  const hunks: ReviewHunk[] = []
  let added = 0
  let removed = 0
  let cur: typeof ops = []
  let lastChangeIdx = -1
  let ctxRun = 0
  const flush = (): void => {
    if (lastChangeIdx === -1) { cur = []; return }
    // Trim trailing context to CONTEXT lines after the last change.
    const trim = cur.length - lastChangeIdx - 1
    const keep = Math.min(trim, CONTEXT)
    const slice = cur.slice(0, lastChangeIdx + 1 + keep)
    // And drop leading context beyond CONTEXT before the first change.
    const firstChange = slice.findIndex((o) => o.kind !== 'ctx')
    if (firstChange === -1) { cur = []; return }
    const drop = Math.max(0, firstChange - CONTEXT)
    const final = slice.slice(drop)
    let fAdded = 0, fRemoved = 0
    for (const o of final) { if (o.kind === '+') fAdded++; else if (o.kind === '-') fRemoved++ }
    const firstA = final.find((o) => o.a !== undefined)?.a
    const firstB = final.find((o) => o.b !== undefined)?.b
    const oldCount = final.filter((o) => o.kind !== '+').length
    const newCount = final.filter((o) => o.kind !== '-').length
    hunks.push({
      index: hunks.length,
      header: `@@ -${(firstA ?? 0) + 1},${oldCount} +${(firstB ?? 0) + 1},${newCount} @@`,
      oldStart: (firstA ?? 0) + 1,
      oldLines: oldCount,
      newStart: (firstB ?? 0) + 1,
      newLines: newCount,
      lines: final.map((o) => ({
        marker: o.kind === 'ctx' ? ' ' : o.kind === '-' ? '-' : '+',
        text:
          o.kind === 'ctx'
            ? (o.a !== undefined ? a[o.a] ?? '' : '')
            : o.kind === '-'
              ? (o.a !== undefined ? a[o.a] ?? '' : '')
              : (o.b !== undefined ? b[o.b] ?? '' : '')
      })),
      added: fAdded,
      removed: fRemoved
    })
    added += fAdded
    removed += fRemoved
    cur = []
    lastChangeIdx = -1
    ctxRun = 0
  }
  for (const op of ops) {
    cur.push(op)
    if (op.kind !== 'ctx') {
      lastChangeIdx = cur.length - 1
      ctxRun = 0
    } else {
      ctxRun++
      if (lastChangeIdx !== -1 && ctxRun >= CONTEXT && cur.length - lastChangeIdx > CONTEXT) flush()
    }
  }
  flush()
  return { hunks, added, removed, fileWhole: false }
}
function oneHunk(before: string, after: string): ComputedHunks {
  const a = before.split('\n')
  const b = after.split('\n')
  const lines: HunkLine[] = []
  const max = Math.max(a.length, b.length)
  let added = 0, removed = 0
  for (let i = 0; i < max; i++) {
    const lineA = a[i]
    const lineB = b[i]
    if (lineA !== undefined && lineB !== undefined && lineA === lineB) lines.push({ marker: ' ', text: lineA })
    else {
      if (lineA !== undefined) { lines.push({ marker: '-', text: lineA }); removed++ }
      if (lineB !== undefined) { lines.push({ marker: '+', text: lineB }); added++ }
    }
  }
  return {
    hunks: [{ index: 0, header: `@@ -1,${a.length} +1,${b.length} @@`, oldStart: 1, oldLines: a.length, newStart: 1, newLines: b.length, lines, added, removed }],
    added,
    removed,
    fileWhole: true
  }
}
function lcsRows(a: string[], b: string[]): number[][] {
  const n = a.length, m = b.length
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = 1; i <= n; i++) {
    const row = dp[i]
    const prev = dp[i - 1]
    if (!row || !prev) continue
    for (let j = 1; j <= m; j++) {
      row[j] = a[i - 1] === b[j - 1] ? (prev[j - 1] ?? 0) + 1 : Math.max(prev[j] ?? 0, row[j - 1] ?? 0)
    }
  }
  return dp
}

/**
 * Build the file content that results from rejecting a subset of hunks — i.e. the
 * agent's after-text with only the chosen hunks reverted to the before-file.
 *
 * Rejected hunks contribute their `-` (old) lines instead of their `+` (new)
 * lines; accepted hunks stay in place. Context and unchanged regions pass through.
 * This is exactly the content a per-hunk Reject should leave on disk — it is a
 * pure function, so the handler can compute it, conflict-check it, and write it
 * atomically, and the tests can assert it without touching the disk.
 */
export function applyHunkDecisions(
  before: string,
  after: string,
  rejected: ReadonlySet<number> | readonly number[]
): string {
  const r: ReadonlySet<number> = Array.isArray(rejected)
    ? new Set<number>(rejected)
    : (rejected as ReadonlySet<number>)
  const computed = computeHunks(before, after)
  if (computed.hunks.length === 0) return after
  // Rebuild line by line: walk the after-text, but at each rejected hunk emit
  // the corresponding before lines instead.
  const bLines = before.split('\n')
  const afterLines = after.split('\n')
  // Map: for each hunk, the before/after ranges it spans.
  const out: string[] = []
  let iAfter = 0 // index into afterLines
  for (const hunk of computed.hunks) {
    const startAfter = hunk.newStart - 1
    // Copy afterLines from iAfter up to the hunk start (unchanged text).
    if (startAfter > iAfter) {
      out.push(...afterLines.slice(iAfter, startAfter))
      iAfter = startAfter
    }
    if (r.has(hunk.index)) {
      // Rejected: emit the before-version lines for this hunk.
      out.push(...bLines.slice(hunk.oldStart - 1, hunk.oldStart - 1 + hunk.oldLines))
      iAfter = hunk.newStart - 1 + hunk.newLines
    } else {
      // Accepted: keep the after-version lines.
      out.push(...afterLines.slice(hunk.newStart - 1, hunk.newStart - 1 + hunk.newLines))
      iAfter = hunk.newStart - 1 + hunk.newLines
    }
  }
  out.push(...afterLines.slice(iAfter))
  return out.join('\n')
}

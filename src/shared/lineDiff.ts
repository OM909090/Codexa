/**
 * LINE-LEVEL DIFF COUNTS — how many lines a file edit added and removed.
 *
 * The explorer's tool cards show a green `+N` and a red `-M` for every file the
 * agent touched, and the workspace's diff view highlights the changed REGION.
 * Both need the same arithmetic, and it must be the SAME arithmetic in the main
 * process (which counts it) and in the renderer (which shows it), so it lives
 * here as a pure function.
 *
 * The count is over LINES, not characters: a changed line counts as one
 * removal and one addition — the way a diff reads.
 */

/** The result of comparing two file versions. */
export interface LineChangeCounts {
  /** Lines present in `after` but not in `before`. */
  added: number
  /** Lines present in `before` but not in `after`. */
  removed: number
}

/** Above this many lines the exact diff is skipped (too slow, and the number
 *  stops being meaningful) — the counts fall back to the size difference. */
const MAX_EXACT_LINES = 4000

/** Split text into lines, dropping a trailing empty line from a final newline. */
function toLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * Count the lines added and removed between two versions of a file.
 *
 * Exact for files up to {@link MAX_EXACT_LINES} lines (a real line diff);
 * beyond that it falls back to the line-count difference, which is an
 * approximation but never wrong by more than the file's size.
 */
export function countLineChanges(before: string, after: string): LineChangeCounts {
  if (before === after) return { added: 0, removed: 0 }
  const a = toLines(before)
  const b = toLines(after)

  // A whole new file: everything is an addition.
  if (a.length === 0) return { added: b.length, removed: 0 }
  if (b.length === 0) return { added: 0, removed: a.length }

  if (a.length > MAX_EXACT_LINES || b.length > MAX_EXACT_LINES) {
    return { added: Math.max(0, b.length - a.length), removed: Math.max(0, a.length - b.length) }
  }

  // Longest common subsequence over lines — the standard line diff.
  const rows = a.length + 1
  const cols = b.length + 1
  const lcs = new Uint32Array(rows * cols)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * cols + j] =
        a[i] === b[j]
          ? (lcs[(i + 1) * cols + (j + 1)] ?? 0) + 1
          : Math.max(lcs[(i + 1) * cols + j] ?? 0, lcs[i * cols + (j + 1)] ?? 0)
    }
  }
  const common = lcs[0] ?? 0
  return { added: b.length - common, removed: a.length - common }
}

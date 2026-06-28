/**
 * Unified-diff apply/parse. A small, well-tested subset of the unified-diff
 * format used by `git apply` — just enough to power the agent's `apply_patch`
 * tool reliably.
 *
 * Format we accept:
 *
 *   --- a/<path>
 *   +++ b/<path>
 *   @@ -<oldStart>,<oldCount> +<newStart>,<newCount> @@
 *    context
 *   -removed
 *   +added
 *   +added
 *
 * Rules:
 *   - `oldCount` or `newCount` may be omitted (treated as 1, like git).
 *   - Context lines start with a single space; removed with `-`; added with `+`.
 *   - The hunk must apply cleanly to the original file (context must match
 *     exactly); otherwise we throw a descriptive error.
 */

export interface Hunk {
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  lines: Array<{ kind: ' ' | '-' | '+'; text: string }>
}

export interface ParsedPatch {
  oldPath: string
  newPath: string
  hunks: Hunk[]
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

export function parsePatch(text: string): ParsedPatch {
  const lines = text.split('\n')
  let oldPath = ''
  let newPath = ''
  const hunks: Hunk[] = []

  let i = 0
  // Skip leading header lines until --- / +++
  while (i < lines.length) {
    const l = lines[i] ?? ''
    if (l.startsWith('--- ')) {
      oldPath = l.slice(4).replace(/^a\//, '').trim()
      i++
      continue
    }
    if (l.startsWith('+++ ')) {
      newPath = l.slice(4).replace(/^b\//, '').trim()
      i++
      continue
    }
    if (l.startsWith('@@')) break
    i++
  }

  while (i < lines.length) {
    const l = lines[i] ?? ''
    if (!l.startsWith('@@')) {
      throw new Error(`Expected hunk header at line ${i + 1}, got: ${JSON.stringify(l.slice(0, 40))}`)
    }
    const m = l.match(HUNK_RE)
    if (!m) throw new Error(`Malformed hunk header: ${l}`)
    const hunk: Hunk = {
      oldStart: parseInt(m[1] ?? '0', 10),
      oldCount: m[2] ? parseInt(m[2], 10) : 1,
      newStart: parseInt(m[3] ?? '0', 10),
      newCount: m[4] ? parseInt(m[4], 10) : 1,
      lines: []
    }
    i++

    // Read hunk body: must total oldCount + newCount lines (a ` ` and `-` count
    // toward old; ` ` and `+` count toward new). We track both.
    let oldSeen = 0
    let newSeen = 0
    while (i < lines.length) {
      const t = lines[i] ?? ''
      if (t.startsWith('@@')) break
      if (t === '') {
        // Empty trailing line in a hunk = blank context line. Skip.
        hunk.lines.push({ kind: ' ', text: '' })
        oldSeen++
        newSeen++
        i++
        continue
      }
      const marker = t[0]
      const body = t.slice(1)
      if (marker === ' ') {
        hunk.lines.push({ kind: ' ', text: body })
        oldSeen++
        newSeen++
      } else if (marker === '-') {
        hunk.lines.push({ kind: '-', text: body })
        oldSeen++
      } else if (marker === '+') {
        hunk.lines.push({ kind: '+', text: body })
        newSeen++
      } else {
        throw new Error(`Invalid hunk line ${i + 1}: expected ' ', '-', or '+', got: ${JSON.stringify(t.slice(0, 40))}`)
      }
      i++
      if (oldSeen >= hunk.oldCount && newSeen >= hunk.newCount) break
    }

    if (oldSeen !== hunk.oldCount || newSeen !== hunk.newCount) {
      throw new Error(
        `Hunk @@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@ ` +
        `has wrong line counts (got old=${oldSeen}, new=${newSeen})`
      )
    }
    hunks.push(hunk)
  }

  if (!newPath) throw new Error('Patch missing +++ header')
  return { oldPath, newPath, hunks }
}

/**
 * Apply a parsed patch to a string. Throws if any hunk's context doesn't
 * match the original. Returns the new file content.
 */
export function applyPatch(original: string, patch: ParsedPatch): string {
  // Operate on lines (no trailing empty).
  const originalLines = original.split('\n')
  if (originalLines.length > 0 && originalLines[originalLines.length - 1] === '') {
    originalLines.pop()
  }
  const out: string[] = []
  let cursor = 0 // 0-based index into originalLines
  let lastOldEnd = 0 // 1-based; tracks what we've already consumed

  for (const h of patch.hunks) {
    // The hunk's oldStart is 1-based. Convert.
    const oldStartIdx = h.oldStart - 1
    if (oldStartIdx < lastOldEnd - 1) {
      throw new Error(
        `Hunks overlap or go backwards (hunk at line ${h.oldStart} after consumed line ${lastOldEnd})`
      )
    }

    // Copy untouched original lines between lastOldEnd and oldStartIdx (1-based).
    // The number of lines to copy is oldStartIdx - (lastOldEnd - 1) - 1 ... use simpler math:
    const skip = oldStartIdx - cursor
    if (skip < 0) {
      throw new Error(`Hunk at line ${h.oldStart} would rewind cursor ${cursor}`)
    }
    for (let k = 0; k < skip; k++) out.push(originalLines[cursor + k] ?? '')
    cursor += skip

    // Now apply the hunk: walk through its lines, consuming ' ' and '-' from
    // original, emitting ' ' and '+' to output.
    for (const ln of h.lines) {
      if (ln.kind === ' ') {
        const want = originalLines[cursor]
        if (want !== ln.text) {
          throw new Error(
            `Hunk context mismatch at original line ${cursor + 1}:\n  expected: ${JSON.stringify(ln.text)}\n  got:      ${JSON.stringify(want ?? '')}`
          )
        }
        out.push(ln.text)
        cursor++
      } else if (ln.kind === '-') {
        const want = originalLines[cursor]
        if (want !== ln.text) {
          throw new Error(
            `Hunk removal mismatch at original line ${cursor + 1}:\n  expected: ${JSON.stringify(ln.text)}\n  got:      ${JSON.stringify(want ?? '')}`
          )
        }
        cursor++
        // Don't emit.
      } else {
        out.push(ln.text)
      }
    }

    lastOldEnd = h.oldStart + h.oldCount
    cursor = lastOldEnd - 1
  }

  // Trailing lines after the last hunk.
  for (let k = cursor; k < originalLines.length; k++) out.push(originalLines[k] ?? '')
  return out.join('\n')
}

/**
 * Compute a unified diff between two strings, returned in our parser's
 * format. Useful so `write_file` and `apply_patch` can both emit a
 * `DiffEvent` with the same shape.
 */
export function diffStrings(oldText: string, newText: string, path: string): { diff: string; added: number; removed: number } {
  const a = oldText.split('\n')
  const b = newText.split('\n')
  const n = a.length
  const m = b.length
  // LCS dp (small files; for huge files we'd want Myers, but the LLM edits
  // are typically small so this is fine).
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const row = dp[i]
      const nextRow = dp[i + 1]
      if (!row || !nextRow) continue
      if (a[i] === b[j]) row[j] = (nextRow[j + 1] ?? 0) + 1
      else row[j] = Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0)
    }
  }
  const ops: Array<{ kind: ' ' | '-' | '+'; text: string }> = []
  let i = 0, j = 0
  while (i < n && j < m) {
    const left = a[i] ?? ''
    const right = b[j] ?? ''
    if (left === right) { ops.push({ kind: ' ', text: left }); i++; j++ }
    else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) { ops.push({ kind: '-', text: left }); i++ }
    else { ops.push({ kind: '+', text: right }); j++ }
  }
  while (i < n) { ops.push({ kind: '-', text: a[i++] ?? '' }) }
  while (j < m) { ops.push({ kind: '+', text: b[j++] ?? '' }) }

  // Coalesce ops into a single hunk (we keep it simple — one hunk per diff).
  let added = 0
  let removed = 0
  for (const o of ops) {
    if (o.kind === '+') added++
    else if (o.kind === '-') removed++
  }

  const body = ops.map((o) => `${o.kind}${o.text}`).join('\n')
  const diff = `--- a/${path}\n+++ b/${path}\n@@ -1,${a.length} +1,${b.length} @@\n${body}\n`
  return { diff, added, removed }
}

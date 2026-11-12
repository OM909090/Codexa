/**
 * Unified-diff parsing and PARTIAL patch construction — the engine behind
 * hunk- and line-level staging, unstaging and discarding.
 *
 * Pure (no I/O) so the exact patch bytes handed to `git apply` are unit-tested.
 *
 * THE RULE THAT KEEPS UNRELATED CHANGES SAFE
 * ─────────────────────────────────────────
 * A partial patch must leave the lines the owner did NOT select exactly as they
 * are on the side git matches the patch against:
 *
 *   forward (stage from the worktree diff):  the OLD side is the index.
 *     unselected `-` → becomes context   (the line stays in the index)
 *     unselected `+` → dropped           (the line is not added)
 *   reverse (unstage, or discard from the worktree): the NEW side is matched.
 *     unselected `+` → becomes context   (the line stays where it is)
 *     unselected `-` → dropped           (the line is not brought back)
 *
 * Because the matched side is never altered, each hunk's start line on that side
 * is still exact, and `git apply --recount` fixes the counts.
 */

export type PatchLineKind = ' ' | '+' | '-' | '\\'

export interface PatchLine {
  kind: PatchLineKind
  text: string
  /** Line number on the old side (context and `-`). */
  oldNo?: number
  /** Line number on the new side (context and `+`). */
  newNo?: number
}

export interface PatchHunk {
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  /** Text after the second `@@` (the enclosing function, when git found one). */
  section: string
  lines: PatchLine[]
}

export interface ParsedFilePatch {
  /** Every line before the first hunk (`diff --git`, `index`, `---`, `+++`, modes). */
  header: string[]
  hunks: PatchHunk[]
  binary: boolean
  /** The patch creates or deletes the whole file (whole-file staging only). */
  wholeFileOnly: boolean
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/

export function parseFilePatch(patch: string): ParsedFilePatch {
  const header: string[] = []
  const hunks: PatchHunk[] = []
  let binary = false
  let cur: PatchHunk | null = null
  let oldNo = 0
  let newNo = 0
  const lines = (patch ?? '').split('\n')
  // A trailing newline produces one empty final element — not a context line.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  for (const raw of lines) {
    const m = HUNK_RE.exec(raw)
    if (m) {
      cur = {
        oldStart: Number(m[1]),
        oldCount: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newCount: m[4] === undefined ? 1 : Number(m[4]),
        section: (m[5] ?? '').trim(),
        lines: []
      }
      hunks.push(cur)
      oldNo = cur.oldStart
      newNo = cur.newStart
      continue
    }
    if (!cur) {
      if (/^Binary files .* differ$/.test(raw) || raw.startsWith('GIT binary patch')) binary = true
      header.push(raw)
      continue
    }
    const kind = raw.charAt(0) as PatchLineKind
    const text = raw.slice(1)
    if (kind === '+') cur.lines.push({ kind, text, newNo: newNo++ })
    else if (kind === '-') cur.lines.push({ kind, text, oldNo: oldNo++ })
    else if (kind === '\\') cur.lines.push({ kind, text })
    else cur.lines.push({ kind: ' ', text: raw.startsWith(' ') ? text : raw, oldNo: oldNo++, newNo: newNo++ })
  }
  const wholeFileOnly = header.some((h) => /^(new|deleted) file mode /.test(h)) || binary
  return { header, hunks, binary, wholeFileOnly }
}

/** Which hunks (and, optionally, which of their changed lines) to include. */
export interface HunkSelection {
  hunk: number
  /** Indices into `hunk.lines` of the `+`/`-` lines to include. Absent = the whole hunk. */
  lines?: ReadonlySet<number> | readonly number[]
}

/**
 * Build the patch for a selection. `reverse` must match how it will be applied
 * (`git apply --reverse`), because the unselected-line rule depends on it.
 * Returns '' when the selection changes nothing.
 */
export function buildPartialPatch(parsed: ParsedFilePatch, selection: readonly HunkSelection[], opts: { reverse: boolean }): string {
  if (parsed.binary || parsed.hunks.length === 0) return ''
  const chosen = [...selection].sort((a, b) => a.hunk - b.hunk)
  const out: string[] = []
  let delta = 0
  for (const sel of chosen) {
    const hunk = parsed.hunks[sel.hunk]
    if (!hunk) continue
    const picked = sel.lines === undefined ? null : new Set<number>(sel.lines as Iterable<number>)
    const body: string[] = []
    let oldCount = 0
    let newCount = 0
    let changed = 0
    let lastEmitted = false
    hunk.lines.forEach((line, i) => {
      if (line.kind === '\\') {
        if (lastEmitted) body.push(`\\${line.text}`)
        return
      }
      if (line.kind === ' ') {
        body.push(` ${line.text}`)
        oldCount++
        newCount++
        lastEmitted = true
        return
      }
      const take = picked === null || picked.has(i)
      if (take) {
        body.push(`${line.kind}${line.text}`)
        if (line.kind === '-') oldCount++
        else newCount++
        changed++
        lastEmitted = true
        return
      }
      // Unselected changed line — see the rule in the module comment.
      const keepAsContext = opts.reverse ? line.kind === '+' : line.kind === '-'
      if (keepAsContext) {
        body.push(` ${line.text}`)
        oldCount++
        newCount++
        lastEmitted = true
      } else {
        lastEmitted = false
      }
    })
    if (changed === 0) continue
    // The matched side's start is exact; derive the other from the running delta.
    const oldStart = opts.reverse ? Math.max(0, hunk.newStart - delta) : hunk.oldStart
    const newStart = opts.reverse ? hunk.newStart : Math.max(0, hunk.oldStart + delta)
    delta += newCount - oldCount
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${hunk.section ? ` ${hunk.section}` : ''}`)
    out.push(...body)
  }
  if (out.length === 0) return ''
  return `${[...parsed.header, ...out].join('\n')}\n`
}

/** The `+`/`-` line indices of one hunk (for "select all lines in this hunk"). */
export function changedLineIndices(hunk: PatchHunk): number[] {
  const out: number[] = []
  hunk.lines.forEach((l, i) => {
    if (l.kind === '+' || l.kind === '-') out.push(i)
  })
  return out
}

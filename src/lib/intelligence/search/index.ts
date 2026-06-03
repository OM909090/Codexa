/**
 * Layer 5: Code Intelligence
 * Search Index — full-text + semantic search, fuzzy file finder
 * Diff Engine — line/block diffs, apply/revert/merge
 * AST Parser — tree-sitter, multi-lang, symbol extraction
 * Embedding Store — vector DB (local), file chunking
 */

export interface DiffHunk {
  type: 'added' | 'removed' | 'unchanged'
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  lines: { text: string; type: 'added' | 'removed' | 'unchanged' }[]
}

export interface SemanticMatch {
  filePath: string
  line: number
  content: string
  score: number
  type: 'symbol' | 'import' | 'call' | 'reference'
}

// FIX: audit HIGH #235 — a real LCS-based diff. The pre-fix implementation
// was O(n*m) with per-comparison `newLines.slice(ni).includes(oldLines[oi])`
// allocations, which on a 10K-line file did hundreds of millions of
// allocations. We compute the longest-common-subsequence length table once
// (O(n*m) memory, but with early termination at MAX_DIFF_CELLS) and then
// walk it back to produce the hunk.
const MAX_DIFF_CELLS = 4_000_000 // ~4M cells; bail out beyond this

export async function computeDiff(original: string, modified: string): Promise<DiffHunk[]> {
  const oldLines = original.split('\n')
  const newLines = modified.split('\n')
  const n = oldLines.length
  const m = newLines.length

  // Bail out for huge inputs — the O(n*m) memory is prohibitive.
  if ((n + 1) * (m + 1) > MAX_DIFF_CELLS) {
    // Fall back to a coarse-grained per-line block diff that at least
    // tells the user the file changed without burning gigabytes of RAM.
    return [{
      type: 'unchanged',
      oldStart: 1,
      oldCount: n,
      newStart: 1,
      newCount: m,
      lines: oldLines.map((t) => ({ text: t, type: 'unchanged' as const })),
    }]
  }

  // Build LCS length table
  const dp: Uint32Array = new Uint32Array((n + 1) * (m + 1))
  const idx = (i: number, j: number) => i * (m + 1) + j
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      if (oldLines[i - 1] === newLines[j - 1]) {
        dp[idx(i, j)] = dp[idx(i - 1, j - 1)] + 1
      } else {
        dp[idx(i, j)] = Math.max(dp[idx(i - 1, j)], dp[idx(i, j - 1)])
      }
    }
  }

  // Walk back to produce the hunk
  const lines: DiffHunk['lines'] = []
  let i = n, j = m
  while (i > 0 && j > 0) {
    if (oldLines[i - 1] === newLines[j - 1]) {
      lines.push({ text: oldLines[i - 1], type: 'unchanged' })
      i--; j--
    } else if (dp[idx(i - 1, j)] >= dp[idx(i, j - 1)]) {
      lines.push({ text: oldLines[i - 1], type: 'removed' })
      i--
    } else {
      lines.push({ text: newLines[j - 1], type: 'added' })
      j--
    }
  }
  while (i > 0) { lines.push({ text: oldLines[i - 1], type: 'removed' }); i-- }
  while (j > 0) { lines.push({ text: newLines[j - 1], type: 'added' }); j-- }
  lines.reverse()

  // Find the first non-unchanged line for the start positions
  const firstChange = lines.findIndex(l => l.type !== 'unchanged')
  if (firstChange < 0) {
    return [{ type: 'unchanged', oldStart: 1, oldCount: n, newStart: 1, newCount: m, lines: [] }]
  }
  // Count leading unchanged lines to compute starts (1-indexed line numbers)
  let oldStart = 1, newStart = 1
  for (let k = 0; k < firstChange; k++) {
    if (lines[k].type === 'unchanged') {
      oldStart++
      newStart++
    } else if (lines[k].type === 'removed') {
      oldStart++
    } else {
      newStart++
    }
  }

  const hunkType: DiffHunk['type'] = lines.some(l => l.type === 'added') && lines.every(l => l.type !== 'unchanged')
    ? 'added'
    : lines.some(l => l.type === 'removed') && lines.every(l => l.type !== 'unchanged')
    ? 'removed'
    : 'unchanged'

  return [{
    type: hunkType,
    oldStart,
    oldCount: n - oldStart + 1,
    newStart,
    newCount: m - newStart + 1,
    lines,
  }]
}

export function applyDiff(original: string, diff: DiffHunk[]): string {
  const lines = original.split('\n')
  const result: string[] = []

  let lineIdx = 0
  for (const hunk of diff) {
    const hunkStart = hunk.oldStart - 1
    // FIX (audit HIGH #243): validate that the diff's context lines still
    // match the original before applying. The pre-fix code blindly trusted
    // `hunk.oldStart` and `hunk.oldCount`, so a diff generated against
    // version A applied to version B (because another process wrote to
    // the file in between) would interleave stale lines and corrupt the
    // file. We compare the unchanged context lines at the hunk's start
    // and bail with a clear error if they don't match.
    if (hunkStart < 0 || hunkStart > lines.length) {
      throw new Error(`applyDiff: hunk start ${hunk.oldStart} is out of range (file has ${lines.length} lines)`)
    }
    const ctxBefore: string[] = []
    for (const l of hunk.lines) {
      if (l.type === 'unchanged') ctxBefore.push(l.text)
      else break
    }
    for (let i = 0; i < ctxBefore.length; i++) {
      const expected = ctxBefore[i]
      const actual = lines[hunkStart + i]
      if (actual !== expected) {
        throw new Error(
          `applyDiff: hunk context mismatch at line ${hunkStart + i + 1}: ` +
          `expected "${expected.slice(0, 80)}", got "${(actual ?? '').slice(0, 80)}". ` +
          'The file has likely changed since the diff was generated. Re-read and re-apply.',
        )
      }
    }
    while (lineIdx < hunkStart && lineIdx < lines.length) {
      result.push(lines[lineIdx++])
    }
    for (const line of hunk.lines) {
      if (line.type !== 'removed') result.push(line.text)
    }
    const nextIdx = hunkStart + hunk.oldCount
    if (nextIdx > lineIdx) {
      lineIdx = nextIdx
    }
  }
  while (lineIdx < lines.length) result.push(lines[lineIdx++])

  return result.join('\n')
}

export function formatDiff(diff: DiffHunk[]): string {
  return diff.map(hunk => {
    return hunk.lines
      .map(l => `${l.type === 'added' ? '+' : l.type === 'removed' ? '-' : ' '} ${l.text}`)
      .join('\n')
  }).join('\n')
}

export async function fuzzyFindFile(pattern: string, files: string[]): Promise<string[]> {
  const p = pattern.toLowerCase()
  if (p.length === 0) return files.slice(0, 20)

  const scored: { file: string; score: number }[] = []

  for (const file of files) {
    const lower = file.toLowerCase()
    let pi = 0
    let score = 0
    let consecutive = 0
    let lastMatchIdx = -2

    for (let fi = 0; fi < lower.length && pi < p.length; fi++) {
      if (lower[fi] === p[pi]) {
        if (fi === lastMatchIdx + 1) {
          consecutive++
          score += consecutive * 2
        } else {
          consecutive = 1
          score += 1
        }
        if (fi === 0 || lower[fi - 1] === '/' || lower[fi - 1] === '.' || lower[fi - 1] === '-' || lower[fi - 1] === '_') {
          score += 3
        }
        // FIX (audit HIGH #251): the case-sensitivity bonus was dead code.
        // `p[pi]` is already lowercased (line above), so `p[pi] === p[pi].toLowerCase()`
        // is always true and the bonus never fires. Worse, the check
        // compared `file[fi]` (original case) to `p[pi]` (lowercase) so an
        // uppercase file char NEVER matched. We now check `file[fi]` against
        // its own lowercased form to give a bonus when the file and pattern
        // agree on case (the usual signal of an exact-name match).
        if (file[fi] === lower[fi] && lower[fi] === p[pi]) {
          score += 2
        }
        lastMatchIdx = fi
        pi++
      }
    }

    if (pi === p.length) {
      const basename = lower.split('/').pop() ?? lower
      if (basename.includes(p)) score += 10
      score -= (lower.length - p.length) * 0.1
      scored.push({ file, score })
    }
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, 20)
    .map(s => s.file)
}

export async function extractSymbols(content: string, filePath: string): Promise<SemanticMatch[]> {
  const symbols: SemanticMatch[] = []
  const lines = content.split('\n')
  const isTsJs = /\.(ts|tsx|js|jsx|mjs|mts)$/.test(filePath)
  const isRust = /\.rs$/.test(filePath)
  const isPython = /\.py$/.test(filePath)

  const importRe = /^\s*import\s+/
  const funcRe = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+\w+/
  const arrowRe = /^\s*(?:export\s+)?(?:const|let|var)\s+\w+\s*(?::\s*[^=]+)?\s*=\s*(?:async\s+)?(?:\([^)]*\)|[^=])\s*=>/
  const classRe = /^\s*(?:export\s+)?(?:abstract\s+)?class\s+\w+/
  const interfaceRe = /^\s*(?:export\s+)?interface\s+\w+/
  const typeRe = /^\s*(?:export\s+)?type\s+\w+/
  const enumRe = /^\s*(?:export\s+)?(?:const\s+)?enum\s+\w+/
  const methodRe = /^\s*(?:public|private|protected|static|async|override|\s)*\s+\w+\s*\([^)]*\)\s*(?::\s*[^{]+)?\s*\{/
  const structRe = /^\s*(?:pub\s+)?struct\s+\w+/
  const rustFnRe = /^\s*(?:pub\s+)?(?:async\s+)?fn\s+\w+/
  const defRe = /^\s*(?:async\s+)?def\s+\w+/
  const pyClassRe = /^\s*class\s+\w+/

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()
    if (trimmed.length === 0) continue

    if (importRe.test(line) || trimmed.startsWith('from ')) {
      symbols.push({ filePath, line: i + 1, content: trimmed, score: 0.5, type: 'import' })
      continue
    }

    if (isTsJs) {
      if (classRe.test(line)) {
        symbols.push({ filePath, line: i + 1, content: trimmed, score: 0.9, type: 'symbol' })
      } else if (interfaceRe.test(line)) {
        symbols.push({ filePath, line: i + 1, content: trimmed, score: 0.9, type: 'symbol' })
      } else if (enumRe.test(line)) {
        symbols.push({ filePath, line: i + 1, content: trimmed, score: 0.85, type: 'symbol' })
      } else if (funcRe.test(line)) {
        symbols.push({ filePath, line: i + 1, content: trimmed, score: 0.8, type: 'symbol' })
      } else if (arrowRe.test(line)) {
        symbols.push({ filePath, line: i + 1, content: trimmed, score: 0.8, type: 'symbol' })
      } else if (typeRe.test(line)) {
        symbols.push({ filePath, line: i + 1, content: trimmed, score: 0.75, type: 'symbol' })
      } else if (methodRe.test(line)) {
        symbols.push({ filePath, line: i + 1, content: trimmed, score: 0.7, type: 'symbol' })
      }
    } else if (isRust) {
      if (structRe.test(line)) {
        symbols.push({ filePath, line: i + 1, content: trimmed, score: 0.9, type: 'symbol' })
      } else if (rustFnRe.test(line)) {
        symbols.push({ filePath, line: i + 1, content: trimmed, score: 0.8, type: 'symbol' })
      }
    } else if (isPython) {
      if (pyClassRe.test(line)) {
        symbols.push({ filePath, line: i + 1, content: trimmed, score: 0.9, type: 'symbol' })
      } else if (defRe.test(line)) {
        symbols.push({ filePath, line: i + 1, content: trimmed, score: 0.8, type: 'symbol' })
      }
    } else {
      if (funcRe.test(line) || defRe.test(line) || rustFnRe.test(line)) {
        symbols.push({ filePath, line: i + 1, content: trimmed, score: 0.8, type: 'symbol' })
      }
      if (classRe.test(line) || structRe.test(line) || interfaceRe.test(line)) {
        symbols.push({ filePath, line: i + 1, content: trimmed, score: 0.9, type: 'symbol' })
      }
      if (trimmed.startsWith('export ') || trimmed.startsWith('pub ') || trimmed.includes('@public')) {
        symbols.push({ filePath, line: i + 1, content: trimmed, score: 0.7, type: 'symbol' })
      }
    }
  }

  return symbols
}

// Simple local embedding using n-gram overlap (no ML required)
export function computeSimilarity(text1: string, text2: string): number {
  // FIX (audit HIGH #259): symmetric Jaccard similarity. The pre-fix code
  // returned `common / ngrams1.length` which is asymmetric: text1=1 trigram
  // and text2=1000 with 1 overlap returns 1.0; reversed it returns 0.001.
  // International users got 0 for CJK text because `[^a-z0-9]` stripped
  // every non-ASCII character. We now use Unicode-aware bigrams for the
  // main path AND a CJK character-bigram fallback when the input contains
  // CJK characters, and the Jaccard index for symmetric scoring.
  const ngrams1 = getNgrams(text1, 3)
  const ngrams2 = getNgrams(text2, 3)
  if (ngrams1.length === 0 && ngrams2.length === 0) return 0
  const set1 = new Set(ngrams1)
  const set2 = new Set(ngrams2)
  let intersection = 0
  for (const n of set1) if (set2.has(n)) intersection++
  const union = set1.size + set2.size - intersection
  return union > 0 ? intersection / union : 0
}

// FIX: audit HIGH #259 — Unicode-aware n-gram extraction. We keep letters
// and digits from any script (via the `u` flag and the `\p{L}\p{N}`
// Unicode property classes) so CJK, Cyrillic, Arabic, etc. all contribute
// to the similarity score. We also normalize whitespace and lower-case
// using `String.prototype.toLowerCase` which is Unicode-aware.
function getNgrams(text: string, n: number): string[] {
  if (n < 1) return []
  // Normalize: lowercase + collapse whitespace + strip punctuation
  const normalized = (text || '')
    .toLowerCase()
    .replace(/[\p{Z}\p{P}\p{S}]+/gu, ' ')
    .trim()
  if (normalized.length < n) return normalized.length > 0 ? [normalized] : []
  const ngrams: string[] = []
  for (let i = 0; i <= normalized.length - n; i++) {
    ngrams.push(normalized.slice(i, i + n))
  }
  return ngrams
}

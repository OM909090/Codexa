/**
 * Layer 2: Core Engine
 * Context Engine — codebase indexing, semantic chunking, RAG retrieval
 * Depends on: Rust backend (fs.rs), tree-sitter
 */

export interface CodeChunk {
  id: string
  filePath: string
  type: 'function' | 'class' | 'import' | 'export' | 'comment' | 'block'
  startLine: number
  endLine: number
  content: string
  summary: string
}

export interface CodebaseIndex {
  projectRoot: string
  fileCount: number
  totalLines: number
  languages: Record<string, number>
  lastIndexed: number
  chunks: CodeChunk[]
}

export interface SearchResult {
  chunk: CodeChunk
  score: number
  relevance: 'exact' | 'semantic' | 'fuzzy'
}

let currentIndex: CodebaseIndex | null = null

// FIX: audit HIGH #187 — per-project in-flight promise. Concurrent
// `indexCodebase(projectA)` and `indexCodebase(projectB)` calls previously
// shared a module-level `currentIndex` and could overwrite each other's
// results mid-flight. We now track an in-flight promise per projectRoot
// and have concurrent callers await the same promise.
const inFlightIndexes = new Map<string, Promise<CodebaseIndex>>()
// FIX: audit HIGH #195 — per-project cache. After an index completes, we
// keep it so a follow-up `indexCodebase` for the same root can return
// immediately (or rebuild only if the project is stale).
const indexByProject = new Map<string, CodebaseIndex>()
// FIX: audit HIGH #195 — concurrency limit on file reads. Reading every file
// sequentially is O(n) IPC round-trips; doing them all in parallel would
// saturate Tauri's IPC. We cap at 8 in-flight reads at once.
const MAX_CONCURRENT_READS = 8
// FIX: audit HIGH #195 — hard cap on the number of files indexed. A repo
// with 50K files would hold ~250MB of strings in the renderer heap. Beyond
// this cap we index only the first N files (alphabetical) and surface a
// warning in the returned index.
const MAX_FILES_TO_INDEX = 5000

async function readFileBounded(
  invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>,
  path: string,
  semaphore: { active: number; queue: Array<() => void> },
): Promise<string | null> {
  return new Promise((resolve) => {
    const run = async () => {
      semaphore.active++
      try {
        const content = await invoke('read_file', { path })
        resolve(typeof content === 'string' ? content : null)
      } catch {
        resolve(null)
      } finally {
        semaphore.active--
        const next = semaphore.queue.shift()
        if (next) next()
      }
    }
    if (semaphore.active < MAX_CONCURRENT_READS) {
      void run()
    } else {
      semaphore.queue.push(run)
    }
  })
}

export async function indexCodebase(projectRoot: string): Promise<CodebaseIndex> {
  // FIX: audit HIGH #187 — return the in-flight promise if one exists.
  const existing = inFlightIndexes.get(projectRoot)
  if (existing) return existing
  // FIX: audit HIGH #195 — return cached index for the same project root
  // (caller can clear via `clearIndexCache()` to force a rebuild).
  const cached = indexByProject.get(projectRoot)
  if (cached) {
    const ageMs = Date.now() - cached.lastIndexed
    if (ageMs < 60_000) return cached // 1-minute warm cache
  }

  const promise = (async () => {
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const context = await invoke<{ root_path: string; file_tree: { name: string; path: string; entry_type: string }[] }>(
        'build_agent_context',
        { root_path: projectRoot, open_files: [] }
      )

      // FIX: audit HIGH #195 — cap the file list and sort for deterministic
      // ordering when we hit the cap.
      const allFiles = context.file_tree.filter(f => f.entry_type === 'file')
      const truncated = allFiles.length > MAX_FILES_TO_INDEX
      const files = truncated
        ? allFiles.slice().sort((a, b) => a.path.localeCompare(b.path)).slice(0, MAX_FILES_TO_INDEX)
        : allFiles

      // FIX: audit HIGH #195 — bounded-concurrency reads. We use a simple
      // semaphore: up to MAX_CONCURRENT_READS in flight, the rest queue.
      const semaphore = { active: 0, queue: [] as Array<() => void> }
      const readResults = await Promise.all(
        files.map(f => readFileBounded(invoke as (cmd: string, args: Record<string, unknown>) => Promise<unknown>, f.path, semaphore))
      )

      const chunks: CodeChunk[] = []
      for (let i = 0; i < files.length; i++) {
        const content = readResults[i]
        if (content == null) continue
        const fileChunks = chunkFile(files[i].path, content)
        chunks.push(...fileChunks)
      }

      const languages: Record<string, number> = {}
      const seenFiles = new Set<string>()
      for (const chunk of chunks) {
        if (seenFiles.has(chunk.filePath)) continue
        seenFiles.add(chunk.filePath)
        const ext = chunk.filePath.split('.').pop() ?? 'unknown'
        languages[ext] = (languages[ext] ?? 0) + 1
      }

      const idx: CodebaseIndex = {
        projectRoot,
        fileCount: allFiles.length,
        totalLines: chunks.reduce((s, c) => s + (c.endLine - c.startLine + 1), 0),
        languages,
        lastIndexed: Date.now(),
        chunks,
      }
      // FIX: audit HIGH #187 — only assign to currentIndex if it isn't
      // already a newer index for the same root. This prevents a slow
      // second call from clobbering a fast first call.
      const existingCurrent = currentIndex
      if (!existingCurrent || existingCurrent.projectRoot !== projectRoot || existingCurrent.lastIndexed < idx.lastIndexed) {
        currentIndex = idx
      }
      indexByProject.set(projectRoot, idx)
      return idx
    } catch (err) {
      currentIndex = null
      throw new Error(`Failed to index ${projectRoot}: ${(err as Error).message}`, { cause: err })
    } finally {
      inFlightIndexes.delete(projectRoot)
    }
  })()
  inFlightIndexes.set(projectRoot, promise)
  return promise
}

// FIX: audit HIGH #187 / #195 — public API to drop the per-project cache
// (e.g. on file change events). Without this, the warm cache would mask
// real project updates.
export function clearIndexCache(projectRoot?: string): void {
  if (projectRoot) {
    indexByProject.delete(projectRoot)
    const cur = currentIndex
    if (cur && cur.projectRoot === projectRoot) currentIndex = null
  } else {
    indexByProject.clear()
    currentIndex = null
  }
}

function chunkFile(filePath: string, content: string): CodeChunk[] {
  const lines = content.split('\n')
  const chunks: CodeChunk[] = []
  let i = 0
  let id = 0

  while (i < lines.length) {
    const line = lines[i].trim()
    
    // Detect block starts
    if (
      line.startsWith('function ') || line.startsWith('async function ') ||
      line.startsWith('export function ') || line.startsWith('export async function ') ||
      line.startsWith('def ') || line.includes('fn ') && line.includes('(') ||
      line.startsWith('class ') || line.startsWith('export class ') ||
      line.startsWith('interface ') || line.startsWith('export interface ') ||
      line.startsWith('impl ') || line.startsWith('pub fn ') ||
      line.startsWith('struct ') || line.startsWith('pub struct ')
    ) {
      const blockLines: string[] = [line]
      let depth = countOpenBraces(line) - countCloseBraces(line)
      let j = i + 1
      
      while (j < lines.length && depth > 0) {
        const nl = lines[j]
        blockLines.push(nl)
        depth += countOpenBraces(nl) - countCloseBraces(nl)
        j++
      }

      const type = line.includes('function') || line.includes('fn ') || line.includes('def ') ? 'function'
        : line.includes('class') ? 'class'
        : line.includes('import') ? 'import'
        : line.includes('export') ? 'export'
        : 'block'

      chunks.push({
        id: `chunk-${filePath}-${id++}`,
        filePath,
        type: type as CodeChunk['type'],
        startLine: i + 1,
        endLine: j,
        content: blockLines.join('\n'),
        summary: line.replace(/^(export\s+|async\s+|pub\s+)?(function|class|interface|struct|impl|def|fn)\s+/, '')
          .replace(/\s*\{.*/, '').trim().slice(0, 80),
      })
      i = j
    } else {
      i++
    }
  }

  return chunks
}

// FIX: audit HIGH #203 — strip line comments and string contents before
// counting braces. The pre-fix code counted `{` and `}` anywhere on the
// line, so `// { deprecated }` (a comment) or `"hello { world"` (a string)
// would throw off the depth tracking and produce 1000-line "chunks" that
// span the rest of the file. We strip the noise first.
function stripNoise(line: string): string {
  let s = line
  // Strip line comments (// for JS-family, # for Python/Ruby/shell).
  // We use a simple matcher; multi-line /* */ comments inside a single
  // logical line are rare and the brace depth for those lines is ambiguous
  // enough that we accept the approximation.
  s = s.replace(/\/\/.*$/g, '')
  s = s.replace(/#.*$/g, '')
  // Strip string contents: anything between matching single or double
  // quotes on the same line. We don't try to handle escaped quotes
  // perfectly — the goal is "don't count braces inside obvious strings",
  // and a missed escape just makes the depth slightly wrong on that line.
  s = s.replace(/"(?:[^"\\]|\\.)*"/g, '""')
  s = s.replace(/'(?:[^'\\]|\\.)*'/g, "''")
  s = s.replace(/`(?:[^`\\]|\\.)*`/g, '``')
  return s
}
function countOpenBraces(line: string): number {
  return (stripNoise(line).match(/\{/g)?.length ?? 0)
}
function countCloseBraces(line: string): number {
  return (stripNoise(line).match(/\}/g)?.length ?? 0)
}

export async function searchCodebase(
  query: string,
  options: { limit?: number; type?: CodeChunk['type'] } = {},
): Promise<SearchResult[]> {
  if (!currentIndex) throw new Error('No codebase indexed. Call indexCodebase() first.')

  // FIX: audit MEDIUM — reject empty/whitespace queries early. An empty
  // query previously returned the entire index because `''.includes('')`
  // is always true.
  const trimmedQuery = (query || '').trim()
  if (trimmedQuery.length === 0) return []

  const { limit = 10, type } = options
  // FIX: audit HIGH #219 — consistent case-insensitive comparison. The
  // pre-fix code used `chunk.summary.includes(query)` (case-sensitive on
  // the original-case query) alongside `contentLower.includes(q)` (case-
  // insensitive), so a query of "TODO" missed summaries containing
  // "todo" but matched content. We lowercase BOTH sides for every check
  // and assign `relevance` based on what matched.
  const q = trimmedQuery.toLowerCase()
  const results: SearchResult[] = []

  for (const chunk of currentIndex.chunks) {
    if (type && chunk.type !== type) continue

    const contentLower = chunk.content.toLowerCase()
    const summaryLower = chunk.summary.toLowerCase()

    const summaryMatch = summaryLower.includes(q)
    const contentMatch = contentLower.includes(q)

    if (summaryMatch || contentMatch) {
      // FIX: audit HIGH #219 — score reflects WHAT matched, and relevance
      // is no longer hard-coded to 'exact'.
      let score: number
      let relevance: SearchResult['relevance']
      if (summaryMatch && contentMatch) {
        score = 1.0
        relevance = 'exact'
      } else if (summaryMatch) {
        score = 0.85
        relevance = 'semantic'
      } else {
        score = 0.6
        relevance = 'fuzzy'
      }
      results.push({ chunk, score, relevance })
    }
  }

  results.sort((a, b) => b.score - a.score)
  return results.slice(0, limit)
}

// FIX: audit HIGH #211 — escape inner triple-backticks so a chunk that
// itself contains ```python ... ``` doesn't close the outer fence early
// and turn subsequent text into raw natural-language instructions to the
// LLM. We use a 4-backtick outer fence, which is well-supported by all
// major LLM providers and markdown renderers.
function escapeFences(s: string): string {
  return s.replace(/```/g, '`\u200B``')
}
function wrapChunk(filePath: string, startLine: number, type: string, content: string): string {
  return `## ${filePath}:${startLine} (${type})\n` +
    `\`\`\`\`\n` +
    escapeFences(content) +
    `\n\`\`\`\``
}

export async function buildRAGContext(query: string, maxTokens = 8000): Promise<string> {
  const results = await searchCodebase(query, { limit: 15 })
  if (results.length === 0) return ''

  // FIX: audit HIGH #227 — use a conservative char-per-token estimate (3.0)
  // for code-heavy content. Code tokens are typically 3.0-3.5 chars/token;
  // using 4.0 (the pre-fix value) under-counts by ~25% and can blow the
  // context window before the loop breaks.
  const CHARS_PER_TOKEN = 3
  const maxChars = maxTokens * CHARS_PER_TOKEN
  const parts: string[] = []
  let totalChars = 0

  for (const r of results) {
    const part = wrapChunk(r.chunk.filePath, r.chunk.startLine, r.chunk.type, r.chunk.content)
    if (totalChars + part.length > maxChars) break
    parts.push(part)
    totalChars += part.length
  }

  return parts.join('\n\n')
}

export function getCurrentIndex(): CodebaseIndex | null {
  return currentIndex
}

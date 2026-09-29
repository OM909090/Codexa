import { promises as fs, type Dirent } from 'node:fs'
import { swallow } from '@shared/swallow'
import path from 'node:path'

/** Severity of a heuristic seed found by the deterministic scan. */
export type SeedSeverity = 'info' | 'low' | 'medium' | 'high'

/** Directories never worth scanning (build output, deps, vcs, caches). */
const IGNORE_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'out', 'build', 'coverage',
  '.next', '.nuxt', '.cache', '.venv', 'venv', '__pycache__', '.turbo',
  '.gradle', 'target', 'vendor', '.idea', '.vscode', 'bin', 'obj'
])

/** Source extensions we count + scan. */
const SOURCE_EXT = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java',
  '.kt', '.rb', '.php', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.swift',
  '.vue', '.svelte', '.scala', '.sql', '.sh', '.css', '.scss', '.json', '.md'
])

/** Extensions whose imports feed the dependency graph. */
const IMPORTABLE = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'])

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'into', 'code', 'codebase',
  'fix', 'fixing', 'upgrade', 'add', 'new', 'all', 'any', 'use', 'using', 'make'
])

/** How many leading path segments define a slice (module boundary). */
const SLICE_DEPTH = 3
/** Guardrails so a giant tree can't hang the scan. */
const MAX_FILES = 20_000
const MAX_READ_BYTES = 512 * 1024
const LARGE_FILE_LOC = 800
/** Max deterministic findings emitted per run. */
export const MAX_FINDINGS = 400

export interface ScanFile {
  rel: string
  slice: string
  loc: number
  size: number
  /** Import specifiers found in this file (empty for non-importable extensions). */
  imports: string[]
}

/** A deterministic finding discovered during the single scan pass. */
export interface FindingSeed {
  sliceId: string
  severity: SeedSeverity
  category: string
  title: string
  file: string
  line?: number
}

/**
 * Walk the tree once (cheap, no reads), then read each source file once with
 * bounded concurrency — computing LOC, imports, and finding seeds together,
 * instead of three separate full-tree passes. Pure: no logging, no shared state.
 */
export async function scanProject(root: string, terms: string[], signal: AbortSignal): Promise<{ files: ScanFile[]; seeds: FindingSeed[] }> {
  const rels: string[] = []
  const walk = async (dir: string): Promise<void> => {
    if (signal.aborted || rels.length >= MAX_FILES) return
    let entries: Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (signal.aborted || rels.length >= MAX_FILES) return
      if (e.name.startsWith('.') && e.isDirectory()) continue
      const abs = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (!IGNORE_DIRS.has(e.name)) await walk(abs)
      } else if (e.isFile() && SOURCE_EXT.has(path.extname(e.name).toLowerCase())) {
        rels.push(path.relative(root, abs))
      }
    }
  }
  await walk(root)

  const files: ScanFile[] = []
  const seeds: FindingSeed[] = []
  const CONCURRENCY = 12
  const SEED_CAP = MAX_FINDINGS * 3
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < rels.length && !signal.aborted) {
      const rel = rels[cursor++]!
      const abs = path.join(root, rel)
      const ext = path.extname(rel).toLowerCase()
      const slice = sliceKey(rel)
      const sliceId = slugify(slice)
      let size = 0
      let loc = 0
      let imports: string[] = []
      try {
        const stat = await fs.stat(abs)
        size = stat.size
        if (size <= MAX_READ_BYTES) {
          const content = await fs.readFile(abs, 'utf8')
          loc = countLines(content)
          if (IMPORTABLE.has(ext)) {
            imports = extractImports(content)
            if (seeds.length < SEED_CAP) collectSeeds(rel, sliceId, content, terms, seeds, SEED_CAP)
          }
        } else {
          loc = Math.round(size / 40) // estimate for very large files
        }
      } catch {
        continue
      }
      files.push({ rel, slice, loc, size, imports })
      if (loc > LARGE_FILE_LOC && seeds.length < SEED_CAP) {
        seeds.push({ sliceId, severity: loc > 2000 ? 'high' : 'medium', category: 'complexity', title: `Large file — ${loc} LOC (consider splitting)`, file: rel })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, rels.length) }, worker))
  return { files, seeds }
}

function countLines(s: string): number {
  if (!s) return 0
  let n = 1
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++
  return n
}

/** The slice key for a file = its first SLICE_DEPTH directory segments. */
export function sliceKey(rel: string): string {
  const dir = path.dirname(rel)
  if (dir === '.' || dir === '') return '(root)'
  return dir.split(/[\\/]/).filter(Boolean).slice(0, SLICE_DEPTH).join('/')
}

export function sliceName(key: string): string {
  if (key === '(root)') return '(root)'
  const segs = key.split('/')
  return segs[segs.length - 1] || key
}

export function slugify(key: string): string {
  return key.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase() || 'root'
}

export function normalizeRel(rel: string): string {
  return rel.replace(/\\/g, '/')
}

/** Extract module specifiers from import / export-from / require / dynamic import. */
function extractImports(content: string): string[] {
  const specs: string[] = []
  const re = /(?:import\s[^'"]*from\s*|import\s*|import\(\s*|export\s[^'"]*from\s*|require\(\s*)['"]([^'"]+)['"]/g
  let m: RegExpExecArray | null
  let guard = 0
  while ((m = re.exec(content)) && guard++ < 4000) if (m[1]) specs.push(m[1])
  return specs
}

/** Resolve an import specifier to a workspace-relative path (relative + aliases;
 *  bare npm packages return null). */
export function resolveImport(fromRel: string, spec: string, aliases: Record<string, string>): string | null {
  if (spec.startsWith('.')) return normalizeRel(path.join(path.dirname(normalizeRel(fromRel)), spec))
  for (const [prefix, repl] of Object.entries(aliases)) {
    if (spec.startsWith(prefix)) return normalizeRel(repl + spec.slice(prefix.length))
  }
  return null
}

/** Find the slice for a resolved import path, trying common extensions/index. */
export function matchSlice(targetRel: string, fileToSlice: Map<string, string>): string | null {
  const candidates = [
    targetRel,
    `${targetRel}.ts`, `${targetRel}.tsx`, `${targetRel}.js`, `${targetRel}.jsx`,
    `${targetRel}/index.ts`, `${targetRel}/index.tsx`, `${targetRel}/index.js`
  ]
  for (const c of candidates) {
    const hit = fileToSlice.get(normalizeRel(c))
    if (hit) return hit
  }
  return null
}

/** Collect deterministic finding seeds from one file (TODO/FIXME debt + goal-term matches). */
function collectSeeds(rel: string, sliceId: string, content: string, terms: string[], seeds: FindingSeed[], cap: number): void {
  const lines = content.split('\n')
  for (let i = 0; i < lines.length && seeds.length < cap; i++) {
    const line = lines[i]!
    if (/\b(TODO|FIXME|HACK|XXX)\b/.test(line)) {
      seeds.push({ sliceId, severity: 'low', category: 'debt', title: trimLine(line), file: rel, line: i + 1 })
    } else {
      for (const t of terms) {
        if (line.toLowerCase().includes(t)) {
          seeds.push({ sliceId, severity: 'medium', category: 'goal-match', title: `Matches “${t}”: ${trimLine(line)}`, file: rel, line: i + 1 })
          break
        }
      }
    }
  }
}

/** Salient lower-cased goal terms (drops stopwords + short words), capped at 5. */
export function goalTerms(goal: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of (goal || '').toLowerCase().split(/[^a-z0-9]+/i)) {
    const t = raw.trim()
    if (t.length < 4 || STOPWORDS.has(t) || seen.has(t)) continue
    seen.add(t)
    out.push(t)
    if (out.length >= 5) break
  }
  return out
}

/** Strip // and block comments so a JSONC tsconfig parses. */
function stripJsonComments(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

/**
 * Path aliases from the project's tsconfig (baseUrl + compilerOptions.paths),
 * merged over the common `@shared`/`@renderer`/`@main` defaults so a project
 * without tsconfig still resolves them. Prefix → repo-relative target.
 */
export async function loadTsconfigAliases(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = { '@shared/': 'src/shared/', '@renderer/': 'src/renderer/', '@main/': 'src/main/' }
  try {
    const raw = await fs.readFile(path.join(root, 'tsconfig.json'), 'utf8')
    const json = JSON.parse(stripJsonComments(raw)) as { compilerOptions?: { baseUrl?: string; paths?: Record<string, unknown> } }
    const co = json.compilerOptions ?? {}
    const baseUrl = typeof co.baseUrl === 'string' ? co.baseUrl : '.'
    const paths = co.paths && typeof co.paths === 'object' ? co.paths : {}
    for (const [k, v] of Object.entries(paths)) {
      if (!Array.isArray(v) || typeof v[0] !== 'string') continue
      if (!k.endsWith('/*') || !v[0].endsWith('/*')) continue
      const prefix = k.slice(0, -1)
      let repl = normalizeRel(path.join(baseUrl === '.' ? '' : baseUrl, (v[0] as string).slice(0, -1)))
      if (!repl.endsWith('/')) repl += '/'
      out[prefix] = repl
    }
  } catch (err) {
    // Keeping defaults silently mis-resolves every path alias in the repo, so the
    // import graph the swarm slices on is quietly wrong rather than absent.
    swallow(err, 'orch.tsconfig_unreadable')
  }
  return out
}

/** Collapse whitespace and cap a line to 120 chars with an ellipsis. */
export function trimLine(s: string): string {
  const t = s.trim().replace(/\s+/g, ' ')
  return t.length > 120 ? `${t.slice(0, 117)}…` : t
}

import path from 'node:path'
import { swallow } from '@shared/swallow'
import type { SwarmScope } from '@shared/swarm'
import { loadTsconfigAliases, matchSlice, normalizeRel, resolveImport, scanProject, sliceKey, slugify, type ScanFile } from './scan'

/**
 * The deterministic repo index — the swarm's answer to "a codebase that does not
 * fit in a context window".
 *
 * Nothing here calls a model. One filesystem pass produces:
 *   • every source file with its LOC and import specifiers;
 *   • SCOPES: directory clusters sized for one agent, ranked by fan-in so the
 *     modules everything else depends on are understood first;
 *   • a per-scope FILE MAP an agent receives instead of the whole tree.
 *
 * The index is cached per (root, fingerprint) by the caller, so re-running a
 * swarm on an unchanged repo costs nothing.
 */

/** Scopes below this file count are folded into their parent so the swarm does
 *  not spawn an agent for a two-file directory. */
const MIN_SCOPE_FILES = 3
/** Ceiling on files listed in one agent's map — beyond this it is summarised by
 *  directory, because a 900-line file listing is not context, it is noise. */
const MAX_MAPPED_FILES = 160

export interface RepoIndex {
  root: string
  files: ScanFile[]
  scopes: SwarmScope[]
  fileCount: number
  loc: number
  /** Directed scope→scope dependency edges, weighted by import count. */
  edges: Array<{ src: string; dst: string; weight: number }>
}

/** Build the index for `root`. Never throws; an unreadable tree yields an empty index. */
export async function buildRepoIndex(root: string, signal: AbortSignal): Promise<RepoIndex> {
  const empty: RepoIndex = { root, files: [], scopes: [], fileCount: 0, loc: 0, edges: [] }
  if (!root) return empty
  const [{ files }, aliases] = await Promise.all([
    scanProject(root, [], signal).catch((err) => {
      swallow(err, 'swarm.scan_failed', { root }, 'warn')
      return { files: [] as ScanFile[], seeds: [] }
    }),
    loadTsconfigAliases(root).catch((err): Record<string, string> => {
      // No tsconfig (or an unreadable one) only costs alias resolution, so the
      // scope graph comes out slightly less connected — never a failed index.
      swallow(err, 'swarm.aliases_failed', { root })
      return {}
    })
  ])
  if (files.length === 0) return empty

  const edges = buildEdges(files, aliases)
  const scopes = buildScopes(files, edges)
  return {
    root,
    files,
    scopes,
    fileCount: files.length,
    loc: files.reduce((n, f) => n + f.loc, 0),
    edges
  }
}

/** Aggregate files into directory scopes, then rank by fan-in and size. */
function buildScopes(files: readonly ScanFile[], edges: readonly { src: string; dst: string; weight: number }[]): SwarmScope[] {
  const agg = new Map<string, { fileCount: number; loc: number }>()
  for (const f of files) {
    const cur = agg.get(f.slice) ?? { fileCount: 0, loc: 0 }
    cur.fileCount++
    cur.loc += f.loc
    agg.set(f.slice, cur)
  }
  // Fold tiny scopes into their parent directory so agents get meaningful units.
  const folded = new Map<string, { fileCount: number; loc: number }>()
  for (const [key, v] of agg) {
    const target = v.fileCount >= MIN_SCOPE_FILES ? key : parentKey(key)
    const cur = folded.get(target) ?? { fileCount: 0, loc: 0 }
    cur.fileCount += v.fileCount
    cur.loc += v.loc
    folded.set(target, cur)
  }
  const fanIn = new Map<string, number>()
  for (const e of edges) fanIn.set(e.dst, (fanIn.get(e.dst) ?? 0) + e.weight)

  return [...folded.entries()]
    .map(([key, v]) => ({
      path: key,
      fileCount: v.fileCount,
      loc: v.loc,
      fanIn: fanIn.get(slugify(key)) ?? 0
    }))
    .sort((a, b) => b.fanIn - a.fanIn || b.loc - a.loc)
}

function parentKey(key: string): string {
  const idx = key.lastIndexOf('/')
  return idx > 0 ? key.slice(0, idx) : '.'
}

/** Resolve import specifiers into weighted scope→scope edges. */
function buildEdges(
  files: readonly ScanFile[],
  aliases: Record<string, string>
): Array<{ src: string; dst: string; weight: number }> {
  const fileToSlice = new Map<string, string>()
  for (const f of files) fileToSlice.set(normalizeRel(f.rel), slugify(f.slice))

  const weights = new Map<string, number>()
  for (const f of files) {
    if (f.imports.length === 0) continue
    const src = slugify(f.slice)
    for (const spec of f.imports) {
      const targetRel = resolveImport(f.rel, spec, aliases)
      if (!targetRel) continue
      const dst = matchSlice(targetRel, fileToSlice)
      if (!dst || dst === src) continue
      const key = `${src}\u0000${dst}`
      weights.set(key, (weights.get(key) ?? 0) + 1)
    }
  }
  return [...weights.entries()].map(([key, weight]) => {
    const [src = '', dst = ''] = key.split('\u0000')
    return { src, dst, weight }
  })
}

/**
 * The compact map ONE agent receives for its scope: the files it owns, plus the
 * scopes it imports from and the scopes that import it. This is the whole point
 * of the swarm — an agent sees its own subtree in full detail and its
 * neighbours only as names, so its context stays small no matter how large the
 * repository is.
 */
export function scopeBrief(index: RepoIndex, scope: string): string {
  const rel = normalizeScope(scope)
  const mine = index.files.filter((f) => inScope(f.rel, rel))
  if (mine.length === 0) {
    return rel === '.'
      ? 'PROJECT MAP: the scan found no source files under this root.'
      : `PROJECT MAP: no source files under \`${rel}\`. Verify the path with list_dir before assuming it is empty.`
  }

  const lines: string[] = []
  const loc = mine.reduce((n, f) => n + f.loc, 0)
  lines.push(`YOUR SCOPE: \`${rel}\` — ${mine.length} source files, ~${loc} lines.`)

  if (mine.length <= MAX_MAPPED_FILES) {
    const listed = [...mine]
      .sort((a, b) => b.loc - a.loc)
      .map((f) => `- ${f.rel} (${f.loc} loc)`)
    lines.push(`FILES:\n${listed.join('\n')}`)
  } else {
    const byDir = new Map<string, { n: number; loc: number }>()
    for (const f of mine) {
      const dir = path.posix.dirname(normalizeRel(f.rel))
      const cur = byDir.get(dir) ?? { n: 0, loc: 0 }
      cur.n++
      cur.loc += f.loc
      byDir.set(dir, cur)
    }
    const listed = [...byDir.entries()]
      .sort((a, b) => b[1].loc - a[1].loc)
      .slice(0, 60)
      .map(([dir, v]) => `- ${dir}/ (${v.n} files, ~${v.loc} loc)`)
    lines.push(
      `DIRECTORIES (too many files to list individually — use list_dir/search_files to drill in):\n${listed.join('\n')}`
    )
  }

  const sliceId = slugify(sliceKeyFor(rel, mine))
  const nameOf = (id: string): string => index.scopes.find((s) => slugify(s.path) === id)?.path ?? id
  const dependsOn = index.edges
    .filter((e) => e.src === sliceId)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 10)
    .map((e) => nameOf(e.dst))
  const dependents = index.edges
    .filter((e) => e.dst === sliceId)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 10)
    .map((e) => nameOf(e.src))
  if (dependsOn.length > 0) lines.push(`YOUR SCOPE IMPORTS FROM: ${dependsOn.join(', ')}.`)
  if (dependents.length > 0) {
    lines.push(
      `IMPORTED BY: ${dependents.join(', ')}. Changing a public signature here breaks them — say so explicitly if you must.`
    )
  }
  return lines.join('\n\n')
}

/** The scan's slice key for a scope, derived from a file it actually contains. */
function sliceKeyFor(rel: string, files: readonly ScanFile[]): string {
  if (rel !== '.') return rel
  const first = files[0]
  return first ? sliceKey(normalizeRel(first.rel)) : '.'
}

/**
 * Sentinel for a path that is NOT repo-relative — it climbs above the root or is
 * absolute. Deliberately not a legal path (contains a NUL), so it can never
 * collide with a real one and can never be produced by normalisation.
 *
 * It exists because the old behaviour collapsed such a path to `'.'`, which is
 * ALSO the sentinel for "the whole repo" — so `../../etc/passwd` normalised into
 * the widest possible grant instead of being rejected.
 */
export const OUT_OF_TREE = '\u0000out-of-tree'

/**
 * Normalise a caller-supplied scope or path into a repo-relative POSIX path,
 * or {@link OUT_OF_TREE} when it does not name something inside the repo.
 */
export function normalizeScope(scope: string | undefined): string {
  const raw = (scope ?? '.').trim().replace(/\\/g, '/')
  if (!raw || raw === '.' || raw === './') return '.'
  // Absolute (POSIX or Windows-drive) paths do not describe a location in this
  // repo. They used to have their leading separator stripped, which turned
  // `/etc/passwd` into the plausible-looking repo path `etc/passwd`.
  if (raw.startsWith('/') || /^[a-zA-Z]:\//.test(raw)) return OUT_OF_TREE
  const cleaned = path.posix.normalize(raw.replace(/^\.\//, '')).replace(/\/+$/, '')
  if (cleaned === '..' || cleaned.startsWith('../')) return OUT_OF_TREE
  if (!cleaned || cleaned === '.') return '.'
  return cleaned
}

/** True when a repo-relative file path lies inside `scope`. */
export function inScope(rel: string, scope: string): boolean {
  const r = normalizeRel(rel)
  // Checked BEFORE the `'.'` shortcut: an out-of-tree path is outside every
  // scope, including an agent scoped to the whole repo. Returning `true` there
  // made the scope check a no-op for exactly the paths it needed to catch.
  if (r === OUT_OF_TREE || scope === OUT_OF_TREE) return false
  if (scope === '.') return true
  return r === scope || r.startsWith(`${scope}/`)
}

/** The orchestrator's view: the ranked scope table, capped and compact. */
export function repoBrief(index: RepoIndex, limit = 24): string {
  if (index.fileCount === 0) return 'PROJECT MAP: the scan found no source files in this project.'
  const rows = index.scopes
    .slice(0, limit)
    .map((s) => `- ${s.path} — ${s.fileCount} files, ~${s.loc} loc, fan-in ${s.fanIn}`)
  const more = index.scopes.length > limit ? `\n… and ${index.scopes.length - limit} more scopes.` : ''
  return (
    `PROJECT MAP — ${index.fileCount} source files, ~${index.loc} lines across ${index.scopes.length} scopes ` +
    `(highest fan-in first; those are the modules others depend on):\n${rows.join('\n')}${more}`
  )
}

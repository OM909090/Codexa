/**
 * File-tree helpers for the Code workspace — PURE (no React, no Monaco, no
 * IPC runtime) so the explorer, the tests, and any future caller agree on the
 * SAME filtering semantics.
 *
 * `filterFileTree` powers the explorer's substring filter: keep a file when its
 * name or full path matches (case-insensitive); keep a directory when its own
 * name matches (with its FULL listing — the user matched the container) or when
 * any descendant matches (pruned to just the matching subtree).
 *
 * The rest of this module is the LAZY-TREE toolkit the explorer uses on top of
 * it: a directory is listed on demand (`listDir`), so the helpers here have to
 * sort, splice and walk those per-directory listings without ever re-fetching
 * the whole project.
 */
import type { FileNode } from './ipc'

/** Filter a file tree by substring (name or path, case-insensitive). */
export function filterFileTree(nodes: FileNode[], query: string): FileNode[] {
  const needle = (query ?? '').trim().toLowerCase()
  if (!needle) return nodes
  const out: FileNode[] = []
  for (const n of nodes) {
    if (n.type === 'file') {
      if (n.name.toLowerCase().includes(needle) || n.path.toLowerCase().includes(needle)) out.push(n)
    } else {
      const kids = n.children ? filterFileTree(n.children, query) : []
      const selfHit = n.name.toLowerCase().includes(needle)
      if (selfHit) {
        // A matching folder keeps its full listing — the user matched the
        // container, so show what's inside it rather than an empty dir.
        out.push(n)
      } else if (kids.length > 0) {
        out.push({ ...n, children: kids })
      }
    }
  }
  return out
}

/** Count visible files in a (possibly filtered) tree — for the filter readout. */
export function countVisibleFiles(nodes: FileNode[]): number {
  let n = 0
  for (const node of nodes) {
    if (node.type === 'file') n++
    else if (node.children) n += countVisibleFiles(node.children)
  }
  return n
}

/**
 * Canonical explorer order: folders first, then files, case-insensitive
 * alphabetical inside each group. The backend sorts its listings the same way
 * (see `compareNodes` in `main/services/FileService.ts`), so a directory
 * listing and a spliced-in subtree never disagree about ordering.
 */
export function sortFileNodes(nodes: FileNode[]): FileNode[] {
  return [...nodes].sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  })
}

/** Dot-prefixed names are "hidden" in the explorer sense (not OS-hidden). */
export function isHiddenName(name: string): boolean {
  return name.startsWith('.')
}

/**
 * Join a directory and an entry name. The name is NOT sanitised here — use
 * {@link isValidEntryName} first; this only handles the separator so a Windows
 * path stays a Windows path.
 */
export function joinPath(dir: string, name: string): string {
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/'
  return `${dir.replace(/[\\/]+$/, '')}${sep}${name}`
}

/**
 * A name is usable as a single entry when it is non-empty, is not a relative
 * segment (`.` / `..`), and carries no path separator — an entry name can
 * never be a path.
 */
export function isValidEntryName(name: string): boolean {
  const n = name.trim()
  if (!n) return false
  if (n === '.' || n === '..') return false
  if (n.includes('/') || n.includes('\\')) return false
  if (n.includes('\0')) return false
  return true
}

/**
 * Drop hidden entries (dotfiles) from a tree, recursively. Used by the
 * explorer's "hidden files" toggle — the nodes are already listed by the
 * backend, so hiding is a pure view concern.
 */
export function pruneHidden(nodes: FileNode[]): FileNode[] {
  const out: FileNode[] = []
  for (const n of nodes) {
    if (isHiddenName(n.name)) continue
    out.push(n.children ? { ...n, children: pruneHidden(n.children) } : n)
  }
  return out
}

/**
 * Replace one directory's children in place, immutably. Returns the SAME array
 * when the directory is not in the tree, so a React state setter can bail out
 * on identity and skip a re-render.
 */
export function replaceChildren(nodes: FileNode[], dirPath: string, children: FileNode[]): FileNode[] {
  let changed = false
  const next = nodes.map((n) => {
    if (n.path === dirPath) {
      changed = true
      return { ...n, children }
    }
    if (n.children && n.children.length > 0) {
      const kids = replaceChildren(n.children, dirPath, children)
      if (kids !== n.children) {
        changed = true
        return { ...n, children: kids }
      }
    }
    return n
  })
  return changed ? next : nodes
}

/**
 * Remove a node (file or directory) from a tree, immutably. Used after a
 * delete so the row disappears immediately instead of waiting for the next
 * directory re-listing.
 */
export function removeNode(nodes: FileNode[], path: string): FileNode[] {
  const out: FileNode[] = []
  for (const n of nodes) {
    if (n.path === path) continue
    if (n.children && n.children.length > 0) {
      const kids = removeNode(n.children, path)
      if (kids.length !== n.children.length) {
        out.push(kids.length === 0 ? { ...n, children: undefined } : { ...n, children: kids })
        continue
      }
    }
    out.push(n)
  }
  return out
}

/** One visible row of the tree (flattened) — the unit keyboard navigation moves over. */
export interface TreeRow {
  path: string
  name: string
  type: 'file' | 'dir'
  depth: number
}

/**
 * Flatten the tree into the rows the user can actually SEE: a directory's
 * children only appear when it is open. This is what arrow-key navigation
 * walks, so Up/Down always land on a visible row (never on a collapsed
 * directory's hidden children).
 *
 * `childrenOf` defaults to the node's own `children` (a complete tree); the
 * LAZY explorer passes a resolver that reads the per-directory listings it
 * fetched on demand.
 */
export function collectRows(
  nodes: FileNode[],
  isOpen: (path: string) => boolean,
  childrenOf: (node: FileNode) => FileNode[] | undefined = (n) => n.children,
  depth = 0
): TreeRow[] {
  const rows: TreeRow[] = []
  for (const n of nodes) {
    rows.push({ path: n.path, name: n.name, type: n.type, depth })
    if (n.type === 'dir' && isOpen(n.path)) {
      const kids = childrenOf(n)
      if (kids && kids.length > 0) rows.push(...collectRows(kids, isOpen, childrenOf, depth + 1))
    }
  }
  return rows
}

/**
 * A name that does not collide with what already exists in the target folder:
 * `notes.md` → `notes (copy).md` → `notes (copy 2).md`. Used when a paste or
 * a copy would otherwise overwrite something.
 */
export function uniqueCopyName(name: string, taken: Set<string>): string {
  if (!taken.has(name.toLowerCase())) return name
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  for (let i = 1; i < 100; i++) {
    const candidate = `${stem} (copy${i > 1 ? ` ${i}` : ''})${ext}`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  return `${stem} (copy ${Date.now()})${ext}`
}

/**
 * The paths a shift/click range covers, in VISIBLE order (inclusive of both
 * ends). The anchor wins when it is no longer on screen — the range then
 * collapses to the clicked row, so a stale anchor can never select a surprise
 * set of files.
 */
export function selectRange(rows: TreeRow[], anchor: string | null, to: string): string[] {
  const from = anchor ? rows.findIndex((r) => r.path === anchor) : -1
  const target = rows.findIndex((r) => r.path === to)
  if (from === -1 || target === -1) return [to]
  const [lo, hi] = from <= target ? [from, target] : [target, from]
  return rows.slice(lo, hi + 1).map((r) => r.path)
}

/** Every directory path in a tree — used to re-list everything that is open. */
export function collectDirPaths(nodes: FileNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.type !== 'dir') continue
    out.push(n.path)
    if (n.children && n.children.length > 0) collectDirPaths(n.children, out)
  }
  return out
}

/**
 * A stable digest of a listing — used to tell "the directory actually
 * changed" from "we asked again and got the same thing", so a watcher event
 * does not force a pointless re-render of the whole tree.
 */
export function listingFingerprint(nodes: FileNode[]): string {
  let h = 0
  for (const n of nodes) {
    const s = `${n.path}:${n.type}:${n.size ?? ''}:${n.modified ?? ''}:${n.children?.length ?? ''}`
    for (let i = 0; i < s.length; i++) {
      h = (h * 31 + s.charCodeAt(i)) | 0
    }
  }
  return `${nodes.length}:${h >>> 0}`
}

/** Directory names never descended into by the explorer, watcher, or workspace tree snapshot. */
export const EXPLORER_SKIP_DIRS: ReadonlySet<string> = new Set([
  'node_modules', '.git', '.hg', '.svn',
  '.venv', '.venv-kokoro', 'venv', '__pycache__',
  'out', 'dist', 'build', 'target', '.next', '.turbo', '.cache', 'coverage'
])

/** Node in a bounded workspace tree snapshot. */
export interface TreeSnapshotNode {
  name: string
  type: 'file' | 'dir'
  children?: TreeSnapshotNode[]
  /** Number of direct entries omitted inside this directory. */
  omitted?: number
  /** Total direct visible entries in this directory (used when collapsed at maxDepth). */
  totalChildren?: number
}

/**
 * Render a tree snapshot using 2-space indentation, trailing `/` on
 * directories, `(+N items)` for collapsed directories, and `… (+N more)` for
 * per-directory overflow. No box-drawing characters.
 */
export function renderIndentedTree(
  nodes: readonly TreeSnapshotNode[],
  maxDepth: number,
  depth = 0
): string {
  const lines: string[] = []
  const indent = '  '.repeat(depth)
  const childIndent = '  '.repeat(depth + 1)

  for (const node of nodes) {
    if (node.type === 'file') {
      lines.push(`${indent}${node.name}`)
      continue
    }

    const total =
      node.totalChildren !== undefined
        ? node.totalChildren
        : (node.children?.length ?? 0) + (node.omitted ?? 0)

    if (depth + 1 >= maxDepth) {
      lines.push(total > 0 ? `${indent}${node.name}/ (+${total} items)` : `${indent}${node.name}/`)
      continue
    }

    if (node.children && node.children.length > 0) {
      lines.push(`${indent}${node.name}/`)
      const sub = renderIndentedTree(node.children, maxDepth, depth + 1)
      if (sub) lines.push(sub)
      if (node.omitted && node.omitted > 0) {
        lines.push(`${childIndent}… (+${node.omitted} more)`)
      }
    } else if (total > 0) {
      lines.push(`${indent}${node.name}/ (+${total} items)`)
    } else {
      lines.push(`${indent}${node.name}/`)
    }
  }

  return lines.join('\n')
}

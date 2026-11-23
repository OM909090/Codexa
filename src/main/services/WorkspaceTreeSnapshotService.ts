import { readdir } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { EXPLORER_SKIP_DIRS, renderIndentedTree, type TreeSnapshotNode } from '@shared/fileTree'
import { createLogger } from '@shared/logger'
import type { IEventBus } from '../contracts'
import type { ITokenService } from '../provider/TokenService'
import type { FileWatcher } from './FileWatcher'

const log = createLogger('services:workspaceTree')

const DEFAULT_TOKEN_BUDGET = 1_200
const DEFAULT_MAX_DEPTH = 4
const DEFAULT_MAX_NODES = 400
const DEFAULT_MAX_ENTRIES_PER_DIR = 80
const DEFAULT_DEADLINE_MS = 150

export interface TreeSnapshotOptions {
  /** Approximate token budget for the rendered tree (default 1200). */
  tokenBudget?: number
  /** Maximum directory depth to expand (default 4, min 1). */
  maxDepth?: number
  /** Maximum total nodes visited during the BFS walk (default 400). */
  maxNodes?: number
  /** Maximum entries kept per directory before emitting `… (+N more)` (default 80). */
  maxEntriesPerDir?: number
  /** Wall-clock deadline in ms for the BFS walk (default 150). */
  deadlineMs?: number
}

interface CacheEntry {
  optionsKey: string
  rendered: string
  /** Structural signature (`d:<name>` / `f:<name>`, sorted) per visited directory. */
  dirSignatures: Map<string, string>
}

interface BfsTask {
  dir: string
  depth: number
  targetNode: TreeSnapshotNode | null
}

/**
 * Cached, token-budgeted workspace directory tree snapshot for prompt injection.
 *
 * Key invariants:
 * - BFS `readdir(..., { withFileTypes: true })`, skipping symlinks and
 *   {@link EXPLORER_SKIP_DIRS}, dirs-first case-insensitive sort.
 * - Bounded by a 150ms wall-clock deadline, node cap, and per-dir cap.
 * - Adaptive depth collapse (`maxDepth` down to `1`) + line-boundary fallback
 *   so we never slice mid-filename and always report exact omitted counts
 *   (`(+N items)` / `… (+N more)`).
 * - Structural-only cache invalidation: file content edits leave directory
 *   entry names/types unchanged, so the snapshot string stays byte-identical
 *   and Anthropic/OpenAI KV prompt caches remain intact.
 */
export class WorkspaceTreeSnapshotService {
  private readonly cache = new Map<string, CacheEntry>()
  private readonly watchedRoots = new Set<string>()
  private unsub: (() => void) | null = null

  constructor(
    private readonly bus: IEventBus,
    private readonly tokens: ITokenService,
    private readonly watcher?: Pick<FileWatcher, 'watch' | 'unwatch'>
  ) {
    this.unsub = this.bus.on('file:changed', (payload) => {
      const changedPath = (payload as { path?: string } | undefined)?.path ?? ''
      if (changedPath) void this.onPathChanged(changedPath)
    })
  }

  /**
   * Build (or return cached) bounded indented tree for `root`.
   * Returns `''` if `root` cannot be read or is empty.
   */
  async snapshot(root: string, opts: TreeSnapshotOptions = {}): Promise<string> {
    const normalizedRoot = resolve(root)
    const tokenBudget = Math.max(1, Math.floor(opts.tokenBudget ?? DEFAULT_TOKEN_BUDGET))
    const maxDepth = Math.max(1, Math.floor(opts.maxDepth ?? DEFAULT_MAX_DEPTH))
    const maxNodes = Math.max(1, Math.floor(opts.maxNodes ?? DEFAULT_MAX_NODES))
    const maxEntriesPerDir = Math.max(1, Math.floor(opts.maxEntriesPerDir ?? DEFAULT_MAX_ENTRIES_PER_DIR))
    const deadlineMs = Math.max(1, Math.floor(opts.deadlineMs ?? DEFAULT_DEADLINE_MS))
    const optionsKey = `${tokenBudget}:${maxDepth}:${maxNodes}:${maxEntriesPerDir}`

    const cached = this.cache.get(normalizedRoot)
    if (cached && cached.optionsKey === optionsKey) {
      return cached.rendered
    }

    if (this.watcher && !this.watchedRoots.has(normalizedRoot)) {
      this.watchedRoots.add(normalizedRoot)
      this.watcher.watch(normalizedRoot)
    }

    const dirSignatures = new Map<string, string>()
    const rootNodes: TreeSnapshotNode[] = []
    let rootOmitted = 0
    let visitedNodes = 0
    const deadline = Date.now() + deadlineMs

    const queue: BfsTask[] = [{ dir: normalizedRoot, depth: 0, targetNode: null }]
    let cursor = 0

    while (cursor < queue.length) {
      const task = queue[cursor++]!
      if (Date.now() >= deadline) break

      const visible = await readVisibleSorted(task.dir)
      if (!visible) continue

      dirSignatures.set(task.dir, directorySignature(visible))

      // Leaf directories at `maxDepth` are only counted for accurate `(+N items)`.
      if (task.depth >= maxDepth) {
        if (task.targetNode) {
          task.targetNode.totalChildren = visible.length
        }
        continue
      }

      const remaining = Math.max(0, maxNodes - visitedNodes)
      const cap = Math.min(maxEntriesPerDir, remaining)
      const taken = visible.slice(0, cap)
      const omitted = visible.length - taken.length

      const children: TreeSnapshotNode[] = []
      for (const entry of taken) {
        visitedNodes++
        if (entry.isDirectory()) {
          const dirNode: TreeSnapshotNode = { name: entry.name, type: 'dir' }
          children.push(dirNode)
          queue.push({ dir: join(task.dir, entry.name), depth: task.depth + 1, targetNode: dirNode })
        } else {
          children.push({ name: entry.name, type: 'file' })
        }
      }

      if (task.targetNode) {
        task.targetNode.children = children
        task.targetNode.totalChildren = visible.length
        if (omitted > 0) task.targetNode.omitted = omitted
      } else {
        rootNodes.push(...children)
        rootOmitted = omitted
      }
    }

    const rendered = this.fitToBudget(rootNodes, rootOmitted, maxDepth, tokenBudget)
    this.cache.set(normalizedRoot, { optionsKey, rendered, dirSignatures })
    return rendered
  }

  /**
   * Structural-only invalidation handler for `file:changed` events.
   * Re-reads the affected directory and compares only sorted entry names &
   * types — file content edits leave the signature identical and preserve the
   * cached snapshot.
   */
  async onPathChanged(changedPath: string): Promise<void> {
    if (!changedPath) return
    const abs = resolve(changedPath)

    for (const [root, entry] of [...this.cache.entries()]) {
      if (abs !== root && !abs.startsWith(root + sep)) continue

      const dirsToCheck = new Set<string>()
      if (entry.dirSignatures.has(abs)) dirsToCheck.add(abs)
      const parent = dirname(abs)
      if (entry.dirSignatures.has(parent)) dirsToCheck.add(parent)

      if (dirsToCheck.size === 0) {
        // Walk up to the nearest tracked ancestor inside `root`.
        let cur = parent
        while (cur.length >= root.length && (cur === root || cur.startsWith(root + sep))) {
          if (entry.dirSignatures.has(cur)) {
            dirsToCheck.add(cur)
            break
          }
          const up = dirname(cur)
          if (up === cur) break
          cur = up
        }
      }

      for (const dir of dirsToCheck) {
        const expected = entry.dirSignatures.get(dir)
        const visible = await readVisibleSorted(dir)
        if (!visible) {
          // Directory disappeared or became unreadable — invalidate.
          this.cache.delete(root)
          break
        }
        const actual = directorySignature(visible)
        if (actual !== expected) {
          this.cache.delete(root)
          break
        }
      }
    }
  }

  /** Explicitly invalidate the cached snapshot for `root`. */
  invalidateRoot(root: string): void {
    this.cache.delete(resolve(root))
  }

  /** Unsubscribe from bus events, release watcher refs, and clear caches. */
  dispose(): void {
    if (this.unsub) {
      this.unsub()
      this.unsub = null
    }
    if (this.watcher) {
      for (const root of this.watchedRoots) {
        this.watcher.unwatch(root)
      }
    }
    this.watchedRoots.clear()
    this.cache.clear()
  }

  private fitToBudget(
    rootNodes: TreeSnapshotNode[],
    rootOmitted: number,
    maxDepth: number,
    tokenBudget: number
  ): string {
    if (rootNodes.length === 0 && rootOmitted === 0) return ''

    let candidate = ''
    for (let depth = maxDepth; depth >= 1; depth--) {
      candidate = renderWithRootOverflow(rootNodes, rootOmitted, depth)
      if (this.tokens.countText(candidate) <= tokenBudget) return candidate
    }

    // Even depth 1 exceeds the token budget: truncate strictly at line
    // boundaries (never mid-filename) and report the exact omitted count.
    const lines = candidate.split('\n')
    let baseOmitted = 0
    if (rootOmitted > 0 && lines.length > 0 && lines[lines.length - 1] === `… (+${rootOmitted} more)`) {
      lines.pop()
      baseOmitted = rootOmitted
    }

    const kept: string[] = []
    for (let i = 0; i < lines.length; i++) {
      const remainingLines = lines.length - (i + 1) + baseOmitted
      const footer = remainingLines > 0 ? `… (+${remainingLines} more)` : ''
      const trial = footer ? [...kept, lines[i]!, footer].join('\n') : [...kept, lines[i]!].join('\n')
      if (this.tokens.countText(trial) > tokenBudget) {
        const omittedTotal = lines.length - kept.length + baseOmitted
        return kept.length > 0
          ? [...kept, `… (+${omittedTotal} more)`].join('\n')
          : `… (+${omittedTotal} more)`
      }
      kept.push(lines[i]!)
    }

    return baseOmitted > 0 ? [...kept, `… (+${baseOmitted} more)`].join('\n') : kept.join('\n')
  }
}

function renderWithRootOverflow(
  rootNodes: TreeSnapshotNode[],
  rootOmitted: number,
  depth: number
): string {
  const body = renderIndentedTree(rootNodes, depth, 0)
  if (rootOmitted <= 0) return body
  return body ? `${body}\n… (+${rootOmitted} more)` : `… (+${rootOmitted} more)`
}

async function readVisibleSorted(dir: string): Promise<Dirent[] | null> {
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      log.debug('readdir failed', dir, err)
    }
    return null
  }
  const visible = entries.filter(
    (e) => !e.isSymbolicLink() && (e.isFile() || (e.isDirectory() && !EXPLORER_SKIP_DIRS.has(e.name)))
  )
  visible.sort(compareDirents)
  return visible
}

function compareDirents(a: Dirent, b: Dirent): number {
  const aDir = a.isDirectory()
  const bDir = b.isDirectory()
  if (aDir !== bDir) return aDir ? -1 : 1
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
}

function directorySignature(sortedVisible: readonly Dirent[]): string {
  return sortedVisible.map((e) => `${e.isDirectory() ? 'd' : 'f'}:${e.name}`).join('\n')
}

import { readFile, writeFile, readdir, mkdir, stat, open, rename as fsRename, cp } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { join, basename, dirname } from 'node:path'
import type { DirListing, FileNode } from '@shared/ipc'
import { mimeForPath, type MediaKind } from '@shared/fileKind'
import type { OperationalLimits } from '@shared/settings'
import { createLogger } from '@shared/logger'
import type { IFileService } from '../contracts'
import type { PathValidator } from '../security/PathValidator'

const log = createLogger('services:file')

/** Log a readdir failure at the right level: ENOENT (missing folder) is an
 *  expected probe and must not spam the log at WARN with a stack. */
function logReaddirFailure(dir: string, err: unknown, path: string): void {
  const code = (err as NodeJS.ErrnoException)?.code
  if (code === 'ENOENT') {
    log.debug('readdir missing (ENOENT)', path)
    return
  }
  log.warn('readdir failed', dir, err)
}

/** Directory names never descended into when building a tree. */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn',
  '.venv', '.venv-kokoro', 'venv', '__pycache__',
  'out', 'dist', 'build', 'target', '.next', '.turbo', '.cache', 'coverage'
])

/** Per-directory entry cap (kept constant; depth/node caps are configurable). */
const MAX_ENTRIES_PER_DIR = 1000
/** Bytes sniffed from a file head when detecting binary content. */
const BINARY_SNIFF_BYTES = 8 * 1024

/** Maximum write content size (10 MiB). Prevents OOM from huge writes. */
const MAX_WRITE_BYTES = 10_485_760

/** Maximum media file size the preview will load (128 MiB). */
const MAX_MEDIA_BYTES = 134_217_728

/** Maximum concurrent file operations to prevent fd exhaustion. */
const MAX_CONCURRENT_OPS = 50

/**
 * Filesystem access for the main process.
 *
 * `read`/`write` route the path through {@link PathValidator.validate} (which
 * realpath-resolves and firewalls it). `tree` validates the ROOT once, then
 * walks with plain `readdir` (no per-node realpath — that was O(nodes) sync
 * syscalls and froze the app), skipping symlinked entries so traversal can't
 * escape the root, and is bounded by configurable depth / total-node / per-dir
 * caps that now SIGNAL truncation (bugfix.md §2.7) instead of failing silently.
 *
 * `read` is bounded (bugfix.md §2.6): huge or binary files are rejected with a
 * clear error rather than loaded unbounded into memory. `write` creates missing
 * parent directories within the validated root (bugfix.md §2.5).
 *
 * Hardening:
 *   - Write content size limit (prevents OOM from massive writes).
 *   - Concurrent operation semaphore (prevents fd exhaustion).
 *   - Binary content validation on write (prevents accidental binary writes).
 *   - Path validation on all operations via PathValidator.
 */
export class FileService implements IFileService {
  private activeOps = 0

  constructor(
    private readonly paths: PathValidator,
    private readonly getLimits: () => OperationalLimits
  ) {}

  async read(p: string): Promise<string> {
    const safe = this.paths.validate(p)
    const limits = this.getLimits()

    this.acquireOp()
    try {
      // Bound the read: refuse files above the configured cap so a giant/binary
      // file can't spike main-process memory or produce an oversized IPC payload.
      const info = await stat(safe)
      if (info.size > limits.fileReadMaxBytes) {
        throw new Error(
          `file too large to read (${info.size} bytes > ${limits.fileReadMaxBytes} cap); ` +
            `use run_command (e.g. head/sed) for a ranged read`
        )
      }
      if (info.size > 0 && (await isBinary(safe))) {
        throw new Error('file appears to be binary; refusing to read as text')
      }
      return readFile(safe, 'utf8')
    } finally {
      this.releaseOp()
    }
  }

  async write(p: string, content: string): Promise<void> {
    const safe = this.paths.validate(p)

    // --- Hardening: write content size limit ---
    const byteSize = Buffer.byteLength(content, 'utf8')
    if (byteSize > MAX_WRITE_BYTES) {
      throw new Error(
        `write content too large (${byteSize} bytes > ${MAX_WRITE_BYTES} cap); ` +
          `split into smaller writes or use run_command`
      )
    }

    // --- Hardening: reject null bytes in content (likely binary data) ---
    if (content.includes('\0')) {
      log.warn('write rejected: content contains null bytes (likely binary)', safe)
      throw new Error('write content contains null bytes — use a binary-safe method or check the data')
    }

    this.acquireOp()
    try {
      // Create missing parent directories INSIDE the validated root so generating
      // new nested files (src/new/module/file.ts) succeeds instead of ENOENT.
      // `safe` is already firewalled, so mkdir cannot escape the granted root.
      await mkdir(dirname(safe), { recursive: true })
      await writeFile(safe, content, 'utf8')
    } finally {
      this.releaseOp()
    }
  }

  async createDirectory(p: string): Promise<void> {
    const safe = this.paths.validate(p)
    this.acquireOp()
    try {
      await mkdir(safe, { recursive: true })
    } finally {
      this.releaseOp()
    }
  }

  async delete(p: string): Promise<void> {
    const safe = this.paths.validate(p)
    this.acquireOp()
    try {
      const { rm } = await import('node:fs/promises')
      await rm(safe, { recursive: true, force: true })
    } finally {
      this.releaseOp()
    }
  }

  async tree(root: string): Promise<FileNode[]> {
    const safeRoot = this.paths.validate(root)
    const limits = this.getLimits()
    const budget = { remaining: limits.treeMaxNodes }
    const { nodes } = await this.walk(safeRoot, 0, budget, limits.treeMaxDepth)
    return nodes
  }

  /**
   * List ONE directory — the lazy explorer's read.
   *
   * The explorer opens a folder by listing exactly that folder, instead of
   * pulling the whole project tree up front: a project with 200k files costs
   * one `readdir` here, not a full walk bounded by the global depth/node caps
   * (which silently hid everything past the cap).
   *
   * Unlike `tree`, a directory that cannot be read comes back as an explicit
   * `error` — an unreadable folder must never be indistinguishable from an
   * empty one. `offset`/`limit` page through a directory larger than the
   * per-directory cap, so "…more" is a real affordance and not a dead end.
   */
  async listDir(dir: string, opts?: { offset?: number; limit?: number }): Promise<DirListing> {
    const safe = this.paths.validate(dir)
    const limit = Math.min(Math.max(Math.trunc(opts?.limit ?? MAX_ENTRIES_PER_DIR), 1), MAX_ENTRIES_PER_DIR)
    const offset = Math.max(Math.trunc(opts?.offset ?? 0), 0)

    let entries: Dirent[]
    try {
      entries = await readdir(safe, { withFileTypes: true })
    } catch (err) {
      const message = describeFsError(err)
      logReaddirFailure(safe, err, safe)
      return { path: safe, nodes: [], error: message }
    }

    // Symlinks are skipped (they could point outside the root) and so are the
    // skip-list directories (node_modules, .git, dist, …).
    const visible = entries.filter((e) => !e.isSymbolicLink() && !(e.isDirectory() && SKIP_DIRS.has(e.name)))
    const sorted = [...visible].sort(compareEntries)
    const page = sorted.slice(offset, offset + limit)

    const nodes = await mapLimit(page, FILE_STAT_CONCURRENCY, async (entry) => {
      const childPath = join(safe, entry.name)
      if (entry.isDirectory()) {
        return { name: entry.name, path: childPath, type: 'dir' as const }
      }
      const info = await statSafe(childPath)
      return {
        name: entry.name,
        path: childPath,
        type: 'file' as const,
        ...(info ? { size: info.size, modified: info.mtimeMs } : {})
      }
    })

    const total = sorted.length
    return {
      path: safe,
      nodes,
      truncated: offset + page.length < total,
      total
    }
  }

  /**
   * Read a MEDIA file (image / video / audio) as bytes for preview.
   *
   * A text editor cannot show these: opening one in Monaco rendered raw
   * bytes. The workspace previews them instead, which needs the actual bytes
   * — the renderer cannot read the disk itself, and a `file://` URL would
   * break the app's origin policy in the dev server.
   *
   * Capped: a 4 GB video must not be copied into the renderer. Past the cap
   * the preview is refused with a clear message rather than hanging the app.
   */
  async readMedia(path: string, kind: MediaKind): Promise<{ bytes: Uint8Array; mime: string; size: number }> {
    const safe = this.paths.validate(path)
    const info = await stat(safe)
    if (!info.isFile()) throw new Error('not a file')
    if (info.size > MAX_MEDIA_BYTES) {
      throw new Error(
        `file is too large to preview (${Math.round(info.size / 1024 / 1024)} MB > ${Math.round(
          MAX_MEDIA_BYTES / 1024 / 1024
        )} MB cap)`
      )
    }
    const buf = await readFile(safe)
    return { bytes: new Uint8Array(buf), mime: mimeForPath(safe, kind), size: info.size }
  }

  /**
   * Copy a file or a whole directory (recursively) to a new path. Refuses to
   * overwrite an existing target and refuses to copy a folder into itself —
   * the explorer's paste must never destroy what is already there.
   */
  async copy(from: string, to: string): Promise<void> {
    const safeFrom = this.paths.validate(from)
    const safeTo = this.paths.validate(to)
    if (safeFrom === safeTo) return
    if (await exists(safeTo)) {
      throw new Error(`a file or folder named "${basename(safeTo)}" already exists`)
    }
    const prefix = safeFrom.endsWith('/') ? safeFrom : `${safeFrom}/`
    if (safeTo.startsWith(prefix)) {
      throw new Error('a folder cannot be copied into itself')
    }
    await mkdir(dirname(safeTo), { recursive: true })
    await cp(safeFrom, safeTo, { recursive: true })
  }

  /**
   * Rename (or move) a file or directory. Refuses to overwrite an existing
   * target: the explorer asks before it replaces anything, and an accidental
   * clobber here would silently destroy a file.
   */
  async rename(from: string, to: string): Promise<void> {
    const safeFrom = this.paths.validate(from)
    const safeTo = this.paths.validate(to)
    if (safeFrom === safeTo) return
    if (await exists(safeTo)) {
      throw new Error(`a file or folder named "${basename(safeTo)}" already exists`)
    }
    await mkdir(dirname(safeTo), { recursive: true })
    await fsRename(safeFrom, safeTo)
  }

  /** Acquire a slot in the concurrent operations semaphore. */
  private acquireOp(): void {
    if (this.activeOps >= MAX_CONCURRENT_OPS) {
      throw new Error(`FileService: too many concurrent operations (${MAX_CONCURRENT_OPS}) — try again shortly`)
    }
    this.activeOps++
  }

  private releaseOp(): void {
    this.activeOps--
  }

  /** Returns the directory's nodes and whether its listing was cut short. */
  private async walk(
    dir: string,
    depth: number,
    budget: { remaining: number },
    maxDepth: number
  ): Promise<{ nodes: FileNode[]; truncated: boolean }> {
    if (budget.remaining <= 0) return { nodes: [], truncated: true }

    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (err) {
      logReaddirFailure(dir, err, dir)
      return { nodes: [], truncated: false }
    }

    // At the depth cap we don't descend, but signal truncation only when the
    // directory actually has descendible/listable entries (avoids marking an
    // empty leaf dir as truncated).
    if (depth >= maxDepth) {
      const hasEntries = entries.some(
        (e) => !e.isSymbolicLink() && (e.isFile() || (e.isDirectory() && !SKIP_DIRS.has(e.name)))
      )
      return { nodes: [], truncated: hasEntries }
    }

    const nodes: FileNode[] = []
    let count = 0
    let truncated = false
    for (const entry of entries) {
      if (budget.remaining <= 0 || count >= MAX_ENTRIES_PER_DIR) {
        // More entries existed than we were allowed to emit.
        truncated = true
        break
      }
      // Skip symlinks entirely — without realpath checks they could otherwise
      // point outside the workspace root.
      if (entry.isSymbolicLink()) continue
      const name = entry.name
      const childPath = join(dir, name)

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue
        budget.remaining--
        count++
        const child = await this.walk(childPath, depth + 1, budget, maxDepth)
        const node: FileNode = { name, path: childPath, type: 'dir', children: child.nodes }
        if (child.truncated) node.truncated = true
        nodes.push(node)
      } else if (entry.isFile()) {
        budget.remaining--
        count++
        nodes.push({ name, path: childPath, type: 'file' })
      }
    }

    nodes.sort(compareNodes)
    return { nodes, truncated }
  }
}

/** Detect binary content via a NUL-byte sniff of the file head. */
async function isBinary(path: string): Promise<boolean> {
  const fh = await open(path, 'r')
  try {
    const buf = Buffer.alloc(BINARY_SNIFF_BYTES)
    const { bytesRead } = await fh.read(buf, 0, BINARY_SNIFF_BYTES, 0)
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true
    }
    return false
  } finally {
    await fh.close().catch(() => undefined)
  }
}

/** Directories first, then files; alphabetical within each group. */
function compareNodes(a: FileNode, b: FileNode): number {
  if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
  return basename(a.name).localeCompare(basename(b.name), undefined, { sensitivity: 'base' })
}

/** The same order, applied to raw directory entries (before they become nodes). */
function compareEntries(a: Dirent, b: Dirent): number {
  const aDir = a.isDirectory()
  const bDir = b.isDirectory()
  if (aDir !== bDir) return aDir ? -1 : 1
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
}

/** Concurrent `stat` calls used to attach size/mtime to a directory listing. */
const FILE_STAT_CONCURRENCY = 16

/** `stat` that yields `null` instead of throwing when the entry vanished. */
async function statSafe(path: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    const info = await stat(path)
    return { size: info.size, mtimeMs: info.mtimeMs }
  } catch (err) {
    log.debug('stat failed', path, err)
    return null
  }
}

/** True when the path exists (follows symlinks). */
async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (err) {
    log.debug('stat failed', path, err)
    return false
  }
}

/** A short, human-readable reason a directory could not be listed. */
function describeFsError(err: unknown): string {
  const code = (err as NodeJS.ErrnoException)?.code
  switch (code) {
    case 'EACCES':
    case 'EPERM':
      return 'permission denied'
    case 'ENOENT':
      return 'not found'
    case 'ELOOP':
      return 'symlink loop'
    case 'ENOTDIR':
      return 'not a folder'
    default:
      return err instanceof Error ? err.message : 'could not read folder'
  }
}

/**
 * Run `fn` over `items` with a bounded number of in-flight calls, preserving
 * the input order in the result. Used for the per-entry `stat` of a directory
 * listing — unbounded `Promise.all` over a thousand entries queues a thousand
 * filesystem operations at once.
 */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++
      if (index >= items.length) return
      const item = items[index]
      if (item === undefined) return
      out[index] = await fn(item)
    }
  })
  await Promise.all(workers)
  return out
}

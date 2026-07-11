import { readFile, writeFile, readdir, mkdir, stat, open } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { join, basename, dirname } from 'node:path'
import type { FileNode } from '@shared/ipc'
import type { OperationalLimits } from '@shared/settings'
import { createLogger } from '@shared/logger'
import type { IFileService } from '../contracts'
import type { PathValidator } from '../security/PathValidator'

const log = createLogger('services:file')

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

  async tree(root: string): Promise<FileNode[]> {
    const safeRoot = this.paths.validate(root)
    const limits = this.getLimits()
    const budget = { remaining: limits.treeMaxNodes }
    const { nodes } = await this.walk(safeRoot, 0, budget, limits.treeMaxDepth)
    return nodes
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
      log.warn('readdir failed', dir, err)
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
  return basename(a.name).localeCompare(basename(b.name))
}

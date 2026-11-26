import { readdirSync, watch, type FSWatcher } from 'node:fs'
import { join, relative } from 'node:path'
import { EXPLORER_SKIP_DIRS as IGNORED_SEGMENTS } from '@shared/fileTree'
import { createLogger } from '@shared/logger'
import type { IEventBus } from '../contracts'

const log = createLogger('services:filewatch')

/** Coalesce bursty writes/builds so one save burst emits one event per path. */
const CHANGE_DEBOUNCE_MS = 80
/** Upper bound on per-directory Linux inotify watches per root (excludes ignored dirs). */
const MAX_LINUX_SUBDIR_WATCHERS = 512

interface RootHandle {
  watchers: FSWatcher[]
  pending: Map<string, ReturnType<typeof setTimeout>>
}

/**
 * Watches a project root for changes made OUTSIDE the app's own file tools —
 * a shell command, another editor, a `git checkout`, the user's own `rm`.
 *
 * On Linux, `fs.watch(root, { recursive: true })` traverses EVERY subdirectory
 * (including `node_modules`, `.git`, `dist`, `.venv`) and attaches kernel
 * inotify watches before our JS filter ever runs — burning CPU and exhausting
 * inotify descriptors. Instead, Linux walks only non-ignored subdirectories up
 * to a bounded cap, while macOS/Windows keep their zero-fd native recursive
 * watchers. All platforms coalesce bursty events per path over a short window.
 */
export class FileWatcher {
  private readonly roots = new Map<string, RootHandle>()
  private readonly refCounts = new Map<string, number>()

  constructor(private readonly bus: IEventBus) {}

  /** Start watching `root` (ref-counted — multiple holders share one handle). */
  watch(root: string): void {
    if (this.roots.has(root)) {
      this.refCounts.set(root, (this.refCounts.get(root) ?? 1) + 1)
      return
    }
    const handle: RootHandle = { watchers: [], pending: new Map() }
    if (process.platform === 'linux') {
      this.attachLinuxTree(root, handle)
    } else {
      try {
        const watcher = this.createWatcher(root, root, true, handle)
        if (watcher) handle.watchers.push(watcher)
      } catch (err) {
        log.warn('recursive watch unavailable, falling back to root-level watch:', root, err)
        try {
          const watcher = this.createWatcher(root, root, false, handle)
          if (watcher) handle.watchers.push(watcher)
        } catch (err2) {
          log.warn('could not watch root:', root, err2)
        }
      }
    }
    if (handle.watchers.length === 0) return
    this.roots.set(root, handle)
    this.refCounts.set(root, 1)
  }

  /** Release one watch reference on `root`; closes OS watchers only at 0. */
  unwatch(root: string): void {
    const handle = this.roots.get(root)
    if (!handle) return
    const next = (this.refCounts.get(root) ?? 1) - 1
    if (next > 0) {
      this.refCounts.set(root, next)
      return
    }
    this.refCounts.delete(root)
    this.roots.delete(root)
    this.closeHandle(root, handle)
  }

  /** Stop every watcher unconditionally (app shutdown). */
  dispose(): void {
    this.refCounts.clear()
    for (const [root, handle] of this.roots.entries()) {
      this.closeHandle(root, handle)
    }
    this.roots.clear()
  }

  private closeHandle(root: string, handle: RootHandle): void {
    for (const timer of handle.pending.values()) clearTimeout(timer)
    handle.pending.clear()
    for (const watcher of handle.watchers) {
      try {
        watcher.close()
      } catch (err) {
        log.warn('could not close watcher for', root, err)
      }
    }
    handle.watchers.length = 0
  }

  private scheduleEmit(handle: RootHandle, fullPath: string): void {
    const prev = handle.pending.get(fullPath)
    if (prev) clearTimeout(prev)
    const timer = setTimeout(() => {
      handle.pending.delete(fullPath)
      this.bus.emit('file:changed', { path: fullPath })
    }, CHANGE_DEBOUNCE_MS)
    if (typeof timer.unref === 'function') timer.unref()
    handle.pending.set(fullPath, timer)
  }

  private attachLinuxTree(root: string, handle: RootHandle): void {
    const queue: string[] = [root]
    while (queue.length > 0 && handle.watchers.length < MAX_LINUX_SUBDIR_WATCHERS) {
      const dir = queue.shift()!
      try {
        const w = this.createWatcher(root, dir, false, handle)
        if (w) handle.watchers.push(w)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code !== 'EACCES' && code !== 'EPERM' && code !== 'ENOENT') {
          log.warn('could not watch dir:', dir, err)
        }
        continue
      }
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue
        if (IGNORED_SEGMENTS.has(entry.name)) continue
        if (handle.watchers.length + queue.length >= MAX_LINUX_SUBDIR_WATCHERS) break
        queue.push(join(dir, entry.name))
      }
    }
  }

  private createWatcher(root: string, dir: string, recursive: boolean, handle: RootHandle): FSWatcher | null {
    const watcher = watch(dir, { recursive, persistent: false }, (_event, filename) => {
      if (!filename) return
      const fullPath = join(dir, filename.toString())
      const rel = relative(root, fullPath)
      if (!rel || isIgnoredPath(rel)) return
      this.scheduleEmit(handle, fullPath)
    })
    watcher.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'EACCES' || code === 'EPERM') return
      log.warn('watch error for', dir, err)
    })
    return watcher
  }
}

/** True when any segment of the changed path is a skip-listed directory. */
function isIgnoredPath(rel: string): boolean {
  for (const segment of rel.split(/[\\/]/)) {
    if (IGNORED_SEGMENTS.has(segment)) return true
  }
  return false
}

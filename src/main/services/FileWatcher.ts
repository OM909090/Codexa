import { watch, type FSWatcher } from 'node:fs'
import { join } from 'node:path'
import { EXPLORER_SKIP_DIRS as IGNORED_SEGMENTS } from '@shared/fileTree'
import { createLogger } from '@shared/logger'
import type { IEventBus } from '../contracts'

const log = createLogger('services:filewatch')

/**
 * Watches a project root for changes made OUTSIDE the app's own file tools —
 * a shell command, another editor, a `git checkout`, the user's own `rm`.
 *
 * The explorer's tree used to refresh only on an explicit button press or
 * after an agent tool call, so a file created in the terminal simply never
 * appeared. This closes that gap: every change under a watched root is
 * published on the bus as `file:changed`, and the renderer re-lists the
 * folder that changed.
 *
 * The watcher is deliberately coarse — it reports the changed PATH and lets the
 * renderer decide what to re-list, so one directory write does not force a
 * whole-project reload.
 */
export class FileWatcher {
  private readonly watchers = new Map<string, FSWatcher>()
  private readonly refCounts = new Map<string, number>()

  constructor(private readonly bus: IEventBus) {}

  /** Start watching `root` (ref-counted — multiple holders share one OS watcher). */
  watch(root: string): void {
    if (this.watchers.has(root)) {
      this.refCounts.set(root, (this.refCounts.get(root) ?? 1) + 1)
      return
    }
    try {
      const watcher = this.createWatcher(root, true)
      if (!watcher) return
      this.watchers.set(root, watcher)
      this.refCounts.set(root, 1)
    } catch (err) {
      // A recursive watch is unsupported on some platform/runtime combinations.
      // Fall back to a root-level watch: it still catches files created or
      // removed directly in the project root, which is the common case.
      log.warn('recursive watch unavailable, falling back to root-level watch:', root, err)
      try {
        const watcher = this.createWatcher(root, false)
        if (watcher) {
          this.watchers.set(root, watcher)
          this.refCounts.set(root, 1)
        }
      } catch (err2) {
        log.warn('could not watch root:', root, err2)
      }
    }
  }

  /** Release one watch reference on `root`; closes the OS watcher only at 0. */
  unwatch(root: string): void {
    const watcher = this.watchers.get(root)
    if (!watcher) return
    const next = (this.refCounts.get(root) ?? 1) - 1
    if (next > 0) {
      this.refCounts.set(root, next)
      return
    }
    this.refCounts.delete(root)
    this.watchers.delete(root)
    try {
      watcher.close()
    } catch (err) {
      log.warn('could not close watcher for', root, err)
    }
  }

  /** Stop every watcher unconditionally (app shutdown). */
  dispose(): void {
    this.refCounts.clear()
    for (const [root, watcher] of this.watchers.entries()) {
      try {
        watcher.close()
      } catch (err) {
        log.warn('could not close watcher for', root, err)
      }
    }
    this.watchers.clear()
  }

  private createWatcher(root: string, recursive: boolean): FSWatcher | null {
    const watcher = watch(root, { recursive, persistent: false }, (_event, filename) => {
      if (!filename) return
      const rel = filename.toString()
      if (isIgnoredPath(rel)) return
      this.bus.emit('file:changed', { path: join(root, rel) })
    })
    watcher.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException)?.code
      // EACCES on systemd-private subdirs of /tmp (and similar) is expected OS
      // noise — watching them can never work, and logging a stack per dir floods
      // the log. Swallow EACCES/EPERM silently; other errors still surface.
      if (code === 'EACCES' || code === 'EPERM') return
      log.warn('watch error for', root, err)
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

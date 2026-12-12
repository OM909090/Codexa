import { readdirSync, watch, type FSWatcher } from 'node:fs'
import path from 'node:path'
import { createLogger } from '@shared/logger'
import type { IEventBus } from '../contracts'

const log = createLogger('services:gitwatch')

/** Debounce for git-dir events (HEAD, index, refs) — fast, they are cheap to re-read. */
const GIT_DEBOUNCE_MS = 150
/** Debounce for working-tree file events — a build or `npm install` writes in bursts. */
const WORKTREE_DEBOUNCE_MS = 450
/** Cap for non-recursive Linux `.git/refs` subdirectory watchers. */
const MAX_LINUX_REFS_WATCHERS = 64

interface GitDirs {
  top: string
  gitDir: string
  commonDir: string
}

interface Entry extends GitDirs {
  watchers: FSWatcher[]
  pending: Set<string>
  timer: ReturnType<typeof setTimeout> | null
  /** How many views asked to watch this repository. */
  refs: number
}

/**
 * Keeps the Git workspace in step with the repository WITHOUT polling.
 */
export class GitWatcher {
  private readonly entries = new Map<string, Entry>()
  /** Normalized requested root → resolved repo top-level so unwatch works even if deleted. */
  private readonly rootToTop = new Map<string, string>()
  /** In-flight watch() promises keyed by normalized root to prevent duplicate OS watchers. */
  private readonly inFlight = new Map<string, Promise<string | null>>()
  private readonly unsubFile: () => void

  constructor(
    private readonly bus: IEventBus,
    private readonly resolve: (root: string) => Promise<GitDirs | null>
  ) {
    this.unsubFile = bus.on('file:changed', (payload) => this.onFileChanged((payload as { path?: string })?.path ?? ''))
  }

  /** Start watching the repository containing `root`. Returns its top-level, or null. */
  async watch(root: string): Promise<string | null> {
    const normRoot = path.resolve(root)
    const inflight = this.inFlight.get(normRoot)
    if (inflight) {
      const top = await inflight
      if (top) {
        const entry = this.entries.get(top)
        if (entry) entry.refs++
      }
      return top
    }
    const p = this.watchInner(root, normRoot)
    this.inFlight.set(normRoot, p)
    try {
      return await p
    } finally {
      this.inFlight.delete(normRoot)
    }
  }

  private async watchInner(root: string, normRoot: string): Promise<string | null> {
    const dirs = await this.resolve(root)
    if (!dirs) return null
    this.rootToTop.set(normRoot, dirs.top)
    const existing = this.entries.get(dirs.top)
    if (existing) {
      existing.refs++
      return dirs.top
    }
    const entry: Entry = { ...dirs, watchers: [], pending: new Set(), timer: null, refs: 1 }
    const add = (dir: string, recursive: boolean, map: (name: string) => string | null): void => {
      try {
        const w = watch(dir, { recursive, persistent: false }, (_ev, filename) => {
          const name = filename ? filename.toString() : ''
          if (name.endsWith('.lock')) return
          const reason = map(name)
          if (reason) this.schedule(entry, reason, GIT_DEBOUNCE_MS)
        })
        w.on('error', (err) => {
          try {
            w.close()
          } catch (closeErr) {
            void closeErr
          }
          const code = (err as NodeJS.ErrnoException)?.code
          if (code !== 'EACCES' && code !== 'EPERM' && code !== 'ENOENT') log.warn('git watch error', dir, err)
        })
        entry.watchers.push(w)
      } catch (err) {
        log.warn('could not watch', dir, (err as Error).message)
      }
    }
    const gitDirReason = (name: string): string | null => {
      const base = name.split(/[\\/]/)[0] ?? ''
      if (base === 'index') return 'index'
      if (base === 'HEAD' || base === 'ORIG_HEAD') return 'head'
      if (base === 'FETCH_HEAD') return 'fetch'
      if (base === 'packed-refs') return 'refs'
      if (/^(MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_LOG|rebase-merge|rebase-apply|AUTO_MERGE)$/.test(base)) return 'operation'
      return null
    }
    add(entry.gitDir, false, gitDirReason)
    if (path.resolve(entry.commonDir) !== path.resolve(entry.gitDir)) add(entry.commonDir, false, gitDirReason)
    const refsDir = path.join(entry.commonDir, 'refs')
    if (process.platform === 'linux') {
      this.watchRefsTreeLinux(refsDir, add)
    } else {
      add(refsDir, true, () => 'refs')
    }
    this.entries.set(dirs.top, entry)
    return dirs.top
  }

  private watchRefsTreeLinux(
    refsDir: string,
    add: (dir: string, recursive: boolean, map: (name: string) => string | null) => void
  ): void {
    const queue: string[] = [refsDir]
    let count = 0
    while (queue.length > 0 && count < MAX_LINUX_REFS_WATCHERS) {
      const dir = queue.shift()
      if (!dir) break
      add(dir, false, () => 'refs')
      count++
      try {
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
          if (ent.isDirectory() && !ent.isSymbolicLink() && count + queue.length < MAX_LINUX_REFS_WATCHERS) {
            queue.push(path.join(dir, ent.name))
          }
        }
      } catch (err) {
        void err
      }
    }
  }

  /** Stop watching (when the last view watching this repository lets go). */
  async unwatch(root: string): Promise<void> {
    const normRoot = path.resolve(root)
    const mapped = this.rootToTop.get(normRoot)
    const dirs = mapped ? null : await this.resolve(root)
    const key = mapped ?? dirs?.top ?? root
    const entry = this.entries.get(key)
    if (!entry) {
      this.rootToTop.delete(normRoot)
      return
    }
    entry.refs--
    if (entry.refs > 0) return
    this.close(key, entry)
  }

  /** Tell views a repository changed right now (after an operation this app ran). */
  notify(top: string, reason: string): void {
    const entry = this.entries.get(top)
    if (entry) this.schedule(entry, reason, 0)
    else this.bus.emit('git:changed', { root: top, reasons: [reason] })
  }

  dispose(): void {
    this.unsubFile()
    for (const [key, entry] of [...this.entries]) this.close(key, entry)
    this.rootToTop.clear()
  }

  private close(key: string, entry: Entry): void {
    if (entry.timer) clearTimeout(entry.timer)
    for (const w of entry.watchers) {
      try {
        w.close()
      } catch (err) {
        void err
      }
    }
    this.entries.delete(key)
    for (const [r, top] of [...this.rootToTop]) {
      if (top === key) this.rootToTop.delete(r)
    }
  }

  private onFileChanged(p: string): void {
    if (!p) return
    for (const entry of this.entries.values()) {
      const rel = path.relative(entry.top, p)
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
      if (rel === '.git' || rel.startsWith(`.git${path.sep}`)) continue
      this.schedule(entry, 'worktree', WORKTREE_DEBOUNCE_MS)
    }
  }

  private schedule(entry: Entry, reason: string, delay: number): void {
    entry.pending.add(reason)
    if (entry.timer) {
      // A git-dir event is more urgent than a pending worktree burst.
      if (delay >= WORKTREE_DEBOUNCE_MS) return
      clearTimeout(entry.timer)
    }
    entry.timer = setTimeout(() => {
      entry.timer = null
      const reasons = [...entry.pending]
      entry.pending.clear()
      this.bus.emit('git:changed', { root: entry.top, reasons })
    }, delay)
    entry.timer.unref?.()
  }
}

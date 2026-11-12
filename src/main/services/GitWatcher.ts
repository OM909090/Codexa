import { watch, type FSWatcher } from 'node:fs'
import path from 'node:path'
import { createLogger } from '@shared/logger'
import type { IEventBus } from '../contracts'

const log = createLogger('services:gitwatch')

/** Debounce for git-dir events (HEAD, index, refs) — fast, they are cheap to re-read. */
const GIT_DEBOUNCE_MS = 150
/** Debounce for working-tree file events — a build or `npm install` writes in bursts. */
const WORKTREE_DEBOUNCE_MS = 450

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
 *
 * Watches the repository's own state — this worktree's git dir (HEAD, index,
 * in-progress operations) and the shared git dir (refs, packed-refs,
 * FETCH_HEAD) — and folds working-tree edits (already reported by the project
 * FileWatcher as `file:changed`) into the same signal. Everything is debounced
 * into one `git:changed { root, reasons }` per burst, so a terminal `git
 * checkout`, an agent's file write, a commit from another client and a fetch
 * all refresh the view the moment they land.
 *
 * Linked worktrees are handled: their git dir lives under the main repository's
 * `.git/worktrees/<name>` while refs are shared, which is why both dirs are watched.
 */
export class GitWatcher {
  private readonly entries = new Map<string, Entry>()
  private readonly unsubFile: () => void

  constructor(
    private readonly bus: IEventBus,
    private readonly resolve: (root: string) => Promise<GitDirs | null>
  ) {
    this.unsubFile = bus.on('file:changed', (payload) => this.onFileChanged((payload as { path?: string })?.path ?? ''))
  }

  /** Start watching the repository containing `root`. Returns its top-level, or null. */
  async watch(root: string): Promise<string | null> {
    const dirs = await this.resolve(root)
    if (!dirs) return null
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
    add(path.join(entry.commonDir, 'refs'), true, () => 'refs')
    this.entries.set(dirs.top, entry)
    return dirs.top
  }

  /** Stop watching (when the last view watching this repository lets go). */
  async unwatch(root: string): Promise<void> {
    const dirs = await this.resolve(root)
    const key = dirs?.top ?? root
    const entry = this.entries.get(key)
    if (!entry) return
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
  }

  private close(key: string, entry: Entry): void {
    if (entry.timer) clearTimeout(entry.timer)
    for (const w of entry.watchers) {
      try {
        w.close()
      } catch {
        /* already closed */
      }
    }
    this.entries.delete(key)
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
  }
}

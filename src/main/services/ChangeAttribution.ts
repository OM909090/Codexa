import { statSync } from 'node:fs'
import path from 'node:path'
import type { AgentEvent } from '@shared/types'
import type { GitAttribution } from '@shared/gitTypes'
import type { IEventBus } from '../contracts'

/** Paths remembered at most (oldest dropped first). */
const MAX_PATHS = 5_000
/** A file modified this long after the recorded write had a later, unknown writer. */
const MTIME_SLACK_MS = 2_500

interface Record_ extends Omit<GitAttribution, 'path'> {
  abs: string
}

/**
 * WHO WROTE A WORKING-TREE CHANGE — only when it is actually known.
 *
 * Two writers are attributable because the app itself performs the write:
 *   • an agent's file tool (the `diff` event names the run, hence the session
 *     and — for a team member — the subagent);
 *   • the editor's own save (`file:write` from the renderer).
 * Anything else (a terminal command, another editor, an external tool) is left
 * UNATTRIBUTED. Timing is never used to guess: a recorded write is only reported
 * while it is still the file's latest modification (mtime check), so a later
 * edit by someone else clears the claim instead of inheriting it.
 */
export class ChangeAttribution {
  private readonly byPath = new Map<string, Record_>()
  /** taskId → the root its relative paths resolve against (from `started`). */
  private readonly runRoots = new Map<string, string>()
  private readonly unsub: () => void

  constructor(
    bus: IEventBus,
    private readonly labelFor: (taskId: string, workspace: string) => string,
    private readonly fallbackRoot: (workspace: string) => string | undefined
  ) {
    this.unsub = bus.on('agent:event', (ev) => this.onEvent(ev as AgentEvent))
  }

  dispose(): void {
    this.unsub()
  }

  private onEvent(ev: AgentEvent): void {
    if (ev.type === 'started' && ev.projectRoot) {
      this.runRoots.set(ev.taskId, ev.projectRoot)
      if (this.runRoots.size > 500) this.runRoots.delete(this.runRoots.keys().next().value as string)
      return
    }
    if (ev.type === 'done') {
      // Keep the root a little longer than the run: late diff events still resolve.
      setTimeout(() => this.runRoots.delete(ev.taskId), 30_000).unref?.()
      return
    }
    if (ev.type !== 'diff' || !ev.path) return
    const base = this.runRoots.get(ev.taskId) ?? this.fallbackRoot(ev.workspace)
    const abs = path.isAbsolute(ev.path) ? ev.path : base ? path.resolve(base, ev.path) : ''
    if (!abs) return
    this.record({
      abs,
      source: 'agent',
      label: this.labelFor(ev.taskId, ev.workspace),
      ...(ev.sessionId ? { sessionId: ev.sessionId } : {}),
      at: Date.now()
    })
  }

  /** The editor saved this file (the owner's own edit). */
  recordUser(absPath: string): void {
    if (!absPath) return
    this.record({ abs: path.resolve(absPath), source: 'user', label: 'You', at: Date.now() })
  }

  private record(r: Record_): void {
    this.byPath.delete(r.abs)
    this.byPath.set(r.abs, r)
    while (this.byPath.size > MAX_PATHS) this.byPath.delete(this.byPath.keys().next().value as string)
  }

  /** Attributions for files under `top`, as top-relative paths — only still-current ones. */
  forRepo(top: string): GitAttribution[] {
    const out: GitAttribution[] = []
    const root = path.resolve(top)
    for (const r of this.byPath.values()) {
      const rel = path.relative(root, r.abs)
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
      let mtime = 0
      try {
        mtime = statSync(r.abs).mtimeMs
      } catch {
        // Deleted since — the deletion itself may be the recorded change; keep it.
        mtime = 0
      }
      if (mtime && mtime > r.at + MTIME_SLACK_MS) continue
      out.push({ path: rel.split(path.sep).join('/'), source: r.source, label: r.label, ...(r.sessionId ? { sessionId: r.sessionId } : {}), at: r.at })
    }
    return out
  }
}

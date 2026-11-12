import { createLogger, logEvent } from '@shared/logger'

const log = createLogger('live:broker')

/** Exclusive resources admit ONE holder; shared ones are only tracked. */
export type ResourceMode = 'exclusive' | 'shared'

export interface ResourceNeed {
  id: string
  mode: ResourceMode
}

/** Status tools that only read an engine's state never take a lease. */
const STATUS_TOOLS: ReadonlySet<string> = new Set(['browser_engines', 'computer_use_status', 'remotion_status'])

/**
 * The engine/server a tool call drives, if any.
 *
 * The browser, the desktop driver and the video studio are process-wide
 * singletons: two agents driving one browser corrupt each other's state (one
 * navigates away while the other is reading), so they are EXCLUSIVE and a lease
 * is held for the rest of the holder's run — not per call, because the state a
 * run builds up (an open page, a focused window) spans many calls. Any other MCP
 * server is SHARED: calls interleave safely at the protocol level, and the lease
 * exists so the main assistant can see who is using what.
 */
export function resourcesForTool(name: string): ResourceNeed[] {
  if (STATUS_TOOLS.has(name)) return []
  // BrowserOS is an external multi-tab browser. Multiple agents (parent orchestrator
  // and subagents) can and should drive it in parallel in their own tabs. Leases are
  // SHARED so agents never get stuck waiting for each other to finish their tasks.
  if (name.startsWith('browser_') || name.startsWith('mcp__browseros__')) return [{ id: 'engine:browser', mode: 'shared' }]
  if (name.startsWith('computer_use_') || name.startsWith('mcp__cua-driver__')) return [{ id: 'engine:computer', mode: 'exclusive' }]
  if (name.startsWith('remotion_') || name.startsWith('mcp__remotion-studio__')) return [{ id: 'engine:remotion', mode: 'exclusive' }]
  const mcp = /^mcp__([^_](?:[^_]|_(?!_))*)__/.exec(name)
  if (mcp?.[1]) return [{ id: `mcp:${mcp[1]}`, mode: 'shared' }]
  return []
}

/** Human label for a resource id. */
export function resourceLabel(id: string): string {
  switch (id) {
    case 'engine:browser':
      return 'the browser'
    case 'engine:computer':
      return 'desktop control'
    case 'engine:remotion':
      return 'the video studio'
    default:
      return id.startsWith('mcp:') ? `the ${id.slice(4)} MCP server` : id
  }
}

export interface LeaseHolder {
  id: string
  /** Who this is, in words the owner would recognize ("task 2 — flight search"). */
  label: string
}

export type AcquireResult = { ok: true } | { ok: false; reason: string }

interface Waiter {
  holder: LeaseHolder
  resolve: (r: AcquireResult) => void
  cleanup: () => void
}

interface ResourceState {
  mode: ResourceMode
  holders: Map<string, LeaseHolder>
  queue: Waiter[]
}

export interface ResourceSnapshot {
  resource: string
  label: string
  mode: ResourceMode
  holders: LeaseHolder[]
  waiting: LeaseHolder[]
}

/**
 * Leases on shared engines and MCP servers, across every concurrent run (typed
 * turns, the voice main assistant, background tasks).
 *
 * FIFO per resource. A wait never times out on its own (a task legitimately waits
 * for a long browser session to end) but is cancelled with its run's signal, and a
 * request that would close a wait-for CYCLE is refused instead of deadlocking both
 * runs forever. Leases are re-entrant per holder and released all at once when the
 * holder's run finishes.
 */
export class ResourceBroker {
  private readonly resources = new Map<string, ResourceState>()
  /** holder id → the resource it is currently queued for (deadlock detection). */
  private readonly waitingFor = new Map<string, string>()
  private readonly listeners = new Set<() => void>()

  /**
   * Take every lease `toolName` needs for `holder`. Resolves immediately when free
   * or already held; otherwise calls `onWait` once per contended resource (with
   * the current holder's label) and resolves when granted.
   */
  async acquireForTool(
    holder: LeaseHolder,
    toolName: string,
    signal: AbortSignal,
    onWait?: (resource: string, heldBy: LeaseHolder) => void
  ): Promise<AcquireResult> {
    for (const need of resourcesForTool(toolName)) {
      const r = await this.acquire(holder, need, signal, onWait)
      if (!r.ok) return r
    }
    return { ok: true }
  }

  async acquire(
    holder: LeaseHolder,
    need: ResourceNeed,
    signal: AbortSignal,
    onWait?: (resource: string, heldBy: LeaseHolder) => void
  ): Promise<AcquireResult> {
    const state = this.stateFor(need)
    if (state.holders.has(holder.id)) return { ok: true }
    if (need.mode === 'shared' || state.holders.size === 0) {
      state.holders.set(holder.id, holder)
      this.changed()
      return { ok: true }
    }
    if (signal.aborted) return { ok: false, reason: 'cancelled' }
    const current = [...state.holders.values()][0]!
    const cycle = this.wouldDeadlock(holder.id, need.id)
    if (cycle) {
      logEvent('live', 'lease_refused_deadlock', { resource: need.id, holder: holder.label }, 'warn')
      return {
        ok: false,
        reason:
          `${resourceLabel(need.id)} is held by ${current.label}, which is itself waiting for something you hold. ` +
          'Finish or stop what you are doing with your current engine first, or report back without it.'
      }
    }
    onWait?.(need.id, current)
    return new Promise<AcquireResult>((resolve) => {
      const onAbort = (): void => {
        const i = state.queue.indexOf(waiter)
        if (i >= 0) state.queue.splice(i, 1)
        this.waitingFor.delete(holder.id)
        this.changed()
        resolve({ ok: false, reason: 'cancelled' })
      }
      const waiter: Waiter = {
        holder,
        resolve,
        cleanup: () => signal.removeEventListener('abort', onAbort)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      state.queue.push(waiter)
      this.waitingFor.set(holder.id, need.id)
      this.changed()
    })
  }

  /** Release every lease `holderId` has (and drop it from any queue). */
  releaseAll(holderId: string): void {
    let touched = false
    for (const [id, state] of this.resources) {
      if (state.holders.delete(holderId)) touched = true
      const qi = state.queue.findIndex((w) => w.holder.id === holderId)
      if (qi >= 0) {
        const [w] = state.queue.splice(qi, 1)
        w?.cleanup()
        w?.resolve({ ok: false, reason: 'cancelled' })
        touched = true
      }
      this.grantNext(id, state)
    }
    if (this.waitingFor.delete(holderId)) touched = true
    if (touched) this.changed()
  }

  /** Resources a holder currently holds. */
  heldBy(holderId: string): string[] {
    const out: string[] = []
    for (const [id, state] of this.resources) if (state.holders.has(holderId)) out.push(id)
    return out
  }

  snapshot(): ResourceSnapshot[] {
    const out: ResourceSnapshot[] = []
    for (const [id, state] of this.resources) {
      if (state.holders.size === 0 && state.queue.length === 0) continue
      out.push({
        resource: id,
        label: resourceLabel(id),
        mode: state.mode,
        holders: [...state.holders.values()],
        waiting: state.queue.map((w) => w.holder)
      })
    }
    return out
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private stateFor(need: ResourceNeed): ResourceState {
    let state = this.resources.get(need.id)
    if (!state) {
      state = { mode: need.mode, holders: new Map(), queue: [] }
      this.resources.set(need.id, state)
    }
    return state
  }

  private grantNext(id: string, state: ResourceState): void {
    if (state.mode !== 'exclusive' || state.holders.size > 0) return
    const next = state.queue.shift()
    if (!next) return
    next.cleanup()
    this.waitingFor.delete(next.holder.id)
    state.holders.set(next.holder.id, next.holder)
    log.debug('lease granted after wait', { resource: id, holder: next.holder.label })
    next.resolve({ ok: true })
  }

  /** Would `requester` waiting for `resource` close a cycle of waits? */
  private wouldDeadlock(requester: string, resource: string): boolean {
    const seen = new Set<string>()
    let res: string | undefined = resource
    while (res && !seen.has(res)) {
      seen.add(res)
      const state = this.resources.get(res)
      if (!state || state.mode !== 'exclusive') return false
      const holders = [...state.holders.keys()]
      if (holders.includes(requester)) return true
      // An exclusive resource has at most one holder; follow what it waits for.
      const h = holders[0]
      res = h ? this.waitingFor.get(h) : undefined
    }
    return false
  }

  private changed(): void {
    for (const fn of this.listeners) {
      try {
        fn()
      } catch (err) {
        log.warn('broker listener threw', err)
      }
    }
  }
}

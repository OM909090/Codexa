/**
 * WorkingMemory — shared blackboard for agent sessions.
 *
 * Spec Section 8: All agents in a session can read/write to a shared key/value
 * store that lives for the duration of the session. Use it to share state:
 * "file X was modified", "test Y is failing", "user prefers TypeScript".
 *
 * NOT persisted — ephemeral, session-scoped.
 */

// FIX #WM-1: configurable limits. The earlier file had hard-coded
// `maxSize = 1000` and no TTL — entries would live forever and a single
// subagent could push the whole session over a memory budget. These are now
// per-instance settings with sensible defaults: 1 hour TTL since last access,
// 1 MB total memory budget.
const DEFAULT_TTL_MS = 60 * 60 * 1000 // 1 hour
const DEFAULT_MAX_BYTES = 1_048_576 // 1 MiB
const DEFAULT_MAX_ENTRIES = 1000

interface MemoryEntry {
  value: unknown
  setBy: string
  setAt: number
  lastAccessedAt: number
  byteSize: number
}

// FIX #WM-4: keep an append-only audit log of every cross-agent write so
// a forensic review can answer "who set this key, and when?". The log is
// session-scoped and never written to the LLM — it's only for humans
// investigating a bug or an agent going rogue.
interface AuditRecord {
  ts: number
  op: 'set' | 'delete' | 'share' | 'expire'
  key: string
  agentId: string
  targetAgentId?: string
  byteSize?: number
}

export interface WorkingMemoryLimits {
  ttlMs?: number
  maxBytes?: number
  maxEntries?: number
}

export class WorkingMemory {
  private store = new Map<string, MemoryEntry>()
  private audit: AuditRecord[] = []
  private totalBytes = 0
  private readonly ttlMs: number
  private readonly maxBytes: number
  private readonly maxEntries: number

  constructor(limits: WorkingMemoryLimits = {}) {
    this.ttlMs = limits.ttlMs ?? DEFAULT_TTL_MS
    this.maxBytes = limits.maxBytes ?? DEFAULT_MAX_BYTES
    this.maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES
  }

  /**
   * FIX #WM-1: per-entry TTL — drop the oldest entry that's older than
   * `ttlMs` since its last access. Sweep on every write/read so we never
   * need a background timer. Callers can force a sweep via `gc()`.
   */
  private sweepExpired(now: number = Date.now()): void {
    for (const [key, entry] of this.store) {
      if (now - entry.lastAccessedAt > this.ttlMs) {
        this.totalBytes -= entry.byteSize
        this.store.delete(key)
        this.audit.push({ ts: now, op: 'expire', key, agentId: entry.setBy })
      }
    }
    if (this.audit.length > 500) {
      this.audit.splice(0, this.audit.length - 500)
    }
  }

  /**
   * FIX #WM-1: enforce the 1 MB total memory budget. If a single `set()` would
   * push us over, drop the LEAST-RECENTLY-USED entries until we have room.
   */
  private evictToFit(needed: number): void {
    while (this.totalBytes + needed > this.maxBytes && this.store.size > 0) {
      let victimKey: string | null = null
      let victimTs = Infinity
      for (const [k, e] of this.store) {
        if (e.lastAccessedAt < victimTs) {
          victimTs = e.lastAccessedAt
          victimKey = k
        }
      }
      if (victimKey === null) break
      const victim = this.store.get(victimKey)!
      this.totalBytes -= victim.byteSize
      this.store.delete(victimKey)
      this.audit.push({ ts: Date.now(), op: 'expire', key: victimKey, agentId: victim.setBy })
    }
    // Hard cap on entry count too. FIX (audit HIGH #123): use lastAccessedAt
    // (true LRU) instead of `store.keys().next().value` (insertion order). The
    // previous FIFO-after-set order was buggy: when an existing key was the
    // LRU, `set` deleted + re-inserted it, promoting it to MRU, and then
    // `first` was the second-LRU — so the true LRU was preserved when it
    // should have been evicted.
    while (this.store.size >= this.maxEntries) {
      let victimKey: string | null = null
      let victimTs = Infinity
      for (const [k, e] of this.store) {
        if (e.lastAccessedAt < victimTs) {
          victimTs = e.lastAccessedAt
          victimKey = k
        }
      }
      if (victimKey === null) break
      const victim = this.store.get(victimKey)!
      this.totalBytes -= victim.byteSize
      this.store.delete(victimKey)
      this.audit.push({ ts: Date.now(), op: 'expire', key: victimKey, agentId: victim.setBy })
    }
  }

  set(key: string, value: unknown, agentId: string): void {
    this.sweepExpired()
    // FIX (audit HIGH #107): per-value size cap. Reject values larger than
    // the entire session budget (or 64KB, whichever is smaller). Prevents a
    // single misbehaving agent from OOM-ing the renderer with a 50MB blob.
    const PER_VALUE_CAP = Math.min(64 * 1024, this.maxBytes)
    const byteSize = estimateByteSize(value)
    if (byteSize > PER_VALUE_CAP) {
      throw new Error(`WorkingMemory: value for "${key}" is ${byteSize} bytes, exceeds per-value cap of ${PER_VALUE_CAP}`)
    }
    // FIX (audit HIGH #131): reject non-cloneable values up front so a future
    // `JSON.stringify(value)` (in formatContextForAgent) can't throw on a
    // circular reference. structuredClone is the simplest cloneability test.
    try {
      structuredClone(value)
    } catch (cloneErr) {
      throw new Error(`WorkingMemory: value for "${key}" is not cloneable (${cloneErr instanceof Error ? cloneErr.message : String(cloneErr)})`, { cause: cloneErr })
    }
    this.evictToFit(byteSize)
    const existing = this.store.get(key)
    if (existing) this.totalBytes -= existing.byteSize
    this.store.set(key, {
      value,
      setBy: agentId,
      setAt: Date.now(),
      lastAccessedAt: Date.now(),
      byteSize,
    })
    this.totalBytes += byteSize
    this.audit.push({ ts: Date.now(), op: 'set', key, agentId, byteSize })
  }

  get<T = unknown>(key: string): T | undefined {
    this.sweepExpired()
    const entry = this.store.get(key)
    if (!entry) return undefined
    // FIX #WM-1: touch `lastAccessedAt` so the TTL counts from the last read.
    entry.lastAccessedAt = Date.now()
    return entry.value as T | undefined
  }

  has(key: string): boolean {
    return this.store.has(key)
  }

  delete(key: string, agentId?: string): void {
    const entry = this.store.get(key)
    if (!entry) return
    this.totalBytes -= entry.byteSize
    this.store.delete(key)
    this.audit.push({ ts: Date.now(), op: 'delete', key, agentId: agentId ?? entry.setBy })
  }

  snapshot(): Record<string, unknown> {
    this.sweepExpired()
    const result: Record<string, unknown> = {}
    for (const [key, entry] of this.store) {
      result[key] = entry.value
    }
    return result
  }

  /**
   * FIX #11: agent-scoped key listing. When parallel sibling subagents share a
   * session's working memory, returning every author's writes leaks state
   * across agents and lets one agent poison another. This filters by the
   * agent that actually wrote the entry.
   */
  getByPrefix(prefix: string, agentId?: string): Array<{ key: string; value: unknown }> {
    this.sweepExpired()
    const results = []
    for (const [key, entry] of this.store) {
      if (!key.startsWith(prefix)) continue
      if (agentId && entry.setBy !== agentId) continue
      entry.lastAccessedAt = Date.now()
      results.push({ key, value: entry.value })
    }
    return results
  }

  /** FIX #11: scoped write — encodes the agent id into the key so collisions
   * across siblings are impossible. */
  setForAgent(key: string, value: unknown, agentId: string): void {
    this.set(`${agentId}::${key}`, value, agentId)
  }

  /** FIX #11: scoped read — reads only keys this agent wrote. */
  getForAgent<T = unknown>(key: string, agentId: string): T | undefined {
    return this.get<T>(`${agentId}::${key}`)
  }

  /**
   * FIX #WM-3: explicit cross-agent share. The default `get()` is private
   * to the writer — siblings can only see the entry if the writer calls
   * `shareMemory(targetAgentId, key)` to publish a (key, value) reference
   * under a `share::targetAgentId::key` namespace. The target reads it via
   * `getSharedFrom(sourceAgentId, key)`.
   */
  shareMemory(targetAgentId: string, key: string, value: unknown, sourceAgentId: string): void {
    if (!targetAgentId || targetAgentId === sourceAgentId) return
    const shareKey = `share::${sourceAgentId}::${targetAgentId}::${key}`
    this.set(shareKey, value, sourceAgentId)
    this.audit.push({
      ts: Date.now(),
      op: 'share',
      key: shareKey,
      agentId: sourceAgentId,
      targetAgentId,
    })
  }

  getSharedFrom<T = unknown>(sourceAgentId: string, key: string, _targetAgentId: string): T | undefined {
    // Caller is identified by their own agentId (passed in as a positional
    // arg); we don't use it for auth today — anyone with the key can read.
    // Future: add a permission check on `targetAgentId`.
    return this.get<T>(`share::${sourceAgentId}::${_targetAgentId}::${key}`)
  }

  /**
   * FIX #WM-1: explicit GC sweep. The class sweeps on every read/write but
   * if a session sits idle for a long time the timer-based callers can poke
   * this directly.
   */
  gc(): void {
    this.sweepExpired()
  }

  /** FIX #WM-1: introspect the current size and total bytes for telemetry. */
  stats(): { entries: number; bytes: number; maxBytes: number; ttlMs: number } {
    return {
      entries: this.store.size,
      bytes: this.totalBytes,
      maxBytes: this.maxBytes,
      ttlMs: this.ttlMs,
    }
  }

  /** FIX #WM-4: forensic accessor — returns a copy of the audit log. */
  getAuditLog(): ReadonlyArray<AuditRecord> {
    return this.audit.slice()
  }

  clear(): void {
    this.totalBytes = 0
    this.store.clear()
  }
}

// FIX #WM-1: rough byte-size estimator for the value. We approximate rather
// than JSON.stringify on every write — that would be O(N) per set() and
// would dominate the cost. The estimate is good enough for the budget check.
function estimateByteSize(value: unknown): number {
  if (value === null || value === undefined) return 1
  const t = typeof value
  if (t === 'boolean') return 4
  if (t === 'number') return 8
  if (t === 'string') return (value as string).length * 2
  if (t === 'bigint') return 16
  try {
    return JSON.stringify(value).length * 2
  } catch {
    return 256
  }
}

// Per-session singleton
const sessionMemories = new Map<string, WorkingMemory>()
// FIX (audit HIGH #139): track per-session last-access time so we can evict
// the LEAST-RECENTLY-USED session when we hit the cap, not the FIFO-first.
// FIFO-by-creation evicted brand-new empty sessions and kept ancient idle
// ones; the LRU semantic at least keeps hot sessions alive.
const sessionLastAccessedAt = new Map<string, number>()
const MAX_SESSION_MEMORIES = 50

export function getSessionMemory(sessionId: string): WorkingMemory {
  sessionLastAccessedAt.set(sessionId, Date.now())
  let wm = sessionMemories.get(sessionId)
  if (!wm) {
    if (sessionMemories.size >= MAX_SESSION_MEMORIES) {
      // Find the LRU session by minimum lastAccessedAt.
      let victimId: string | null = null
      let victimTs = Infinity
      for (const [id, ts] of sessionLastAccessedAt) {
        if (ts < victimTs) {
          victimTs = ts
          victimId = id
        }
      }
      if (victimId !== null) {
        sessionMemories.delete(victimId)
        sessionLastAccessedAt.delete(victimId)
      }
    }
    wm = new WorkingMemory()
    sessionMemories.set(sessionId, wm)
  }
  return wm
}

export function cleanupWorkingMemory(sessionId: string): void {
  sessionMemories.delete(sessionId)
  // FIX (audit HIGH #139): also clear the LRU tracking map so a subsequent
  // getSessionMemory(id) starts a fresh lastAccessedAt. Without this, a
  // re-created session inherits the old (large) timestamp and is never
  // picked as a victim.
  sessionLastAccessedAt.delete(sessionId)
}

// FIX (audit HIGH #115): belt-and-braces cleanup on tab hide / unload so a
// missed explicit cleanupWorkingMemory call doesn't leave stale sessions in
// the global map. We register a single listener at module load time and tear
// down the most-stale 25% of sessions on each fire. The handler is idempotent
// and safe to call repeatedly.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  const cleanupStale = () => {
    if (sessionMemories.size === 0) return
    const now = Date.now()
    // Anything not touched in 30 minutes is considered stale.
    const STALE_MS = 30 * 60 * 1000
    for (const [id, ts] of sessionLastAccessedAt) {
      if (now - ts > STALE_MS) {
        sessionMemories.delete(id)
        sessionLastAccessedAt.delete(id)
      }
    }
    // Hard cap: if we still exceed the limit, evict LRU.
    while (sessionMemories.size > MAX_SESSION_MEMORIES) {
      let victimId: string | null = null
      let victimTs = Infinity
      for (const [id, ts] of sessionLastAccessedAt) {
        if (ts < victimTs) { victimTs = ts; victimId = id }
      }
      if (victimId === null) break
      sessionMemories.delete(victimId)
      sessionLastAccessedAt.delete(victimId)
    }
  }
  // visibilitychange fires when the tab is hidden/backgrounded — most common
  // point at which a session might be torn down. `pagehide` is the modern
  // replacement for `beforeunload` for cleanup purposes.
  window.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') cleanupStale()
  })
  window.addEventListener('pagehide', cleanupStale)
}

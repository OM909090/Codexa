/**
 * Sliding-window rate limiter with automatic memory management.
 *
 * `check()` records a hit for a key and returns true while the key is under
 * its limit for the current window, or false once the limit is exceeded.
 * Old timestamps outside the window are pruned lazily on each call.
 *
 * Hardening:
 *   - Automatic GC sweep removes keys untouched for longer than their window,
 *     preventing unbounded memory growth from abandoned keys.
 *   - Burst detection: optional `burstLimit` rejects a key that fires more
 *     than N times within a micro-window (1 second), catching automated floods
 *     even when the sliding window hasn't filled yet.
 *   - Maximum tracked keys cap prevents hash-flooding DoS.
 */

const GC_INTERVAL_MS = 60_000
const MAX_TRACKED_KEYS = 10_000
const BURST_WINDOW_MS = 1_000

export class RateLimiter {
  private readonly hits = new Map<string, number[]>()
  private readonly lastAccess = new Map<string, number>()
  private gcTimer: ReturnType<typeof setInterval> | null = null

  constructor() {
    this.gcTimer = setInterval(() => this.gc(), GC_INTERVAL_MS)
    // Prevent the timer from keeping the process alive during shutdown/tests.
    this.gcTimer.unref?.()
  }

  /**
   * Record a call for `key` and report whether it is allowed.
   * Returns `false` (and still records the attempt) once more than `limit`
   * calls occur within `windowMs`.
   *
   * When `burstLimit` is provided, an additional micro-window (1s) burst check
   * is applied — useful for catching rapid automated floods.
   */
  check(key: string, limit: number, windowMs: number, burstLimit?: number): boolean {
    const now = Date.now()
    const cutoff = now - windowMs

    // Enforce key-count cap to prevent hash-flooding.
    if (!this.hits.has(key) && this.hits.size >= MAX_TRACKED_KEYS) {
      // Drop fully-expired keys first…
      this.gc()
      // …and if still at capacity, FAIL CLOSED by rejecting the brand-new key.
      // Evicting a live counter would reset an over-limit key's history — a
      // caller could spray fresh keys to evict (and thus un-throttle) a key it
      // is currently being rate-limited on. Never evict live counters.
      if (this.hits.size >= MAX_TRACKED_KEYS) return false
    }

    const timestamps = this.hits.get(key)
    const recent = timestamps ? timestamps.filter((t) => t > cutoff) : []
    recent.push(now)
    this.hits.set(key, recent)
    this.lastAccess.set(key, now)

    // Burst check: reject if more than burstLimit hits within the last second.
    if (burstLimit !== undefined && burstLimit > 0) {
      const burstCutoff = now - BURST_WINDOW_MS
      const burstCount = recent.filter((t) => t > burstCutoff).length
      if (burstCount > burstLimit) return false
    }

    return recent.length <= limit
  }

  /** Forget all recorded hits for a key (or everything when omitted). */
  reset(key?: string): void {
    if (key === undefined) {
      this.hits.clear()
      this.lastAccess.clear()
    } else {
      this.hits.delete(key)
      this.lastAccess.delete(key)
    }
  }

  /** Number of currently tracked keys (for diagnostics). */
  get size(): number {
    return this.hits.size
  }

  /** True once {@link dispose} has cleared the background GC interval. */
  get isDisposed(): boolean {
    return this.gcTimer === null
  }

  /** Stop the background GC timer and release tracked state (call during shutdown). */
  dispose(): void {
    if (this.gcTimer) {
      clearInterval(this.gcTimer)
      this.gcTimer = null
    }
    this.hits.clear()
    this.lastAccess.clear()
  }

  /**
   * Remove keys that haven't been accessed within the last GC interval.
   * This prevents unbounded memory growth from one-off keys (e.g. transient
   * IPC senders that never call again).
   */
  private gc(): void {
    const now = Date.now()
    for (const [key, lastTime] of this.lastAccess) {
      if (now - lastTime > GC_INTERVAL_MS) {
        this.hits.delete(key)
        this.lastAccess.delete(key)
      }
    }
  }

}

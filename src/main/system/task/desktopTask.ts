/**
 * Idempotency guard for desktop actions — the "don't do it twice" safety of the
 * desktop-control stack. A non-idempotent action (post, send, pay, delete,
 * submit) that the agent RETRIES after an ambiguous result is the classic way
 * to accidentally double-fire. Before such an action the agent commits a stable
 * KEY describing the intended effect; a repeat of the same key is then reported
 * as "already done" so the agent skips it instead of firing again.
 *
 * The registry is TIME-BOUNDED on purpose. The desktop tools are created ONCE
 * for the app's lifetime (a single closure across every task/session), so a
 * permanent Set would block an action forever — a genuinely new, later task
 * could never repeat "send message to Alice". A TTL scopes the guard to the
 * window in which a repeat is almost certainly an accidental double-fire (a
 * retry loop), then auto-expires so a deliberate later repeat is allowed. The
 * agent can also `release` a key explicitly to repeat sooner.
 *
 * Pure and dependency-free (the clock is injectable), so it is fully unit-testable.
 */

/** Default window (ms) within which repeating a key counts as a double-fire. */
const DEFAULT_TTL_MS = 5 * 60_000

export interface GuardResult {
  /** True ⇒ the key was NOT recently seen and is now committed → safe to act. */
  firstTime: boolean
  /** When `firstTime` is false: how long ago (ms) the key was committed. */
  agoMs?: number
}

export interface GuardCheck {
  /** True ⇒ the key was committed within the TTL (the action was already done). */
  done: boolean
  /** When `done`: how long ago (ms) it was committed. */
  agoMs?: number
}

export class DesktopActionGuard {
  /** key → last-committed timestamp (ms). */
  private readonly seen = new Map<string, number>()

  constructor(
    private readonly ttlMs: number = DEFAULT_TTL_MS,
    private readonly now: () => number = Date.now
  ) {}

  private ttl(override?: number): number {
    return override && override > 0 ? override : this.ttlMs
  }

  private static norm(key: string): string {
    return (key || '').trim()
  }

  /**
   * TEST-AND-SET: if `key` was committed within the TTL, report a duplicate
   * (does NOT refresh the timestamp — the original commit time stands). Otherwise
   * commit it now and report first-time. This is the call to make immediately
   * BEFORE a non-idempotent action.
   */
  guard(key: string, ttlMs?: number): GuardResult {
    const k = DesktopActionGuard.norm(key)
    const t = this.now()
    const prev = this.seen.get(k)
    if (prev !== undefined && t - prev < this.ttl(ttlMs)) {
      return { firstTime: false, agoMs: t - prev }
    }
    this.seen.set(k, t)
    return { firstTime: true }
  }

  /** PEEK without committing — has this key been done within the TTL? */
  check(key: string, ttlMs?: number): GuardCheck {
    const k = DesktopActionGuard.norm(key)
    const t = this.now()
    const prev = this.seen.get(k)
    if (prev !== undefined && t - prev < this.ttl(ttlMs)) return { done: true, agoMs: t - prev }
    return { done: false }
  }

  /** Clear a key so the action may be intentionally performed again. Returns
   *  whether a key was actually cleared. */
  release(key: string): boolean {
    return this.seen.delete(DesktopActionGuard.norm(key))
  }

  /** Drop every remembered key (e.g. an explicit "new task" reset). */
  reset(): void {
    this.seen.clear()
  }
}

/**
 * Circuit breaker shared by every provider request.
 *
 * Without it, each stream ran its own retry ladder. When an endpoint went down
 * (the owner's local proxy answering 502, or refusing connections), the
 * orchestrator, every subagent and the background knowledge bridge each retried
 * on their own schedule. Six concurrent streams with up to ten retries each put
 * ~60 requests on an endpoint that had already failed, and the chat stayed stuck
 * until every ladder ran out.
 *
 * The breaker lets streams share what they learn. Once `openAfter` consecutive
 * failures are recorded against a key, the key opens for a while. Every stream
 * that consults it waits (outside its concurrency slot) instead of sending. When
 * the open period ends, exactly one caller is allowed through as a probe. If the
 * probe succeeds the key closes and everyone proceeds. If it fails the key
 * reopens for twice as long, up to `maxOpenMs`.
 *
 * Keys are chosen by the caller:
 *  - `host` for network-level failures (refused, DNS, timeout). An unreachable
 *    host fails for every model it serves.
 *  - `host|model` for transient HTTP statuses (5xx, 408, 425). The host
 *    answered, so only that route is known to be failing. This keeps the rule
 *    the per-model cooldown already follows: one broken route must not lock out
 *    the models that still work.
 *
 * Pure and clock-injectable. The breaker never touches the network itself.
 */

export interface HostBreakerOptions {
  /** Consecutive failures that open a key. */
  openAfter?: number
  /** First open period; doubles on each re-open. */
  baseOpenMs?: number
  /** Ceiling on a single open period. */
  maxOpenMs?: number
  /**
   * How long a half-open probe may take before another caller may probe. Covers
   * a probe whose request hangs, or whose caller was cancelled and never
   * reported a result.
   */
  probeLeaseMs?: number
  /** How often a waiter re-checks while a probe is in flight. */
  probePollMs?: number
  now?: () => number
}

export type BreakerAdmission =
  | { ok: true; probe: boolean }
  | {
      ok: false
      /** How long to wait before asking again. */
      waitMs: number
      /** Which key blocked. */
      key: string
      /** True when another caller's probe is in flight (a short poll, not a new outage). */
      probing: boolean
      /** End of the current open period (stable for one outage; used to de-duplicate notices). */
      openUntil: number
      /** Consecutive failures recorded against the blocking key. */
      failures: number
      /** Last failure reason recorded against the blocking key. */
      reason: string
    }

export interface BreakerKeyStatus {
  key: string
  state: 'closed' | 'open' | 'half_open'
  failures: number
  openUntil: number
  reason: string
}

interface KeyState {
  failures: number
  /** 0 while closed. Kept after the period elapses, which marks the key half-open. */
  openUntil: number
  /** Consecutive opens without a success in between (drives the backoff). */
  opens: number
  /** When the in-flight probe's lease expires (0 = no probe). */
  probeUntil: number
  reason: string
}

const DEFAULTS = {
  openAfter: 3,
  baseOpenMs: 8_000,
  maxOpenMs: 60_000,
  probeLeaseMs: 70_000,
  probePollMs: 1_500
}

export class ProviderHostBreaker {
  private readonly keys = new Map<string, KeyState>()
  private readonly openAfter: number
  private readonly baseOpenMs: number
  private readonly maxOpenMs: number
  private readonly probeLeaseMs: number
  private readonly probePollMs: number
  private readonly now: () => number

  constructor(opts: HostBreakerOptions = {}) {
    this.openAfter = Math.max(1, opts.openAfter ?? DEFAULTS.openAfter)
    this.baseOpenMs = Math.max(1, opts.baseOpenMs ?? DEFAULTS.baseOpenMs)
    this.maxOpenMs = Math.max(this.baseOpenMs, opts.maxOpenMs ?? DEFAULTS.maxOpenMs)
    this.probeLeaseMs = Math.max(1, opts.probeLeaseMs ?? DEFAULTS.probeLeaseMs)
    this.probePollMs = Math.max(1, opts.probePollMs ?? DEFAULTS.probePollMs)
    // Late-bound: always read the current global clock, never a captured reference.
    this.now = opts.now ?? (() => Date.now())
  }

  /**
   * May a request covered by `keys` be sent now?
   *
   * Blocked while any key is open, or half-open with another caller's probe in
   * flight. Otherwise the caller may send; when a key is half-open the caller
   * becomes its probe and must report the outcome through `recordSuccess` or
   * `recordFailure`.
   */
  admit(keys: readonly string[]): BreakerAdmission {
    const now = this.now()
    let block: Extract<BreakerAdmission, { ok: false }> | null = null
    for (const key of keys) {
      const s = this.keys.get(key)
      if (!s || s.openUntil === 0) continue
      if (now < s.openUntil) {
        const waitMs = s.openUntil - now
        if (!block || waitMs > block.waitMs) {
          block = { ok: false, waitMs, key, probing: false, openUntil: s.openUntil, failures: s.failures, reason: s.reason }
        }
        continue
      }
      if (s.probeUntil > now) {
        const waitMs = Math.min(this.probePollMs, s.probeUntil - now)
        if (!block) block = { ok: false, waitMs, key, probing: true, openUntil: s.openUntil, failures: s.failures, reason: s.reason }
      }
    }
    if (block) return block
    // Nothing blocks. Claim the probe on every half-open key.
    let probe = false
    for (const key of keys) {
      const s = this.keys.get(key)
      if (!s || s.openUntil === 0) continue
      s.probeUntil = now + this.probeLeaseMs
      probe = true
    }
    return { ok: true, probe }
  }

  /** The endpoint answered usefully: close every key given. */
  recordSuccess(keys: readonly string[]): void {
    for (const key of keys) this.keys.delete(key)
  }

  /**
   * The probe ended without a verdict (its caller was cancelled). Let the next
   * caller probe right away instead of waiting out the lease.
   */
  abandonProbe(keys: readonly string[]): void {
    for (const key of keys) {
      const s = this.keys.get(key)
      if (s) s.probeUntil = 0
    }
  }

  /** A transient failure against `key`. May open (or re-open) it. */
  recordFailure(key: string, reason = ''): void {
    const now = this.now()
    const s = this.keys.get(key) ?? { failures: 0, openUntil: 0, opens: 0, probeUntil: 0, reason: '' }
    s.failures++
    if (reason) s.reason = reason
    const halfOpen = s.openUntil !== 0 && now >= s.openUntil
    // A failure while open came from a request that was already in flight when
    // the key opened. It is counted but does not extend the period.
    const openNow = s.openUntil !== 0 && now < s.openUntil
    if (halfOpen || (!openNow && s.failures >= this.openAfter)) {
      const period = Math.min(this.maxOpenMs, this.baseOpenMs * 2 ** s.opens)
      s.opens++
      s.openUntil = now + period
      s.probeUntil = 0
    }
    this.keys.set(key, s)
  }

  /** Forget everything (the provider was reconfigured). */
  clear(): void {
    this.keys.clear()
  }

  /** Diagnostics: every key with recorded failures. */
  snapshot(): BreakerKeyStatus[] {
    const now = this.now()
    return [...this.keys].map(([key, s]) => ({
      key,
      state: s.openUntil === 0 ? 'closed' : now < s.openUntil ? 'open' : 'half_open',
      failures: s.failures,
      openUntil: s.openUntil,
      reason: s.reason
    }))
  }
}

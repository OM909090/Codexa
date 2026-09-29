import { swallow } from '@shared/swallow'

/**
 * Shared connection-lifecycle primitives for the long-lived messaging bridges
 * (WhatsApp/Baileys and Telegram/Bot-API).
 *
 * ONLY genuinely-common semantics live here. The two protocols differ in almost
 * everything else — Baileys owns a stateful authenticated WebSocket, grammY
 * long-polls a stateless HTTP endpoint — so this module deliberately does NOT
 * try to unify their connection managers. What it DOES unify is the three things
 * both bridges were getting wrong in the same way:
 *
 *   1. {@link ReconnectPolicy} — bounded, escalating, and NEVER TERMINAL backoff.
 *      Both bridges previously latched into a dead end: WhatsApp set a permanent
 *      `giveUp` after 10 attempts (≈3 minutes of outage), and Telegram retried a
 *      poll conflict at a FIXED 45s forever with no escalation and no report.
 *      Neither is correct: a transport that cannot be recovered quickly must fall
 *      back to a slow, observable cooldown retry, not stop trying and not hammer.
 *
 *   2. {@link raceWithTimeout} — a timeout race whose LOSING side is absorbed and
 *      counted. WhatsApp's liveness probe raced a bare `Promise.race`, so every
 *      timed-out probe orphaned the underlying Baileys query; when that query
 *      later rejected on its own (60s `defaultQueryTimeoutMs`) nothing was
 *      attached to it, producing a process-level unhandledRejection AND holding
 *      the socket's `TAG:<id>`/`close` listeners for the full window.
 *
 *   3. {@link ProbeResult} — a TRI-STATE liveness verdict. Both bridges collapsed
 *      "I could not probe" into "alive", which is what let a paired-but-dead
 *      session render as a green dot indefinitely. `unknown` must be surfaced as
 *      degraded, never silently upgraded to healthy.
 */

// ── liveness probe verdicts ────────────────────────────────────────────────

/**
 * The outcome of an active liveness probe.
 *
 *   'alive'   — the remote answered a real round-trip. The SESSION (not merely a
 *               TCP socket) is provably usable right now.
 *   'dead'    — the probe ran and definitively failed/timed out. Recovery is
 *               warranted.
 *   'unknown' — the probe could not be performed at all (no socket handle, no
 *               identity to probe with, capability missing). This is NOT health:
 *               it means the bridge has lost the ability to tell, which must be
 *               reported as degraded rather than assumed healthy.
 */
export type ProbeResult = 'alive' | 'dead' | 'unknown'

// ── guarded timeout race ───────────────────────────────────────────────────

/**
 * Race `work` against `ms`, resolving/rejecting with whichever settles first,
 * and GUARANTEE the loser can never surface as an unhandled rejection.
 *
 * `Promise.race` does not cancel the loser. When the timeout wins, `work` is
 * still pending and will settle later with nothing attached to it — an
 * unhandledRejection that, in the main process, is indistinguishable from a real
 * fault. Attaching a counted `swallow` handler up front keeps the discard
 * observable (`swallowCounts()`) instead of invisible.
 *
 * The underlying operation is NOT hard-aborted: neither Baileys' `query` nor
 * grammY's fetch expose a cancel handle we can safely use here, and a one-shot
 * health probe leaking a request that the library will itself time out is far
 * cheaper than the alternative. The listener/socket cost of that window is
 * bounded by the library's own query timeout.
 *
 * @param work  The operation to bound.
 * @param ms    Timeout in milliseconds.
 * @param ctx   `'category.event'` trace key for the absorbed loser.
 */
export function raceWithTimeout<T>(work: Promise<T>, ms: number, ctx: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)
    timer.unref?.()
  })
  // Attached BEFORE the race so a rejection arriving after the race is decided is
  // always handled. Harmless when `work` wins (the handler simply never fires).
  work.catch((err) => swallow(err, ctx, { ms }))
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

// ── reconnect policy ───────────────────────────────────────────────────────

/** What a {@link ReconnectPolicy} says should happen after a failure. */
export type ReconnectPhase =
  /** Keep retrying quickly — a transient blip. */
  | 'fast'
  /** Fast retries are exhausted: retry SLOWLY and surface the degradation. */
  | 'cooldown'

export interface ReconnectDecision {
  phase: ReconnectPhase
  /** How long to wait before the next attempt. */
  delayMs: number
  /** 1-based attempt number this decision was produced for. */
  attempt: number
  /** True exactly once, on the transition into `cooldown`, so the caller can
   *  report the escalation a single time instead of on every subsequent retry. */
  escalated: boolean
}

export interface ReconnectPolicyOptions {
  /** First fast-phase delay. Doubles each attempt. */
  baseMs?: number
  /** Ceiling for the fast phase. */
  maxFastMs?: number
  /** Fast attempts allowed before escalating to cooldown. */
  fastAttempts?: number
  /** Fixed interval used once in cooldown. */
  cooldownMs?: number
  /** Fraction of the delay applied as random jitter (0 disables). Jitter stops a
   *  fleet of reconnects (or repeated cycles of one client) from synchronising
   *  into a thundering herd against the same endpoint. */
  jitter?: number
  /** Injectable RNG so tests are deterministic. */
  random?: () => number
}

/**
 * Bounded, escalating, non-terminal reconnect scheduling.
 *
 * The invariant this type exists to enforce: **a recoverable transport failure
 * must never stop being retried, and must never be retried faster than the
 * schedule allows.** Both bridges violated one half of that. So:
 *
 *   attempts 1..fastAttempts   → exponential from `baseMs`, capped at `maxFastMs`
 *   attempts > fastAttempts    → `cooldownMs`, indefinitely, reported ONCE
 *
 * Cooldown is what replaces WhatsApp's permanent `giveUp`. A user who suspends a
 * laptop overnight, or loses their ISP for ten minutes, previously came back to a
 * silently-off WhatsApp workspace that needed a manual relink; now it reconnects
 * on the next cooldown tick. Deliberate stops (user unlink, `connectionReplaced`,
 * `loggedOut`) are a DIFFERENT concern and still suppress reconnection entirely —
 * those are decisions, not failures, and this policy is not consulted for them.
 */
export class ReconnectPolicy {
  private readonly baseMs: number
  private readonly maxFastMs: number
  private readonly fastAttempts: number
  private readonly cooldownMs: number
  private readonly jitter: number
  private readonly random: () => number

  private attempt = 0
  private escalatedReported = false

  constructor(opts: ReconnectPolicyOptions = {}) {
    this.baseMs = Math.max(1, opts.baseMs ?? 2_000)
    this.maxFastMs = Math.max(this.baseMs, opts.maxFastMs ?? 30_000)
    this.fastAttempts = Math.max(1, opts.fastAttempts ?? 10)
    this.cooldownMs = Math.max(this.maxFastMs, opts.cooldownMs ?? 5 * 60_000)
    this.jitter = Math.min(1, Math.max(0, opts.jitter ?? 0.2))
    this.random = opts.random ?? Math.random
  }

  /** Attempts recorded since the last {@link reset}. */
  get attempts(): number {
    return this.attempt
  }

  /** True once the policy has escalated to the slow cooldown phase. */
  get inCooldown(): boolean {
    return this.attempt > this.fastAttempts
  }

  /** Record a failure and return when/how to retry. Never returns "stop". */
  next(): ReconnectDecision {
    this.attempt += 1
    const phase: ReconnectPhase = this.attempt > this.fastAttempts ? 'cooldown' : 'fast'
    let delayMs: number
    if (phase === 'fast') {
      // 2^(n-1) * base, capped. Computed from the attempt number rather than a
      // mutable accumulator so the schedule is a pure function of the attempt —
      // a mutable `backoff` field was how the old code lost its place whenever a
      // reset was missed on one of the several paths that could trigger a retry.
      const raw = this.baseMs * 2 ** (this.attempt - 1)
      delayMs = Math.min(raw, this.maxFastMs)
    } else {
      delayMs = this.cooldownMs
    }
    const escalated = phase === 'cooldown' && !this.escalatedReported
    if (escalated) this.escalatedReported = true
    return { phase, delayMs, attempt: this.attempt, escalated }
  }

  /** Apply jitter to a delay produced by {@link next}. Split out so a caller can
   *  log the deterministic schedule and still dither the actual timer. */
  withJitter(delayMs: number): number {
    if (this.jitter === 0) return delayMs
    const spread = delayMs * this.jitter
    return Math.max(1, Math.round(delayMs - spread / 2 + this.random() * spread))
  }

  /** Clear all state after a CONFIRMED recovery (not merely an attempt). */
  reset(): void {
    this.attempt = 0
    this.escalatedReported = false
  }
}

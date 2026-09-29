/**
 * Per-model provider cooldown tracker — the reliability keystone that stops ONE
 * rejected model from breaking the provider for every workspace.
 *
 * The failure it guards against (observed live against the Bedrock/CodeWhisperer
 * "Kiro proxy" gateway): a strict upstream answers a rejected request body — a
 * bad tool schema, or an unsupported image — with a 400 and then puts THAT
 * model's route into a multi-minute COOLDOWN. While the window is open it
 * replays the SAME error to every subsequent request for that model, and sending
 * INTO the window can EXTEND it, so an app that keeps hammering never recovers.
 *
 * The {@link import('./gateway').ProviderGateway} keeps ONE of these PER MODEL,
 * so recording a lockout lets every entry point fast-fail that model locally
 * until it lifts — WITHOUT touching the models that are still working. The
 * effect:
 *   • a single rejected model can no longer poison the whole app — the symptom
 *     of "assistant worked, then nothing responds anywhere" is gone (a working
 *     model keeps answering while the broken one cools down);
 *   • nothing is sent into the lockout, so the route gets to actually recover
 *     (self-heal) instead of having its cooldown extended;
 *   • every workspace gets an immediate, clear "cooling down — try again in Ns"
 *     instead of a stalled turn or a confusing generic failure.
 *
 * Pure + dependency-free (time is injectable for tests), so it is trivially
 * unit-testable without Electron/network.
 */

import { COOLDOWN_PHRASE } from './wire'

/** Applied when the provider signals a cooldown but gives no parseable "reset
 *  after Nm" hint — long enough to let a typical account lockout clear, short
 *  enough that a false positive costs at most this. */
const DEFAULT_COOLDOWN_MS = 60_000

/** Hard ceiling on a single recorded cooldown, so a hostile/garbled reset hint
 *  ("reset after 999m") can't lock the app out for an absurd duration. */
const MAX_COOLDOWN_MS = 10 * 60_000

export class ProviderCooldown {
  /** Epoch ms until which the provider account is considered locked out. */
  private until = 0
  /** Short human reason for the active cooldown (surfaced in the UI message). */
  private reason = ''

  /** Milliseconds remaining in the active cooldown (0 when not cooling down). */
  remainingMs(now: number = Date.now()): number {
    return Math.max(0, this.until - now)
  }

  /** Whether a cooldown is currently active. */
  active(now: number = Date.now()): boolean {
    return this.remainingMs(now) > 0
  }

  /** The reason recorded for the active cooldown (empty when not cooling down). */
  activeReason(now: number = Date.now()): string {
    return this.active(now) ? this.reason : ''
  }

  /**
   * Record that the provider just returned a cooldown. Trusts the provider's own
   * "reset after Nm" hint when present (clamped to {@link MAX_COOLDOWN_MS});
   * otherwise applies {@link DEFAULT_COOLDOWN_MS}. Never SHORTENS an existing,
   * longer cooldown — the later deadline wins so a second, smaller hint can't
   * prematurely unlock a still-active lockout.
   */
  enter(resetMs?: number, reason = '', now: number = Date.now()): void {
    const ms = resetMs && resetMs > 0 ? Math.min(resetMs, MAX_COOLDOWN_MS) : DEFAULT_COOLDOWN_MS
    const deadline = now + ms
    if (deadline > this.until) {
      this.until = deadline
      this.reason = reason
    }
  }

  /**
   * Clear the cooldown. Called when the provider IDENTITY changes (the user
   * switched provider / edited the base URL or API key): the previous account's
   * lockout is irrelevant to a freshly-configured one, so a stale cooldown must
   * never block the new provider.
   */
  clear(): void {
    this.until = 0
    this.reason = ''
  }

  /** Build the user-facing message shown when a request is fast-failed because
   *  the shared cooldown is active. Kept here so chat + embeddings phrase it
   *  identically. */
  message(now: number = Date.now()): string {
    const secs = Math.ceil(this.remainingMs(now) / 1000)
    // COOLDOWN_PHRASE is what `isCooldownError` matches on, which is what stops
    // auto-resume from retrying a locally-enforced cooldown in a tight loop. Keep
    // it in this string.
    return (
      `The AI provider is ${COOLDOWN_PHRASE} after a recently rejected request` +
      `${this.reason ? ` (${this.reason})` : ''} — try again in ~${secs}s. ` +
      'Nothing was sent; this protects every workspace from extending the lockout.'
    )
  }
}

/**
 * Adaptive context-window learning — the empirical layer under the static
 * inference chain in {@link ./resolve}.
 *
 * WHY THIS EXISTS
 * ───────────────
 * Every layer in `resolveContextWindow` is a STATIC guess about the future:
 * provider metadata, a curated table, a name heuristic, a URL family floor, a
 * safe default. When those disagree with reality the runtime has, until now, had
 * no way to find out — it kept budgeting against a number the provider never
 * agreed to. Two failure shapes, both observed in the wild and both
 * provider-agnostic:
 *
 *   • UNDER-estimate — a gateway/proxy/router (LiteLLM, one-api, tokenrouter, an
 *     OpenAI-compatible aggregator, a self-hosted vLLM with a large
 *     `max_model_len`) serves a large-window model but advertises no window. The
 *     runtime assumes something small, `fitToContext` then strips almost all
 *     history, and the agent "forgets everything" after one turn — while the
 *     provider would happily have accepted 10x more.
 *
 *   • OVER-estimate — a genuinely small server (llama.cpp at 4K, Ollama at
 *     4–8K, a quantised local build) gets handed a cloud-sized default, so every
 *     request overflows and hard-fails.
 *
 * The fix is to stop treating the window as a fixed prediction and start
 * treating it as a HYPOTHESIS that observable evidence refines. Two signals are
 * available from EVERY provider, regardless of vendor, transport, or hosting:
 *
 *   1. ACCEPTANCE — the provider reported `prompt_tokens`/`input_tokens` = N for
 *      a request it actually served. That is positive proof the window is >= N.
 *   2. OVERFLOW — the provider REJECTED a request of ~N tokens with a
 *      context-length error. That is proof the window is < N.
 *
 * Both are hard facts about the deployment in front of us, so they outrank every
 * static guess — including the provider's own `/models` metadata, which is
 * routinely stale or absent on aggregators.
 *
 * DELIBERATE NON-GOAL: this module does NOT probe upward on its own (it never
 * invents a larger window hoping it fits). Blind probing trades a crippled
 * session for a failed request, and the honest way to raise a too-small guess is
 * to classify the endpoint correctly in the first place (see
 * `resolveContextWindow`) and then let ACCEPTANCE ratify it. Everything here is
 * evidence-driven, so it can only ever be as wrong as the provider's own
 * reporting.
 *
 * Pure + dependency-free so it is exhaustively unit-testable; the process-wide
 * store at the bottom is the only stateful part.
 */
import type { Provenance } from './profile'

/**
 * Fraction of a PROVEN-rejected size the window backs off to.
 *
 * A rejection at N tokens means the real limit is somewhere below N, not at N —
 * the request also carried the output reservation and the provider counts a few
 * framing tokens we cannot see. 0.85 lands clearly under the failure point
 * without collapsing the window to uselessness.
 */
export const OVERFLOW_BACKOFF = 0.85

/**
 * Absolute floor for any LEARNED window.
 *
 * Evidence must never be able to starve a session into a window too small to
 * hold a system prompt plus one exchange. If a provider genuinely cannot accept
 * 4K it will keep erroring, which is a configuration problem the error surface
 * reports — not something to silently encode as a 200-token window.
 */
export const MIN_LEARNED_WINDOW = 4_096

/** What has actually been observed about one model's real context limit. */
export interface WindowEvidence {
  /** Largest prompt (tokens) the provider has ACCEPTED. Proof of `window >= n`. */
  acceptedMax?: number
  /** Smallest prompt (tokens) the provider REJECTED for overflow. Proof of `window < n`. */
  overflowMin?: number
}

/**
 * Refine a statically-inferred window with observed evidence.
 *
 * Precedence, strongest first:
 *   1. OVERFLOW  — proof the window is smaller than we thought (caps everything,
 *      including a provider-reported value).
 *   2. ACCEPTANCE — proof the window is at least this large (raises everything,
 *      including a provider-reported value, since aggregators under-report).
 *   3. The static `inferred` value.
 *
 * `source` is accepted for symmetry with the resolution chain and to document
 * that acceptance/overflow deliberately outrank even `'provider'`; it does not
 * change the arithmetic today.
 *
 * Pure: same inputs → same output, no I/O.
 */
export function adaptWindow(
  inferred: number,
  source: Provenance,
  evidence?: WindowEvidence
): number {
  void source
  const base = Number.isFinite(inferred) && inferred > 0 ? Math.floor(inferred) : MIN_LEARNED_WINDOW
  let window = base

  // (1) ACCEPTANCE raises the window. The provider served a prompt this large,
  // so any smaller estimate is provably wrong and is only costing us history.
  const accepted = evidence?.acceptedMax
  if (accepted !== undefined && Number.isFinite(accepted) && accepted > window) {
    window = Math.floor(accepted)
  }

  // (2) OVERFLOW caps the window. This is the one signal allowed to LOWER a
  // provider-reported number, because a rejection is not a matter of opinion.
  const overflow = evidence?.overflowMin
  if (overflow !== undefined && Number.isFinite(overflow) && overflow > 0) {
    window = Math.min(window, Math.floor(overflow * OVERFLOW_BACKOFF))
  }

  return Math.max(MIN_LEARNED_WINDOW, window)
}

/**
 * Process-wide evidence store, keyed by the caller's own model key (the
 * ProviderService uses `providerIdentity\0model`, so the SAME model id served by
 * two different endpoints never shares evidence — a 4K local llama and a 1M
 * cloud router must not teach each other).
 *
 * In-memory by design: evidence is cheap to re-earn (the first turn after a
 * restart re-establishes the acceptance floor) and stale evidence about an
 * endpoint whose deployment changed under us is worse than none.
 */
export class AdaptiveWindowStore {
  private readonly byKey = new Map<string, WindowEvidence>()

  /** Bounds the map on a long-lived process that switches models often. */
  private static readonly MAX_KEYS = 256

  /**
   * Record that a prompt of `promptTokens` was ACCEPTED. Monotonic: only a new
   * maximum is kept, so a short turn never lowers what a long turn proved.
   */
  observeAccepted(key: string, promptTokens: number): void {
    if (!key || !Number.isFinite(promptTokens) || promptTokens <= 0) return
    const cur = this.evidenceFor(key)
    if (cur.acceptedMax !== undefined && cur.acceptedMax >= promptTokens) return
    this.write(key, { ...cur, acceptedMax: Math.floor(promptTokens) })
  }

  /**
   * Record that a request of about `attemptedTokens` was REJECTED for context
   * overflow. Monotonic downward: the SMALLEST rejected size is the tightest
   * proven bound, so a later, larger failure never loosens it.
   *
   * A rejection also invalidates any acceptance claim at or above the new bound
   * (it cannot simultaneously be true that N was served and N overflows), so the
   * stale floor is dropped rather than left to fight the ceiling.
   */
  observeOverflow(key: string, attemptedTokens: number): void {
    if (!key || !Number.isFinite(attemptedTokens) || attemptedTokens <= 0) return
    const cur = this.evidenceFor(key)
    const bound = Math.floor(attemptedTokens)
    if (cur.overflowMin !== undefined && cur.overflowMin <= bound) return
    const next: WindowEvidence = { ...cur, overflowMin: bound }
    if (next.acceptedMax !== undefined && next.acceptedMax >= bound) delete next.acceptedMax
    this.write(key, next)
  }

  /** Evidence gathered for `key` (empty object when nothing is known). */
  evidenceFor(key: string): WindowEvidence {
    return this.byKey.get(key) ?? {}
  }

  /** Apply {@link adaptWindow} using the evidence held for `key`. */
  adapt(key: string, inferred: number, source: Provenance): number {
    return adaptWindow(inferred, source, this.byKey.get(key))
  }

  /** Forget evidence for one key, or all of it. Used on provider reconfiguration
   *  (a changed endpoint/key may be a different deployment entirely) and tests. */
  reset(key?: string): void {
    if (key === undefined) this.byKey.clear()
    else this.byKey.delete(key)
  }

  private write(key: string, evidence: WindowEvidence): void {
    // Re-insert so iteration order is least-recently-updated first, making the
    // bound below evict the stalest key rather than an actively-used one.
    this.byKey.delete(key)
    this.byKey.set(key, evidence)
    while (this.byKey.size > AdaptiveWindowStore.MAX_KEYS) {
      const oldest = this.byKey.keys().next().value
      if (oldest === undefined) break
      this.byKey.delete(oldest)
    }
  }
}

/** The shared store the ProviderService feeds and reads. */
export const adaptiveWindows = new AdaptiveWindowStore()

/**
 * True when a provider error message reads like a CONTEXT-LENGTH rejection (as
 * opposed to a rate limit, auth failure, or bad request).
 *
 * Deliberately broad: every vendor phrases this differently and a missed match
 * just means the window is not corrected downward, while a false positive would
 * shrink a healthy window. Patterns are drawn from OpenAI
 * ("maximum context length"), Anthropic ("prompt is too long"), llama.cpp
 * ("exceeds the available context size"), Ollama, vLLM ("longer than the maximum
 * model length"), and common gateway translations.
 */
export function isContextOverflowError(message?: string): boolean {
  if (!message) return false
  const m = message.toLowerCase()
  return (
    m.includes('context length') ||
    m.includes('context_length') ||
    m.includes('context window') ||
    m.includes('maximum context') ||
    m.includes('context size') ||
    m.includes('too many tokens') ||
    m.includes('prompt is too long') ||
    m.includes('input is too long') ||
    m.includes('reduce the length') ||
    m.includes('maximum model length') ||
    m.includes('exceeds') && m.includes('token')
  )
}

/**
 * Best-effort extraction of the token count a provider says it was given, from
 * an overflow message (e.g. OpenAI's "…maximum context length is 8192 tokens,
 * however you requested 12500 tokens…").
 *
 * Returns the LARGEST plausible token figure found, which is the requested size
 * in every phrasing observed. `undefined` when nothing usable is present — the
 * caller then falls back to its own estimate of what it just sent.
 */
export function parseOverflowTokens(message?: string): number | undefined {
  if (!message) return undefined
  const matches = message.match(/\d[\d,_]{2,}/g)
  if (!matches) return undefined
  let best: number | undefined
  for (const raw of matches) {
    const n = Number(raw.replace(/[,_]/g, ''))
    // Ignore implausible figures (HTTP codes, timestamps, ids).
    if (!Number.isFinite(n) || n < 1_000 || n > 20_000_000) continue
    if (best === undefined || n > best) best = n
  }
  return best
}

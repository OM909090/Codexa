import type { ProviderUsage } from '../contracts'

/**
 * Tiered cost accounting for one provider response (Wave 3.7).
 *
 * The previous formula was `inputTokens * prompt + outputTokens * completion`,
 * which is wrong in OPPOSITE directions per provider because prompt caching is
 * billed at different rates than fresh input:
 *
 *  - Cache READS are far cheaper than fresh input. OpenAI's `prompt_tokens`
 *    already includes them, so charging the full prompt rate OVER-stated cost on
 *    any cached conversation — which is most of them, since a long agent thread
 *    re-sends the same prefix every turn.
 *  - Cache WRITES cost MORE than fresh input, and Anthropic reports them
 *    separately in `cache_creation_input_tokens`. That field was declared in the
 *    wire types and never read, so cache writes were billed as free — UNDER-stating
 *    exactly the most expensive tokens in the request.
 *
 * Both errors are largest on precisely the workload this app runs (long,
 * tool-heavy, cache-friendly threads), so the reported spend could not be used
 * to make a decision.
 *
 * The parsers normalize `inputTokens` to the TOTAL prompt tokens with
 * `cachedTokens` and `cacheWriteTokens` as subsets, so the three tiers here
 * partition the input exactly once.
 */

/**
 * Cache-read price as a fraction of the base prompt rate.
 *
 * A multiplier, not a looked-up price, because the model registry only carries
 * `{ prompt, completion }` — there is nowhere to put a real per-tier price
 * without a registry migration. Anthropic charges 0.1× for cache reads and
 * OpenAI 0.25–0.5× depending on the model, so 0.1 would flatter Anthropic and
 * understate OpenAI. Take the more conservative (higher) figure: an estimate that
 * errs toward over-reporting spend is the safer one to show a user.
 */
export const CACHE_READ_RATE = 0.5

/**
 * Cache-write price as a fraction of the base prompt rate. Anthropic charges
 * 1.25× for a 5-minute cache write.
 */
export const CACHE_WRITE_RATE = 1.25

/** Per-token USD pricing as carried by the model registry. */
export interface TokenPricing {
  prompt: number
  completion: number
}

/**
 * USD cost for one response. Degrades gracefully: when a provider reports no
 * cache breakdown, both subsets are 0 and this reduces exactly to the old
 * `input * prompt + output * completion`.
 */
export function usageCostUsd(usage: ProviderUsage, pricing: TokenPricing): number {
  const total = nonNeg(usage.inputTokens)
  const cachedRaw = nonNeg(usage.cachedTokens)
  const writesRaw = nonNeg(usage.cacheWriteTokens)
  // Never let a malformed/oversized breakdown drive the base tier negative — a
  // provider that reports subsets exceeding the total must not produce a credit.
  const capped = Math.min(cachedRaw + writesRaw, total)
  const cached = Math.min(cachedRaw, capped)
  const writes = capped - cached
  const fresh = total - capped

  return (
    fresh * pricing.prompt +
    cached * pricing.prompt * CACHE_READ_RATE +
    writes * pricing.prompt * CACHE_WRITE_RATE +
    nonNeg(usage.outputTokens) * pricing.completion
  )
}

function nonNeg(v: number | undefined): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0
}

import type { ModelInfo } from '@shared/ipc'

/**
 * Default-model resolution from the provider/model registry (§2.25 / Property 18).
 *
 * The defect: the DEFAULT model was a hardcoded string in `settings.ts`
 * (`'anthropic/claude-3.5-sonnet'`) instead of a value derived from the live
 * `/models` registry. This PURE, deterministic function derives a sensible
 * default FROM the registry, keeping the old hardcoded string only as a safe
 * fallback for when `/models` is empty or unreachable — so offline behavior is
 * byte-identical to today and an explicit user choice is never touched (the
 * caller only consults this when NO model has been chosen).
 *
 * Selection rule (deterministic + order-independent, so the same registry
 * always yields the same pick regardless of `/models` response order):
 *   1. no valid entry (empty / malformed) → return `fallback`;
 *   2. prefer entries with a known positive `contextLength` (a "capable",
 *      fully-described model) — the most context-capable one is the safe
 *      general default (a bigger window never hurts correctness, and an
 *      explicit user pick always overrides it);
 *   3. tie-break by `id` ascending so the choice is stable;
 *   4. when NO entry reports a context length, rank by `id` alone — still an
 *      in-registry id (never the fallback), still deterministic.
 *
 * NOTE (Task 7.2): the registry will be consolidated behind
 * `ProviderService.capabilitiesFor(model)`. This resolver reads only the
 * `ModelInfo` fields that mirror those caches, so there is no forward dependency.
 */

/**
 * The historical hardcoded default model, DEMOTED from the `settings.ts` schema
 * default to a last-resort fallback used only when the registry is empty or
 * unreachable. Kept as the single source of the fallback value so
 * `ProviderService.FALLBACK_MODEL` and the resolver agree.
 */
export const DEFAULT_MODEL_FALLBACK = 'anthropic/claude-3.5-sonnet'

/** A registry entry is usable only if it carries a non-empty string id. */
function isValid(m: ModelInfo | undefined | null): m is ModelInfo {
  return m != null && typeof m.id === 'string' && m.id.trim().length > 0
}

/**
 * Resolve the default model id from a registry snapshot, or `fallback` when the
 * registry has no usable entry. Pure + deterministic + order-independent.
 */
export function resolveDefaultModel(models: ModelInfo[], fallback: string): string {
  if (!Array.isArray(models) || models.length === 0) return fallback

  const valid = models.filter(isValid)
  if (valid.length === 0) return fallback

  // Prefer fully-described models (a known positive context window); if none
  // report one, rank the whole valid pool by id so we still resolve in-registry.
  const known = valid.filter((m) => typeof m.contextLength === 'number' && (m.contextLength as number) > 0)
  const pool = known.length > 0 ? known : valid

  const sorted = [...pool].sort((a, b) => {
    const ca = a.contextLength ?? 0
    const cb = b.contextLength ?? 0
    if (ca !== cb) return cb - ca // descending → [0] is the most context-capable
    return a.id.localeCompare(b.id) // stable tie-break
  })

  return sorted[0]?.id ?? fallback
}

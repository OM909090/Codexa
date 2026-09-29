import type { ModelInfo } from '@shared/ipc'

/**
 * Default-model resolution derived PURELY from the live `/models` registry.
 *
 * There is intentionally NO hardcoded default model anywhere in the system: a
 * fixed cross-provider slug (e.g. a Claude/OpenAI name) would be invalid on
 * NVIDIA NIM and most custom endpoints, so it would 404 every workspace on a
 * fresh/auto setup. Instead, when the user hasn't chosen a model we pick the
 * safest one FROM whatever the current provider actually advertises.
 *
 * This function is PURE + deterministic + order-independent, so the same
 * registry always yields the same pick regardless of `/models` response order.
 * The `fallback` argument is whatever the CALLER wants when the registry has no
 * usable entry — the production caller ({@link
 * import('./ProviderService').ProviderService}) passes the EMPTY string, which
 * means "still unresolved" and is turned into an actionable error rather than a
 * fabricated model id.
 *
 * Selection rule:
 *   1. no valid entry (empty / malformed) → return `fallback`;
 *   2. prefer entries with a known positive `contextLength` (a "capable",
 *      fully-described model) — the most context-capable one is the safe
 *      general default (a bigger window never hurts correctness, and an
 *      explicit user pick always overrides it);
 *   3. tie-break by `id` ascending so the choice is stable;
 *   4. when NO entry reports a context length, rank by `id` alone — still an
 *      in-registry id (never the fallback), still deterministic.
 */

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

  const usable = models.filter(isValid)
  if (usable.length === 0) return fallback

  // CHAT models only. `kind` is absent for chat models and set for the others, so
  // an embedding / rerank / image entry was previously a legitimate candidate —
  // and since ranking is by descending context window, a long-context embedding
  // model would WIN and be auto-selected as the chat model. Every turn then failed
  // against an endpoint that cannot do chat completions at all.
  const chat = usable.filter((m) => m.kind === undefined || m.kind === 'chat')
  // If a registry somehow reports no chat models, fall back rather than
  // deliberately choosing a non-chat one.
  if (chat.length === 0) return fallback
  const valid = chat

  // Prefer fully-described models (a known positive context window); if none
  // report one, rank the whole valid pool by id so we still resolve in-registry.
  const known = valid.filter((m) => typeof m.contextLength === 'number' && (m.contextLength) > 0)
  const pool = known.length > 0 ? known : valid

  const sorted = [...pool].sort((a, b) => {
    const ca = a.contextLength ?? 0
    const cb = b.contextLength ?? 0
    if (ca !== cb) return cb - ca // descending → [0] is the most context-capable
    return a.id.localeCompare(b.id) // stable tie-break
  })

  return sorted[0]?.id ?? fallback
}

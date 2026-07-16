/**
 * Layered capability resolution with provenance — the unifying core of the
 * provider layer. For each capability we walk an ordered pipeline and stop at
 * the first layer that has an opinion, tagging WHICH layer won:
 *
 *   provider metadata  →  curated registry  →  name heuristic  →  safe default
 *
 * This generalizes across every provider: an endpoint that advertises rich
 * metadata (OpenRouter) is honored first; one that advertises nothing (NVIDIA
 * NIM, the tokenrouter/kiro proxy) still gets accurate capabilities from the
 * curated registry and name heuristics, rather than silently defaulting to
 * "text-only, 128K". The heuristics are the SAME detectors used before, so this
 * only ever ADDS correct positives — never a new false negative.
 */
import type { OpenAIModel } from './types'
import type { Capability, ModelProfile } from './profile'
import { curatedCapabilities } from './registry.data'
import {
  detectVision,
  detectInputModality,
  detectModalityByName,
  detectModelKind,
  parsePricing
} from './modelRegistry'
import { detectReasoning, detectReasoningByName, effortsFor } from './reasoning'
import { detectContextWindowByName } from './contextWindow'
import { DEFAULT_CONTEXT_WINDOW } from './wire'

/** The lowercased id+name haystack the name heuristics match against. */
function haystack(m: OpenAIModel): string {
  return `${m.id} ${m.name ?? ''}`
}

/** Context window: provider `context_length` → curated → name token/family → default. */
export function resolveContextWindow(m: OpenAIModel): Capability<number> {
  if (typeof m.context_length === 'number' && m.context_length > 0) {
    return { value: m.context_length, source: 'provider' }
  }
  const curated = curatedCapabilities(m.id).contextWindow
  if (curated !== undefined) return { value: curated, source: 'registry' }
  const inferred = detectContextWindowByName(haystack(m))
  if (inferred !== undefined) return { value: inferred, source: 'heuristic' }
  return { value: DEFAULT_CONTEXT_WINDOW, source: 'default' }
}

/** Vision: provider flag/architecture → curated → name heuristic → default(false). */
export function resolveVision(m: OpenAIModel): Capability<boolean> {
  // A provider that publishes an explicit `capabilities.vision` flag knows its
  // own model best — honor it above every inference layer.
  if (typeof m.capabilities?.vision === 'boolean') {
    return { value: m.capabilities.vision, source: 'provider' }
  }
  const provider = detectVision(m)
  if (provider !== undefined) return { value: provider, source: 'provider' }
  const curated = curatedCapabilities(m.id).vision
  if (curated !== undefined) return { value: curated, source: 'registry' }
  const heuristic = detectModalityByName(haystack(m), 'image')
  if (heuristic !== undefined) return { value: heuristic, source: 'heuristic' }
  return { value: false, source: 'default' }
}

/** Reasoning: provider flag/params → curated → name heuristic → default(false). */
export function resolveReasoning(m: OpenAIModel): Capability<boolean> {
  // The tokenrouter/kiro proxy advertises a per-model `capabilities.thinking`
  // flag. It distinguishes the `-thinking` variant from its non-thinking sibling
  // (same base id), so it's authoritative — take it over params/registry/name.
  if (typeof m.capabilities?.thinking === 'boolean') {
    return { value: m.capabilities.thinking, source: 'provider' }
  }
  const provider = detectReasoning(m)
  if (provider !== undefined) return { value: provider, source: 'provider' }
  const curated = curatedCapabilities(m.id).reasoning
  if (curated !== undefined) return { value: curated, source: 'registry' }
  const heuristic = detectReasoningByName(haystack(m))
  // detectReasoningByName returns false on a miss; treat a positive as heuristic,
  // a miss as the safe default so provenance stays meaningful.
  return heuristic ? { value: true, source: 'heuristic' } : { value: false, source: 'default' }
}

/** Audio/video input: provider architecture → curated → name heuristic → unknown. */
export function resolveModality(m: OpenAIModel, kind: 'audio' | 'video'): Capability<boolean> | undefined {
  const provider = detectInputModality(m, kind)
  if (provider !== undefined) return { value: provider, source: 'provider' }
  const curated = curatedCapabilities(m.id)[kind]
  if (curated !== undefined) return { value: curated, source: 'registry' }
  const heuristic = detectModalityByName(haystack(m), kind)
  if (heuristic !== undefined) return { value: heuristic, source: 'heuristic' }
  return undefined
}

/** Assemble a full {@link ModelProfile} from a raw provider `/models` record. */
export function buildProfile(m: OpenAIModel & { display_name?: string }): ModelProfile {
  const contextWindow = resolveContextWindow(m)
  const vision = resolveVision(m)
  const reasoning = resolveReasoning(m)
  const audio = resolveModality(m, 'audio')
  const video = resolveModality(m, 'video')
  const pricing = parsePricing(m)
  return {
    id: m.id,
    name: m.name ?? m.display_name ?? m.id,
    description: m.description,
    kind: detectModelKind(m),
    contextWindow,
    vision,
    reasoning,
    ...(audio ? { audio } : {}),
    ...(video ? { video } : {}),
    // Preserve prior permissive behavior: when NO layer had an opinion on
    // reasoning (default provenance), offer the standard effort ladder (old code
    // treated unknown reasoning as "offer it"); a KNOWN non-reasoning model hides it.
    efforts: reasoning.source === 'default' ? effortsFor(undefined) : effortsFor(reasoning.value),
    ...(pricing ? { pricing } : {}),
    // Any reasoning-capable model needs its thinking replayed on tool turns so an
    // OpenAI→Anthropic proxy can reconstruct the thinking block (fixes the 400).
    ...(reasoning.value ? { toolQuirks: { thinkingReplay: true } } : {})
  }
}

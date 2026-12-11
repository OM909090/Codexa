/**
 * {@link ModelProfile} — the single, unified capability surface for one model.
 *
 * It replaces the scattered per-capability booleans that used to live in
 * parallel maps on ProviderService (vision, reasoning, context, …) with ONE
 * object per model, and — crucially — records the PROVENANCE of each value: did
 * it come from the provider's own `/models` metadata, the curated registry, a
 * name heuristic, or a safe default? That lets the UI be honest (e.g. mark an
 * inferred context window with a `~`) instead of presenting a guess as fact.
 *
 * The public {@link import('@shared/ipc').ModelInfo} and {@link
 * import('./modelRegistry').ModelCapabilities} shapes are thin PROJECTIONS of
 * this profile, so the frozen IPC contract is preserved.
 */
import type { ModelKind } from '@shared/ipc'
import type { ReasoningEffort } from '@shared/settings'

/** Which resolution layer supplied a capability value (most → least authoritative). */
export type Provenance = 'provider' | 'registry' | 'heuristic' | 'default'

/** A resolved capability value paired with the layer that produced it. */
export interface Capability<T> {
  value: T
  source: Provenance
}

/** Per-model wire nuances that a wire adapter must honor. */
export interface ToolQuirks {
  /**
   * The model reasons/thinks, and this provider requires the assistant's
   * thinking to be REPLAYED on the follow-up request that carries the tool
   * result (extended-thinking Claude over an OpenAI→Anthropic proxy rejects a
   * tool-use turn whose thinking block is missing → "Invalid tool use format").
   */
  thinkingReplay?: boolean
}

/** The unified capability profile for a single model. */
export interface ModelProfile {
  id: string
  name: string
  description?: string
  kind: ModelKind
  contextWindow: Capability<number>
  /** Maximum output tokens the model can generate in a single response. */
  maxOutputTokens?: Capability<number>
  vision: Capability<boolean>
  reasoning: Capability<boolean>
  /** Only present when some layer had an opinion (else the capability is unknown). */
  audio?: Capability<boolean>
  video?: Capability<boolean>
  efforts: ReasoningEffort[]
  pricing?: { prompt: number; completion: number }
  /** Per-model wire nuances (e.g. thinking-replay for tool turns). */
  toolQuirks?: ToolQuirks
}

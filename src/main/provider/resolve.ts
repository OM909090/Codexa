/**
 * Layered capability resolution with provenance — the unifying core of the
 * provider layer. For each capability we walk an ordered pipeline and stop at
 * the first layer that has an opinion, tagging WHICH layer won:
 *
 *   routed-endpoint exact row → provider metadata → curated registry/name heuristic → default
 *
 * A ROUTED id (`oc/<id>`, `opencode-go/<id>`, …) resolves against the catalog of
 * the endpoint that serves it — that row describes the SERVING endpoint's caps,
 * so it wins over anything the id could also match. A provider that advertises
 * its own metadata (OpenRouter, OpenCode's inference endpoint) has that honored
 * next; one that advertises nothing (NVIDIA NIM, the tokenrouter/kiro proxy)
 * still gets accurate capabilities from the curated registry and name
 * heuristics, rather than silently defaulting to "text-only, 128K". The
 * heuristics are the SAME detectors used before, so this only ever ADDS correct
 * positives — never a new false negative.
 */
import type { ProviderType, ReasoningEffort } from '@shared/settings'
import type { OpenAIModel } from './types'
import type { Capability, ModelProfile } from './profile'
import { curatedCapabilities, exactOpenCodeCapsWithRoute } from './registry.data'
import {
  detectVision,
  detectInputModality,
  detectModalityByName,
  detectModelKind,
  parsePricing,
  readContextLength,
  readMaxOutputTokens,
  detectContextWindowByName,
  detectMaxOutputTokensByName,
  detectProviderFamily,
  familyContextFloor,
  type ProviderFamily
} from './modelRegistry'
import { detectReasoning, detectReasoningByName, detectProviderEfforts, providerEffortsUnavailable, effortsFor } from './reasoning'
import { DEFAULT_CONTEXT_WINDOW, LOCAL_CONTEXT_WINDOW } from './wire'

/** The lowercased id+name haystack the name heuristics match against. */
function haystack(m: OpenAIModel): string {
  return `${m.id} ${m.name ?? ''}`
}

/** Context window: routed-endpoint exact row → provider-reported (any known key)
 *  → OpenCode catalog exact row → curated(NVIDIA) → name token/family → URL-family
 *  floor (Layer 5, cloud hosts only) → default. */
export function resolveContextWindow(
  m: OpenAIModel,
  type: ProviderType = 'nvidia',
  baseURL?: string
): Capability<number> {
  const exactRoute = exactOpenCodeCapsWithRoute(m.id, type)
  // A ROUTED id (`oc/…`, `opencode-go/…`) resolves against the catalog of the
  // endpoint that serves it — its OWN caps, which outrank anything the id could
  // also match, including a provider that happens to report a number.
  if (exactRoute?.routed && exactRoute.caps.contextWindow !== undefined) {
    return { value: exactRoute.caps.contextWindow, source: 'registry' }
  }
  // Probe EVERY primary window key the provider might use (context_length,
  // vLLM's max_model_len, OpenRouter's top_provider.context_length, OpenCode's
  // limit.context, …) so a provider that DOES advertise its real window is
  // honored verbatim instead of falling through to a curated guess.
  const reported = readContextLength(m)
  if (reported !== undefined) {
    return { value: reported, source: 'provider' }
  }
  // Bare `opencode` catalog row: fills what the endpoint didn't say.
  if (exactRoute?.caps.contextWindow !== undefined) {
    return { value: exactRoute.caps.contextWindow, source: 'registry' }
  }
  const curated = curatedCapabilities(m.id, type).contextWindow
  if (curated !== undefined) return { value: curated, source: 'registry' }
  // Custom providers: no fabricated per-family window — only the model's OWN
  // declared size token counts (includeFamily=false), then the URL floor below.
  const inferred = detectContextWindowByName(haystack(m), type === 'nvidia')
  if (inferred !== undefined) return { value: inferred, source: 'heuristic' }
  // Layer 5 — provider-family floor from the base URL. Only well-known CLOUD
  // hosts return a floor (local/unknown → undefined), so an unmatched model on
  // e.g. api.anthropic.com gets Claude's 200K instead of the generic default,
  // while a bare local server keeps the safe default (no risky window guess).
  if (baseURL) {
    const family = detectProviderFamily(baseURL)
    const floor = familyContextFloor(family)
    if (floor !== undefined) return { value: floor, source: 'heuristic' }
    // A LOCAL server that reported no window. llama.cpp and Ollama commonly serve
    // 4K–8K contexts, so a cloud-sized default there made the fitter pack ~190K
    // tokens into a 4K model and every request failed outright.
    //
    // But "the endpoint is on localhost" does NOT mean "the model is small". A
    // GATEWAY / ROUTER / PROXY (LiteLLM, one-api, tokenrouter, an OpenAI-compatible
    // aggregator, an SSH tunnel to a remote box) also binds to a loopback port
    // while serving LARGE cloud models. Pinning those to 8K silently destroyed the
    // session: `fitToContext` trimmed nearly all history, so the agent forgot the
    // conversation after a single turn while the provider would have accepted an
    // order of magnitude more.
    //
    // So the conservative floor is applied only when the MODEL ITSELF also looks
    // like a locally-hosted weight file (see {@link isLocalModelServer}); a routed
    // vendor-namespaced id keeps the generic default. Either way the empirical
    // layer ({@link ./adaptiveWindow}) corrects a wrong guess in both directions
    // from real acceptance/overflow evidence, so neither branch is a dead end.
    if (isLocalBaseURL(baseURL) && isLocalModelServer(family, m.id)) {
      return { value: LOCAL_CONTEXT_WINDOW, source: 'default' }
    }
  }
  return { value: DEFAULT_CONTEXT_WINDOW, source: 'default' }
}

/**
 * Ollama-style tag / quantisation / GGUF markers that only ever appear on a
 * model served from LOCAL weights (`llama3:8b`, `…-q4_K_M`, `…gguf`, `…-awq`).
 */
const LOCAL_WEIGHT_MARKERS =
  /(:latest\b|:[a-z0-9._-]*\d+b\b|:q\d|[-_.]q\d(_[0-9a-z]+)*\b|gguf|ggml|[-_.](awq|gptq|int4|int8|fp8|bnb)\b)/i

/**
 * True when a LOCAL endpoint is serving a locally-hosted MODEL (so the small
 * {@link LOCAL_CONTEXT_WINDOW} floor is the right conservative guess), as opposed
 * to acting as a gateway/router in front of large remote models.
 *
 * Ordered most → least certain:
 *   1. A conventional local-inference port (Ollama 11434 / LM Studio 1234) is
 *      decisive — those serve local weights by definition.
 *   2. A local-weight marker in the id (`:8b`, `:latest`, `q4_K_M`, `gguf`, …).
 *   3. A VENDOR-NAMESPACED id (`vendor/model`, e.g. `oc/muse-spark-1.2`,
 *      `openai/gpt-4o`) with no such marker is how every aggregator names a
 *      ROUTED model → not a local model server.
 *   4. Anything else on a loopback address is ambiguous, and the conservative
 *      floor is the safer default there (an over-estimate costs a failed request;
 *      an under-estimate only costs history, and acceptance evidence raises it
 *      again on the very first turn).
 */
export function isLocalModelServer(family: ProviderFamily, modelId?: string): boolean {
  if (family === 'ollama' || family === 'lmstudio') return true
  const id = (modelId ?? '').trim()
  if (!id) return true
  if (LOCAL_WEIGHT_MARKERS.test(id)) return true
  // `vendor/model` (a single namespace segment) is the aggregator convention for
  // a routed model. A bare id with no namespace stays ambiguous → conservative.
  if (/^[^/\s]+\/[^/\s]+/.test(id)) return false
  return true
}

/**
 * True for a base URL that points at this machine (or a private LAN address) —
 * i.e. a self-hosted inference server whose context window we cannot infer from
 * a vendor family.
 */
export function isLocalBaseURL(baseURL: string): boolean {
  let host: string
  try {
    host = new URL(baseURL).hostname.toLowerCase()
  } catch (err) {
    // A base URL that will not parse cannot be classified as local, so the caller
    // falls through to the general default. Nothing to report: the same malformed
    // URL surfaces a real, actionable error on the first request attempt.
    void err
    return false
  }
  if (host === 'localhost' || host === '::1' || host.endsWith('.local') || host.endsWith('.localhost')) return true
  if (host === '0.0.0.0') return true
  // 127.0.0.0/8, 10/8, 192.168/16, 172.16–31/12 — the private ranges a local
  // inference server realistically binds to.
  return (
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  )
}

/** Vision: routed-endpoint exact row → provider flag/architecture → OpenCode
 *  catalog exact row → curated → name heuristic → default(false). */
export function resolveVision(m: OpenAIModel, type: ProviderType = 'nvidia'): Capability<boolean> {
  const exactRoute = exactOpenCodeCapsWithRoute(m.id, type)
  if (exactRoute?.routed && exactRoute.caps.vision !== undefined) {
    return { value: exactRoute.caps.vision, source: 'registry' }
  }
  // A provider that publishes an explicit `capabilities.vision` flag knows its
  // own model best — honor it above every inference layer.
  if (typeof m.capabilities?.vision === 'boolean') {
    return { value: m.capabilities.vision, source: 'provider' }
  }
  const provider = detectVision(m)
  if (provider !== undefined) return { value: provider, source: 'provider' }
  if (exactRoute?.caps.vision !== undefined) {
    return { value: exactRoute.caps.vision, source: 'registry' }
  }
  const curated = curatedCapabilities(m.id, type).vision
  if (curated !== undefined) return { value: curated, source: 'registry' }
  const heuristic = detectModalityByName(haystack(m), 'image')
  if (heuristic !== undefined) return { value: heuristic, source: 'heuristic' }
  return { value: false, source: 'default' }
}

/** Reasoning: routed-endpoint exact row → provider flag/params → OpenCode
 *  catalog exact row → curated → name heuristic → default(false). */
export function resolveReasoning(m: OpenAIModel, type: ProviderType = 'nvidia'): Capability<boolean> {
  const exactRoute = exactOpenCodeCapsWithRoute(m.id, type)
  if (exactRoute?.routed && exactRoute.caps.reasoning !== undefined) {
    return { value: exactRoute.caps.reasoning, source: 'registry' }
  }
  // The tokenrouter/kiro proxy advertises a per-model `capabilities.thinking`
  // flag. It distinguishes the `-thinking` variant from its non-thinking sibling
  // (same base id), so it's authoritative — take it over params/registry/name.
  if (typeof m.capabilities?.thinking === 'boolean') {
    return { value: m.capabilities.thinking, source: 'provider' }
  }
  const provider = detectReasoning(m)
  if (provider !== undefined) return { value: provider, source: 'provider' }
  if (exactRoute?.caps.reasoning !== undefined) {
    return { value: exactRoute.caps.reasoning, source: 'registry' }
  }
  const curated = curatedCapabilities(m.id, type).reasoning
  if (curated !== undefined) return { value: curated, source: 'registry' }
  const heuristic = detectReasoningByName(haystack(m))
  // detectReasoningByName returns false on a miss; treat a positive as heuristic,
  // a miss as the safe default so provenance stays meaningful.
  return heuristic ? { value: true, source: 'heuristic' } : { value: false, source: 'default' }
}

/** Audio/video input: routed-endpoint exact row → provider architecture/
 *  modalities → OpenCode catalog exact row → curated → name heuristic → unknown. */
export function resolveModality(m: OpenAIModel, kind: 'audio' | 'video', type: ProviderType = 'nvidia'): Capability<boolean> | undefined {
  const exactRoute = exactOpenCodeCapsWithRoute(m.id, type)
  const exactVal = kind === 'audio' ? exactRoute?.caps.audio : exactRoute?.caps.video
  if (exactRoute?.routed && exactVal !== undefined) {
    return { value: exactVal, source: 'registry' }
  }
  const provider = detectInputModality(m, kind)
  if (provider !== undefined) return { value: provider, source: 'provider' }
  if (exactVal !== undefined) {
    return { value: exactVal, source: 'registry' }
  }
  const curated = curatedCapabilities(m.id, type)[kind]
  if (curated !== undefined) return { value: curated, source: 'registry' }
  const heuristic = detectModalityByName(haystack(m), kind)
  if (heuristic !== undefined) return { value: heuristic, source: 'heuristic' }
  return undefined
}

/**
 * Assemble the effort ladder the model will actually accept, first hit wins:
 *   1. a ROUTED exact row (`oc/<id>`, …) asserting its own ladder — the
 *      endpoint that SERVES the id reports its caps, exactly like the other
 *      capability fields;
 *   2. provider `/models` effort metadata (OpenRouter `reasoning.supported_efforts`,
 *      OpenCode `capabilities.reasoning.effort`) — authoritative, already mapped
 *      to Codexa's vocabulary and sorted ascending;
 *   3. provider metadata that advertises reasoning but NO effort selection at
 *      all (toggle-only) → [] (the control hides — send nothing);
 *   4. the resolved reasoning capability: false → [] (a known non-reasoning
 *      model never offered effort, whatever a family table guessed);
 *   5. the curated registry's per-model `efforts` assertion (including an
 *      explicit `[]` to hide the control);
 *   6. the conservative four-level ladder (we know it reasons, not which levels).
 */
function resolveEfforts(
  m: OpenAIModel,
  type: ProviderType = 'nvidia',
  reasoning: Capability<boolean>
): ReasoningEffort[] {
  const exactRoute = exactOpenCodeCapsWithRoute(m.id, type)
  if (exactRoute?.routed && exactRoute.caps.efforts !== undefined) return exactRoute.caps.efforts
  const provider = detectProviderEfforts(m)
  if (provider !== undefined) return provider
  if (providerEffortsUnavailable(m)) return []
  if (reasoning.value === false) return []
  const curated = curatedCapabilities(m.id, type).efforts
  if (curated !== undefined) return curated
  return effortsFor(reasoning.value)
}

/** Max single-response output tokens: provider metadata → curated → name heuristic → safe window-scaled default. */
export function resolveMaxOutputTokens(
  m: OpenAIModel,
  type: ProviderType = 'nvidia',
  contextWindow?: number
): Capability<number> {
  const reported = readMaxOutputTokens(m)
  if (reported !== undefined) {
    return { value: reported, source: 'provider' }
  }
  const curated = curatedCapabilities(m.id, type).maxOutputTokens
  if (curated !== undefined) {
    return { value: curated, source: 'registry' }
  }
  const inferred = detectMaxOutputTokensByName(haystack(m))
  if (inferred !== undefined) {
    return { value: inferred, source: 'heuristic' }
  }
  const fallback = contextWindow
    ? Math.max(4_096, Math.min(32_768, Math.floor(contextWindow / 4)))
    : 16_384
  return { value: fallback, source: 'default' }
}

/** Assemble a full {@link ModelProfile} from a raw provider `/models` record. */
export function buildProfile(
  m: OpenAIModel & { display_name?: string },
  type: ProviderType = 'nvidia',
  baseURL?: string
): ModelProfile {
  const contextWindow = resolveContextWindow(m, type, baseURL)
  const maxOutputTokens = resolveMaxOutputTokens(m, type, contextWindow.value)
  const vision = resolveVision(m, type)
  const reasoning = resolveReasoning(m, type)
  const audio = resolveModality(m, 'audio', type)
  const video = resolveModality(m, 'video', type)
  const pricing = parsePricing(m)
  return {
    id: m.id,
    name: m.name ?? m.display_name ?? m.id,
    description: m.description,
    kind: detectModelKind(m),
    contextWindow,
    maxOutputTokens,
    vision,
    reasoning,
    ...(audio ? { audio } : {}),
    ...(video ? { video } : {}),
    // The ladder the model actually accepts — provider metadata first, then
    // the curated registry, then the conservative default (see resolveEfforts).
    efforts: resolveEfforts(m, type, reasoning),
    ...(pricing ? { pricing } : {}),
    // Any reasoning-capable model needs its thinking replayed on tool turns so an
    // OpenAI→Anthropic proxy can reconstruct the thinking block (fixes the 400).
    ...(reasoning.value ? { toolQuirks: { thinkingReplay: true } } : {})
  }
}

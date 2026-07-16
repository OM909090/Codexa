/**
 * Model-registry helpers: derive a model's capabilities (context window, input
 * modalities, pricing, coarse kind) from a provider's `/models` record. All
 * pattern-based so they generalize across providers (OpenRouter, OpenAI,
 * NVIDIA NIM, local servers) rather than being a hardcoded per-provider list.
 */
import type { ModelKind } from '@shared/ipc'
import type { ReasoningEffort } from '@shared/settings'
import type { OpenAIModel } from './types'

/**
 * Consolidated capability shape — the single authoritative registry surface
 * (§2.26/§2.27) that feeds context-fitting/compaction, subagent auto-select,
 * and capability display. Every field derives from the provider's warm caches;
 * `contextLength` is always the value {@link ProviderService.contextWindowFor}
 * returns.
 */
export interface ModelCapabilities {
  /** The resolved model id these capabilities describe. */
  model: string
  /** Context window in tokens (registry value, else the shared default). */
  contextLength: number
  /** Accepts image input. Unknown → false (conservative). */
  vision: boolean
  /** Accepts audio input, when the registry reported it. */
  audio?: boolean
  /** Accepts video input, when the registry reported it. */
  video?: boolean
  /** Supports reasoning/effort (registry-first, name-hint fallback). */
  reasoning: boolean
  /** Effort levels to offer for this model ([] when it has no reasoning). */
  efforts?: ReasoningEffort[]
  /** Per-token USD pricing, when the registry reported it. */
  pricing?: { prompt: number; completion: number }
}

/**
 * Detect whether a model accepts a given INPUT modality (image/audio/video)
 * from an OpenRouter model's architecture metadata. Returns undefined when the
 * data is absent (capability unknown), so the UI can stay neutral rather than
 * claiming "unsupported".
 */
export function detectInputModality(m: OpenAIModel, kind: 'image' | 'audio' | 'video'): boolean | undefined {
  const arch = m.architecture
  if (!arch) return undefined
  if (Array.isArray(arch.input_modalities)) {
    return arch.input_modalities.some((x) => x.toLowerCase() === kind)
  }
  if (typeof arch.modality === 'string') {
    // e.g. "text+image->text" — inspect the INPUT side (before "->").
    const input = arch.modality.split('->')[0] ?? ''
    return input.toLowerCase().includes(kind)
  }
  return undefined
}

/** Detect image/vision support (named helper for readability). */
export function detectVision(m: OpenAIModel): boolean | undefined {
  return detectInputModality(m, 'image')
}

/**
 * Keyword hints for modality when a provider's `/models` carries NO capability
 * metadata (e.g. NVIDIA NIM returns bare OpenAI records — no `architecture`).
 * A hit means "supports this input"; a miss means "unknown" (never a false
 * negative), so we never wrongly claim a model can't see/hear.
 */
const MODALITY_HINTS: Record<'image' | 'audio' | 'video', string[]> = {
  image: [
    'vision', 'multimodal', 'vlm', '-vl', 'vl-', '-vl-', 'omni', 'kosmos', 'neva', 'vila',
    'pixtral', 'llava', 'internvl', 'qwen-vl', 'qwen2-vl', 'qwen2.5-vl', 'janus', 'molmo',
    'aria', 'fuyu', 'deplot', 'maverick', 'gemma-3n', 'cosmos-reason', 'nemotron-parse',
    'nemoretriever-parse', 'phi-3-vision', 'phi-3.5-vision', 'phi-4-multimodal', 'nano-vl'
  ],
  audio: [
    '-asr', 'asr-', 'asr', 'speech', 'riva', 'whisper', '-tts', 'tts-', 'voice',
    'canary', 'conformer', 'magpie', 'parakeet', 'audio'
  ],
  video: ['video', 'cosmos-transfer', 'cosmos3', 'cosmos-predict', 'videollama']
}

/** Heuristic modality detection from a model id/name. Returns true on a strong
 *  match, undefined (unknown) otherwise — never false. */
export function detectModalityByName(
  idAndName: string,
  kind: 'image' | 'audio' | 'video'
): boolean | undefined {
  const hay = idAndName.toLowerCase()
  return MODALITY_HINTS[kind].some((h) => hay.includes(h)) ? true : undefined
}

/** Id/name hints for EMBEDDING models (asymmetric retrieval + general text). */
const EMBED_HINTS = [
  'embed', 'embedding', 'embedqa', 'text-embedding', 'nv-embed',
  'bge-m3', 'bge-large', 'bge-base', 'bge-small', 'gte-', 'e5-',
  'arctic-embed', 'mxbai-embed', 'nomic-embed', 'jina-embed', 'gte-qwen'
]
/** Id/name hints for IMAGE-GENERATION models. */
const IMAGE_HINTS = [
  'stable-diffusion', 'sdxl', 'sd3', 'flux', 'dall-e', 'dalle', 'kandinsky',
  'text-to-image', 'consistory', 'sana', 'playground-v', 'stable-cascade', 'pixart'
]

/**
 * Classify a model into a coarse {@link ModelKind} from its id/name (and output
 * modalities when the provider reports them). Order matters: rerank first (a
 * `bge-reranker` is NOT an embedder), then embedding, then image generation;
 * everything else is a chat/completions model.
 */
export function detectModelKind(m: OpenAIModel): ModelKind {
  const hay = `${m.id} ${m.name ?? ''}`.toLowerCase()
  if (hay.includes('rerank')) return 'rerank'
  if (EMBED_HINTS.some((h) => hay.includes(h))) return 'embedding'
  if (IMAGE_HINTS.some((h) => hay.includes(h))) return 'image'
  const out = m.architecture?.output_modalities
  if (Array.isArray(out) && out.length > 0 && out.every((x) => x.toLowerCase() === 'image')) return 'image'
  return 'chat'
}

/**
 * Parse OpenRouter per-token USD pricing. Values are strings like "0.000003"
 * (USD per token). Returns null when absent or non-positive so we don't record
 * a bogus zero price that would mask a real cost.
 */
export function parsePricing(m: OpenAIModel): { prompt: number; completion: number } | null {
  const p = m.pricing
  if (!p) return null
  const prompt = Number(p.prompt)
  const completion = Number(p.completion)
  if (!Number.isFinite(prompt) || !Number.isFinite(completion)) return null
  if (prompt <= 0 && completion <= 0) return null
  return { prompt, completion }
}

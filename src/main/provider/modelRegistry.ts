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
  /** Maximum single-response output tokens for this model. */
  maxOutputTokens?: number
  /**
   * Legacy conservative projection used by existing selectors. Unknown remains
   * false here; use `visionState` whenever routing or validation must distinguish
   * "known text-only" from "not yet known".
   */
  vision: boolean
  /** Authoritative tri-state image-input capability, preserving uncertainty. */
  visionState: 'yes' | 'no' | 'unknown'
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
  if (arch) {
    if (Array.isArray(arch.input_modalities)) {
      return arch.input_modalities.some((x) => x.toLowerCase() === kind)
    }
    if (typeof arch.modality === 'string') {
      // e.g. "text+image->text" — inspect the INPUT side (before "->").
      const input = arch.modality.split('->')[0] ?? ''
      return input.toLowerCase().includes(kind)
    }
  }
  // OpenCode / models.dev shape: `modalities.input: ["text","image","video","audio","pdf"]`
  // (values may be bare kinds or MIME-ish like `image/png`, `audio/mpeg`).
  const mod = m.modalities?.input
  if (Array.isArray(mod)) {
    return mod.some((x) => typeof x === 'string' && x.toLowerCase().split('/')[0] === kind)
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
    'nemoretriever-parse', 'phi-3-vision', 'phi-3.5-vision', 'phi-4-multimodal', 'nano-vl',
    // ── Frontier proprietary families ────────────────────────────────────────
    // These are served by CUSTOM providers (the tokenrouter/kiro proxy, direct
    // Anthropic/OpenAI/Google gateways) that frequently DON'T advertise modality
    // metadata, and the curated registry is NVIDIA-scoped (returns {} for custom
    // — proprietary windows/caps must be fetched, never hardcoded). Without a
    // name signal these all resolved to vision='default' → 'unknown' → images
    // were gambled and hard-400'd (the IMAGE_FORMAT_UNSUPPORTED cooldown). Every
    // token below is a family whose members are ALL image-capable, so this only
    // ADDS correct positives (a miss stays 'unknown', never a false negative).
    // Legacy text-only variants (claude-2/instant, gpt-3.5, gemini-1.0-pro) do
    // NOT contain these substrings, so they are not falsely flagged.
    // Anthropic Claude 4/5 — Opus/Sonnet/Haiku/Fable/Mythos are ALL vision (the
    // version-agnostic tokens also catch future point releases the DB misses):
    'claude-4', 'claude-5', 'claude-opus', 'claude-sonnet', 'claude-haiku', 'claude-fable', 'claude-mythos',
    // OpenAI GPT-4o / 4.1 / 5 (o3/o4 vision is handled by the anchored FRONTIER regex):
    'gpt-4o', 'gpt-4.1', 'gpt-5', 'chatgpt-4o',
    // Google Gemini 2.x / 3.x (all multimodal):
    'gemini-2', 'gemini-3', 'gemini-flash', 'gemini-pro-vision', 'gemini-exp',
    // xAI Grok 4 vision:
    'grok-4', 'grok-vision',
    // Meta Llama 4 + Llama 3.2 vision (custom-hosted; NIM path is curated):
    'llama-4', 'llama4', 'llama-3.2-11b', 'llama-3.2-90b', 'llama-3.2-vision',
    // Mistral vision (pixtral already covered above):
    'mistral-small-3', 'mistral-medium-3'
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
  const out = m.architecture?.output_modalities ?? m.modalities?.output
  if (Array.isArray(out) && out.length > 0 && out.every((x) => x.toLowerCase() === 'image')) return 'image'
  return 'chat'
}

/**
 * Per-token USD pricing. Two shapes are accepted:
 *   • OpenRouter — `pricing.prompt`/`pricing.completion` as strings of USD per
 *     TOKEN, e.g. "0.000003".
 *   • OpenCode / models.dev — `cost.input`/`cost.output` as NUMBERS of USD per
 *     MILLION tokens, e.g. 0 for the free tier or 2.5 for a paid model. A
 *     reported ZERO is real information (the free tier) and is preserved —
 *     unlike the OpenRouter path, where a non-positive pair means "absent".
 * Returns null when nothing usable is reported.
 */
export function parsePricing(m: OpenAIModel): { prompt: number; completion: number } | null {
  // OpenCode / models.dev first: it is unambiguous (numbers, per-million).
  const c = m.cost
  if (c && typeof c.input === 'number' && typeof c.output === 'number'
      && Number.isFinite(c.input) && Number.isFinite(c.output) && c.input >= 0 && c.output >= 0) {
    // 0 == the free tier; keep it so usage events cost out at $0, not "unknown".
    return { prompt: c.input / 1_000_000, completion: c.output / 1_000_000 }
  }
  const p = m.pricing
  if (!p) return null
  const prompt = Number(p.prompt)
  const completion = Number(p.completion)
  if (!Number.isFinite(prompt) || !Number.isFinite(completion)) return null
  if (prompt <= 0 && completion <= 0) return null
  return { prompt, completion }
}

/** Largest window we'll accept as real (10M tokens) — mirrors the name-heuristic
 *  bound in contextWindow.ts so a mis-scaled/garbage field (byte count, param
 *  count, `1e12`) can't slip through and make the fitter think history never
 *  needs trimming. */
const MAX_CONTEXT_WINDOW = 10_000_000

/**
 * Coerce a raw window field to a sane token count, or `undefined`. Accepts a
 * number OR a numeric string (some gateways serialize `"128000"`), floors it,
 * and requires 1 ≤ n ≤ {@link MAX_CONTEXT_WINDOW}. Rejects 0, negatives, NaN,
 * Infinity, and absurd magnitudes.
 */
function coerceWindow(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  if (!Number.isFinite(n)) return undefined
  const t = Math.floor(n)
  return t >= 1 && t <= MAX_CONTEXT_WINDOW ? t : undefined
}

/**
 * The provider-REPORTED context window (tokens), probing EVERY primary key an
 * OpenAI-compatible `/models` (or per-model detail) record is known to use:
 *
 *   context_length              — OpenAI / OpenRouter canonical (max across routes)
 *   top_provider.context_length — OpenRouter's ROUTED-provider real window
 *   max_context_window_tokens / max_context_length / context_window — gateways
 *   max_model_len               — vLLM (the most common self-hosted custom server)
 *   max_input_tokens            — gateways that expose only the input budget
 *   limit.context               — OpenCode inference/zen + models.dev
 *
 * When OpenRouter reports BOTH the top-level and the routed-provider window, the
 * SMALLER is returned — the conservative window fitting must respect so a request
 * that passes the fitter can't overflow the provider it actually routes to. Each
 * field is coerced + bounded (see {@link coerceWindow}), so string-encoded and
 * absurd values are handled. Returns `undefined` when the provider advertised
 * none (caller falls back to curated/heuristic/200K — never a fabricated number),
 * which is what lets a CUSTOM provider surface its REAL window instead of the
 * placeholder, without hardcoding anything per model.
 */
export function readContextLength(m: OpenAIModel): number | undefined {
  const topLevel = coerceWindow(m.context_length) ?? coerceWindow(m.limit?.context)
  const routed = coerceWindow(m.top_provider?.context_length)
  if (topLevel !== undefined && routed !== undefined) return Math.min(topLevel, routed)
  if (routed !== undefined) return routed
  if (topLevel !== undefined) return topLevel
  return (
    coerceWindow(m.max_context_window_tokens) ??
    coerceWindow(m.max_context_length) ??
    coerceWindow(m.context_window) ??
    coerceWindow(m.max_model_len) ??
    coerceWindow(m.max_input_tokens) ??
    coerceWindow(m.limit?.input)
  )
}

/** Largest single-response output limit we accept as real (2M tokens). */
const MAX_OUTPUT_TOKENS_CEILING = 2_000_000

function coerceOutputLimit(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  if (!Number.isFinite(n)) return undefined
  const t = Math.floor(n)
  return t >= 256 && t <= MAX_OUTPUT_TOKENS_CEILING ? t : undefined
}

/**
 * Provider-REPORTED maximum output tokens for a model, probing all common
 * `/models` keys across OpenRouter, OpenCode/models.dev, OpenAI, vLLM, and
 * Anthropic/Gemini gateways. Returns `undefined` when absent.
 */
export function readMaxOutputTokens(m: OpenAIModel): number | undefined {
  return (
    coerceOutputLimit(m.limit?.output) ??
    coerceOutputLimit(m.top_provider?.max_completion_tokens) ??
    coerceOutputLimit(m.max_output_tokens) ??
    coerceOutputLimit(m.max_completion_tokens) ??
    coerceOutputLimit(m.max_tokens)
  )
}

/** Well-known single-response output token ceilings by model family (specific → general). */
const FAMILY_MAX_OUTPUT: Array<[RegExp, number]> = [
  // OpenAI GPT-5 / GPT-6 / o-series
  [/gpt-?[56]/, 128_000],
  [/(^|[/\-])o[134]([.\-]|$)/, 100_000],
  [/gpt-?4\.1/, 32_768],
  [/gpt-?4o/, 16_384],
  // Anthropic Claude 3.7 / 4 / 4.5 / 5
  [/claude-(opus|sonnet|haiku|fable|mythos)-5|claude-5/, 128_000],
  [/claude-opus-4[.\-][6-9]/, 128_000],
  [/claude-(opus|sonnet|haiku)-4|claude-4|claude-3[.\-]7/, 64_000],
  [/claude-3[.\-]5/, 8_192],
  // Google Gemini 2.5 / 3.x
  [/gemini-(2[.\-]5|3)/, 65_536],
  [/gemini-(1[.\-]5|2[.\-]0|2-flash)/, 8_192],
  // DeepSeek V4 / R1 / Reasoner / V3
  [/deepseek-v4/, 65_536],
  [/deepseek-(r1|reasoner)/, 64_000],
  [/deepseek-(v3|chat)/, 16_384],
  // xAI Grok 4
  [/grok-4/, 64_000],
  [/grok-3/, 32_768],
  // Kimi / Moonshot
  [/kimi-k3/, 65_536],
  [/kimi-k2/, 32_768],
  // Zhipu GLM
  [/glm-?5/, 65_536],
  [/glm-?4/, 16_384],
  // MiniMax
  [/minimax-?m3/, 65_536],
  [/minimax/, 32_768],
  // Qwen3 / QwQ
  [/qwen3|qwq/, 32_768],
  [/qwen-?2\.5/, 8_192],
  // Meta Llama 4 / 3.x
  [/llama-?4/, 32_768],
  [/llama-?3/, 16_384],
  // Mistral
  [/mistral|mixtral|pixtral|codestral/, 16_384]
]

/** Infer a model's max single-response output tokens from its id/name when the
 *  provider `/models` payload omits it. Returns `undefined` when unknown. */
export function detectMaxOutputTokensByName(model: string): number | undefined {
  const id = model.toLowerCase()
  for (const [pattern, tokens] of FAMILY_MAX_OUTPUT) {
    if (pattern.test(id)) return tokens
  }
  return undefined
}

// ═══════════════════════════════════════════════════════════════════════════
// Context-window name heuristic (merged from the former contextWindow.ts).
//
// A fallback for providers whose `/models` does NOT advertise `context_length`
// (e.g. NVIDIA NIM's OpenAI-compatible listing, which exposes only
// id/created/owned_by). The registry's reported value ALWAYS wins; this only
// fills the gap, and a miss returns `undefined` so the caller falls back to the
// documented default rather than guessing a wrong number.
// ═══════════════════════════════════════════════════════════════════════════

/** Curated windows (tokens) for well-known families NIM/others don't advertise. */
const FAMILY_WINDOWS: Array<[RegExp, number]> = [
  // ── Explicitly-pinned models (highest priority; must precede the broader
  //    family patterns below so e.g. Nemotron-3-Ultra wins over generic
  //    `nemotron`). Curated per user request for windows the API won't report.
  // NVIDIA Nemotron 3 Ultra (550B) — 1M context
  [/nemotron-?3.*ultra|nemotron.*550b/, 1_000_000],
  // GLM 5.2 — 1M context
  [/glm-?5\.2/, 1_000_000],
  // MiniMax M3 — 500K context
  [/minimax-?m3/, 500_000],
  // Llama 3.1 / 3.2 / 3.3 — 128K
  [/llama-?3\.[123]/, 128_000],
  // NVIDIA Nemotron (Llama-derived) — 128K
  [/nemotron/, 128_000],
  // Qwen2.5 / Qwen3 — 128K (long-context variants advertise their own token)
  [/qwen-?[23]/, 128_000],
  // DeepSeek R1 / V3 — 128K (NIM-hosted)
  [/deepseek-(r1|v3)/, 128_000],
  // Mixtral 8x7B / 8x22B — 64K
  [/mixtral/, 64_000],
  // Mistral 7B / small / large — 32K
  [/mistral/, 32_000]
]

/**
 * Best-effort context window (tokens) inferred from a model id, or `undefined`
 * when no confident signal is present. NEVER returns a fabricated default —
 * that decision belongs to the caller.
 */
export function detectContextWindowByName(model: string, includeFamily = true): number | undefined {
  const id = model.toLowerCase()

  // (1) Explicit size token: `-128k`, `_1m`, `128k`, etc. Bounded so a random
  //     number embedded in a name (a date, a param count) can't masquerade as a
  //     window: only 1k–10,000k (10M) is accepted.
  const size = id.match(/(?<![a-z0-9])(\d{1,5})\s*([km])(?![a-z0-9])/)
  if (size) {
    const n = Number(size[1])
    const mult = size[2] === 'm' ? 1_000_000 : 1_000
    const tokens = n * mult
    if (tokens >= 1_000 && tokens <= 10_000_000) return tokens
  }

  // (2) Curated family map — NVIDIA-hosted families only. Gated OFF for custom
  //     providers (includeFamily=false) so no per-family window is fabricated;
  //     the explicit size-token parse above still applies to every provider.
  if (includeFamily) {
    for (const [pattern, window] of FAMILY_WINDOWS) {
      if (pattern.test(id)) return window
    }
  }

  return undefined
}

// ═══════════════════════════════════════════════════════════════════════════
// Provider-family heuristics from the base URL (merged from providerFamily.ts).
//
// Layer 5: when a model carries NO capability metadata, isn't in the curated
// DB, and its name matches no pattern, the endpoint itself is still a signal — a
// model served from `api.anthropic.com` is a Claude (≥200K), one from Google's
// endpoint is a Gemini (≥1M), etc. Deliberately conservative: a floor is only
// returned for cloud families whose current lineup shares a known minimum;
// unknown hosts and bare LOCAL servers return `undefined` so the caller keeps
// the safe default (local windows vary wildly and a wrong guess risks overflow
// or needless truncation).
// ═══════════════════════════════════════════════════════════════════════════

export type ProviderFamily =
  | 'openai'
  | 'azure'
  | 'anthropic'
  | 'google'
  | 'xai'
  | 'openrouter'
  | 'ollama'
  | 'lmstudio'
  | 'vllm'
  | 'groq'
  | 'mistral'
  | 'deepseek'
  | 'moonshot'
  | 'zhipu'
  | 'minimax'
  | 'dashscope'
  | 'together'
  | 'fireworks'
  | 'nvidia'
  | 'unknown'

/**
 * Reduce a model id to the part that identifies the MODEL, dropping the parts
 * that are about the route rather than the brain: the provider prefix
 * (`oc/inkling-2-small-free` vs `opencode/inkling-2-small-free`) and the
 * free-tier suffix (`…-free`).
 */
function modelCore(id: string): string {
  const trimmed = id.trim().toLowerCase()
  const afterSlash = trimmed.includes('/') ? trimmed.slice(trimmed.lastIndexOf('/') + 1) : trimmed
  return afterSlash.replace(/[:-]free$/, '')
}

/**
 * Do the requested model and the SERVED model refer to the same brain?
 */
export function sameModelId(requested: string, served: string): boolean {
  if (!requested || !served) return true
  return modelCore(requested) === modelCore(served)
}

/** Identify the provider family from a chat base URL (host + port). Best-effort:
 *  a malformed URL falls back to a substring match on the raw string. */
export function detectProviderFamily(baseURL: string): ProviderFamily {
  let host = baseURL.toLowerCase()
  let port = ''
  try {
    const u = new URL(baseURL)
    host = u.hostname.toLowerCase()
    port = u.port
  } catch (err) {
    void err
  }
  if (host.includes('api.openai.com')) return 'openai'
  if (host.includes('openai.azure.com')) return 'azure'
  if (host.includes('anthropic.com')) return 'anthropic'
  if (host.includes('googleapis.com') || host.includes('generativelanguage')) return 'google'
  if (host === 'x.ai' || host.endsWith('.x.ai')) return 'xai'
  if (host.includes('openrouter.ai')) return 'openrouter'
  if (host.includes('groq.com')) return 'groq'
  if (host.includes('mistral.ai')) return 'mistral'
  if (host.includes('deepseek.com')) return 'deepseek'
  if (host.includes('moonshot.cn') || host.includes('moonshot.ai')) return 'moonshot'
  if (host.includes('bigmodel.cn') || host.includes('api.z.ai') || host.includes('zhipuai')) return 'zhipu'
  if (host.includes('minimax.io') || host.includes('minimaxi.chat')) return 'minimax'
  if (host.includes('dashscope.aliyuncs.com') || host.includes('dashscope-intl')) return 'dashscope'
  if (host.includes('together.ai') || host.includes('together.xyz')) return 'together'
  if (host.includes('fireworks.ai')) return 'fireworks'
  if (host.includes('nvidia.com')) return 'nvidia'
  // Local inference servers, distinguished by their conventional ports.
  if (host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host.endsWith('.local')) {
    if (port === '11434') return 'ollama'
    if (port === '1234') return 'lmstudio'
    if (port === '8000') return 'vllm'
    return 'unknown'
  }
  return 'unknown'
}

/**
 * A conservative context-window FLOOR (tokens) for a provider family, or
 * `undefined` when we should not guess.
 */
export function familyContextFloor(family: ProviderFamily): number | undefined {
  switch (family) {
    case 'anthropic':
      return 200_000
    case 'openai':
    case 'azure':
      return 128_000
    case 'google':
      return 1_000_000
    case 'xai':
      return 131_072
    case 'deepseek':
    case 'moonshot':
    case 'zhipu':
    case 'dashscope':
    case 'mistral':
      return 128_000
    case 'minimax':
      return 204_800
    default:
      return undefined
  }
}

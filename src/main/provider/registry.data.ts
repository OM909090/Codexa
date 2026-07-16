/**
 * Curated model-capability registry — a data-driven table of well-known facts
 * (vision, reasoning/thinking, context window) for model FAMILIES that providers
 * frequently DON'T advertise over `/models` (NVIDIA NIM, the tokenrouter/kiro
 * proxy, bare OpenAI-compatible servers, …).
 *
 * This is the "knowledge is data, not code" layer of the provider design: adding
 * support for a future model family is an edit HERE, not a change to the
 * resolution logic. It sits BELOW authoritative provider metadata and ABOVE the
 * generic name heuristics in the capability-resolution pipeline
 * ({@link ../provider/resolve}), so a value the provider actually reports always
 * wins; this only fills genuine gaps, and an unmatched field stays `undefined`
 * (never a fabricated negative).
 *
 * Matching is first-defined-wins PER FIELD across all matching rows, so a
 * specific row (`gpt-5.6`) can pin one field while a broader row (`gpt-5`)
 * supplies the rest. Order rows specific → general.
 */

/** Capabilities a curated row may assert. All optional: absent = "no opinion". */
export interface CuratedCaps {
  /** Accepts image input. */
  vision?: boolean
  /** Supports reasoning/thinking effort. */
  reasoning?: boolean
  /** Context window in tokens. */
  contextWindow?: number
  /** Accepts audio input. */
  audio?: boolean
  /** Accepts video input. */
  video?: boolean
}

/**
 * Curated family rows, ordered specific → general. The `match` is tested against
 * the lowercased model id (any provider prefix like `kr/`/`openai/` included, so
 * patterns are written to match the bare family substring).
 */
const CURATED: Array<{ match: RegExp; caps: CuratedCaps }> = [
  // ── Anthropic Claude (native + via OpenAI-compat proxies like kiro) ─────────
  // Opus/Sonnet 4.x and the proxy's `claude-opus-4.8` / `claude-sonnet-5`:
  // vision + extended thinking, 200K window.
  { match: /claude-(opus|sonnet)-[45]|claude-4/, caps: { vision: true, reasoning: true, contextWindow: 200_000 } },
  // Claude 3.7 — first thinking-capable 3.x.
  { match: /claude-3\.7|claude-3-7/, caps: { vision: true, reasoning: true, contextWindow: 200_000 } },
  // Claude 3 / 3.5 (haiku/sonnet/opus) — vision, 200K, no thinking.
  { match: /claude-3|claude-(haiku|sonnet|opus)/, caps: { vision: true, contextWindow: 200_000 } },
  // Any other Claude — safe vision + 200K default for the family.
  { match: /claude/, caps: { vision: true, contextWindow: 200_000 } },

  // ── OpenAI GPT + o-series ───────────────────────────────────────────────────
  // GPT-5 family (incl. the proxy's gpt-5.6-*) — vision + reasoning, large window.
  { match: /gpt-?5/, caps: { vision: true, reasoning: true, contextWindow: 400_000 } },
  { match: /gpt-4\.1/, caps: { vision: true, contextWindow: 1_000_000 } },
  { match: /gpt-4o/, caps: { vision: true, contextWindow: 128_000 } },
  // o1 / o3 / o4 reasoning models — vision + reasoning, 200K.
  { match: /(^|[/\-_])o[134]([\-_]|$)/, caps: { vision: true, reasoning: true, contextWindow: 200_000 } },

  // ── Google Gemini ────────────────────────────────────────────────────────────
  { match: /gemini-(2\.5|3)/, caps: { vision: true, reasoning: true, contextWindow: 1_000_000 } },
  { match: /gemini-1\.5-pro/, caps: { vision: true, contextWindow: 2_000_000 } },
  { match: /gemini/, caps: { vision: true, contextWindow: 1_000_000 } },

  // ── xAI Grok ──────────────────────────────────────────────────────────────────
  { match: /grok-4/, caps: { vision: true, reasoning: true, contextWindow: 256_000 } },
  { match: /grok-3/, caps: { reasoning: true, contextWindow: 131_072 } },
  { match: /grok-2-vision|grok-vision/, caps: { vision: true, contextWindow: 32_768 } },

  // ── Meta Llama ────────────────────────────────────────────────────────────────
  { match: /llama-?4/, caps: { vision: true, contextWindow: 1_000_000 } },
  { match: /llama-?3\.2-(11b|90b)|llama-?3\.2-vision/, caps: { vision: true, contextWindow: 128_000 } },
  { match: /llama-?3\.[123]/, caps: { contextWindow: 128_000 } },

  // ── Mistral ────────────────────────────────────────────────────────────────────
  { match: /pixtral/, caps: { vision: true, contextWindow: 128_000 } },
  { match: /mistral-small-[23]/, caps: { vision: true, contextWindow: 128_000 } },
  { match: /mixtral/, caps: { contextWindow: 64_000 } },
  { match: /mistral/, caps: { contextWindow: 32_000 } },

  // ── Qwen ───────────────────────────────────────────────────────────────────────
  { match: /qwen-?2\.?5?-vl|qwen-?3-vl|qwen-vl/, caps: { vision: true, contextWindow: 128_000 } },
  { match: /qwq/, caps: { reasoning: true, contextWindow: 128_000 } },
  { match: /qwen-?[23]/, caps: { contextWindow: 128_000 } },

  // ── DeepSeek ─────────────────────────────────────────────────────────────────
  { match: /deepseek-(r1|reasoner)/, caps: { reasoning: true, contextWindow: 128_000 } },
  { match: /deepseek-(v3|chat)/, caps: { contextWindow: 128_000 } },

  // ── NVIDIA Nemotron (user-pinned) ────────────────────────────────────────────
  { match: /nemotron-?3.*ultra|nemotron.*550b/, caps: { contextWindow: 1_000_000 } },
  { match: /nemotron/, caps: { contextWindow: 128_000 } },

  // ── Zhipu GLM (user-pinned) ──────────────────────────────────────────────────
  { match: /glm-?5\.2/, caps: { contextWindow: 1_000_000 } },

  // ── MiniMax (user-pinned; MiniMax models are multimodal) ─────────────────────
  { match: /minimax-?m3/, caps: { vision: true, contextWindow: 500_000 } },
  { match: /minimax/, caps: { vision: true, contextWindow: 1_000_000 } }
]

/**
 * Merge curated capabilities for a model id: walk the rows in order and take the
 * FIRST defined value for each field. Returns an object with only the fields any
 * row asserted; unmatched fields are omitted (stay unknown for the caller).
 */
export function curatedCapabilities(model: string): CuratedCaps {
  const id = model.toLowerCase()
  const out: CuratedCaps = {}
  for (const { match, caps } of CURATED) {
    if (!match.test(id)) continue
    if (out.vision === undefined && caps.vision !== undefined) out.vision = caps.vision
    if (out.reasoning === undefined && caps.reasoning !== undefined) out.reasoning = caps.reasoning
    if (out.contextWindow === undefined && caps.contextWindow !== undefined) out.contextWindow = caps.contextWindow
    if (out.audio === undefined && caps.audio !== undefined) out.audio = caps.audio
    if (out.video === undefined && caps.video !== undefined) out.video = caps.video
  }
  return out
}

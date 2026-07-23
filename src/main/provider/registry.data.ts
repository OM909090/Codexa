/**
 * Curated model-capability registry (Layer 2 of the capability pipeline) — a
 * data-driven table of well-known facts (vision, reasoning/thinking, context
 * window) for model FAMILIES that providers frequently DON'T advertise over
 * `/models` (NVIDIA NIM, the tokenrouter/kiro proxy, bare OpenAI-compatible
 * servers, …).
 *
 * This is the "knowledge is data, not code" layer of the provider design: adding
 * support for a future model family is an edit HERE, not a change to the
 * resolution logic. It sits BELOW authoritative provider metadata and ABOVE the
 * generic name heuristics in the capability-resolution pipeline
 * ({@link ../provider/resolve}), so a value the provider actually reports always
 * wins; this only fills genuine gaps, and an unmatched field stays `undefined`
 * (never a fabricated negative).
 *
 * Two tables, both matched first-defined-wins PER FIELD (specific → general):
 *   • {@link FRONTIER} — proprietary families (Claude, GPT/o-series, Gemini,
 *     Grok). Applied for EVERY provider type, because these are routinely served
 *     over CUSTOM proxies (tokenrouter/kiro, LiteLLM, one-api) that advertise
 *     only a bare `{id}` — without this a Claude/GPT model resolves to
 *     vision=false/'default' and its images get gambled into a hard 400. This is
 *     capability ENRICHMENT only: it fills vision/reasoning/context for a model
 *     the provider ALREADY returned, and never fabricates a model's EXISTENCE
 *     (default-model resolution + the model list still use only real, returned
 *     models). This mirrors how Cursor / OpenRouter / Cherry Studio ship an
 *     internal capability database.
 *   • {@link CURATED} — NVIDIA-hosted OPEN families (Llama, Qwen, Mistral,
 *     DeepSeek, Nemotron, …). Applied for the `nvidia` provider only.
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
 * Frontier proprietary families, ordered specific → general. Applied for EVERY
 * provider type (see the file header). Windows are the published context sizes;
 * `vision`/`reasoning` are family-wide facts. A provider-reported value still
 * wins (this is the layer below Layer 1), and legacy text-only variants
 * (claude-2/instant, gpt-3.5, gemini-1.0-pro) do not match these patterns, so
 * they are never falsely flagged. Matched against the lowercased id (provider
 * prefix like `kr/`/`openai/` included), so patterns match the bare family.
 */
const FRONTIER: Array<{ match: RegExp; caps: CuratedCaps }> = [
  // ═══ Anthropic Claude (2025–2026) — all vision + extended-thinking ══════════
  // Claude 5 line (Sonnet 5 / Fable 5 / Mythos 5) — 1M context.
  { match: /claude-(sonnet|opus|haiku|fable|mythos)-5|claude-5/, caps: { vision: true, reasoning: true, contextWindow: 1_000_000 } },
  // Opus 4.6 / 4.7 / 4.8 (incl. "-thinking"/"-agentic" variants) — 1M context.
  { match: /claude-opus-4[.\-][6-9]/, caps: { vision: true, reasoning: true, contextWindow: 1_000_000 } },
  // Sonnet 4.5 — 1M context (GA long-context).
  { match: /claude-sonnet-4[.\-]5/, caps: { vision: true, reasoning: true, contextWindow: 1_000_000 } },
  // Opus 4.5 / Haiku 4.5 — 200K context.
  { match: /claude-(opus|haiku)-4[.\-]5/, caps: { vision: true, reasoning: true, contextWindow: 200_000 } },
  // Any other Claude 4.x (Opus/Sonnet/Haiku 4, 4.1–4.4) — 200K context.
  { match: /claude-(opus|sonnet|haiku)-4|claude-4/, caps: { vision: true, reasoning: true, contextWindow: 200_000 } },

  // ═══ OpenAI GPT-5 family (2025–2026) — vision + reasoning ════════════════════
  // GPT-5.4 / 5.5 / 5.6 (incl. "Sol") — 1M context. Tolerates `gpt5.6`/`gpt-5.6`.
  { match: /gpt-?5[.\-]?[4-9]/, caps: { vision: true, reasoning: true, contextWindow: 1_000_000 } },
  // GPT-5 / 5.1 / 5.2 / 5.3 (incl. mini/nano) — 400K context.
  { match: /gpt-?5/, caps: { vision: true, reasoning: true, contextWindow: 400_000 } },
  // OpenAI o-series reasoners (o3 / o4) — 200K context, vision.
  { match: /(^|[/\-])o[34]([.\-]|$)/, caps: { vision: true, reasoning: true, contextWindow: 200_000 } },

  // ═══ Google Gemini 3.x (2025–2026) — multimodal + thinking ═══════════════════
  // Gemini 3.5 Pro — 2M context (Deep Think).
  { match: /gemini-3[.\-]5-pro/, caps: { vision: true, reasoning: true, contextWindow: 2_000_000 } },
  // Gemini 3 Pro / 3.1 Pro / 3 Flash / 3.5 Flash — 1M context.
  { match: /gemini-3/, caps: { vision: true, reasoning: true, contextWindow: 1_000_000 } },

  // ═══ xAI Grok 4.x (2025–2026) — multimodal + reasoning ═══════════════════════
  // Grok 4 Fast / 4.1 Fast — 2M context (largest publicly available).
  { match: /grok-4.*fast/, caps: { vision: true, reasoning: true, contextWindow: 2_000_000 } },
  // Grok 4.3 — 1M context.
  { match: /grok-4[.\-]3/, caps: { vision: true, reasoning: true, contextWindow: 1_000_000 } },
  // Grok 4 / 4.1 / 4.2 — 256K context.
  { match: /grok-4/, caps: { vision: true, reasoning: true, contextWindow: 256_000 } }
]

/**
 * Curated family rows, ordered specific → general. The `match` is tested against
 * the lowercased model id (any provider prefix like `kr/`/`openai/` included, so
 * patterns are written to match the bare family substring).
 */
const CURATED: Array<{ match: RegExp; caps: CuratedCaps }> = [
  // NVIDIA-hosted OPEN model families ONLY (applied for the `nvidia` provider).
  // Proprietary families live in FRONTIER above (applied for all providers).

  // ── Meta Llama (NIM-hosted) ────────────────────────────────────────────────────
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
export function curatedCapabilities(model: string, type: 'nvidia' | 'custom' = 'nvidia'): CuratedCaps {
  const id = model.toLowerCase()
  const out: CuratedCaps = {}
  // FRONTIER (proprietary families) applies to EVERY provider type — a Claude/
  // GPT/Gemini served over a metadata-less custom proxy still gets correct
  // vision/reasoning/context. The NVIDIA-scoped CURATED table (open families) is
  // added only for `nvidia`. This is capability ENRICHMENT for models the
  // provider ALREADY returned; it never fabricates a model's existence, and a
  // provider-reported value (Layer 1 in resolve.ts) always wins over it.
  const rows = type === 'custom' ? FRONTIER : [...FRONTIER, ...CURATED]
  for (const { match, caps } of rows) {
    if (!match.test(id)) continue
    if (out.vision === undefined && caps.vision !== undefined) out.vision = caps.vision
    if (out.reasoning === undefined && caps.reasoning !== undefined) out.reasoning = caps.reasoning
    if (out.contextWindow === undefined && caps.contextWindow !== undefined) out.contextWindow = caps.contextWindow
    if (out.audio === undefined && caps.audio !== undefined) out.audio = caps.audio
    if (out.video === undefined && caps.video !== undefined) out.video = caps.video
  }
  return out
}

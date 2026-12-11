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
 * Three tables, consulted in this order:
 *   • {@link OPENCODE_EXACT} / {@link OPENCODE_GO_EXACT} / {@link ROUTER_EXACT} —
 *     EXACT model names from the OpenCode catalogs and from the 9Router
 *     gateway's own OpenCode free tier, one row per model id (never a family
 *     pattern). They state EVERY field per model. A ROUTED id (`oc/<id>`,
 *     `opencode-go/<id>`, …) resolves against the catalog of the endpoint that
 *     serves it, and that row outranks provider-reported metadata (the gateway
 *     sets its own caps). A BARE id on the `opencode` provider is a fallback for
 *     fields the endpoint doesn't report — the endpoint advertises
 *     `limit.context` / `modalities` / `reasoning` / `cost` since 2026-11 and
 *     is honored ahead of these rows.
 *   • {@link FRONTIER} — proprietary families (Claude, GPT/o-series, Gemini,
 *     Grok). Applied for EVERY provider type, because these are routinely served
 *     over CUSTOM proxies (tokenrouter/kiro, LiteLLM, one-api) that advertise
 *     only a bare `{id}` — without this a Claude/GPT model resolves to
 *     vision=false/'default' and its images get gambled into a hard 400. This is
 *     capability ENRICHMENT only: it fills vision/reasoning/context for a model
 *     the provider ALREADY returned, and never fabricates a model's EXISTENCE
 *     (default-model resolution + the model list still use only real, returned
 *     models). This mirrors how Cursor / OpenRouter / Cherry Studio ship an
 *     internal capability database. Matched first-defined-wins PER FIELD
 *     (specific → general); for the OpenCode models the exact rows above are
 *     the answer, so these family rows only serve the OTHER providers.
 *   • {@link CURATED} — NVIDIA-hosted OPEN families (Llama, Qwen, Mistral,
 *     DeepSeek, Nemotron, …). Applied for the `nvidia` provider only.
 *
 * Exact rows last re-verified 2026-11-09 against models.dev, the live
 * `https://opencode.ai/inference/v1/models` endpoint, and the 9Router mirror
 * `~/.9router/model-catalog-raw.json` (synced 2026-11-08).
 *
 * Effort ladders ({@link CuratedCaps.efforts}) come from the live OpenCode
 * catalog's per-model `capabilities.reasoning.effort` arrays (fetched
 * 2026-11-09; `none`→`off`, Codexa does not offer `minimal`) and, for the
 * family rows, from OpenRouter's live `/models` `supported_efforts` per family.
 * A provider that reports its own effort list always wins these rows.
 */
import type { ReasoningEffort } from '@shared/settings'

/** Capabilities a curated row may assert. All optional: absent = "no opinion". */
export interface CuratedCaps {
  /** Accepts image input. */
  vision?: boolean
  /** Supports reasoning/thinking effort. */
  reasoning?: boolean
  /** Context window in tokens. */
  contextWindow?: number
  /** Max single-response output tokens. */
  maxOutputTokens?: number
  /** Accepts audio input. */
  audio?: boolean
  /** Accepts video input. */
  video?: boolean
  /**
   * Effort levels the model accepts (Codexa vocabulary; `off` first when the
   * model can disable reasoning). Assert from live catalog data where possible.
   * `[]` asserts EXPLICITLY that no effort selection exists (toggle-only
   * thinking) so the UI hides the control instead of sending a level the model
   * would reject; an absent field means "no opinion, fall back".
   */
  efforts?: ReasoningEffort[]
}

/**
 * EXACT capability rows for the OpenCode inference catalog — one entry per
 * model id, keyed by the id the endpoint returns (bare, e.g.
 * `muse-spark-1.3-contributor-free`).
 *
 * Source: models.dev (the catalog the OpenCode CLI itself serves — provider
 * `opencode`, re-synced 2026-11-09), cross-checked against the 9Router
 * gateway's mirror (`~/.9router/model-catalog-raw.json`, provider `opencode`,
 * synced 2026-11-08) and the live `https://opencode.ai/inference/v1/models`
 * endpoint the same day: context window, reasoning flag and input modalities
 * agree on every model, so these rows are the catalog's own numbers.
 *
 * Every field is asserted per model (the negative ones included), so a model
 * card can say "text-only, no reasoning" instead of "unknown".
 */
const OPENCODE_EXACT: Record<string, CuratedCaps> = {
  'beam-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'big-pickle': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 200_000, efforts: [] },
  'cat-jam-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_048_576 },
  'claude-3-5-haiku': { vision: true, audio: false, video: false, reasoning: false, contextWindow: 200_000 },
  'claude-fable-5': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'claude-fable-5-1': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'claude-haiku-4-5': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 200_000 },
  'claude-haiku-5-5': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'claude-opus-4-1': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 200_000 },
  'claude-opus-4-5': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 200_000, efforts: ['low', 'medium', 'high'] },
  'claude-opus-4-6': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'max'] },
  'claude-opus-4-7': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'claude-opus-4-8': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'claude-opus-5': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'claude-opus-5-5': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'claude-sonnet-4': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_000_000 },
  'claude-sonnet-4-5': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_000_000 },
  'claude-sonnet-4-6': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'max'] },
  'claude-sonnet-5': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'claude-sonnet-5-5': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'crouton-alpha-free': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'deepseek-v4-flash': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_000_000 },
  'deepseek-v4-flash-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 200_000 },
  'deepseek-v4-flash-vision-exp': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_000_000 },
  'deepseek-v4-pro': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['high', 'max'] },
  'deepseek-v4.1-flash': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'high', 'max'] },
  'deepseek-v4.1-flash-free': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 200_000, efforts: ['low', 'high', 'max'] },
  'exo-free': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_048_576 },
  'fledge-alpha-free': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_048_576 },
  'flint-40b-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 262_144, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  // Frantic Ferret Free — stealth reasoning model, released 2026-11-08
  // (models.dev + live inference endpoint agree): 1M ctx, 270K out,
  // text+image+video+PDF in.
  'frantic-ferret-free': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_048_576 },
  'gemini-3-flash': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576 },
  'gemini-3-pro': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576 },
  'gemini-3.1-pro': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576 },
  'gemini-3.5-flash': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high'] },
  'gemini-3.5-flash-lite': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high'] },
  'gemini-3.6-flash': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high'] },
  'gemini-3.7-flash': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high'] },
  'gemini-3.8-flash': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high'] },
  'gemini-4-argon': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high'] },
  'glm-4.6': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 204_800 },
  'glm-4.7': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 204_800 },
  'glm-4.7-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 204_800 },
  'glm-5': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 204_800, efforts: [] },
  'glm-5-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 204_800 },
  'glm-5.1': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 204_800, efforts: [] },
  'glm-5.2': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['high', 'max'] },
  'glm-5.3': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'high', 'max'] },
  'glm-5.3-flash': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'high', 'max'] },
  'glm-5.3-flash-free': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 200_000, efforts: ['low', 'high', 'max'] },
  'gpt-5': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 400_000, efforts: ['low', 'medium', 'high'] },
  'gpt-5-codex': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 400_000, efforts: ['low', 'medium', 'high'] },
  'gpt-5-nano': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 400_000, efforts: ['low', 'medium', 'high'] },
  'gpt-5.1': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 400_000, efforts: ['off', 'low', 'medium', 'high'] },
  'gpt-5.1-codex': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 400_000, efforts: ['low', 'medium', 'high'] },
  'gpt-5.1-codex-max': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 400_000, efforts: ['low', 'medium', 'high', 'xhigh'] },
  'gpt-5.1-codex-mini': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 400_000, efforts: ['low', 'medium', 'high'] },
  'gpt-5.2': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 400_000, efforts: ['off', 'low', 'medium', 'high', 'xhigh'] },
  'gpt-5.2-codex': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 400_000, efforts: ['low', 'medium', 'high', 'xhigh'] },
  'gpt-5.3-codex': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 400_000, efforts: ['off', 'low', 'medium', 'high', 'xhigh'] },
  'gpt-5.3-codex-spark': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 128_000, efforts: ['low', 'medium', 'high', 'xhigh'] },
  'gpt-5.4': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_050_000, efforts: ['off', 'low', 'medium', 'high', 'xhigh'] },
  'gpt-5.4-mini': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 400_000, efforts: ['off', 'low', 'medium', 'high', 'xhigh'] },
  'gpt-5.4-nano': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 400_000, efforts: ['off', 'low', 'medium', 'high', 'xhigh'] },
  'gpt-5.4-pro': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_050_000, efforts: ['medium', 'high', 'xhigh'] },
  'gpt-5.5': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_050_000, efforts: ['off', 'low', 'medium', 'high', 'xhigh'] },
  'gpt-5.5-pro': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_050_000, efforts: ['medium', 'high', 'xhigh'] },
  'gpt-5.6-luna': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_050_000, efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'] },
  'gpt-5.6-sol': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_050_000, efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'] },
  'gpt-5.6-terra': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_050_000, efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'] },
  'gpt-6-astra': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_050_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'gpt-6-luna': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_050_000, efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'] },
  'gpt-6-sol': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_050_000, efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'] },
  'gpt-6.1-sol': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_050_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'grok-4.5': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 500_000, efforts: ['low', 'medium', 'high'] },
  'grok-4.6': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 500_000, efforts: ['low', 'medium', 'high', 'xhigh'] },
  'grok-4.7': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 500_000, efforts: ['low', 'medium', 'high', 'xhigh'] },
  'grok-build-0.1': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 256_000, efforts: [] },
  'grok-code': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 256_000 },
  'hy3-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 190_000 },
  'hy3-preview-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 256_000 },
  // Hy4 flash Free — Tencent's lower-cost Hy4 tier (canonical tencent/hy4-flash),
  // released 2026-11-16. Live inference catalog: text + image in, 1M ctx,
  // reasoning with effort none→off / high.
  'hy4-flash-free': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_048_576, efforts: ['off', 'high'] },
  // Iceman Free — stealth reasoning model, released 2026-11-06 (models.dev +
  // live endpoint + gateway mirror all agree): text-only, 262K ctx / 131K out.
  'iceman-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 262_144 },
  // Inkling 2 Small Free (Thinking Machines, 2026-11-05): 594B total / 17B active
  // MoE, text+image in, 1M ctx / 131K out, variable effort.
  'inkling-2-small-free': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_048_576, efforts: ['off', 'low', 'medium', 'high', 'max'] },
  'kimi-k2': { vision: false, audio: false, video: false, reasoning: false, contextWindow: 262_144 },
  'kimi-k2-thinking': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 262_144 },
  'kimi-k2.5': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 262_144, efforts: [] },
  'kimi-k2.5-free': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 262_144 },
  'kimi-k2.6': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 262_144, efforts: [] },
  'kimi-k2.7-code': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 262_144, efforts: [] },
  'kimi-k3': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'high', 'max'] },
  'laguna-s-2.1-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 256_000 },
  'ling-2.6-flash-free': { vision: false, audio: false, video: false, reasoning: false, contextWindow: 262_100 },
  'ling-3.0-flash-fin-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 262_144 },
  'ling-3.0-flash-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 262_144 },
  'ling-3.0-tiny-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 262_144 },
  'ling-3.1-flash-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 262_144 },
  'll-alpha-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 262_144 },
  'longcat-2.0-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_000_000 },
  'longcat-2.5-preview-free': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_000_000 },
  'mimo-v2-flash-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 262_144 },
  'mimo-v2-omni-free': { vision: true, audio: true, video: false, reasoning: true, contextWindow: 262_144 },
  'mimo-v2-pro-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_048_576 },
  'mimo-v2.5-free': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 200_000 },
  'mimo-v2.6-flash-free': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 200_000 },
  'minimax-m2.1': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 204_800 },
  'minimax-m2.1-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 204_800 },
  'minimax-m2.5': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 204_800 },
  'minimax-m2.5-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 204_800 },
  'minimax-m2.7': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 204_800, efforts: [] },
  'minimax-m3': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 512_000, efforts: [] },
  'minimax-m3-free': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 200_000 },
  'minimax-m3.1-flash-free': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_000_000 },
  'mistral-large-4': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 524_288, efforts: ['off', 'high'] },
  'muse-spark-1.2': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh'] },
  'muse-spark-1.2-contributor-free': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576 },
  'muse-spark-1.3': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh'] },
  'muse-spark-1.3-contributor-free': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576 },
  'muse-wonder-1.0': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'nemotron-3-super-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 204_800 },
  'nemotron-3-ultra-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_000_000 },
  'nemotron-3.5-lightning-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 262_144, efforts: [] },
  'nemotron-3.5-super-vl-free': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_048_576, efforts: ['off', 'low', 'medium', 'high', 'xhigh'] },
  'north-mini-code-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 256_000 },
  'pulse-alpha-free': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_048_576 },
  'qwen3-coder': { vision: false, audio: false, video: false, reasoning: false, contextWindow: 262_144 },
  'qwen3.5-plus': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 262_144 },
  'qwen3.6-plus': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 262_144 },
  'qwen3.6-plus-free': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 262_144 },
  'qwen3.8-flash': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'xhigh'] },
  'qwen3.8-max': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 262_144, efforts: ['low', 'medium', 'xhigh'] },
  'ring-2.6-1t-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 262_000 },
  'space-bunny-free': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_048_576 },
  'step-5-preview-free': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'high'] },
  // Tidepool Alpha Free — stealth reasoning model, free for a limited time
  // (live OpenCode endpoint + 9Router mirror, 2026-11-18: text-only, 1M ctx,
  // 131K out, reasoning; the endpoint's 'minimal' effort is not offered by Codexa).
  'tidepool-alpha-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'trinity-large-preview-free': { vision: false, audio: false, video: false, reasoning: false, contextWindow: 131_072 },
  'x-preview-f-free': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_000_000 },
}

/**
 * EXACT capability rows for the OpenCode "go" tier — a SEPARATE catalog, kept
 * as its own table because a few ids carry a different window there
 * (`qwen3.8-max` 1M here vs 262 144 in the main catalog, `minimax-m3` 1M vs
 * 512 000). Source: models.dev, provider `opencode-go`.
 */
const OPENCODE_GO_EXACT: Record<string, CuratedCaps> = {
  'beam-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'cat-jam-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_048_576 },
  // Crouton Alpha Free is also served on the go tier (models.dev provider
  // `opencode-go`, cost 0, released 2026-11-03) — same specs as the main catalog.
  'crouton-alpha-free': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'claude-haiku-5-5': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'deepseek-v4-pro': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['high', 'max'] },
  'deepseek-v4.1-flash': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'high', 'max'] },
  'gemini-4-argon': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high'] },
  'gemini-4-argon-contributor': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high'] },
  'glm-5.2': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['high', 'max'] },
  'glm-5.3': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'high', 'max'] },
  'glm-5.3-flash': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'high', 'max'] },
  'gpt-5.6-luna': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_050_000, efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'] },
  'gpt-6-luna': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_050_000, efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'] },
  'grok-4.7': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 500_000, efforts: ['low', 'medium', 'high', 'xhigh'] },
  'hy3': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 256_000 },
  'hy4': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_048_576, efforts: ['off', 'low', 'high'] },
  'hy4-preview': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_024_000 },
  'iceman-contributor-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 262_144 },
  'kimi-k2.7-code': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 262_144, efforts: [] },
  'kimi-k3': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'high', 'max'] },
  'kimi-k3.1-pro': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['off', 'low', 'high', 'max'] },
  'longcat-2.0': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_000_000 },
  'longcat-2.5-preview-free': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_000_000 },
  'mimo-v2.5': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_000_000 },
  'mimo-v2.5-pro': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_048_576 },
  'mimo-v2.6-flash': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576 },
  'mimo-v2.6-pro': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576 },
  'minimax-m2.7': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 204_800, efforts: [] },
  'minimax-m3': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_000_000, efforts: [] },
  'minimax-m3.1-flash': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_000_000 },
  'minimax-m3.1-flash-free': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_000_000 },
  'muse-spark-1.2-contributor': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh'] },
  'muse-spark-1.3-contributor': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh'] },
  'qwen3.7-plus': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_000_000 },
  'qwen3.8-flash': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'xhigh'] },
  'qwen3.8-max': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'xhigh'] },
  'space-bunny': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_048_576 },
  'step-5-preview': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'high'] },
  'step-5-preview-free': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'high'] },
}

/**
 * EXACT capability rows for the OpenCode FREE tier as the 9Router gateway
 * actually serves it — the gateway's OWN report for every `oc/<id>` it routes
 * to OpenCode. Re-verified 2026-11-09 against BOTH the gateway mirror
 * `~/.9router/model-catalog-raw.json` (provider `opencode`, `c`=window,
 * `o`=max output, `r`=reasoning, `i`=input modalities; synced 2026-11-08)
 * AND the live `https://opencode.ai/inference/v1/models` endpoint. Where the
 * gateway mirror and the catalog disagree the MIRROR wins for `oc/` ids —
 * it is the endpoint that actually serves them.
 *
 * Why a third table: the gateway enforces its own caps on the free tier, and
 * they are often TIGHTER than the catalog's advertised window (`beam-free`
 * serves 1M on the catalog AND the gateway today, but the free-tier WINDOW the
 * gateway reports can change per sync — `deepseek-v4.1-flash-free` was 330 000
 * in an earlier sync and is 200 000 now). Sizing a request from the catalog
 * instead of the endpoint that serves it is how a 1M-window model ends up
 * hard-400ing at 128K — so the row has to describe the ENDPOINT, not just
 * the model. The gateway still reports these itself, so this table is the
 * fallback for when it does not. `oc/` ids the gateway no longer serves are
 * REMOVED rather than left to rot — a stale row pins a cap that no longer
 * exists (`jev-1.13-free` was dropped 2026-11-09 for that reason).
 */
const ROUTER_EXACT: Record<string, CuratedCaps> = {
  'beam-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'big-pickle': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 200_000, efforts: [] },
  'crouton-alpha-free': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'deepseek-v4-flash-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 200_000 },
  'deepseek-v4.1-flash-free': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 200_000, efforts: ['low', 'high', 'max'] },
  'flint-40b-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 262_144, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'glm-5.3-flash-free': { vision: true, audio: false, video: true, reasoning: true, contextWindow: 200_000, efforts: ['low', 'high', 'max'] },
  // Re-verified 2026-11-09: the gateway mirror reports 200 000 (was 1_048_576),
  // matching the catalog — the gateway no longer runs the 1M window.
  'mimo-v2.6-flash-free': { vision: true, audio: true, video: true, reasoning: true, contextWindow: 200_000 },
  // Re-verified 2026-11-09: the gateway mirror reports 1_000_000 (was 128_000).
  'nemotron-3-ultra-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 1_000_000 },
  // Iceman Free joined the free tier 2026-11-06 (262K ctx, text-only) — the
  // gateway mirror reports it, so the row belongs here too.
  'iceman-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 262_144 },
  // Nemotron 3.5 Lightning Free — 262K ctx, fills to the max_tokens cap (262144).
  'nemotron-3.5-lightning-free': { vision: false, audio: false, video: false, reasoning: true, contextWindow: 262_144, efforts: [] },
  // Inkling 2 Small Free — the gateway lists it (image in, 1M ctx).
  'inkling-2-small-free': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_048_576, efforts: ['off', 'low', 'medium', 'high', 'max'] },
  'nemotron-3.5-super-vl-free': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_048_576, efforts: ['off', 'low', 'medium', 'high', 'xhigh'] },
  'pulse-alpha-free': { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_048_576 },
}

/**
 * Routing prefixes the OpenCode catalogs are exposed under:
 *   `oc/`          — the 9Router gateway's OpenCode free tier (its OWN caps —
 *                    see ROUTER_EXACT)
 *   `opencode/`    — OpenCode's own config format (`opencode/<id>`)
 *   `opencode-go/` — the "go" tier (its own catalog — see OPENCODE_GO_EXACT)
 *   `ocz/`         — OpenCode Zen
 * The 9Router gateway also names models `provider:model`, so `:` counts too.
 * `opencode-go` is listed BEFORE `opencode` so the longer prefix wins.
 */
const OPENCODE_ROUTE = /^(opencode-go|opencode|oc|ocz)[\/:](.+)$/

/**
 * The EXACT row for a model id, or `undefined` when the id is not an OpenCode
 * model.
 *
 * A ROUTED id always resolves against the catalog that serves it, on any
 * provider type:
 *   `oc/<id>`          → the 9Router gateway's own free-tier caps
 *   `opencode-go/<id>` → the "go" catalog
 *   `opencode/<id>`,
 *   `ocz/<id>`         → the OpenCode catalog
 * A BARE id resolves against the OpenCode catalog for the `opencode` provider,
 * whose endpoint serves exactly these models; for every other provider a bare
 * id stays with the family tables (it may be a different model entirely).
 */
export function exactOpenCodeCaps(
  model: string,
  type: 'nvidia' | 'opencode' | 'custom'
): CuratedCaps | undefined {
  const route = exactOpenCodeCapsWithRoute(model, type)
  return route?.caps
}

/**
 * The exact row AND which catalog it came from. `routed` is true when the id
 * carried an explicit prefix (`oc/`, `opencode-go/`, `opencode/`, `ocz/`,
 * including the `provider:model` form), meaning the row describes the ENDPOINT
 * that serves it and must outrank provider-reported metadata (the gateway sets
 * its own caps). A BARE id on the `opencode` provider describes the model, not
 * a separately-capped endpoint — so the endpoint's own reported numbers win and
 * the row is only a fallback for fields it doesn't report.
 */
export function exactOpenCodeCapsWithRoute(
  model: string,
  type: 'nvidia' | 'opencode' | 'custom'
): { caps: CuratedCaps; routed: boolean } | undefined {
  const id = model.toLowerCase()
  const routed = id.match(OPENCODE_ROUTE)
  if (routed) {
    const [, prefix, bare] = routed
    if (prefix === 'oc') {
      // The gateway's own caps first; the catalog row covers the models the
      // gateway does not list (older/paid ids) so nothing falls to a guess.
      const caps = ROUTER_EXACT[bare!] ?? OPENCODE_EXACT[bare!]
      return caps ? { caps, routed: true } : undefined
    }
    const tier = prefix === 'opencode-go' ? OPENCODE_GO_EXACT : OPENCODE_EXACT
    const caps = tier[bare!]
    return caps ? { caps, routed: true } : undefined
  }
  if (type === 'opencode') {
    const caps = OPENCODE_EXACT[id]
    return caps ? { caps, routed: false } : undefined
  }
  return undefined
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
  // ═══ 9Router / OpenCode Zen open models (oc/*, opencode-go/*, ocz/*, bare inference ids) ═════════
  // Values come from the 9Router catalog (`~/.9router/model-catalog-raw.json`,
  // provider "opencode", synced 2026-11-08) and the live
  // `https://opencode.ai/inference/v1/models` endpoint (2026-11-09). These rows
  // remain the answer for the `oc/` gateway tier (whose caps the gateway sets,
  // not OpenCode) and for proxies that strip metadata; the opencode endpoint
  // itself now advertises limit/modalities/reasoning/cost, which are honored
  // ahead of this block. Matched against
  // lowercased ids with any provider prefix included ("oc/...",
  // "opencode/...", or bare), so patterns hit
  // the bare family substring. First-defined-wins per field — specifics first.
  { match: /muse-wonder/, caps: { vision: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] } },
  { match: /muse-spark/, caps: { vision: true, audio: true, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh'] } },
  { match: /longcat-2\.5/, caps: { vision: true, reasoning: true, contextWindow: 1_000_000 } },
  { match: /longcat/, caps: { reasoning: true, contextWindow: 1_000_000 } },
  { match: /space-bunny/, caps: { vision: true, video: true, reasoning: true, contextWindow: 1_048_576 } },
  { match: /fledge-alpha/, caps: { vision: true, reasoning: true, contextWindow: 1_048_576 } },
  { match: /x-preview-f/, caps: { vision: true, video: true, reasoning: true, contextWindow: 1_000_000 } },
  // exo / step-5 — newer opencode-zen free families (models.dev, 2026-10-10).
  { match: /exo/, caps: { vision: true, reasoning: true, contextWindow: 1_048_576 } },
  { match: /step-5/, caps: { vision: true, video: true, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'high'] } },
  // Stealth free families added 2026-11-03…2026-11-08 (models.dev release_date).
  // Crouton Alpha/Frantic Ferret are the same shape: 1M ctx / 270K out,
  // text+image+video+PDF, reasoning. Inkling 2 Small and Iceman are 1M/262K
  // respectively; inkling is image-capable, iceman is text-only.
  { match: /crouton-alpha|frantic-ferret/, caps: { vision: true, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] } },
  { match: /inkling-2-small/, caps: { vision: true, reasoning: true, contextWindow: 1_048_576, efforts: ['off', 'low', 'medium', 'high', 'max'] } },
  { match: /iceman/, caps: { reasoning: true, contextWindow: 262_144, efforts: [] } },
  { match: /deepseek-v4-flash-free/, caps: { reasoning: true, contextWindow: 200_000 } },
  { match: /deepseek-v4\.1-flash|deepseek-v4-flash-vision-exp/, caps: { vision: true, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'high', 'max'] } },
  { match: /deepseek-v4/, caps: { reasoning: true, contextWindow: 1_000_000, efforts: ['high', 'max'] } },
  // models.dev / the live catalog list effort for GLM-5.2/5.3 (2026-11-09) —
  // reasoning:false was stale for these; enrichment only (provider metadata wins).
  { match: /glm-5\.3-flash/, caps: { vision: true, video: true, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'high', 'max'] } },
  { match: /glm-?5\.[23]/, caps: { reasoning: true, contextWindow: 1_000_000, efforts: ['high', 'max'] } },
  { match: /glm/, caps: { reasoning: false, contextWindow: 204_800 } },
  { match: /kimi-k3/, caps: { vision: true, video: true, reasoning: true, contextWindow: 1_048_576, efforts: ['low', 'high', 'max'] } },
  { match: /kimi-k2\.(5|6)|kimi-k2\.7/, caps: { vision: true, video: true, reasoning: true, contextWindow: 262_144, efforts: [] } },
  { match: /kimi-k2/, caps: { reasoning: true, contextWindow: 262_144, efforts: [] } },
  { match: /mimo-v2-pro-free/, caps: { reasoning: true, contextWindow: 1_048_576 } },
  { match: /mimo-v2\.[56]-flash-free|mimo-v2\.5-free/, caps: { vision: true, audio: true, video: true, reasoning: true, contextWindow: 200_000 } },
  { match: /mimo-v2-omni/, caps: { vision: true, audio: true, reasoning: true, contextWindow: 262_144 } },
  { match: /mimo-v2/, caps: { reasoning: true, contextWindow: 262_144, efforts: [] } },
  { match: /minimax-?m3-free/, caps: { vision: true, video: true, reasoning: true, contextWindow: 200_000 } },
  { match: /minimax-?m3/, caps: { vision: true, video: true, reasoning: true, contextWindow: 512_000, efforts: [] } },
  { match: /minimax/, caps: { reasoning: true, contextWindow: 204_800 } },
  { match: /nemotron-?3\.5-lightning/, caps: { reasoning: true, contextWindow: 262_144, efforts: [] } },
  { match: /nemotron-?3-ultra/, caps: { reasoning: true, contextWindow: 1_000_000 } },
  { match: /nemotron-?3-super/, caps: { reasoning: true, contextWindow: 204_800 } },
  // ling-2.6-flash-free is TEXT-ONLY with no reasoning mode (models.dev) — the
  // ling-3.x row asserts reasoning, so this specific row must come first to leave
  // reasoning untouched. Its window is 262,100, not 262,144.
  { match: /ling-2\.6/, caps: { contextWindow: 262_100 } },
  { match: /ling-3/, caps: { reasoning: true, contextWindow: 262_144 } },
  { match: /trinity-large-preview/, caps: { contextWindow: 131_072 } },
  { match: /laguna/, caps: { reasoning: true, contextWindow: 256_000 } },
  { match: /grok-4\.[67]|grok-4-[67]/, caps: { vision: true, reasoning: true, contextWindow: 500_000, efforts: ['low', 'medium', 'high', 'xhigh'] } },
  // grok-code is TEXT-ONLY (models.dev); grok-build-0.1 accepts images.
  { match: /grok-code/, caps: { reasoning: true, contextWindow: 256_000, efforts: [] } },
  { match: /grok-build/, caps: { vision: true, reasoning: true, contextWindow: 256_000, efforts: [] } },
  { match: /qwen3\.8-flash/, caps: { vision: true, video: true, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'xhigh'] } },
  { match: /qwen3\.8-max/, caps: { vision: true, video: true, reasoning: true, contextWindow: 262_144, efforts: ['low', 'medium', 'xhigh'] } },
  { match: /qwen3\.[56]|qwen3-coder/, caps: { vision: true, video: true, reasoning: true, contextWindow: 262_144 } },
  { match: /big-pickle/, caps: { reasoning: true, contextWindow: 200_000, efforts: [] } },
  { match: /hy3-free/, caps: { reasoning: true, contextWindow: 190_000 } },
  { match: /hy3-preview/, caps: { reasoning: true, contextWindow: 256_000 } },
  { match: /hy4-flash/, caps: { vision: true, audio: false, video: false, reasoning: true, contextWindow: 1_048_576, efforts: ['off', 'high'] } },
  { match: /north-mini-code/, caps: { reasoning: true, contextWindow: 256_000 } },
  { match: /ring-2\.6/, caps: { reasoning: true, contextWindow: 262_000 } },
  { match: /union-alpha/, caps: { reasoning: true, contextWindow: 262_144 } },
  // ═══ GPT effort ladders (live OpenCode/OpenRouter catalogs, 2026-11-09) ════════
  // Specific → general; first-defined-wins per field, so these precede the
  // family rows. `off` is only asserted where members advertise `none`.
  { match: /gpt-?5\.1-codex-max/, caps: { vision: true, reasoning: true, contextWindow: 400_000, efforts: ['low', 'medium', 'high', 'xhigh'] } },
  { match: /gpt-?5\.1/, caps: { vision: true, reasoning: true, contextWindow: 400_000, efforts: ['off', 'low', 'medium', 'high'] } },
  { match: /gpt-?5\.6.*pro/, caps: { vision: true, reasoning: true, contextWindow: 1_000_000, efforts: ['medium', 'high', 'xhigh'] } },
  { match: /gpt-?5\.6/, caps: { vision: true, reasoning: true, contextWindow: 1_050_000, efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'] } },
  { match: /gpt-?5\.[45]-pro/, caps: { vision: true, reasoning: true, contextWindow: 1_000_000, efforts: ['medium', 'high', 'xhigh'] } },
  { match: /gpt-?5\.[45]/, caps: { vision: true, reasoning: true, contextWindow: 1_000_000, efforts: ['off', 'low', 'medium', 'high', 'xhigh'] } },
  { match: /gpt-?5\.3-codex-spark/, caps: { reasoning: true, contextWindow: 128_000, efforts: ['low', 'medium', 'high', 'xhigh'] } },
  { match: /gpt-?5\.(4-nano|4-mini|[23]-codex|5-codex|-codex)/, caps: { vision: true, reasoning: true, contextWindow: 400_000, efforts: ['low', 'medium', 'high', 'xhigh'] } },
  { match: /gpt-?5[.\-]?[4-9]/, caps: { vision: true, reasoning: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh'] } },
  { match: /gpt-?5/, caps: { vision: true, reasoning: true, contextWindow: 400_000, efforts: ['low', 'medium', 'high'] } },
  { match: /gpt-?6/, caps: { vision: true, reasoning: true, contextWindow: 1_050_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] } },
  // OpenAI GPT-4.1 / GPT-4o / o-series reasoners
  { match: /gpt-?4\.1/, caps: { vision: true, reasoning: false, contextWindow: 1_047_576, maxOutputTokens: 32_768 } },
  { match: /gpt-?4o|chatgpt-4o/, caps: { vision: true, reasoning: false, contextWindow: 128_000, maxOutputTokens: 16_384 } },
  { match: /(^|[/\-])o[134]([.\-]|$)/, caps: { vision: true, reasoning: true, contextWindow: 200_000, maxOutputTokens: 100_000 } },

  // ═══ Anthropic Claude (2024–2026) — all vision + extended-thinking ══════════
  // Claude 5 line (Sonnet 5 / Fable 5 / Mythos 5) — 1M context.
  { match: /claude-sonnet-4\b/, caps: { vision: true, reasoning: true, contextWindow: 1_000_000, maxOutputTokens: 64_000, efforts: ['low', 'medium', 'high'] } },
  { match: /claude-(sonnet|opus|haiku|fable|mythos)-5|claude-5/, caps: { vision: true, reasoning: true, contextWindow: 1_000_000, maxOutputTokens: 128_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] } },
  // Opus 4.6 / 4.7 / 4.8 (incl. "-thinking"/"-agentic" variants) — 1M context.
  { match: /claude-opus-4[.\-][6-9]/, caps: { vision: true, reasoning: true, contextWindow: 1_000_000, maxOutputTokens: 128_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] } },
  // Sonnet 4.5 — 1M context (GA long-context).
  { match: /claude-sonnet-4[.\-]5/, caps: { vision: true, reasoning: true, contextWindow: 1_000_000, maxOutputTokens: 64_000, efforts: ['low', 'medium', 'high'] } },
  // Opus 4.5 / Haiku 4.5 — 200K context.
  { match: /claude-(opus|haiku)-4[.\-]5/, caps: { vision: true, reasoning: true, contextWindow: 200_000, maxOutputTokens: 64_000, efforts: ['low', 'medium', 'high'] } },
  // Any other Claude 4.x (Opus/Sonnet/Haiku 4, 4.1–4.4) — 200K context.
  { match: /claude-(opus|sonnet|haiku)-4|claude-4/, caps: { vision: true, reasoning: true, contextWindow: 200_000, maxOutputTokens: 64_000, efforts: ['low', 'medium', 'high'] } },
  // Claude 3.7 / 3.5 — 200K context.
  { match: /claude-3[.\-]7/, caps: { vision: true, reasoning: true, contextWindow: 200_000, maxOutputTokens: 64_000, efforts: ['low', 'medium', 'high'] } },
  { match: /claude-3[.\-]5/, caps: { vision: true, reasoning: false, contextWindow: 200_000, maxOutputTokens: 8_192 } },

  // ═══ Google Gemini 1.5–3.x — multimodal + thinking ═══════════════════════════
  // Gemini 3.5 Pro — 2M context (Deep Think).
  { match: /gemini-3[.\-]5-pro/, caps: { vision: true, reasoning: true, contextWindow: 2_000_000, maxOutputTokens: 65_536, efforts: ['low', 'medium', 'high'] } },
  // Gemini 3 Pro / 3.1 Pro / 3 Flash / 3.5 Flash — 1M context.
  { match: /gemini-3/, caps: { vision: true, reasoning: true, contextWindow: 1_000_000, maxOutputTokens: 65_536, efforts: ['low', 'medium', 'high'] } },
  // Gemini 2.5 Pro / Flash — 1M context, 65K output, thinking.
  { match: /gemini-2[.\-]5/, caps: { vision: true, reasoning: true, contextWindow: 1_048_576, maxOutputTokens: 65_536, efforts: ['low', 'medium', 'high'] } },
  // Gemini 2.0 / 1.5 — 1M–2M context.
  { match: /gemini-1[.\-]5-pro/, caps: { vision: true, reasoning: false, contextWindow: 2_097_152, maxOutputTokens: 8_192 } },
  { match: /gemini-(2[.\-]0|1[.\-]5)/, caps: { vision: true, reasoning: false, contextWindow: 1_048_576, maxOutputTokens: 8_192 } },

  // ═══ xAI Grok 3/4.x — multimodal + reasoning ═════════════════════════════════
  // Grok 4 Fast / 4.1 Fast — 2M context (largest publicly available).
  { match: /grok-4.*fast/, caps: { vision: true, reasoning: true, contextWindow: 2_000_000, maxOutputTokens: 64_000 } },
  // Grok 4.3 — 1M context.
  { match: /grok-4[.\-]3/, caps: { vision: true, reasoning: true, contextWindow: 1_000_000, maxOutputTokens: 64_000 } },
  // Grok 4 / 4.1 / 4.2 — 256K context.
  { match: /grok-4/, caps: { vision: true, reasoning: true, contextWindow: 256_000, maxOutputTokens: 64_000, efforts: ['low', 'medium', 'high'] } },
  { match: /grok-3/, caps: { vision: false, reasoning: true, contextWindow: 131_072, maxOutputTokens: 32_768 } }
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
  { match: /qwq/, caps: { reasoning: true, contextWindow: 128_000, efforts: [] } },
  { match: /qwen-?[23]/, caps: { contextWindow: 128_000 } },

  // ── DeepSeek ─────────────────────────────────────────────────────────────────
  { match: /deepseek-(r1|reasoner)/, caps: { reasoning: true, contextWindow: 128_000, efforts: [] } },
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
export function curatedCapabilities(model: string, type: 'nvidia' | 'opencode' | 'custom' = 'nvidia'): CuratedCaps {
  const id = model.toLowerCase()
  const out: CuratedCaps = {}
  // EXACT OpenCode catalog rows first: they state every field for the model,
  // so a hit IS the answer and the family tables are not consulted for it.
  const exact = exactOpenCodeCaps(model, type)
  if (exact) return { ...exact }
  // FRONTIER (proprietary families + 9Router/OpenCode-Zen oc/* rows) applies to
  // EVERY provider type — a Claude/GPT/Gemini or oc/* model served over a
  // metadata-less proxy still gets correct vision/reasoning/context. The
  // NVIDIA-scoped CURATED table (open families) is added only for `nvidia`.
  // Both `custom` and `opencode` are fetched-first endpoints, so they share the
  // FRONTIER-only path. This is capability ENRICHMENT for models the
  // provider ALREADY returned; it never fabricates a model's existence, and a
  // provider-reported value (Layer 1 in resolve.ts) always wins over it.
  const rows = type === 'nvidia' ? [...FRONTIER, ...CURATED] : FRONTIER
  for (const { match, caps } of rows) {
    if (!match.test(id)) continue
    if (out.vision === undefined && caps.vision !== undefined) out.vision = caps.vision
    if (out.reasoning === undefined && caps.reasoning !== undefined) out.reasoning = caps.reasoning
    if (out.contextWindow === undefined && caps.contextWindow !== undefined) out.contextWindow = caps.contextWindow
    if (out.maxOutputTokens === undefined && caps.maxOutputTokens !== undefined) out.maxOutputTokens = caps.maxOutputTokens
    if (out.audio === undefined && caps.audio !== undefined) out.audio = caps.audio
    if (out.video === undefined && caps.video !== undefined) out.video = caps.video
    if (out.efforts === undefined && caps.efforts !== undefined) out.efforts = caps.efforts
  }
  return out
}

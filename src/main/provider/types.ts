/**
 * Internal OpenAI-compatible wire shapes for the provider domain. These model
 * just enough of the `/models` and `/chat/completions` (streaming) responses
 * that ProviderService needs — they are NOT part of the frozen contract and
 * stay private to this folder.
 */

// ── /models ─────────────────────────────────────────────────────────────────
export interface OpenAIModel {
  id: string
  name?: string
  description?: string
  /**
   * Context window in tokens. Providers advertise it under several different
   * keys, so {@link import('./modelRegistry').readContextLength} probes all of
   * them (not just this canonical one). Kept optional here; a real value can
   * arrive via any of the aliases below.
   */
  context_length?: number
  /** vLLM (the most common self-/custom-hosted OpenAI server) reports the window
   *  here, NOT as `context_length`. */
  max_model_len?: number
  /** Alternate window keys seen across OpenAI-compatible servers/gateways. */
  context_window?: number
  max_context_length?: number
  max_context_window_tokens?: number
  /** Some gateways expose the input budget as the effective window. */
  max_input_tokens?: number
  /** Output token ceilings across OpenAI-compat / Gemini / Anthropic-bridge / vLLM / gateways. */
  max_output_tokens?: number
  max_completion_tokens?: number
  max_tokens?: number
  /** OpenRouter nests the routed provider's real window here in addition to the
   *  top-level `context_length`. */
  top_provider?: {
    context_length?: number
    max_completion_tokens?: number
  }
  /** OpenRouter: list of request params the model accepts (e.g. 'reasoning'). */
  supported_parameters?: string[]
  /** OpenRouter per-token pricing in USD (strings), used for cost tracking. */
  pricing?: {
    prompt?: string
    completion?: string
  }
  /**
   * OpenRouter's per-model `reasoning` object — the authoritative
   * description of which effort levels the model accepts. When present,
   * `supported_efforts` (a gateway-wide token set: none/minimal/low/medium/
   * high/xhigh/max, highest-first) is what the UI must offer; `mandatory`
   * means the model cannot disable reasoning at all.
   */
  reasoning?: {
    supported_efforts?: string[]
    default_effort?: string
    default_enabled?: boolean
    mandatory?: boolean
  }
  /** OpenRouter capability metadata (used to detect image/vision support). */
  architecture?: {
    modality?: string
    input_modalities?: string[]
    output_modalities?: string[]
  }
  /**
   * OpenCode's inference/zen catalog (and models.dev, which it mirrors)
   * advertises richer, NON-OpenAI-compatible keys:
   *   modalities.input  — e.g. ["text","image","video","audio","pdf"]
   *   limit.context     — context window in tokens
   *   limit.output      — max output tokens
   *   capabilities.reasoning.supported — boolean
   *   cost.input/output — USD per MILLION tokens (0 == free tier)
   * Probed alongside the OpenAI-style keys so an opencode-served model's card
   * shows the endpoint's OWN numbers instead of a curated guess.
   */
  modalities?: {
    input?: string[]
    output?: string[]
  }
  limit?: {
    context?: number
    output?: number
    input?: number
  }
  cost?: {
    input?: number
    output?: number
    cache_read?: number
    cache_write?: number
  }
  /** Provider-advertised capability flags (e.g. the tokenrouter/kiro proxy).
   *  When present, these are the provider's OWN signal and win over heuristics. */
  capabilities?: {
    thinking?: boolean
    agentic?: boolean
    vision?: boolean
    /** OpenCode/models.dev: `capabilities.reasoning`. `supported` gates the
     *  capability; `effort` (when present) lists the levels the model takes;
     *  `toggle` means thinking on/off only (no levels); `budget` means only a
     *  token budget is accepted (no effort selection). */
    reasoning?: { supported?: boolean; effort?: string[]; toggle?: boolean; budget?: { min?: number } } | boolean
    /** 9Router proxy: explicit `false` means the endpoint cannot honor ANY
     *  effort level for this model (its own clamp mangles unsupported tokens
     *  and the upstream rejects them) — hide the control and send nothing. */
    thinkingEffortSupported?: boolean
    /** 9Router proxy: `false` means thinking cannot be disabled (mandatory). */
    thinkingCanDisable?: boolean
  }
}

// ── /chat/completions streaming response (SSE chunks) ─────────────────────────
export interface ToolCallFunctionFragment {
  name?: string
  arguments?: string
}

export interface ToolCallFragment {
  index: number
  id?: string
  type?: string
  function?: ToolCallFunctionFragment
}

export interface ChatCompletionDelta {
  role?: string
  content?: string | null
  reasoning?: string | null
  reasoning_content?: string | null
  thinking?: string | null
  tool_calls?: ToolCallFragment[]
}

export interface ChatCompletionChoice {
  index?: number
  delta?: ChatCompletionDelta
  finish_reason?: string | null
}

export interface ChatCompletionUsage {
  prompt_tokens?: number
  completion_tokens?: number
  /** Responses-API / Anthropic-bridge / Gemini-compat aliases. */
  input_tokens?: number
  output_tokens?: number
  /** DeepSeek / Moonshot / gateway top-level prompt cache hit count. */
  prompt_cache_hit_tokens?: number
  cache_read_input_tokens?: number
  /** OpenAI: prompt-token breakdown, incl. tokens served from the prompt cache. */
  prompt_tokens_details?: { cached_tokens?: number }
  /** OpenAI: completion-token breakdown, incl. reasoning/thinking tokens. */
  completion_tokens_details?: { reasoning_tokens?: number }
  output_tokens_details?: { reasoning_tokens?: number }
}

export interface ChatCompletionChunk {
  choices?: ChatCompletionChoice[]
  usage?: ChatCompletionUsage | null
  /**
   * The model that produced this response.
   *
   * Every OpenAI-compatible server sends it, and it is the ONLY place the
   * SERVED model can be seen: the requested id travels in the request body,
   * but a gateway may answer with a different model entirely (free tiers
   * re-route under load). Read it so a silent swap is detectable — see
   * {@link import('../contracts').ProviderStreamEvent.servedModel}.
   */
  model?: string
  /**
   * MID-STREAM error. OpenAI-compatible gateways (OpenRouter and friends) report
   * an upstream failure that happens AFTER the 200 response by emitting a normal
   * SSE data frame carrying this object instead of a `choices` delta — often with
   * no `[DONE]` afterwards.
   *
   * It was not modelled here, so the reader ignored it and then yielded a plain
   * `stop`: a failed generation was reported to the orchestrator as a SUCCESSFUL
   * turn, keeping whatever partial text had streamed and discarding the reason.
   * `AnthropicStreamEvent` has always had this field and its reader has always
   * handled it — the OpenAI path was the asymmetric one.
   */
  error?: { message?: string; type?: string; code?: string | number } | null
}

// ── Anthropic Messages streaming (OpenRouter /v1/messages) ───────────────────
export interface AnthropicStreamEvent {
  type: string
  index?: number
  content_block?: { type?: string; id?: string; name?: string; input?: Record<string, unknown> }
  delta?: { type?: string; text?: string; thinking?: string; partial_json?: string; stop_reason?: string }
  usage?: AnthropicUsage
  message?: { usage?: AnthropicUsage; model?: string }
  error?: { message?: string }
}

/** Anthropic Messages usage block. `cache_*` fields appear when prompt caching
 *  is active; absent otherwise (capability degrades gracefully). */
export interface AnthropicUsage {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

export type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64' | 'url'; media_type?: string; data?: string; url?: string } }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | {
      type: 'tool_result'
      tool_use_id: string
      content: Array<{ type: 'text'; text: string } | { type: 'image'; source: { type: 'base64' | 'url'; media_type?: string; data?: string; url?: string } }>
      is_error?: boolean
    }

export interface AnthropicTool {
  name: string
  description?: string
  input_schema: Record<string, unknown>
}

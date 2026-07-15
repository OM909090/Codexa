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
  context_length?: number
  /** OpenRouter: list of request params the model accepts (e.g. 'reasoning'). */
  supported_parameters?: string[]
  /** OpenRouter per-token pricing in USD (strings), used for cost tracking. */
  pricing?: {
    prompt?: string
    completion?: string
  }
  /** OpenRouter capability metadata (used to detect image/vision support). */
  architecture?: {
    modality?: string
    input_modalities?: string[]
    output_modalities?: string[]
  }
}

export interface OpenAIModelsResponse {
  data?: OpenAIModel[]
}

// ── /chat/completions request ────────────────────────────────────────────────
export type WirePart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

/** OpenAI message content: a plain string or an array of multimodal parts. */
export type WireContent = string | WirePart[]

export interface ChatCompletionRequest {
  model: string
  max_tokens: number
  temperature: number
  messages: { role: string; content: WireContent }[]
  tools?: unknown[]
  stream: true
  stream_options?: { include_usage: boolean }
  reasoning?: { effort: string }
  [key: string]: unknown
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
  /** OpenAI: prompt-token breakdown, incl. tokens served from the prompt cache. */
  prompt_tokens_details?: { cached_tokens?: number }
  /** OpenAI: completion-token breakdown, incl. reasoning/thinking tokens. */
  completion_tokens_details?: { reasoning_tokens?: number }
}

export interface ChatCompletionChunk {
  choices?: ChatCompletionChoice[]
  usage?: ChatCompletionUsage | null
}

// ── Type guards ───────────────────────────────────────────────────────────────
export function isChatCompletionChunk(v: unknown): v is ChatCompletionChunk {
  return typeof v === 'object' && v !== null
}

// ── Anthropic Messages streaming (OpenRouter /v1/messages) ───────────────────
export interface AnthropicStreamEvent {
  type: string
  index?: number
  content_block?: { type?: string; id?: string; name?: string }
  delta?: { type?: string; text?: string; thinking?: string; partial_json?: string; stop_reason?: string }
  usage?: AnthropicUsage
  message?: { usage?: AnthropicUsage }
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

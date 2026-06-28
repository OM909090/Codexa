// Hand-rolled subset of the Anthropic Messages API wire format. Codexa speaks
// this shape internally (so the assistant's text is visible before any tool
// call) and points it at OpenRouter's /v1/messages endpoint.

export type Role = 'user' | 'assistant'

// ─── Model capability flags ─────────────────────────────────────────────────
// Text-first design: the Orchestrator checks these to decide whether image
// blocks are included in tool_result content sent to the LLM. When a model
// lacks vision, images are still emitted to the UI (AgentEvent) but the LLM
// only receives the text representation.

export interface ModelCapabilities {
  vision: boolean
  audio: boolean
  toolUse: boolean
  maxContextTokens: number
}

export interface TextBlock {
  type: 'text'
  text: string
}
export interface ToolUseBlock {
  type: 'tool_use'
  id: string
  name: string
  input: Record<string, unknown>
}
export interface ImageBlock {
  type: 'image'
  source: { type: 'base64'; media_type: 'image/png' | 'image/jpeg'; data: string }
}
export interface ToolResultBlock {
  type: 'tool_result'
  tool_use_id: string
  content: string | Array<TextBlock | ImageBlock>
  is_error?: boolean
}
export type ContentBlock = TextBlock | ToolUseBlock | ImageBlock | ToolResultBlock

export interface MessageParam {
  role: Role
  content: string | ContentBlock[]
}

export interface ToolDefinitionWire {
  name: string
  description: string
  input_schema: { type: 'object'; properties: Record<string, unknown>; required?: string[] }
}

export interface Usage {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

export type StopReason = 'end_turn' | 'max_tokens' | 'stop_sequence' | 'tool_use' | null

export interface MessageCreateParams {
  model: string
  max_tokens: number
  system?: string
  messages: MessageParam[]
  tools?: ToolDefinitionWire[]
  temperature?: number
  stream?: boolean
}

export interface AssistantMessage {
  id: string
  role: 'assistant'
  model: string
  content: Array<TextBlock | ToolUseBlock>
  stop_reason: StopReason
  usage: Usage
}

// ─── Raw SSE event shapes (Anthropic streaming) ─────────────────────────────
export interface TextDelta {
  type: 'text_delta'
  text: string
}
export interface InputJsonDelta {
  type: 'input_json_delta'
  partial_json: string
}

export type RawStreamEvent =
  | { type: 'message_start'; message: { id: string; model: string; usage: Usage } }
  | { type: 'content_block_start'; index: number; content_block: TextBlock | ToolUseBlock }
  | { type: 'content_block_delta'; index: number; delta: TextDelta | InputJsonDelta }
  | { type: 'content_block_stop'; index: number }
  | { type: 'message_delta'; delta: { stop_reason: StopReason; stop_sequence: string | null }; usage: Partial<Usage> }
  | { type: 'message_stop' }
  | { type: 'ping' }
  | { type: 'error'; error: { type: string; message: string } }

/** High-level events yielded by ProviderClient.streamMessage. */
export type ProviderStreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'tool_use_start'; index: number; id: string; name: string }
  | { type: 'tool_input_delta'; index: number; partialJson: string }
  | { type: 'message_stop'; message: AssistantMessage }
  | { type: 'error'; message: string }

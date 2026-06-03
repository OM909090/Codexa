/**
 * Consolidated type definitions — single source of truth for the codebase.
 *
 * This file eliminates type duplication across:
 *   - src/lib/agent/bus.ts (BusMessage)
 *   - src/stores/use-agent-store.ts (DisplayMessage)
 *   - src/lib/agent-toolbox.ts (ToolCallRequest, ToolCallResult)
 *   - src/lib/agent/registry/index.ts (ToolCallRequest duplicate)
 *   - src/lib/agent-engine.ts (EngineConfig)
 *   - src/lib/agent/subagent.ts (AgentConfig)
 *   - src/lib/agent/agent-types.ts (AgentStatus, TaskStatus)
 *   - src/lib/agent/orchestrator.ts (OrchestratorTaskStatus)
 *   - src/lib/providers.ts (StreamChunk, Provider, ProviderModel)
 */

// ═══════════════════════════════════════════════════════════════════════════
// 1. Message Types — Bus vs Display
// ═══════════════════════════════════════════════════════════════════════════

/**
 * IPC message for inter-agent communication via MessageBus.
 * Replaces `AgentMessage` from `src/lib/agent/bus.ts:6-14`.
 */
export interface BusMessage {
  id: string
  fromAgent: string
  toAgent: string | '*' // '*' = broadcast
  type: string
  payload: Record<string, unknown>
  timestamp: number
  replyTo?: string // message ID this is replying to
}

/**
 * UI display message for the agent chat panel.
 * Replaces `AgentMessage` from `src/stores/use-agent-store.ts:3-21`.
 */
export interface DisplayMessage {
  id: string
  role: 'user' | 'agent'
  content: string
  type: 'chat' | 'thinking' | 'code' | 'diff' | 'done' | 'tool_use'
  timestamp: number
  diff?: {
    path: string
    original: string
    modified: string
  }
  toolUse?: {
    name: string
    emoji: string
    args: string
    status: 'running' | 'success' | 'failed'
    result?: string
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. Tool Call Types
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Request to invoke a tool.
 * Consolidates duplicates from `src/lib/agent-toolbox.ts:24-28`
 * and `src/lib/agent/registry/index.ts:120-124`.
 */
export interface ToolCallRequest {
  id: string
  name: string
  arguments: Record<string, unknown>
}

/**
 * Result of a tool invocation.
 * Kept from `src/lib/agent-toolbox.ts:30-36`.
 */
export interface ToolCallResult {
  id: string
  name: string
  success: boolean
  content: string
  metadata?: Record<string, unknown>
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. Agent Configuration
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Provider/auth configuration for the agent engine.
 * Renamed from `AgentConfig` in `src/lib/agent-engine.ts:29-37` → `EngineConfig`.
 */
export interface EngineConfig {
  provider: string
  authMethod: 'api_key' | 'oauth'
  apiKeys: Record<string, string> // per-provider: { claude: "sk-...", openai: "sk-...", etc }
  oauthConfig: OAuthConfig | null
  model: string
  maxIterations?: number
  confirmationMode?: 'auto' | 'confirm'
}

/**
 * Runtime configuration for a SubAgent instance.
 * Kept from `src/lib/agent/subagent.ts:16-32` as `AgentConfig`.
 */
export interface AgentConfig {
  id: string
  role: string
  model: string
  maxSteps: number
  maxTokensPerStep: number
  stepTimeoutMs: number
  taskTimeoutMs: number
  allowedTools?: string[]
  forbiddenTools?: string[]
  confirmBeforeWrite: boolean
  parallelTools: boolean
  temperature: number
  // For SpecialistAgent: inject system prompt + tools at construction
  injectedSystemPrompt?: string
  injectedToolNames?: string[]
}

// ═══════════════════════════════════════════════════════════════════════════
// 4. Task & Agent Status Types
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Base task status used by SubAgent/Task.
 * Kept from `src/lib/agent/agent-types.ts:45`.
 */
export type TaskStatus = 'pending' | 'running' | 'done' | 'failed' | 'cancelled'

/**
 * Orchestrator-level task status with planning/executing phases.
 * From `src/lib/agent/orchestrator.ts:26`.
 */
export type OrchestratorTaskStatus =
  | 'pending'
  | 'planning'
  | 'executing'
  | 'completed'
  | 'failed'
  | 'cancelled'

/**
 * Agent lifecycle status.
 * Kept from `src/lib/agent/agent-types.ts:12`.
 */
export type AgentStatus =
  | 'idle'
  | 'thinking'
  | 'executing'
  | 'waiting'
  | 'done'
  | 'error'
  | 'cancelled'

// ═══════════════════════════════════════════════════════════════════════════
// 5. Provider & Streaming Types
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Re-exported from `src/lib/providers.ts:18-23`.
 */
export interface ProviderModel {
  id: string
  name: string
  contextWindow: number
  maxOutput: number
}

/**
 * Re-exported from `src/lib/providers.ts:25-46`.
 */
export interface Provider {
  id: string
  name: string
  description: string
  website: string
  authMethods: AuthMethod
  apiFormat: ApiFormat
  baseUrl: string
  defaultModel: string
  models: ProviderModel[]
  headers: (apiKey: string, oauthToken?: string) => Record<string, string>
  buildRequestBody: (
    model: string,
    messages: { role: string; content: string }[],
    tools: { name: string; description: string; input_schema: Record<string, unknown> }[],
    systemPrompt: string,
    stream: boolean,
    maxTokens: number,
  ) => Record<string, unknown>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  parseStreamChunk: (chunk: any) => StreamChunk
}

/**
 * Re-exported from `src/lib/providers.ts:48-55`.
 */
export interface StreamChunk {
  type: 'text' | 'tool_start' | 'tool_delta' | 'tool_end' | 'done'
  text?: string
  toolId?: string
  toolName?: string
  toolInput?: string
  finishReason?: string
}

/**
 * Re-exported from `src/lib/providers.ts:15`.
 */
export type AuthMethod = 'api_key' | 'oauth' | 'both'

/**
 * Re-exported from `src/lib/providers.ts:16`.
 */
export type ApiFormat = 'openai-compat' | 'claude-native' | 'gemini-native'

/**
 * Re-exported from `src/lib/providers.ts:364-379`.
 */
export interface OAuthConfig {
  provider: string
  grantType: 'api_key' | 'oauth_client' | 'service_account'
  apiKey?: string
  clientId?: string
  clientSecret?: string
  redirectUri?: string
  serviceAccountJson?: string
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
}

// ═══════════════════════════════════════════════════════════════════════════
// 6. Error Classification System
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Whether an error is transient (retryable), permanent, or unknown.
 */
export type ErrorClassification = 'transient' | 'permanent' | 'unknown'

/**
 * Machine-readable error code for programmatic handling.
 */
export type ErrorCode =
  | 'network_error'
  | 'rate_limit'
  | 'auth_error'
  | 'invalid_request'
  | 'server_error'
  | 'timeout'
  | 'tool_error'
  | 'validation_error'
  | 'permission_denied'
  | 'not_found'
  | 'unknown'

/**
 * Structured application error with classification and retry guidance.
 */
export interface AppError {
  message: string
  code: ErrorCode
  classification: ErrorClassification
  source?: string
  retryable: boolean
  cause?: unknown
}

// ═══════════════════════════════════════════════════════════════════════════
// 7. MessageBus Typed Event Map
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Typed payload map for MessageBus events.
 * Use with `BusMessage.type` to discriminate event payloads.
 *
 * Example:
 *   const msg: BusMessage = { type: 'task:assign', payload: { task } as MessageEventMap['task:assign'] }
 */
export interface MessageEventMap {
  'task:assign': { task: Task }
  'task:complete': { taskId: string; result: string }
  'task:failed': { taskId: string; error: string }
  'task:cancel': { taskId: string }
  'query:request': { question: string; queryId?: string }
  'query:response': { queryId?: string; answer: string }
  'guidance:send': { guidance: string }
  'agent:thought': { text: string }
  'agent:tool_call': { name: string; input: Record<string, unknown> }
  'agent:tool_result': { name: string; output: string; success: boolean }
  'agent:done': { result: string }
  'agent:error': { error: string }
  // FIX: explicit "no payload" sentinel for the `agent:ready` event in this
  // typed event map. `Record<string, never>` is exactly the same set of
  // values as `{}` but is unambiguous about intent (zero properties) and
  // satisfies @typescript-eslint/no-empty-object-type.
  'agent:ready': Record<string, never>
}

// ═══════════════════════════════════════════════════════════════════════════
// 8. Task Type (shared between SubAgent and Orchestrator)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Task assigned to a SubAgent.
 * Kept from `src/lib/agent/subagent.ts:34-50` and `src/lib/agent/agent-types.ts:47-63`.
 */
export interface Task {
  id: string
  sessionId: string
  parentTaskId?: string
  title: string
  description: string
  context?: Record<string, unknown>
  priority: 'low' | 'normal' | 'high' | 'critical'
  assignedTo?: string
  dependsOn: string[]
  createdAt: number
  startedAt?: number
  completedAt?: number
  status: TaskStatus
  result?: string
  error?: string
}

// ═══════════════════════════════════════════════════════════════════════════
// 9. UI Store Types
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Todo item for tracking agent work steps.
 * From `src/stores/use-agent-store.ts:23-28`.
 */
export interface TodoItem {
  id: string
  description: string
  toolName: string
  status: 'pending' | 'running' | 'completed' | 'failed'
}

/**
 * SubAgent state for UI display.
 * From `src/stores/use-agent-store.ts:30-38`.
 */
export interface SubAgentState {
  id: string
  role: string
  status: 'idle' | 'thinking' | 'executing' | 'waiting' | 'done' | 'error' | 'cancelled'
  taskTitle?: string
  currentStep?: string
  lastThought?: string
  lastTool?: string
}

/**
 * High-level agent panel state.
 * From `src/stores/use-agent-store.ts:40`.
 */
export type AgentState = 'idle' | 'thinking' | 'generating' | 'applying' | 'done'

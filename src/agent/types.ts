// src/agent/types.ts
// ALL types for the agent system. Import from here, never redefine.

import { z } from 'zod'

// ─── AGENT IDENTITY ──────────────────────────────────────────────────────────

export type AgentRole =
  | 'orchestrator'
  | 'subagent'
  | 'specialist'

export type AgentStatus =
  | 'idle'
  | 'thinking'
  | 'tool_calling'
  | 'waiting'
  | 'done'
  | 'error'
  | 'cancelled'

export interface AgentIdentity {
  id: string
  name: string
  role: AgentRole
  model: string
  capabilities: string[]
  parentId: string | null
  createdAt: number
}

// ─── MESSAGES ────────────────────────────────────────────────────────────────

export type MessageType =
  | 'task_assign'
  | 'task_result'
  | 'task_error'
  | 'status_update'
  | 'ask_question'
  | 'provide_context'
  | 'cancel'
  | 'broadcast'
  | 'peer_request'
  | 'peer_response'

export interface AgentMessage {
  id: string
  type: MessageType
  fromAgentId: string
  toAgentId: string | 'broadcast'
  conversationId: string
  payload: unknown
  timestamp: number
  replyToMessageId?: string
}

export interface TaskAssignPayload {
  task: string
  context: string
  tools: string[]
  maxSteps: number
  timeoutMs: number
}

export interface TaskResultPayload {
  result: string
  filesWritten: string[]
  toolCallCount: number
  durationMs: number
}

export interface TaskErrorPayload {
  error: string
  step: number
  toolName?: string
  recoverable: boolean
}

export interface AskQuestionPayload {
  question: string
  context: string
}

export interface BroadcastPayload {
  topic: string
  data: unknown
}

// ─── TOOLS ───────────────────────────────────────────────────────────────────

export const JsonSchemaPropertySchema = z.object({
  type: z.enum(['string', 'number', 'boolean', 'array', 'object']),
  description: z.string(),
  enum: z.array(z.string()).optional(),
  items: z.object({ type: z.string() }).optional(),
  properties: z.record(z.any()).optional(),
})

export const ToolDefinitionSchema = z.object({
  name: z.string().regex(/^[a-z_][a-z0-9_]*$/, 'Tool names must be snake_case'),
  description: z.string().min(10),
  inputSchema: z.object({
    type: z.literal('object'),
    properties: z.record(z.any()),
    required: z.array(z.string()),
  }),
  outputSchema: z.object({
    type: z.literal('string'),
  }).optional(),
  permissionLevel: z.enum(['auto', 'confirm', 'deny']),
  timeout: z.number().default(30000),
  source: z.enum(['builtin', 'mcp', 'extension']).default('builtin'),
  mcpServerId: z.string().optional(),
})

export type ToolDefinition = z.infer<typeof ToolDefinitionSchema>

export interface ToolCall {
  id: string
  toolName: string
  input: Record<string, unknown>
  agentId: string
  conversationId: string
  timestamp: number
}

export interface ToolResult {
  toolCallId: string
  output: string
  success: boolean
  error?: string
  durationMs: number
}

// ─── MCP ─────────────────────────────────────────────────────────────────────

export type MCPTransport = 'stdio' | 'sse' | 'websocket'

export const MCPServerConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(''),
  transport: z.enum(['stdio', 'sse', 'websocket']),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string()).optional(),
  url: z.string().url().optional(),
  author: z.string().optional(),
  version: z.string().optional(),
  homepage: z.string().optional(),
  tags: z.array(z.string()).optional(),
  rating: z.number().min(0).max(5).optional(),
  installCount: z.number().optional(),
})

export type MCPServerConfig = z.infer<typeof MCPServerConfigSchema>

export interface MCPServerState {
  config: MCPServerConfig
  status: 'connecting' | 'connected' | 'disconnected' | 'error'
  tools: ToolDefinition[]
  connectedAt?: number
  lastError?: string
}

export interface MCPToolCallRequest {
  serverId: string
  toolName: string
  arguments: Record<string, unknown>
}

// ─── ORCHESTRATOR ────────────────────────────────────────────────────────────

export interface OrchestrationTask {
  id: string
  description: string
  projectRoot: string
  conversationId: string
  status: AgentStatus
  steps: OrchestrationStep[]
  subAgentIds: string[]
  startedAt: number
  completedAt?: number
  result?: string
  error?: string
  /**
   * Working mode chosen by the user in the chat input. Drives tool scope and
   * sandbox policy inside `Orchestrator.execute`. Defaults to 'agent' for
   * backwards-compat with callers that do not opt in to the new selector.
   */
  workingMode?: 'chat' | 'plan' | 'agent' | 'autopilot'
}

export type OrchestrationStepType =
  | 'think'
  | 'tool_call'
  | 'subagent_spawn'
  | 'subagent_wait'
  | 'complete'
  | 'plan_created'
  | 'plan_step_update'

export interface OrchestrationStep {
  stepNumber: number
  type: OrchestrationStepType
  description: string
  toolCall?: ToolCall
  toolResult?: ToolResult
  subAgentId?: string
  timestamp: number
  durationMs?: number
}

export interface OrchestratorConfig {
  agentId: string
  model: string
  anthropicApiKey: string
  projectRoot: string
  maxSteps: number
  maxSubAgents: number
  stepTimeoutMs: number
  taskTimeoutMs: number
  confirmationMode: 'auto' | 'confirm_writes' | 'confirm_all'
}

// ─── SUBAGENT ────────────────────────────────────────────────────────────────

export interface SubAgentConfig {
  id: string
  name: string
  role: 'subagent' | 'specialist'
  specialization?: string
  model: string
  anthropicApiKey: string
  allowedTools: string[]
  maxSteps: number
  timeoutMs: number
  parentId: string
  conversationId: string
  projectRoot: string
}

export interface SubAgentResult {
  agentId: string
  success: boolean
  result?: string
  error?: string
  filesWritten: string[]
  stepCount: number
  durationMs: number
}

// ─── MEMORY ──────────────────────────────────────────────────────────────────

export interface MemoryEntry {
  id: string
  agentId: string
  conversationId: string
  type: 'observation' | 'decision' | 'fact' | 'error' | 'user_preference'
  content: string
  tags: string[]
  importance: number
  createdAt: number
  expiresAt?: number
}

// ─── PLANNING / TODOS ────────────────────────────────────────────────────────

export type PlanStepStatus = 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped'

export interface PlanStep {
  id: string
  index: number
  title: string
  description: string
  toolHint?: string
  status: PlanStepStatus
  result?: string
  error?: string
  startedAt?: number
  completedAt?: number
}

export interface Plan {
  id: string
  title: string
  summary: string
  steps: PlanStep[]
  createdAt: number
  model: string
  conversationId?: string
}

export type TodoStatus = 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped'

export interface TodoItem {
  id: string
  content: string
  status: TodoStatus
  priority: 'low' | 'medium' | 'high'
  createdAt: number
  updatedAt: number
  result?: string
}

export interface TodoList {
  id: string
  conversationId: string
  items: TodoItem[]
  createdAt: number
  updatedAt: number
}

// ─── EDITOR INTEGRATION ──────────────────────────────────────────────────────

export interface EditorContext {
  projectRoot: string
  activeFilePath: string | null
  activeFileContent: string | null
  activeFileLanguage: string | null
  openFilePaths: string[]
  selection?: {
    startLine: number
    endLine: number
    text: string
  }
}

export type AgentUIEventType =
  | 'agent_started'
  | 'agent_thinking'
  | 'agent_tool_call'
  | 'agent_tool_result'
  | 'agent_subagent_spawned'
  | 'agent_subagent_done'
  | 'agent_message'
  | 'agent_done'
  | 'agent_error'
  | 'agent_cancelled'
  | 'agent_stream_start'
  | 'agent_tool_call_start'
  | 'agent_tool_call_delta'
  | 'agent_question'
  | 'plan_created'
  | 'plan_updated'
  | 'plan_step_update'
  | 'todo_updated'
  | 'todo_list_cleared'

export interface AgentUIEvent {
  type: AgentUIEventType
  agentId: string
  conversationId: string
  data: unknown
  timestamp: number
}

export const AGENT_IPC = {
  RUN_TASK: 'agent:run_task',
  CANCEL_TASK: 'agent:cancel_task',
  GET_STATUS: 'agent:get_status',
  UI_EVENT: 'agent:ui_event',
  FILE_CHANGED: 'agent:file_changed',
  MCP_INSTALL: 'agent:mcp_install',
  MCP_UNINSTALL: 'agent:mcp_uninstall',
  MCP_LIST: 'agent:mcp_list',
  MCP_DISCOVER: 'agent:mcp_discover',
  MCP_RECONNECT: 'agent:mcp_reconnect',
  PLAN_CREATE: 'agent:plan_create',
  PLAN_GET: 'agent:plan_get',
  PLAN_LIST: 'agent:plan_list',
  PLAN_EXECUTE_STEP: 'agent:plan_execute_step',
  TODO_LIST_GET: 'agent:todo_list_get',
  TODO_LIST_CLEAR: 'agent:todo_list_clear',
  QUESTION_ANSWERED: 'agent:question_answered',
} as const

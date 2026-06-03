/**
 * Agent Types — Full type system matching the Multi-Agent spec.
 *
 * Covers: Agent identity, Task, Execution Plan, Agent Step, Tool format.
 * All types are runtime-validatable (can add zod later).
 */

// ── Agent Identity ───────────────────────────────────────────────────────

export type AgentRole = 'orchestrator' | 'coder' | 'researcher' | 'tester' | 'planner' | 'reviewer'

export type AgentStatus = 'idle' | 'thinking' | 'executing' | 'waiting' | 'done' | 'error' | 'cancelled'

export interface AgentSpec {
  id: string
  role: AgentRole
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
}

export const DEFAULT_AGENT_SPEC: AgentSpec = {
  id: '',
  role: 'coder',
  model: 'claude-sonnet-4-20250514',
  maxSteps: 25,
  maxTokensPerStep: 4096,
  stepTimeoutMs: 30_000,
  taskTimeoutMs: 300_000,
  confirmBeforeWrite: false,
  parallelTools: false,
  temperature: 0,
}

// ── Task ─────────────────────────────────────────────────────────────────

export type TaskPriority = 'low' | 'normal' | 'high' | 'critical'
export type TaskStatus = 'pending' | 'running' | 'done' | 'failed' | 'cancelled'

export interface Task {
  id: string
  sessionId: string
  parentTaskId?: string
  title: string
  description: string
  context?: Record<string, unknown>
  priority: TaskPriority
  assignedTo?: AgentRole
  dependsOn: string[]
  createdAt: number
  startedAt?: number
  completedAt?: number
  status: TaskStatus
  result?: string
  error?: string
}

// ── Agent Step (one LLM call + its tool calls) ───────────────────────────

export interface AgentStep {
  id: string
  agentId: string
  taskId: string
  sessionId: string
  stepNumber: number
  thought?: string
  toolCalls: ToolUseBlock[]
  toolResults: ToolResultBlock[]
  inputTokens: number
  outputTokens: number
  durationMs: number
  createdAt: number
}

export interface ToolUseBlock {
  id: string
  name: string
  input: Record<string, unknown>
}

export interface ToolResultBlock {
  toolCallId: string
  toolName: string
  success: boolean
  output: string
  error?: string
  durationMs: number
  fromCache?: boolean
}

// ── Execution Plan ──────────────────────────────────────────────────────

export type ComplexityLevel = 'trivial' | 'simple' | 'medium' | 'complex'

export interface PlanStep {
  id: string
  title: string
  description: string
  agentRole: AgentRole
  dependsOn: string[]
  estimatedComplexity: ComplexityLevel
  requiredTools: string[]
}

export interface ExecutionPlan {
  sessionId: string
  goal: string
  steps: PlanStep[]
  parallel: boolean
  createdAt: number
}

// ── Session ─────────────────────────────────────────────────────────────

export interface AgentSession {
  id: string
  userRequest: string
  projectPath: string
  status: 'running' | 'done' | 'failed' | 'cancelled'
  createdAt: number
  completedAt?: number
  totalInputTokens: number
  totalOutputTokens: number
  totalSteps: number
  result?: string
}

// ── Progress Events (emitted to UI) ─────────────────────────────────────

export interface AgentProgressEvent {
  type: 'thought' | 'tool_call' | 'tool_result' | 'progress' | 'plan' | 'step_start' | 'step_done'
  agentId?: string
  agentRole?: AgentRole
  text?: string
  toolName?: string
  input?: Record<string, unknown>
  stepId?: string
  sessionId: string
}

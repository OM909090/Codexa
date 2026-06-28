// Shared domain types used across main, preload and renderer processes.

export type WorkspaceId = 'assistant' | 'code'

/** Platform groups for session organization in the sidebar. */
export type PlatformId = 'desktop' | 'code_editor' | 'telegram'

/** Dynamic Island lifecycle states (drives the pill UI). */
export type IslandStatus =
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'acting'
  | 'error'

/** How the island relates to the main window. */
export type IslandMode = 'docked' | 'persistent'

export interface IslandState {
  status: IslandStatus
  mode: IslandMode
  /** Short caption shown in the collapsed pill. */
  caption: string
  /** Accent colour (hex), tied to active workspace. */
  accent: string
  workspace: WorkspaceId
}

/** Window control verbs the renderer can request from main. */
export type WindowAction =
  | 'minimize'
  | 'maximize'
  | 'close'
  | 'to-island' // hide main window, show the island
  | 'restore' // hide island, show + focus main window

// ─── Agent / chat streaming events (main → renderer) ────────────────────────
// Every event carries `workspace` + `sessionId` so renderer panels can filter
// to their own workspace's session. The Dashboard controller uses
// workspace='assistant', sessionId='ws:assistant' (the controller session).

/** Common scope stamped on every streaming agent event. */
export interface EventScope {
  /** The workspace whose session produced this event. */
  workspace: WorkspaceId
  /** Stable per-workspace session id (e.g. "ws:code") or the controller's. */
  sessionId: string
}

export interface ChatStarted extends EventScope {
  type: 'started'
  taskId: string
  title: string
}
export interface ChatTextDelta extends EventScope {
  type: 'text_delta'
  taskId: string
  text: string
}
export interface ChatDone extends EventScope {
  type: 'done'
  taskId: string
  reason: 'end_turn' | 'error' | 'cancelled'
  usage?: { input: number; output: number }
}
export interface ChatError extends EventScope {
  type: 'error'
  taskId: string
  message: string
}
export interface ChatToolCall extends EventScope {
  type: 'tool_call'
  taskId: string
  toolId: string
  name: string
  input: Record<string, unknown>
}
export interface ChatToolResult extends EventScope {
  type: 'tool_result'
  taskId: string
  toolId: string
  name: string
  result: string
  isError: boolean
  images?: string[]
}
/** Controller narration, e.g. "Delegating to the code workspace…". */
export interface AgentThought extends EventScope {
  type: 'thought'
  taskId: string
  text: string
}
/** Lifecycle of a workspace session — drives the Dashboard fleet view. */
export interface SessionStatus extends EventScope {
  type: 'session_status'
  status: 'idle' | 'running' | 'error'
  /** Title of the current/last task in this session. */
  title?: string
  /** Number of tool calls so far in the current task. */
  toolCount?: number
}
/** Marks the controller handing a task to a workspace agent. */
export interface DelegationEvent extends EventScope {
  type: 'delegation'
  /** Who delegated (usually the controller / 'assistant'). */
  fromWorkspace: WorkspaceId
  /** The workspace receiving the task (mirrors EventScope.workspace). */
  toWorkspace: WorkspaceId
  task: string
}

/** Lifecycle of a sub-agent spawned by the orchestrator (or a pipeline). */
export interface SubAgentEvent extends EventScope {
  type: 'subagent'
  action: 'spawned' | 'progress' | 'done' | 'failed'
  /** Id of the parent task that spawned this sub-agent. */
  parentTaskId: string
  /** Stable id of the sub-agent (uuid). */
  subAgentId: string
  role: string
  /** Short title for the UI. */
  title: string
  result?: string
  error?: string
  /** Number of tool calls so far. */
  steps?: number
}

/** A structured plan emitted by `propose_plan`. */
export interface PlanEvent extends EventScope {
  type: 'plan'
  taskId: string
  planId: string
  /** Numbered plan lines. */
  steps: string[]
  status: 'proposed' | 'approved' | 'rejected' | 'completed'
  currentStep?: number
}

/** A todo-list update emitted when the agent surfaces or updates its work. */
export interface TodoEvent extends EventScope {
  type: 'todo'
  taskId: string
  todos: Array<{ id: string; text: string; status: 'pending' | 'in_progress' | 'done' }>
}

/** A diff emitted on every successful file mutation. */
export interface DiffEvent extends EventScope {
  type: 'diff'
  taskId: string
  toolId: string
  path: string
  /** Unified-diff string (before/after). */
  diff: string
  /** Number of added/removed lines (added, removed). */
  added: number
  removed: number
}

/** A serialized SaaS pipeline update. */
export interface PipelineEvent extends EventScope {
  type: 'pipeline'
  pipelineId: string
  runId: string
  stageId?: string
  status: 'started' | 'stage_started' | 'stage_done' | 'stage_failed' | 'done' | 'failed'
  title: string
  message?: string
}

export type AgentEvent =
  | ChatStarted
  | ChatTextDelta
  | ChatToolCall
  | ChatToolResult
  | ChatDone
  | ChatError
  | AgentThought
  | SessionStatus
  | DelegationEvent
  | SubAgentEvent
  | PlanEvent
  | TodoEvent
  | DiffEvent
  | PipelineEvent

/** A candidate MCP server surfaced by MCPDiscovery (catalog match or web find). */
export interface DiscoveredServer {
  id: string
  name: string
  description: string
  command: string
  args: string[]
  env?: Record<string, string>
  transport: 'stdio' | 'sse'
  /** Where this candidate came from. */
  source: 'catalog' | 'web'
  /** Optional extra setup the user must do (e.g. paste an API token). */
  setupHint?: string
  /** Relevance score 0–1, highest first. */
  score?: number
}

/** Outcome of MCPDiscovery.autoSetup — tools stay disabled until confirmed. */
export interface MCPSetupResult {
  serverId: string
  /** awaiting-install: web-discovered pkg validated but NOT yet installed (C-3). */
  status: 'pending-confirm' | 'awaiting-install' | 'error'
  toolCount?: number
  /** A few sample tool names from the verification probe. */
  sample?: string[]
  error?: string
}

export interface AppPing {
  pong: true
  versions: {
    app: string
    electron: string
    chrome: string
    node: string
    platform: string
  }
}

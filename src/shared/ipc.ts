import { z } from 'zod'
import type { AgentEvent, AppPing, DiscoveredServer, EventScope, IslandMode, IslandState, MCPSetupResult, PlatformId, WindowAction } from './types'
import type { Settings, SettingsPatch } from './settings'

// ─── Zod validation schemas for IPC payloads ──────────────────────────────
// Used in preload (argument validation) and main handlers (input validation).

export const WorkspaceIdSchema = z.enum(['assistant', 'code'])

export const PlatformIdSchema = z.enum(['desktop', 'code_editor', 'telegram'])

export const WindowActionSchema = z.enum(['minimize', 'maximize', 'close', 'to-island', 'restore'])

export const IslandModeSchema = z.enum(['docked', 'persistent'])

export const IslandSnapCornerSchema = z.enum(['top-left', 'top-right', 'bottom-left', 'bottom-right'])

export const VoiceControlActionSchema = z.enum(['start', 'stop', 'transcript', 'tts-done', 'tts-failed', 'barge_in'])

export const FileCreateTypeSchema = z.enum(['file', 'directory'])

export const ChatSendSchema = z.string().min(1).max(100_000)

export const TaskIdSchema = z.string().min(1).max(128)

export const SessionIdSchema = z.string().min(1).max(256)

export const WorkspaceArgSchema = z.string().min(1).max(64)

export const FilePathSchema = z.string().min(1).max(4096)

export const TerminalIdSchema = z.string().min(1).max(128)

export const TerminalColsSchema = z.number().int().min(1).max(10000)

export const TerminalRowsSchema = z.number().int().min(1).max(10000)

export const TerminalDataSchema = z.string().max(1_000_000)

export const MCPIdSchema = z.string().min(1).max(256)

export const MCPQuerySchema = z.string().min(1).max(1000)

export const PipelineIdSchema = z.string().min(1).max(256)

export const PipelineBriefSchema = z.string().min(1).max(50_000)

export const RunIdSchema = z.string().min(1).max(256)

export const VoiceTextSchema = z.string().min(1).max(50_000)

export const ToolApprovedSchema = z.boolean()

export const SessionsLimitSchema = z.number().int().min(1).max(500).default(20)

export const AppsQuerySchema = z.string().max(500).optional()

export const ToolIdSchema = z.string().min(1).max(256)

export const SafeMCPIdSchema = z.string().min(1).max(256).regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/)

const HeaderNameSchema = z.string().min(1).max(128).regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/)

export const MCPServerInputSchema = z.object({
  id: SafeMCPIdSchema,
  name: z.string().min(1).max(256),
  command: z.string().min(1).max(4096).optional(),
  args: z.array(z.string().max(4096)).max(100).optional(),
  env: z.record(z.string().min(1).max(256), z.string().max(4096)).optional(),
  url: z.string().url().max(2048).optional(),
  headers: z.record(HeaderNameSchema, z.string().max(4096)).optional(),
  transport: z.enum(['stdio', 'sse']),
  enabled: z.boolean()
}).strict()

export const DiscoveredServerSchema = z.object({
  id: SafeMCPIdSchema,
  name: z.string().min(1).max(256),
  description: z.string().max(4000),
  command: z.string().min(1).max(4096),
  args: z.array(z.string().max(4096)).max(100),
  env: z.record(z.string().min(1).max(256), z.string().max(4096)).optional(),
  transport: z.enum(['stdio', 'sse']),
  source: z.enum(['catalog', 'web']),
  setupHint: z.string().max(4000).optional(),
  score: z.number().min(0).max(1).optional()
}).strict()

const EventScopeSchema = z.object({
  workspace: WorkspaceIdSchema,
  sessionId: SessionIdSchema
})

export const AgentEventSchema = EventScopeSchema.extend({
  type: z.enum([
    'started',
    'text_delta',
    'tool_call',
    'tool_result',
    'done',
    'error',
    'thought',
    'session_status',
    'delegation',
    'subagent',
    'plan',
    'todo',
    'diff',
    'pipeline'
  ])
}).passthrough()

export const IslandStateSchema = z.object({
  status: z.enum(['idle', 'listening', 'thinking', 'speaking', 'acting', 'error']),
  mode: IslandModeSchema,
  caption: z.string().max(500),
  accent: z.string().max(64),
  workspace: WorkspaceIdSchema
}).strict()

export const TerminalOutputSchema = z.object({
  id: TerminalIdSchema,
  data: TerminalDataSchema
}).strict()

export const FileWatchEventSchema = z.object({
  event: z.enum(['change', 'create', 'delete']),
  path: FilePathSchema
}).strict()

export const VoiceStateSchema = z.object({
  status: z.string().min(1).max(64),
  caption: z.string().max(500)
}).strict()

export const ToolApprovalRequestSchema = EventScopeSchema.extend({
  taskId: TaskIdSchema,
  toolId: ToolIdSchema,
  toolName: z.string().min(1).max(256),
  toolInput: z.record(z.string(), z.unknown()),
  destructive: z.boolean(),
  reason: z.string().max(2000)
}).strict()

export const DepCheckResultSchema = z.object({
  missing: z.array(z.string().min(1).max(512)).max(200),
  present: z.array(z.string().min(1).max(512)).max(200)
}).strict()

export const SessionMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().max(1_000_000),
  createdAt: z.number().finite()
}).strict()

export const SessionHistorySchema = z.tuple([
  SessionIdSchema,
  z.array(SessionMessageSchema).max(500)
])

export const McpStateChangedSchema = z.object({
  id: MCPIdSchema,
  status: z.string().min(1).max(64),
  toolCount: z.number().int().min(0).max(100_000).optional(),
  error: z.string().max(4000).optional()
}).strict()

// ─── Channel names (single source of truth) ────────────────────────────────
// invoke/handle (renderer → main, request/response)
export const IPC = {
  appPing: 'app:ping',
  settingsGet: 'settings:get',
  settingsSave: 'settings:save',
  windowControl: 'window:control',
  islandSetMode: 'island:set-mode',
  islandSetClickthrough: 'island:set-clickthrough',
  islandSnap: 'island:snap',
  chatSend: 'chat:send',
  chatCancel: 'chat:cancel',
  chatSendWorkspace: 'chat:send-workspace',
  chatCancelWorkspace: 'chat:cancel-workspace',
  sessionState: 'session:state',
  sessionMessages: 'session:messages',
  sessionRestore: 'session:restore',
  appsList: 'apps:list',
  sessionsList: 'sessions:list',
  usageTotal: 'usage:total',
  workspaceSwitch: 'workspace:switch',
  workspaceGetActive: 'workspace:get-active',
  mcpList: 'mcp:list',
  mcpAdd: 'mcp:add',
  mcpRemove: 'mcp:remove',
  mcpToggle: 'mcp:toggle',
  mcpConnect: 'mcp:connect',
  mcpDisconnect: 'mcp:disconnect',
  mcpSearch: 'mcp:search',
  mcpAutoSetup: 'mcp:auto-setup',
  mcpInstallApprove: 'mcp:install-approve',
  mcpConfirmSetup: 'mcp:confirm-setup',
  modelsList: 'models:list',
  pipelineList: 'pipeline:list',
  pipelineStart: 'pipeline:start',
  pipelineCancel: 'pipeline:cancel',
  voiceControl: 'voice:control',
  voiceStatus: 'voice:status',
  voiceProfiles: 'voice:profiles',
  voiceToken: 'voice:token',
  fileRead: 'file:read',
  fileWrite: 'file:write',
  fileList: 'file:list',
  fileCreate: 'file:create',
  fileDelete: 'file:delete',
  fileRename: 'file:rename',
  fileWatchEvent: 'file:watch-event',
  projectOpen: 'project:open',
  projectClose: 'project:close',
  terminalCreate: 'terminal:create',
  terminalInput: 'terminal:input',
  terminalResize: 'terminal:resize',
  terminalKill: 'terminal:kill',
  terminalOutput: 'terminal:output',
  terminalStatus: 'terminal:status',
  // Tool approval (main → renderer prompt, renderer → main answer)
  toolApprovalRequest: 'tool:approval-request',
  toolApproval: 'tool:approval',
  // Dependency check results
  depCheckResult: 'dep:check-result',
  // send/on (main → renderer, push)
  islandState: 'island:state',
  settingsChanged: 'settings:changed',
  agentEvent: 'agent:event',
  workspaceActiveChanged: 'workspace:active_changed',
  workspaceAccentChanged: 'workspace:accent_changed',
  voiceState: 'voice:state',
  mcpStateChanged: 'mcp:state-changed',
  sessionCreated: 'session:created',
  sessionHistory: 'session:history'
} as const

export interface AppEntry {
  id: string
  name: string
  icon: string
  categories: string
}

export interface SessionEntry {
  id: string
  title: string
  workspace: string
  platform: PlatformId
  createdAt: number
  inputTokens?: number
  outputTokens?: number
}

/** Live voice state — drives the island pill + Settings status indicator. */
export interface VoiceStatus {
  /** Voice servers (TTS + STT) are connected. */
  available: boolean
  /** The island is currently listening (mic active). */
  listening: boolean
  /** Cached number of available voice profiles (filled by getVoiceProfiles). */
  profileCount: number
  /** Cached voice profiles (filled by getVoiceProfiles). */
  profiles: VoiceProfile[]
}

/** A voice profile (Kokoro TTS voice). */
export interface VoiceProfile {
  name: string
  engine?: string
  language?: string
}

/** Live state of one workspace session, for the Dashboard fleet view. */
export interface SessionStateEntry {
  workspace: string
  sessionId: string
  status: 'idle' | 'running' | 'error'
  title: string
  toolCount: number
  usage: { input: number; output: number }
}

/** One persisted transcript message (text-only reconstruction). */
export interface SessionMessage {
  role: 'user' | 'assistant'
  content: string
  createdAt: number
}

export interface UsageSummary {
  inputTokens: number
  outputTokens: number
  costUsd?: number
}

export interface ToolApprovalRequest extends EventScope {
  taskId: string
  toolId: string
  toolName: string
  toolInput: Record<string, unknown>
  destructive: boolean
  reason: string
}

export interface DepCheckResult {
  missing: string[]
  present: string[]
}

export interface MCPServerEntry {
  id: string
  name: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  transport: 'stdio' | 'sse'
  enabled: boolean
  status: 'disconnected' | 'connecting' | 'connected' | 'error'
  toolCount: number
  error?: string
}

export interface FileNode {
  name: string
  path: string
  type: 'file' | 'directory'
  children?: FileNode[]
  extension?: string
  size?: number
  modified?: number
}

export interface FileContent {
  path: string
  content: string
  language: string
}

export interface ProjectInfo {
  path: string
  name: string
  tree: FileNode[]
}

// ─── Typed bridge exposed on window.codexa via contextBridge ────────────────
export interface CodexaApi {
  ping(): Promise<AppPing>
  getSettings(): Promise<Settings>
  saveSettings(patch: SettingsPatch): Promise<Settings>
  windowControl(action: WindowAction): Promise<void>
  setIslandMode(mode: IslandMode): Promise<IslandState>
  setIslandClickthrough(ignore: boolean): Promise<void>
  snapIsland(corner: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'): Promise<void>
  /** Start a streaming task on the controller. Returns its id; events arrive via onAgentEvent. */
  sendTask(text: string): Promise<{ taskId: string }>
  cancelTask(taskId: string): Promise<void>
  /** Start a task directly in a workspace's own session. */
  sendTaskToWorkspace(workspace: string, text: string): Promise<{ taskId: string }>
  /** Cancel whatever is running in a workspace's session. */
  cancelWorkspace(workspace: string): Promise<void>
  /** Snapshot of all session states (fleet view). */
  listSessionState(): Promise<SessionStateEntry[]>
  /** Persisted transcript for a session (stable id "ws:<workspace>"), newest last. */
  getSessionMessages(sessionId: string): Promise<SessionMessage[]>
  /** Restore a session by loading its history and switching to its workspace. */
  restoreSession(sessionId: string): Promise<void>
  /** List installed applications (from AppIndexer). */
  listApps(query?: string): Promise<AppEntry[]>
  /** List recent sessions from the DB. */
  listSessions(limit?: number, platform?: PlatformId): Promise<SessionEntry[]>
  /** Get total token usage. */
  getUsageTotal(): Promise<UsageSummary>
  /** Switch active workspace. */
  switchWorkspace(ws: string): Promise<void>
  getActiveWorkspace(): Promise<string>
  /** MCP server management. */
  listMCPServers(): Promise<MCPServerEntry[]>
  addMCPServer(config: Omit<MCPServerEntry, 'status' | 'toolCount'>): Promise<void>
  removeMCPServer(id: string): Promise<void>
  toggleMCPServer(id: string, enabled: boolean): Promise<void>
  connectMCPServer(id: string): Promise<MCPServerEntry>
  disconnectMCPServer(id: string): Promise<void>
  /** Discover MCP servers for a task (curated catalog + free web search). */
  searchMCPServers(query: string): Promise<DiscoveredServer[]>
  /** Background install/connect/verify; for web-discovered packages this stops at validation (C-3). */
  autoSetupMCPServer(server: DiscoveredServer): Promise<MCPSetupResult>
  /** C-3: second stage. Run the install (npx) only after the user has approved. */
  approveMCPServerInstall(server: DiscoveredServer): Promise<MCPSetupResult>
  /** Approve (enable) or reject (remove) a server that finished auto-setup. */
  confirmMCPSetup(id: string, approved: boolean): Promise<void>
  /** List available models from the provider. */
  listModels(): Promise<Array<{ id: string; name: string }>>
  /** List pipelines available to the Code workspace. */
  listPipelines(): Promise<Array<{ id: string; name: string; description: string; stages: Array<{ id: string; name: string }> }>>
  /** Start a pipeline run with a product brief. Returns the run id; events arrive via onAgentEvent. */
  startPipeline(pipelineId: string, brief: string): Promise<{ runId: string }>
  /** Cancel a running pipeline. */
  cancelPipeline(runId: string): Promise<void>
  /** Voice control: start/stop listening, process transcript, signal TTS done, or handle barge-in. */
  voiceControl(action: 'start' | 'stop' | 'transcript' | 'tts-done' | 'tts-failed' | 'barge_in', text?: string): Promise<{ taskId?: string }>
  /** Voice server status + listening state. */
  getVoiceStatus(): Promise<VoiceStatus>
  /** Voice profiles (engine, language, name). */
  getVoiceProfiles(): Promise<VoiceProfile[]>
  /** Get the auth token for voice WebSocket connections. */
  getVoiceToken(): Promise<string | null>
  /** File operations. */
  readFile(path: string): Promise<{ success: boolean; data?: FileContent; error?: string }>
  writeFile(path: string, content: string): Promise<{ success: boolean; error?: string }>
  listFiles(path: string): Promise<{ success: boolean; data?: FileNode[]; error?: string }>
  createFile(path: string, type: 'file' | 'directory'): Promise<{ success: boolean; error?: string }>
  deleteFile(path: string): Promise<{ success: boolean; error?: string }>
  renameFile(oldPath: string, newPath: string): Promise<{ success: boolean; error?: string }>
  /** Project operations. */
  openProject(): Promise<{ success: boolean; data?: ProjectInfo; error?: string }>
  closeProject(): Promise<void>
  /** Terminal operations. */
  createTerminal(id: string, cwd?: string): Promise<{ success: boolean; error?: string }>
  terminalInput(id: string, data: string): Promise<void>
  terminalResize(id: string, cols: number, rows: number): Promise<void>
  killTerminal(id: string): Promise<void>
  getTerminalStatus(): Promise<{ mode: 'pty' | 'shell'; interactive: boolean }>
  /** Respond to a tool approval request (true = allow, false = deny). */
  respondToolApproval(taskId: string, toolId: string, approved: boolean): Promise<void>
  onTerminalOutput(cb: (data: { id: string; data: string }) => void): () => void
  onFileWatchEvent(cb: (data: { event: string; path: string }) => void): () => void
  onWorkspaceActiveChanged(cb: (ws: string) => void): () => void
  onWorkspaceAccentChanged(cb: (accent: string) => void): () => void
  onVoiceState(cb: (state: { status: string; caption: string }) => void): () => void
  /** Tool approval requests pushed from main before a destructive tool runs. */
  onToolApprovalRequest(cb: (req: ToolApprovalRequest) => void): () => void
  /** Dependency check results pushed from main on startup. */
  onDepCheckResult(cb: (result: DepCheckResult) => void): () => void
  /** Subscribe to streaming agent events. Returns an unsubscribe fn. */
  onAgentEvent(cb: (event: AgentEvent) => void): () => void
  /** Subscribe to session history pushed from main when restoring a session. */
  onSessionHistory(cb: (sessionId: string, messages: SessionMessage[]) => void): () => void
  /** Subscribe to session creation events (sidebar refresh trigger). */
  onSessionCreated(cb: (sessionId: string) => void): () => void
  /** Subscribe to island state pushes. Returns an unsubscribe fn. */
  onIslandState(cb: (state: IslandState) => void): () => void
  /** Subscribe to settings changes pushed from main. Returns an unsubscribe fn. */
  onSettingsChanged(cb: (settings: Settings) => void): () => void
  /** Subscribe to MCP server state-change pushes (for live auto-reconnect feedback). */
  onMcpStateChanged(cb: (update: { id: string; status: string; toolCount?: number; error?: string }) => void): () => void
}

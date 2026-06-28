import { contextBridge, ipcRenderer } from 'electron'
import {
  IPC,
  type CodexaApi,
  type ToolApprovalRequest,
  type DepCheckResult,
  ChatSendSchema,
  TaskIdSchema,
  SessionIdSchema,
  WorkspaceArgSchema,
  FilePathSchema,
  TerminalIdSchema,
  TerminalColsSchema,
  TerminalRowsSchema,
  TerminalDataSchema,
  MCPIdSchema,
  MCPQuerySchema,
  MCPServerInputSchema,
  DiscoveredServerSchema,
  PipelineIdSchema,
  PipelineBriefSchema,
  RunIdSchema,
  VoiceTextSchema,
  ToolApprovedSchema,
  SessionsLimitSchema,
  AppsQuerySchema,
  WindowActionSchema,
  IslandModeSchema,
  IslandSnapCornerSchema,
  VoiceControlActionSchema,
  FileCreateTypeSchema
} from '@shared/ipc'
import type { AgentEvent, IslandState, WindowAction, IslandMode } from '@shared/types'
import type { Settings } from '@shared/settings'
import { safeOn } from './safeOn'

function safeValidate<T>(schema: { parse: (v: unknown) => T }, value: unknown, label: string): T {
  try {
    return schema.parse(value)
  } catch (e) {
    throw new TypeError(`[codexa] Invalid ${label}: ${(e as Error).message}`)
  }
}

const api: CodexaApi = {
  ping: () => ipcRenderer.invoke(IPC.appPing),

  getSettings: () => ipcRenderer.invoke(IPC.settingsGet),

  saveSettings: (patch) => {
    if (patch && typeof patch !== 'object') throw new TypeError('[codexa] settings patch must be an object')
    return ipcRenderer.invoke(IPC.settingsSave, patch)
  },

  windowControl: (action: WindowAction) => {
    safeValidate(WindowActionSchema, action, 'window action')
    return ipcRenderer.invoke(IPC.windowControl, action)
  },

  setIslandMode: (mode: IslandMode) => {
    safeValidate(IslandModeSchema, mode, 'island mode')
    return ipcRenderer.invoke(IPC.islandSetMode, mode)
  },

  setIslandClickthrough: (ignore) => {
    if (typeof ignore !== 'boolean') throw new TypeError('[codexa] clickthrough arg must be boolean')
    return ipcRenderer.invoke(IPC.islandSetClickthrough, ignore)
  },

  snapIsland: (corner) => {
    safeValidate(IslandSnapCornerSchema, corner, 'island snap corner')
    return ipcRenderer.invoke(IPC.islandSnap, corner)
  },

  sendTask: (text) => {
    safeValidate(ChatSendSchema, text, 'chat text')
    return ipcRenderer.invoke(IPC.chatSend, text)
  },

  cancelTask: (taskId) => {
    safeValidate(TaskIdSchema, taskId, 'task id')
    return ipcRenderer.invoke(IPC.chatCancel, taskId)
  },

  sendTaskToWorkspace: (workspace, text) => {
    safeValidate(WorkspaceArgSchema, workspace, 'workspace')
    safeValidate(ChatSendSchema, text, 'chat text')
    return ipcRenderer.invoke(IPC.chatSendWorkspace, workspace, text)
  },

  cancelWorkspace: (workspace) => {
    safeValidate(WorkspaceArgSchema, workspace, 'workspace')
    return ipcRenderer.invoke(IPC.chatCancelWorkspace, workspace)
  },

  listSessionState: () => ipcRenderer.invoke(IPC.sessionState),

  getSessionMessages: (sessionId) => {
    safeValidate(SessionIdSchema, sessionId, 'session id')
    return ipcRenderer.invoke(IPC.sessionMessages, sessionId)
  },

  restoreSession: (sessionId) => {
    safeValidate(SessionIdSchema, sessionId, 'session id')
    return ipcRenderer.invoke(IPC.sessionRestore, sessionId)
  },

  listApps: (query?: string) => {
    if (query !== undefined) safeValidate(AppsQuerySchema, query, 'apps query')
    return ipcRenderer.invoke(IPC.appsList, query)
  },

  listSessions: (limit?: number, platform?: string) => {
    if (limit !== undefined) safeValidate(SessionsLimitSchema, limit, 'sessions limit')
    return ipcRenderer.invoke(IPC.sessionsList, limit, platform)
  },

  getUsageTotal: () => ipcRenderer.invoke(IPC.usageTotal),

  switchWorkspace: (ws) => {
    safeValidate(WorkspaceArgSchema, ws, 'workspace')
    return ipcRenderer.invoke(IPC.workspaceSwitch, ws)
  },

  getActiveWorkspace: () => ipcRenderer.invoke(IPC.workspaceGetActive),

  listMCPServers: () => ipcRenderer.invoke(IPC.mcpList),

  addMCPServer: (config) => {
    const validConfig = safeValidate(MCPServerInputSchema, config, 'MCP config')
    return ipcRenderer.invoke(IPC.mcpAdd, validConfig)
  },

  removeMCPServer: (id) => {
    safeValidate(MCPIdSchema, id, 'MCP server id')
    return ipcRenderer.invoke(IPC.mcpRemove, id)
  },

  toggleMCPServer: (id, enabled) => {
    safeValidate(MCPIdSchema, id, 'MCP server id')
    if (typeof enabled !== 'boolean') throw new TypeError('[codexa] enabled must be boolean')
    return ipcRenderer.invoke(IPC.mcpToggle, id, enabled)
  },

  connectMCPServer: (id) => {
    safeValidate(MCPIdSchema, id, 'MCP server id')
    return ipcRenderer.invoke(IPC.mcpConnect, id)
  },

  disconnectMCPServer: (id) => {
    safeValidate(MCPIdSchema, id, 'MCP server id')
    return ipcRenderer.invoke(IPC.mcpDisconnect, id)
  },

  searchMCPServers: (query) => {
    safeValidate(MCPQuerySchema, query, 'MCP search query')
    return ipcRenderer.invoke(IPC.mcpSearch, query)
  },

  autoSetupMCPServer: (server) => {
    const validServer = safeValidate(DiscoveredServerSchema, server, 'discovered MCP server')
    return ipcRenderer.invoke(IPC.mcpAutoSetup, validServer)
  },

  approveMCPServerInstall: (server) => {
    const validServer = safeValidate(DiscoveredServerSchema, server, 'discovered MCP server')
    return ipcRenderer.invoke(IPC.mcpInstallApprove, validServer)
  },

  confirmMCPSetup: (id, approved) => {
    safeValidate(MCPIdSchema, id, 'MCP server id')
    if (typeof approved !== 'boolean') throw new TypeError('[codexa] approved must be boolean')
    return ipcRenderer.invoke(IPC.mcpConfirmSetup, id, approved)
  },

  listModels: () => ipcRenderer.invoke(IPC.modelsList),

  listPipelines: () => ipcRenderer.invoke(IPC.pipelineList),

  startPipeline: (pipelineId: string, brief: string) => {
    safeValidate(PipelineIdSchema, pipelineId, 'pipeline id')
    safeValidate(PipelineBriefSchema, brief, 'pipeline brief')
    return ipcRenderer.invoke(IPC.pipelineStart, pipelineId, brief)
  },

  cancelPipeline: (runId: string) => {
    safeValidate(RunIdSchema, runId, 'run id')
    return ipcRenderer.invoke(IPC.pipelineCancel, runId)
  },

  voiceControl: (action, text?) => {
    safeValidate(VoiceControlActionSchema, action, 'voice action')
    if (text !== undefined) safeValidate(VoiceTextSchema, text, 'voice text')
    return ipcRenderer.invoke(IPC.voiceControl, action, text)
  },

  getVoiceStatus: () => ipcRenderer.invoke(IPC.voiceStatus),
  getVoiceProfiles: () => ipcRenderer.invoke(IPC.voiceProfiles),
  getVoiceToken: () => ipcRenderer.invoke(IPC.voiceToken),

  readFile: (path) => {
    safeValidate(FilePathSchema, path, 'file path')
    return ipcRenderer.invoke(IPC.fileRead, path)
  },

  writeFile: (path, content) => {
    safeValidate(FilePathSchema, path, 'file path')
    if (typeof content !== 'string') throw new TypeError('[codexa] content must be a string')
    return ipcRenderer.invoke(IPC.fileWrite, path, content)
  },

  listFiles: (path) => {
    safeValidate(FilePathSchema, path, 'file path')
    return ipcRenderer.invoke(IPC.fileList, path)
  },

  createFile: (path, type) => {
    safeValidate(FilePathSchema, path, 'file path')
    safeValidate(FileCreateTypeSchema, type, 'file type')
    return ipcRenderer.invoke(IPC.fileCreate, path, type)
  },

  deleteFile: (path) => {
    safeValidate(FilePathSchema, path, 'file path')
    return ipcRenderer.invoke(IPC.fileDelete, path)
  },

  renameFile: (oldPath, newPath) => {
    safeValidate(FilePathSchema, oldPath, 'old file path')
    safeValidate(FilePathSchema, newPath, 'new file path')
    return ipcRenderer.invoke(IPC.fileRename, oldPath, newPath)
  },

  openProject: () => ipcRenderer.invoke(IPC.projectOpen),

  closeProject: () => ipcRenderer.invoke(IPC.projectClose),

  createTerminal: (id, cwd?) => {
    safeValidate(TerminalIdSchema, id, 'terminal id')
    if (cwd !== undefined) safeValidate(FilePathSchema, cwd, 'terminal cwd')
    return ipcRenderer.invoke(IPC.terminalCreate, id, cwd)
  },

  terminalInput: (id, data) => {
    safeValidate(TerminalIdSchema, id, 'terminal id')
    safeValidate(TerminalDataSchema, data, 'terminal data')
    return ipcRenderer.invoke(IPC.terminalInput, id, data)
  },

  terminalResize: (id, cols, rows) => {
    safeValidate(TerminalIdSchema, id, 'terminal id')
    safeValidate(TerminalColsSchema, cols, 'terminal cols')
    safeValidate(TerminalRowsSchema, rows, 'terminal rows')
    return ipcRenderer.invoke(IPC.terminalResize, id, cols, rows)
  },

  killTerminal: (id) => {
    safeValidate(TerminalIdSchema, id, 'terminal id')
    return ipcRenderer.invoke(IPC.terminalKill, id)
  },

  getTerminalStatus: () => ipcRenderer.invoke(IPC.terminalStatus),

  respondToolApproval: (taskId, toolId, approved) => {
    safeValidate(TaskIdSchema, taskId, 'task id')
    if (typeof toolId !== 'string' || !toolId) throw new TypeError('[codexa] toolId must be a non-empty string')
    safeValidate(ToolApprovedSchema, approved, 'approved flag')
    return ipcRenderer.invoke(IPC.toolApproval, taskId, toolId, approved)
  },

  onTerminalOutput: (cb) => {
    const handler = (...args: unknown[]) => cb(args[1] as { id: string; data: string })
    safeOn(IPC.terminalOutput, handler)
    return () => ipcRenderer.off(IPC.terminalOutput, handler)
  },

  onFileWatchEvent: (cb) => {
    const handler = (...args: unknown[]) => cb(args[1] as { event: string; path: string })
    safeOn(IPC.fileWatchEvent, handler)
    return () => ipcRenderer.off(IPC.fileWatchEvent, handler)
  },

  onWorkspaceActiveChanged: (cb) => {
    const handler = (...args: unknown[]) => cb(args[1] as string)
    safeOn(IPC.workspaceActiveChanged, handler)
    return () => ipcRenderer.off(IPC.workspaceActiveChanged, handler)
  },

  onWorkspaceAccentChanged: (cb) => {
    const handler = (...args: unknown[]) => cb(args[1] as string)
    safeOn(IPC.workspaceAccentChanged, handler)
    return () => ipcRenderer.off(IPC.workspaceAccentChanged, handler)
  },

  onVoiceState: (cb) => {
    const handler = (...args: unknown[]) => cb(args[1] as { status: string; caption: string })
    safeOn(IPC.voiceState, handler)
    return () => ipcRenderer.off(IPC.voiceState, handler)
  },

  onToolApprovalRequest: (cb: (req: ToolApprovalRequest) => void) => {
    const handler = (...args: unknown[]) => cb(args[1] as ToolApprovalRequest)
    safeOn(IPC.toolApprovalRequest, handler)
    return () => ipcRenderer.off(IPC.toolApprovalRequest, handler)
  },

  onDepCheckResult: (cb: (result: DepCheckResult) => void) => {
    const handler = (...args: unknown[]) => cb(args[1] as DepCheckResult)
    safeOn(IPC.depCheckResult, handler)
    return () => ipcRenderer.off(IPC.depCheckResult, handler)
  },

  onAgentEvent: (cb: (e: AgentEvent) => void) => {
    const handler = (...args: unknown[]) => cb(args[1] as AgentEvent)
    safeOn(IPC.agentEvent, handler)
    return () => ipcRenderer.off(IPC.agentEvent, handler)
  },

  onSessionHistory: (cb: (sessionId: string, messages: Array<{ role: 'user' | 'assistant'; content: string; createdAt: number }>) => void) => {
    const handler = (...args: unknown[]) => {
      const [sessionId, messages] = args.slice(1) as [string, Array<{ role: string; content: string; createdAt: number }>]
      cb(sessionId, messages.map((m) => ({ ...m, role: m.role as 'user' | 'assistant' })))
    }
    safeOn(IPC.sessionHistory, handler)
    return () => ipcRenderer.off(IPC.sessionHistory, handler)
  },

  onSessionCreated: (cb: (sessionId: string) => void) => {
    const handler = (...args: unknown[]) => cb(args[1] as string)
    safeOn(IPC.sessionCreated, handler)
    return () => ipcRenderer.off(IPC.sessionCreated, handler)
  },

  onIslandState: (cb: (s: IslandState) => void) => {
    const handler = (...args: unknown[]) => cb(args[1] as IslandState)
    safeOn(IPC.islandState, handler)
    return () => ipcRenderer.off(IPC.islandState, handler)
  },

  onSettingsChanged: (cb: (s: Settings) => void) => {
    const handler = (...args: unknown[]) => cb(args[1] as Settings)
    safeOn(IPC.settingsChanged, handler)
    return () => ipcRenderer.off(IPC.settingsChanged, handler)
  },

  onMcpStateChanged: (cb: (u: { id: string; status: string; toolCount?: number; error?: string }) => void) => {
    const handler = (...args: unknown[]) => cb(args[1] as { id: string; status: string; toolCount?: number; error?: string })
    safeOn(IPC.mcpStateChanged, handler)
    return () => ipcRenderer.off(IPC.mcpStateChanged, handler)
  }
}

contextBridge.exposeInMainWorld('codexa', api)

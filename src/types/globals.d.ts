// src/types/globals.d.ts
// Global Window type augmentation for the preload-exposed agentAPI.
// Keeps renderer code fully typed without needing to cast `window` everywhere.

import type {
  ChatSession, ModelInfo, ThinkingLevel, ChatMessage,
  LLMStreamEvent, ContextWindowState,
} from '../llm/types'

interface AgentAPI {
  invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T>

  runTask(
    task: string,
    editorContext: unknown,
    projectRoot: string,
    modelOverride?: unknown,
    sessionId?: string,
    workingMode?: 'chat' | 'plan' | 'agent' | 'autopilot',
  ): Promise<{ success: boolean; data?: unknown; error?: string }>

  cancelTask(taskId: string): Promise<{ success: boolean }>

  getStatus(): Promise<{ success: boolean; data?: { tasks: unknown[]; subAgents: unknown[]; mcpServers: unknown[] } }>

  windowControl(action: 'minimize' | 'maximize' | 'close' | 'isMaximized'): Promise<{ success: boolean; data?: { maximized: boolean } }>
  isMaximized(): Promise<{ success: boolean; data?: { maximized: boolean } }>

  setApiKey(apiKey: string): Promise<{ success: boolean }>

  streamChat(
    payload: { sessionId: string; model: unknown; thinkingLevel: string; text: string; userMessageId?: string; systemPrompt?: string; workingMode?: 'chat' | 'plan' | 'agent' | 'autopilot' },
    onEvent: (event: LLMStreamEvent & { sessionId?: string }) => void,
  ): Promise<{ success: boolean; error?: string }>

  addProvider(config: {
    type: string; apiKey?: string; baseUrl?: string; authMethod?: string; oauthAccessToken?: string
  }): Promise<{ success: boolean; data?: { type: string }; error?: string }>

  removeProvider(type: string): Promise<{ success: boolean; error?: string }>
  listProviders(): Promise<{ success: boolean; data?: unknown[]; error?: string }>
  validateProvider(type: string, baseUrl?: string): Promise<{ success: boolean; data?: { valid: boolean; error?: string }; error?: string }>
  listModels(type: string, baseUrl?: string): Promise<{ success: boolean; data?: ModelInfo[]; error?: string }>
  allModels(): Promise<{ success: boolean; data?: ModelInfo[]; error?: string }>

  createSession(opts?: Record<string, unknown>): Promise<{ success: boolean; data?: ChatSession; error?: string }>
  listSessions(): Promise<{ success: boolean; data?: ChatSession[]; error?: string }>
  deleteSession(sessionId: string): Promise<{ success: boolean; error?: string }>
  renameSession(sessionId: string, title: string): Promise<{ success: boolean; error?: string }>
  switchModel(sessionId: string, model: Record<string, unknown>, thinkingLevel?: string): Promise<{ success: boolean; error?: string }>
  switchThinkingLevel(sessionId: string, level: string): Promise<{ success: boolean; error?: string }>
  getContextState(sessionId: string): Promise<{ success: boolean; data?: ContextWindowState; error?: string }>

  getAuthProviders(): Promise<{ success: boolean; data?: unknown[] }>
  startOAuth(type: string): Promise<{ success: boolean; data?: { success: boolean; accessToken?: string; error?: string }; error?: string }>
  cancelOAuth(): Promise<{ success: boolean }>

  mcpList(): Promise<{ success: boolean; data?: { connected: unknown[]; saved: unknown[] } }>
  mcpDiscover(query?: string): Promise<{ success: boolean; data?: unknown[] }>
  mcpInstall(serverId: string, envVars?: Record<string, string>): Promise<{ success: boolean; data?: { config: unknown; toolCount: number }; error?: string }>
  mcpUninstall(serverId: string): Promise<{ success: boolean; error?: string }>
  mcpReconnect(serverId: string): Promise<{ success: boolean; data?: { toolCount: number }; error?: string }>

  planCreate(task: string, model: unknown, thinkingLevel: string, sessionId?: string): Promise<{ success: boolean; data?: unknown; error?: string }>
  planGet(planId: string): Promise<{ success: boolean; data?: unknown; error?: string }>
  planList(): Promise<{ success: boolean; data?: unknown[]; error?: string }>
  planExecuteStep(planId: string, stepId: string, editorContext: unknown, projectContext?: string): Promise<{ success: boolean; data?: { result: string; plan: unknown }; error?: string }>

  todoListGet(conversationId: string): Promise<{ success: boolean; data?: { list: unknown; progress: unknown } }>
  todoListClear(conversationId: string): Promise<{ success: boolean }>

  readFile(filePath: string): Promise<{ success: boolean; data?: string; error?: string }>
  writeFile(filePath: string, content: string): Promise<{ success: boolean; error?: string }>
  listFiles(rootPath: string): Promise<{ success: boolean; data?: unknown; error?: string }>
  openProject(): Promise<{ success: boolean; data?: { path: string; name: string; tree: unknown }; error?: string }>
  startFileWatch(rootPath: string): Promise<{ success: boolean; error?: string }>
  stopFileWatch(rootPath: string): Promise<{ success: boolean }>

  runTerminalCommand(command: string, cwd: string, timeoutMs?: number): Promise<{ success: boolean; data?: { exitCode: number; stdout: string; stderr: string; all: string }; error?: string }>

  onUIEvent(callback: (event: unknown) => void): () => void
  onFileChanged(callback: (data: unknown) => void): () => void
  onFileWatchEvent(callback: (data: unknown) => void): () => void
  onShortcut(channel: string, callback: () => void): () => void

  onMCPConnected(callback: (data: unknown) => void): () => void
  onMCPDisconnected(callback: (data: unknown) => void): () => void
  onMCPInstallProgress(callback: (data: unknown) => void): () => void
  onStreamFrame(callback: (data: unknown) => void): () => void

  askQuestion(question: string, options?: string[]): Promise<string>
  answerQuestion(requestId: string, answer: string): void
  onQuestionAsked(callback: (data: { requestId: string; question: string; options: string[] }) => void): () => void

  getDesktopSources(): Promise<{ success: boolean; data?: Array<{ id: string; name: string }>; error?: string }>

  /** Forward renderer-side errors to the main process for centralized logging. */
  logRendererError(payload: { message: string; stack?: string; componentStack?: string }): Promise<{ success: boolean }>
}

declare global {
  interface Window {
    agentAPI: AgentAPI
  }
}

export {}

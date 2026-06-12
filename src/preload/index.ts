import { contextBridge, ipcRenderer } from 'electron'
import { AGENT_IPC } from '../agent/types'

const invoke = <T = any>(channel: string, ...args: unknown[]): Promise<T> =>
  ipcRenderer.invoke(channel, ...args) as Promise<T>

const onStream = (cb: (event: any) => void) => {
  const handler = (_e: any, data: any) => cb(data)
  ipcRenderer.on('chat:stream:event', handler)
  return () => ipcRenderer.off('chat:stream:event', handler)
}

contextBridge.exposeInMainWorld('agentAPI', {
  invoke,

  runTask: (
    task: string,
    editorContext: unknown,
    projectRoot: string,
    modelOverride?: unknown,
    sessionId?: string,
    workingMode?: 'chat' | 'plan' | 'agent' | 'autopilot',
  ) =>
    invoke(AGENT_IPC.RUN_TASK, { task, editorContext, projectRoot, modelOverride, sessionId, workingMode }),

  cancelTask: (taskId: string) =>
    invoke(AGENT_IPC.CANCEL_TASK, { taskId }),

  getStatus: () =>
    invoke(AGENT_IPC.GET_STATUS),

  windowControl: (action: 'minimize' | 'maximize' | 'close' | 'isMaximized') =>
    invoke('window:control', { action }),

  isMaximized: () => invoke('window:control', { action: 'isMaximized' }),

  setApiKey: (apiKey: string) =>
    invoke('set-api-key', apiKey),

  streamChat: (
    payload: {
      sessionId: string
      model: unknown
      thinkingLevel: string
      text: string
      userMessageId?: string
      systemPrompt?: string
      workingMode?: 'chat' | 'plan' | 'agent' | 'autopilot'
    },
    onEvent: (event: any) => void,
  ) => {
    const unsub = onStream(onEvent)
    return invoke('chat:stream', payload).finally(() => {
      setTimeout(() => unsub(), 1000)
    })
  },

  addProvider: (config: {
    type: string
    apiKey?: string
    baseUrl?: string
    authMethod?: string
    oauthAccessToken?: string
  }) => invoke('provider:add', config),

  removeProvider: (type: string) => invoke('provider:remove', type),

  listProviders: () => invoke('provider:list'),

  validateProvider: (type: string, baseUrl?: string) =>
    invoke('provider:validate', type, baseUrl),

  listModels: (type: string, baseUrl?: string) =>
    invoke('provider:listModels', type, baseUrl),

  allModels: () => invoke('provider:allModels'),

  createSession: (opts?: Record<string, unknown>) =>
    invoke('session:create', opts),

  listSessions: () => invoke('session:list'),

  deleteSession: (sessionId: string) =>
    invoke('session:delete', { sessionId }),

  renameSession: (sessionId: string, title: string) =>
    invoke('session:rename', { sessionId, title }),

  switchModel: (sessionId: string, model: Record<string, unknown>, thinkingLevel?: string) =>
    invoke('session:switchModel', sessionId, model, thinkingLevel),

  switchThinkingLevel: (sessionId: string, level: string) =>
    invoke('session:switchThinkingLevel', sessionId, level),

  getContextState: (sessionId: string) =>
    invoke('session:contextState', sessionId),

  getAuthProviders: () => invoke('provider:authInfo'),

  startOAuth: (type: string) => invoke('provider:startOAuth', type),

  cancelOAuth: () => invoke('provider:cancelOAuth'),

  mcpList: () => invoke(AGENT_IPC.MCP_LIST),
  mcpDiscover: (query?: string) => invoke(AGENT_IPC.MCP_DISCOVER, { query }),
  mcpInstall: (serverId: string, envVars?: Record<string, string>) =>
    invoke(AGENT_IPC.MCP_INSTALL, { serverId, envVars }),
  mcpUninstall: (serverId: string) =>
    invoke(AGENT_IPC.MCP_UNINSTALL, { serverId }),
  mcpReconnect: (serverId: string) =>
    invoke(AGENT_IPC.MCP_RECONNECT, { serverId }),

  planCreate: (task: string, model: unknown, thinkingLevel: string, sessionId?: string) =>
    invoke('agent:plan_create', { task, model, thinkingLevel, sessionId }),
  planGet: (planId: string) => invoke('agent:plan_get', { planId }),
  planList: () => invoke('agent:plan_list'),
  planExecuteStep: (planId: string, stepId: string, editorContext: unknown, projectContext?: string) =>
    invoke('agent:plan_execute_step', { planId, stepId, editorContext, projectContext }),

  todoListGet: (conversationId: string) => invoke('agent:todo_list_get', { conversationId }),
  todoListClear: (conversationId: string) => invoke('agent:todo_list_clear', { conversationId }),

  readFile: (filePath: string) => invoke('file:read', filePath),
  writeFile: (filePath: string, content: string) =>
    invoke('file:write', { path: filePath, content }),
  listFiles: (rootPath: string) => invoke('file:list', rootPath),
  openProject: () => invoke('project:open'),
  startFileWatch: (rootPath: string) => invoke('file:watch:start', rootPath),
  stopFileWatch: (rootPath: string) => invoke('file:watch:stop', rootPath),

  runTerminalCommand: (command: string, cwd: string, timeoutMs?: number) =>
    invoke('terminal:run', { command, cwd, timeoutMs }),

  onUIEvent: (callback: (event: unknown) => void) => {
    const handler = (_e: any, data: any) => callback(data)
    ipcRenderer.on(AGENT_IPC.UI_EVENT, handler)
    return () => ipcRenderer.off(AGENT_IPC.UI_EVENT, handler)
  },

  onFileChanged: (callback: (data: unknown) => void) => {
    const handler = (_e: any, data: any) => callback(data)
    ipcRenderer.on(AGENT_IPC.FILE_CHANGED, handler)
    return () => ipcRenderer.off(AGENT_IPC.FILE_CHANGED, handler)
  },

  onFileWatchEvent: (callback: (data: unknown) => void) => {
    const handler = (_e: any, data: any) => callback(data)
    ipcRenderer.on('file:watch:event', handler)
    return () => ipcRenderer.off('file:watch:event', handler)
  },

  onShortcut: (channel: string, callback: () => void) => {
    const handler = () => callback()
    ipcRenderer.on(channel, handler)
    return () => ipcRenderer.off(channel, handler)
  },

  onMCPConnected: (callback: (data: unknown) => void) => {
    const handler = (_e: any, data: any) => callback(data)
    ipcRenderer.on('agent:mcp_connected', handler)
    return () => ipcRenderer.off('agent:mcp_connected', handler)
  },

  onMCPDisconnected: (callback: (data: unknown) => void) => {
    const handler = (_e: any, data: any) => callback(data)
    ipcRenderer.on('agent:mcp_disconnected', handler)
    return () => ipcRenderer.off('agent:mcp_disconnected', handler)
  },

  onMCPInstallProgress: (callback: (data: unknown) => void) => {
    const handler = (_e: any, data: any) => callback(data)
    ipcRenderer.on('agent:mcp_install_progress', handler)
    return () => ipcRenderer.off('agent:mcp_install_progress', handler)
  },

  onStreamFrame: (callback: (data: unknown) => void) => {
    const handler = (_e: any, data: any) => callback(data)
    ipcRenderer.on('stream:frame', handler)
    return () => ipcRenderer.off('stream:frame', handler)
  },

  askQuestion: (question: string, options?: string[]) =>
    ipcRenderer.invoke('agent:ask_question', question, options),

  answerQuestion: (requestId: string, answer: string) =>
    ipcRenderer.send('agent:question_answered', { requestId: requestId || undefined, answer }),

  onQuestionAsked: (callback: (data: { requestId: string; question: string; options: string[] }) => void) => {
    const handler = (_e: any, data: any) => callback(data)
    ipcRenderer.on('agent:question_asked', handler)
    return () => ipcRenderer.off('agent:question_asked', handler)
  },

  getDesktopSources: () => invoke('desktop:get-sources'),

  notifyWebviewReady: () => invoke('webview:dom-ready'),

  /** Forward renderer-side errors to the main process for centralized logging. */
  logRendererError: (payload: { message: string; stack?: string; componentStack?: string }) =>
    invoke('app:log_error', payload).catch(() => { /* best effort */ }),
})

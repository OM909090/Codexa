import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { IPC, type CodexaApi } from '@shared/ipc'

/** Invoke a request channel. */
function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  return ipcRenderer.invoke(channel, ...args) as Promise<T>
}

/** Subscribe to a push channel; returns an unsubscribe function. */
function on(channel: string, cb: (...args: never[]) => void): () => void {
  const listener = (_e: IpcRendererEvent, ...args: unknown[]): void =>
    (cb as (...a: unknown[]) => void)(...args)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: CodexaApi = {
  // app
  ping: () => invoke(IPC.appPing),
  onAppError: (cb) => on(IPC.appError, cb as never),
  logClient: (category, event, fields) => invoke(IPC.logClient, category, event, fields),
  saveWhiteboardImage: (workspace, pngDataUrl) => invoke(IPC.whiteboardSave, workspace, pngDataUrl),
  loadWhiteboardDoc: (workspace) => invoke(IPC.whiteboardLoadDoc, workspace),
  saveWhiteboardDoc: (workspace, json) => invoke(IPC.whiteboardSaveDoc, workspace, json),
  onWhiteboardChanged: (cb) => on(IPC.whiteboardChanged, cb as never),
  onWhiteboardDraw: (cb) => on(IPC.whiteboardDraw, cb as never),
  pullWhiteboardDraw: (workspace) => invoke(IPC.whiteboardPullDraw, workspace),
  exportArtifact: (input) => invoke(IPC.artifactExport, input),
  captureWindowRegion: (rect) => invoke(IPC.windowCaptureRegion, rect),
  // settings
  getSettings: () => invoke(IPC.settingsGet),
  saveSettings: (patch) => invoke(IPC.settingsSave, patch),
  onSettingsChanged: (cb) => on(IPC.settingsChanged, cb as never),
  // window / island
  windowControl: (action) => invoke(IPC.windowControl, action),
  setIslandMode: (mode) => invoke(IPC.islandSetMode, mode),
  onIslandState: (cb) => on(IPC.islandState, cb as never),
  // chat
  sendTask: (text, attachments) => invoke(IPC.chatSend, text, attachments),
  sendTaskToWorkspace: (workspace, text, attachments) => invoke(IPC.chatSendToWorkspace, workspace, text, attachments),
  cancelTask: (taskId) => invoke(IPC.chatCancel, taskId),
  cancelWorkspace: (workspace) => invoke(IPC.chatCancelWorkspace, workspace),
  onAgentEvent: (cb) => on(IPC.agentEvent, cb as never),
  onAgentControl: (cb) => on(IPC.agentControl, cb as never),
  // workspace
  switchWorkspace: (workspace) => invoke(IPC.workspaceSwitch, workspace),
  onWorkspaceActiveChanged: (cb) => on(IPC.workspaceActiveChanged, cb as never),
  // permissions (Full-Access toggle)
  getFullAccess: () => invoke(IPC.permissionsGet),
  setFullAccess: (workspace, full) => invoke(IPC.permissionsSet, workspace, full),
  // sessions
  listSessions: (limit) => invoke(IPC.sessionList, limit),
  listSessionState: () => invoke(IPC.sessionListState),
  getSessionMessages: (sessionId) => invoke(IPC.sessionMessages, sessionId),
  startNewSession: (workspace) => invoke(IPC.sessionNew, workspace),
  restoreSession: (sessionId) => invoke(IPC.sessionRestore, sessionId),
  restoreWorkspaceSession: (workspace) => invoke(IPC.sessionRestoreWorkspace, workspace),
  deleteSession: (sessionId) => invoke(IPC.sessionDelete, sessionId),
  getUsageTotal: () => invoke(IPC.usageTotal),
  getSessionUsage: (sessionId) => invoke(IPC.usageSession, sessionId),
  getLastTurnUsage: (sessionId) => invoke(IPC.usageLastTurn, sessionId),
  getUsageStats: () => invoke(IPC.usageStats),
  listEpisodes: (workspace, limit) => invoke(IPC.episodesList, workspace, limit),
  promptSubAgent: (subAgentId, text) => invoke(IPC.subagentPrompt, subAgentId, text),
  listArtifacts: (scope) => invoke(IPC.artifactsList, scope),
  // marketplace
  getMarketplaceCatalog: () => invoke(IPC.marketplaceCatalog),
  installMarketplaceItem: (id) => invoke(IPC.marketplaceInstall, id),
  uninstallMarketplaceItem: (id) => invoke(IPC.marketplaceUninstall, id),
  setMarketplaceItemEnabled: (id, enabled) => invoke(IPC.marketplaceSetEnabled, id, enabled),
  addMcpServer: (input) => invoke(IPC.marketplaceAddMcp, input),
  browseClawHubSkills: (query, sort, cursor) => invoke(IPC.marketplaceBrowseSkills, query, sort, cursor),
  installClawHubSkill: (slug) => invoke(IPC.marketplaceInstallSkill, slug),
  installSkillRepo: (ref) => invoke(IPC.marketplaceInstallSkillRepo, ref),
  discoverSkillRepos: (query, limit) => invoke(IPC.marketplaceDiscoverSkillRepos, query, limit),
  syncLocalSkills: () => invoke(IPC.marketplaceSyncLocalSkills),
  listInstalledSkills: () => invoke(IPC.marketplaceListSkills),
  updateSkill: (id, patch) => invoke(IPC.marketplaceUpdateSkill, id, patch),
  deleteSkill: (id) => invoke(IPC.marketplaceDeleteSkill, id),
  onMarketplaceChanged: (cb) => on(IPC.marketplaceChanged, cb as never),
  // content studio (timeline video)
  listTimelines: () => invoke(IPC.videoList),
  getTimeline: (id) => invoke(IPC.videoGet, id),
  createTimeline: (input) => invoke(IPC.videoCreate, input),
  deleteTimeline: (id) => invoke(IPC.videoDelete, id),
  renderTimeline: (id, format) => invoke(IPC.videoRender, id, format),
  exportTimeline: (id, format, destPath) => invoke(IPC.videoExport, id, format, destPath),
  importMedia: (id) => invoke(IPC.videoImport, id),
  previewRender: (id) => invoke(IPC.videoPreview, id),
  listStudioAssets: (id) => invoke(IPC.videoAssets, id),
  previewStudioAsset: (id, path) => invoke(IPC.videoAssetPreview, id, path),
  applyClipOp: (id, clipId, op, params) => invoke(IPC.videoApplyOp, id, clipId, op, params),
  updateClipOp: (id, clipId, opId, patch) => invoke(IPC.videoUpdateOp, id, clipId, opId, patch),
  removeClipOp: (id, clipId, opId) => invoke(IPC.videoRemoveOp, id, clipId, opId),
  onStudioChanged: (cb) => on(IPC.studioChanged, cb as never),
  onStudioAsset: (cb) => on(IPC.studioAsset, cb as never),
  onStudioGathering: (cb) => on(IPC.studioGathering, cb as never),
  onSessionCreated: (cb) => on(IPC.sessionCreated, cb as never),
  onSessionHistory: (cb) => on(IPC.sessionHistory, cb as never),
  // models
  listModels: () => invoke(IPC.modelsList),
  // apps
  listApps: (query) => invoke(IPC.appsList, query),
  // files
  openProject: () => invoke(IPC.projectOpen),
  readFile: (path) => invoke(IPC.fileRead, path),
  writeFile: (path, content) => invoke(IPC.fileWrite, path, content),
  getFileTree: (root) => invoke(IPC.fileTree, root),
  listWorkspaceFiles: (workspace) => invoke(IPC.workspaceFilesList, workspace),
  openWorkspaceFile: (workspace, path) => invoke(IPC.workspaceOpenFile, workspace, path),
  onFileOpen: (cb) => on(IPC.fileOpen, cb as never),
  getOpenFile: (workspace) => invoke(IPC.fileGetOpen, workspace),
  // terminal
  createTerminal: (cwd) => invoke(IPC.terminalCreate, cwd),
  sendTerminalInput: (id, data) => invoke(IPC.terminalInput, id, data),
  resizeTerminal: (id, cols, rows) => invoke(IPC.terminalResize, id, cols, rows),
  killTerminal: (id) => invoke(IPC.terminalKill, id),
  onTerminalData: (cb) => on(IPC.terminalData, cb as never),
  // voice
  voiceControl: (action) => invoke(IPC.voiceControl, action),
  onVoiceState: (cb) => on(IPC.voiceState, cb as never),
  sendVoiceAudio: (audioBase64) => invoke(IPC.voiceAudio, audioBase64),
  sendVoiceInterim: (audioBase64) => invoke(IPC.voiceAudioInterim, audioBase64),
  onVoiceSpeak: (cb) => on(IPC.voiceSpeak, cb as never),
  onVoiceAudio: (cb) => on(IPC.voicePlay, cb as never),
  onVoiceFlush: (cb) => on(IPC.voiceFlush, cb as never),
  notifyVoicePlaybackIdle: () => invoke(IPC.voicePlaybackIdle),
  onVoiceTranscript: (cb) => on(IPC.voiceTranscript, cb as never),
  onVoiceNotice: (cb) => on(IPC.voiceNotice, cb as never),
  listVoices: () => invoke(IPC.voiceListVoices),
  getVoiceCatalog: () => invoke(IPC.voiceCatalog),
  previewVoice: (voice) => invoke(IPC.voicePreview, voice),
  // mcp
  listMcpServers: () => invoke(IPC.mcpList),
  onMcpToolsChanged: (cb) => on(IPC.mcpToolsChanged, cb as never),
  // embedded browser
  browserNavigate: (url, workspace) => invoke(IPC.browserNavigate, url, workspace),
  browserSetBounds: (rect, workspace) => invoke(IPC.browserSetBounds, rect, workspace),
  browserShow: (visible, workspace) => invoke(IPC.browserShow, visible, workspace),
  browserBack: (workspace) => invoke(IPC.browserBack, workspace),
  browserForward: (workspace) => invoke(IPC.browserForward, workspace),
  browserReload: (workspace) => invoke(IPC.browserReload, workspace),
  getBrowserState: (workspace) => invoke(IPC.browserGetState, workspace),
  onBrowserState: (cb) => on(IPC.browserState, cb as never),
  onBrowserAction: (cb) => on(IPC.browserAction, cb as never),
  browserScreenshot: (workspace) => invoke(IPC.browserScreenshot, workspace),
  browserInspectAt: (nx, ny, workspace) => invoke(IPC.browserInspectAt, nx, ny, workspace),
  // desktop control (cua-driver)
  getCuaDriverStatus: () => invoke(IPC.desktopCuaStatus),
  installCuaDriver: () => invoke(IPC.desktopCuaInstall),
  // tool approval
  onToolApprovalRequest: (cb) => on(IPC.toolApprovalRequest, cb as never),
  respondToolApproval: (taskId, toolId, approved) =>
    invoke(IPC.toolApprovalRespond, taskId, toolId, approved),
  onToolApprovalResolved: (cb) => on(IPC.toolApprovalResolved, cb as never),
  // whatsapp workspace
  whatsappConnect: () => invoke(IPC.whatsappConnect),
  whatsappDisconnect: () => invoke(IPC.whatsappDisconnect),
  whatsappGetState: () => invoke(IPC.whatsappGetState),
  whatsappListContacts: () => invoke(IPC.whatsappListContacts),
  whatsappListMessages: (jid) => invoke(IPC.whatsappListMessages, jid),
  whatsappPauseContact: (jid, paused) => invoke(IPC.whatsappPauseContact, jid, paused),
  whatsappSetAutoReply: (on) => invoke(IPC.whatsappSetAutoReply, on),
  onWhatsAppState: (cb) => on(IPC.whatsappState, cb as never),
  onWhatsAppContacts: (cb) => on(IPC.whatsappContacts, cb as never),
  onWhatsAppMessage: (cb) => on(IPC.whatsappMessage, cb as never),
  // knowledge graph
  getKnowledgeGraph: (filter) => invoke(IPC.knowledgeGraph, filter),
  getKnowledgeNode: (id) => invoke(IPC.knowledgeNode, id),
  searchKnowledge: (query, filter) => invoke(IPC.knowledgeSearch, query, filter),
  reindexKnowledge: () => invoke(IPC.knowledgeReindex),
  onKnowledgeChanged: (cb) => on(IPC.knowledgeChanged, cb as never),
  // multi-agent orchestration (Swarm)
  startOrchestration: (goal, opts) => invoke(IPC.orchestrationStart, goal, opts),
  cancelOrchestration: () => invoke(IPC.orchestrationCancel),
  getOrchestrationState: () => invoke(IPC.orchestrationState),
  clearOrchestration: () => invoke(IPC.orchestrationClear),
  onOrchestrationEvent: (cb) => on(IPC.orchestrationEvent, cb as never),
  // system-stability spine — new renderer-facing signals (inert until subscribed)
  onToolFailed: (cb) => on(IPC.toolFailed, cb as never),
  onChannelHealth: (cb) => on(IPC.channelHealth, cb as never),
  getChannelHealth: () => invoke(IPC.channelGetHealth),
  getDiagnostics: () => invoke(IPC.diagnosticsSnapshot),
  onActivityChanged: (cb) => on(IPC.activityChanged, cb as never),
  getActivitySnapshot: () => invoke(IPC.activitySnapshot),
  onAgentComm: (cb) => on(IPC.agentComm, cb as never),
  listAgentComm: () => invoke(IPC.agentCommList),
  onArtifactChanged: (cb) => on(IPC.artifactChanged, cb as never),
  onBrowserClickmapStale: (cb) => on(IPC.browserClickmapStale, cb as never),
  // dependency check
  onDepCheckResult: (cb) => on(IPC.depCheckResult, cb as never)
}

contextBridge.exposeInMainWorld('codexa', api)

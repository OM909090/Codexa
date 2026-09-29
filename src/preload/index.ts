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
  rendererReady: () => invoke(IPC.rendererReady),
  onUpdateAvailable: (cb) => on(IPC.updateAvailable, cb),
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
  revertConversationTo: (workspace, conversationId, userTurnIndex) =>
    invoke(IPC.chatRevertTo, workspace, conversationId, userTurnIndex),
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
  listSubAgentSessions: (parentSessionId) => invoke(IPC.sessionChildren, parentSessionId),
  startNewSession: (workspace) => invoke(IPC.sessionNew, workspace),
  restoreSession: (sessionId) => invoke(IPC.sessionRestore, sessionId),
  restoreWorkspaceSession: (workspace) => invoke(IPC.sessionRestoreWorkspace, workspace),
  deleteSession: (sessionId) => invoke(IPC.sessionDelete, sessionId),
  getUsageTotal: () => invoke(IPC.usageTotal),
  getSessionUsage: (sessionId) => invoke(IPC.usageSession, sessionId),
  getLastTurnUsage: (sessionId) => invoke(IPC.usageLastTurn, sessionId),
  getCompactionReport: (workspace, sessionId) => invoke(IPC.compactionReport, workspace, sessionId),
  getContextState: (sessionId) => invoke(IPC.contextState, sessionId),
  getUsageStats: () => invoke(IPC.usageStats),
  listEpisodes: (workspace, limit) => invoke(IPC.episodesList, workspace, limit),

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
  onSessionCreated: (cb) => on(IPC.sessionCreated, cb as never),
  onSessionHistory: (cb) => on(IPC.sessionHistory, cb as never),
  onSessionDeleted: (cb) => on(IPC.sessionDeleted, cb as never),
  // models
  listModels: () => invoke(IPC.modelsList),
  getActiveModel: () => invoke(IPC.modelsActive),
  // apps
  listApps: (query) => invoke(IPC.appsList, query),
  // files
  openProject: () => invoke(IPC.projectOpen),
  openProjectPath: (dir) => invoke(IPC.projectOpenPath, dir),
  getRecentProjects: () => invoke(IPC.projectRecents),
  // generation revert / undo
  listRevertableGenerations: (workspace) => invoke(IPC.generationList, workspace),
  revertGeneration: (generationId, opts) => invoke(IPC.generationRevert, generationId, opts),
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
  dictate: (audioBase64, final) => invoke(IPC.voiceDictate, audioBase64, final),
  refineDictation: (text) => invoke(IPC.voiceDictateRefine, text),
  voiceActivity: (activity) => invoke(IPC.voiceActivity, activity),
  onVoiceAudio: (cb) => on(IPC.voicePlay, cb as never),
  onVoiceFlush: (cb) => on(IPC.voiceFlush, cb as never),
  notifyVoicePlaybackIdle: () => invoke(IPC.voicePlaybackIdle),
  onVoiceTranscript: (cb) => on(IPC.voiceTranscript, cb as never),
  onVoiceNotice: (cb) => on(IPC.voiceNotice, cb as never),
  listVoices: () => invoke(IPC.voiceListVoices),
  getVoiceCatalog: () => invoke(IPC.voiceCatalog),
  previewVoice: (voice) => invoke(IPC.voicePreview, voice),
  probeCloudVoice: () => invoke(IPC.voiceCloudProbe),
  applyCloudVoice: (patch) => invoke(IPC.voiceCloudApply, patch),
  // mcp
  listMcpServers: () => invoke(IPC.mcpList),
  onMcpToolsChanged: (cb) => on(IPC.mcpToolsChanged, cb as never),
  // BrowserOS live view-only mirror
  onBrowserFrame: (cb) => on(IPC.browserFrame, cb as never),
  // tool approval
  onToolApprovalRequest: (cb) => on(IPC.toolApprovalRequest, cb as never),
  respondToolApproval: (taskId, toolId, approved) =>
    invoke(IPC.toolApprovalRespond, taskId, toolId, approved),
  onToolApprovalResolved: (cb) => on(IPC.toolApprovalResolved, cb as never),
  // ask-questions
  onAskRequest: (cb) => on(IPC.askRequest, cb as never),
  respondAsk: (id, answers) => invoke(IPC.askRespond, id, answers),
  onAskResolved: (cb) => on(IPC.askResolved, cb as never),
  // whatsapp workspace
  whatsappConnect: () => invoke(IPC.whatsappConnect),
  whatsappDisconnect: () => invoke(IPC.whatsappDisconnect),
  whatsappGetState: () => invoke(IPC.whatsappGetState),
  whatsappListContacts: () => invoke(IPC.whatsappListContacts),
  whatsappListMessages: (jid) => invoke(IPC.whatsappListMessages, jid),
  whatsappDownloadMedia: (jid, waId) => invoke(IPC.whatsappDownloadMedia, jid, waId),
  whatsappContextUsage: () => invoke(IPC.whatsappContextUsage),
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
  getKnowledgeHealth: () => invoke(IPC.knowledgeHealth),
  retryKnowledgeIngest: () => invoke(IPC.knowledgeRetryIngest),
  // swarm (multi-agent work on the Code workspace's open project)
  getSwarmState: () => invoke(IPC.swarmState),
  mapSwarmRepo: () => invoke(IPC.swarmMap),
  getSwarmTrace: (agentId) => invoke(IPC.swarmTrace, agentId),
  steerSwarmAgent: (agentId, text) => invoke(IPC.swarmSteer, agentId, text),
  addSwarmNote: (input) => invoke(IPC.swarmNote, input),
  cancelSwarm: () => invoke(IPC.swarmCancel),
  clearSwarm: () => invoke(IPC.swarmClear),
  onSwarmEvent: (cb) => on(IPC.swarmEvent, cb as never),
  // system-stability spine — new renderer-facing signals (inert until subscribed)
  onToolFailed: (cb) => on(IPC.toolFailed, cb as never),
  onChannelHealth: (cb) => on(IPC.channelHealth, cb as never),
  getChannelHealth: () => invoke(IPC.channelGetHealth),
  getDiagnostics: () => invoke(IPC.diagnosticsSnapshot),
  getReportedIssues: () => invoke(IPC.reportedIssues),
  onIssueReported: (cb) => on(IPC.issueReported, cb as never),
  onActivityChanged: (cb) => on(IPC.activityChanged, cb as never),
  getActivitySnapshot: () => invoke(IPC.activitySnapshot),
  onAgentComm: (cb) => on(IPC.agentComm, cb as never),
  listAgentComm: () => invoke(IPC.agentCommList),
  onArtifactChanged: (cb) => on(IPC.artifactChanged, cb as never),
  // dependency check
  onDepCheckResult: (cb) => on(IPC.depCheckResult, cb as never)
}

contextBridge.exposeInMainWorld('codexa', api)

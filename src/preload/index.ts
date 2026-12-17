import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { IPC, type CodexaApi } from '@shared/ipc'

/** Invoke a request channel. */
function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  return ipcRenderer.invoke(channel, ...args) as Promise<T>
}

/** Multiplexed push-channel subscribers: registers at most ONE ipcRenderer.on
 *  listener per channel so persistent multi-workspace views never exceed
 *  EventEmitter MaxListeners or duplicate contextBridge crossings. */
const channelSubs = new Map<string, Set<(...args: unknown[]) => void>>()
const channelHandlers = new Map<string, (e: IpcRendererEvent, ...args: unknown[]) => void>()

/** Subscribe to a push channel; returns an unsubscribe function. */
function on<T extends unknown[]>(channel: string, cb: (...args: T) => void): () => void {
  const fn = (...args: unknown[]): void => {
    ;(cb as (...a: unknown[]) => void)(...args)
  }
  let subs = channelSubs.get(channel)
  if (!subs) {
    subs = new Set()
    channelSubs.set(channel, subs)
    const handler = (_e: IpcRendererEvent, ...args: unknown[]): void => {
      for (const listener of [...(channelSubs.get(channel) ?? [])]) {
        try {
          listener(...args)
        } catch (err) {
          console.error(`[preload] listener error on ${channel}:`, err)
        }
      }
    }
    channelHandlers.set(channel, handler)
    ipcRenderer.on(channel, handler)
  }
  subs.add(fn)
  return () => {
    const current = channelSubs.get(channel)
    if (!current) return
    current.delete(fn)
    if (current.size === 0) {
      channelSubs.delete(channel)
      const handler = channelHandlers.get(channel)
      if (handler) {
        ipcRenderer.removeListener(channel, handler)
        channelHandlers.delete(channel)
      }
    }
  }
}

/** Build the strictly-typed CodexaApi bridge exposed to the renderer. */
export function createCodexaApi(): CodexaApi {
  return {
    // app
    ping: () => invoke(IPC.appPing),
    onAppError: (cb) => on(IPC.appError, cb),
    rendererReady: () => invoke(IPC.rendererReady),
    onUpdateAvailable: (cb) => on(IPC.updateAvailable, cb),
    logClient: (category, event, fields) => invoke(IPC.logClient, category, event, fields),
    saveWhiteboardImage: (workspace, pngDataUrl) => invoke(IPC.whiteboardSave, workspace, pngDataUrl),
    loadWhiteboardDoc: (workspace) => invoke(IPC.whiteboardLoadDoc, workspace),
    saveWhiteboardDoc: (workspace, json) => invoke(IPC.whiteboardSaveDoc, workspace, json),
    onWhiteboardChanged: (cb) => on(IPC.whiteboardChanged, cb),
    onWhiteboardDraw: (cb) => on(IPC.whiteboardDraw, cb),
    pullWhiteboardDraw: (workspace) => invoke(IPC.whiteboardPullDraw, workspace),
    exportArtifact: (input) => invoke(IPC.artifactExport, input),
    captureWindowRegion: (rect) => invoke(IPC.windowCaptureRegion, rect),
    // settings
    getSettings: () => invoke(IPC.settingsGet),
    saveSettings: (patch) => invoke(IPC.settingsSave, patch),
    onSettingsChanged: (cb) => on(IPC.settingsChanged, cb),
    // window / island
    windowControl: (action) => invoke(IPC.windowControl, action),
    setIslandMode: (mode) => invoke(IPC.islandSetMode, mode),
    onIslandState: (cb) => on(IPC.islandState, cb),
    // chat
    sendTask: (text, attachments) => invoke(IPC.chatSend, text, attachments),
    sendTaskToWorkspace: (workspace, text, attachments, opts) => invoke(IPC.chatSendToWorkspace, workspace, text, attachments, opts),
    cancelTask: (taskId) => invoke(IPC.chatCancel, taskId),
    cancelWorkspace: (workspace) => invoke(IPC.chatCancelWorkspace, workspace),
    revertConversationTo: (workspace, conversationId, userTurnIndex) =>
      invoke(IPC.chatRevertTo, workspace, conversationId, userTurnIndex),
    onAgentEvent: (cb) => on(IPC.agentEvent, cb),
    onAgentControl: (cb) => on(IPC.agentControl, cb),
    // workspace
    switchWorkspace: (workspace) => invoke(IPC.workspaceSwitch, workspace),
    onWorkspaceActiveChanged: (cb) => on(IPC.workspaceActiveChanged, cb),
    // permissions (Full-Access toggle)
    getFullAccess: () => invoke(IPC.permissionsGet),
    setFullAccess: (workspace, full) => invoke(IPC.permissionsSet, workspace, full),
    // sessions
    listSessions: (limit) => invoke(IPC.sessionList, limit),
    migrateSession: (sessionId, workspace, title, destinationSessionId) =>
      invoke(IPC.sessionMigrate, sessionId, workspace, title, destinationSessionId),
    listSessionState: () => invoke(IPC.sessionListState),
    getSessionMessages: (sessionId) => invoke(IPC.sessionMessages, sessionId),
    listSubAgentSessions: (parentSessionId) => invoke(IPC.sessionChildren, parentSessionId),
    startNewSession: (workspace) => invoke(IPC.sessionNew, workspace),
    restoreSession: (sessionId) => invoke(IPC.sessionRestore, sessionId),
    restoreWorkspaceSession: (workspace) => invoke(IPC.sessionRestoreWorkspace, workspace),
    deleteSession: (sessionId) => invoke(IPC.sessionDelete, sessionId),
    renameSession: (sessionId, title) => invoke(IPC.sessionRename, sessionId, title),
    setSessionPinned: (sessionId, pinned) => invoke(IPC.sessionSetPinned, sessionId, pinned),
    setSessionArchived: (sessionId, archived) => invoke(IPC.sessionSetArchived, sessionId, archived),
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
    onMarketplaceChanged: (cb) => on(IPC.marketplaceChanged, cb),
    onSessionCreated: (cb) => on(IPC.sessionCreated, cb),
    onSessionHistory: (cb) => on(IPC.sessionHistory, cb),
    onSessionDeleted: (cb) => on(IPC.sessionDeleted, cb),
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
    listReviewGenerations: (workspace) => invoke(IPC.generationReviewList, workspace),
    getReviewFile: (generationId, absPath) => invoke(IPC.generationReviewFile, generationId, absPath),
    setReviewFile: (generationId, absPath, decision) => invoke(IPC.generationReviewSet, generationId, absPath, decision),
    applyReviewHunks: (generationId, absPath, rejected, force) => invoke(IPC.generationReviewApplyHunks, generationId, absPath, rejected, force),
    readFile: (path) => invoke(IPC.fileRead, path),
    writeFile: (path, content) => invoke(IPC.fileWrite, path, content),
    createDirectory: (path) => invoke(IPC.dirCreate, path),
    deleteFile: (path) => invoke(IPC.fileDelete, path),
    getFileTree: (root) => invoke(IPC.fileTree, root),
    listDir: (path, opts) => invoke(IPC.fileListDir, path, opts),
    searchFileContent: (root, query, opts) => invoke(IPC.fileSearchContent, root, query, opts),
    readMediaFile: (path, kind) => invoke(IPC.fileReadMedia, path, kind),
    fetchRemoteMedia: (url) => invoke(IPC.mediaFetchRemote, url),
    copyFile: (from, to) => invoke(IPC.fileCopy, from, to),
    clipboardFiles: () => invoke(IPC.fileClipboardFiles),
    renameFile: (from, to) => invoke(IPC.fileRename, from, to),
    watchProject: (root) => invoke(IPC.fileWatch, root),
    unwatchProject: (root) => invoke(IPC.fileUnwatch, root),
    onFileChanged: (cb) => on(IPC.fileChanged, cb),
    revealInFolder: (path) => invoke(IPC.shellReveal, path),
    listBackgroundCommands: (taskId) => invoke(IPC.backgroundList, taskId),
    terminateBackgroundCommand: (id) => invoke(IPC.backgroundTerminate, id),
    onBackgroundChanged: (cb) => on(IPC.backgroundChanged, cb),
    gitStatus: (root) => invoke(IPC.gitStatus, root),
    gitDiff: (root, path) => invoke(IPC.gitDiff, root, path),
    gitRestore: (root, path) => invoke(IPC.gitRestore, root, path),
    gitHeadContent: (root, path) => invoke(IPC.gitHead, root, path),
    gitRepoStatus: (root) => invoke(IPC.gitRepoStatus, root),
    gitRepoBranches: (root) => invoke(IPC.gitRepoBranches, root),
    gitRepoLog: (root, limit, skip) => invoke(IPC.gitRepoLog, root, limit, skip),
    gitRepoCommitStat: (root, sha) => invoke(IPC.gitRepoCommitStat, root, sha),
    gitRepoAheadBehind: (root) => invoke(IPC.gitRepoAheadBehind, root),
    gitRepoRemotes: (root) => invoke(IPC.gitRepoRemotes, root),
    gitRepoStashList: (root) => invoke(IPC.gitRepoStashList, root),
    gitRepoTags: (root) => invoke(IPC.gitRepoTags, root),
    gitRepoCompare: (root, base) => invoke(IPC.gitRepoCompare, root, base),
    gitRepoBlame: (root, path, maxLines) => invoke(IPC.gitRepoBlame, root, path, maxLines),
    gitRepoSetStaged: (root, path, staged) => invoke(IPC.gitRepoSetStaged, root, path, staged),
    gitRepoCommit: (root, message) => invoke(IPC.gitRepoCommit, root, message),
    gitRepoBranchCreate: (root, name, baseRef) => invoke(IPC.gitRepoBranchCreate, root, name, baseRef),
    gitRepoCheckout: (root, name, create) => invoke(IPC.gitRepoCheckout, root, name, create),
    gitRepoBranchRename: (root, oldName, newName) => invoke(IPC.gitRepoBranchRename, root, oldName, newName),
    gitRepoBranchDelete: (root, name, force) => invoke(IPC.gitRepoBranchDelete, root, name, force),
    gitRepoPush: (root) => invoke(IPC.gitRepoPush, root),
    gitRepoPull: (root) => invoke(IPC.gitRepoPull, root),
    gitRepoFetch: (root) => invoke(IPC.gitRepoFetch, root),
    gitRepoApplyPatch: (root, patch, mode) => invoke(IPC.gitRepoApplyPatch, root, patch, mode),
    gitRepoStashPush: (root, message) => invoke(IPC.gitRepoStashPush, root, message),
    gitRepoStashPop: (root) => invoke(IPC.gitRepoStashPop, root),
    gitRepoStashDrop: (root, index) => invoke(IPC.gitRepoStashDrop, root, index),
    gitRepoWorktrees: (root) => invoke(IPC.gitRepoWorktrees, root),
    gitRepoWorktreeCreate: (root, req) => invoke(IPC.gitRepoWorktreeCreate, root, req),
    // git workspace
    gitRepoState: (root) => invoke(IPC.gitRepoState, root),
    gitGraph: (root, query) => invoke(IPC.gitGraph, root, query),
    gitCommitDetails: (root, sha) => invoke(IPC.gitCommitDetails, root, sha),
    gitWorkingTree: (root) => invoke(IPC.gitWorkingTree, root),
    gitDiffSides: (root, target) => invoke(IPC.gitDiffSides, root, target),
    gitFilePatch: (root, path, staged) => invoke(IPC.gitFilePatch, root, path, staged),
    gitCompareRefs: (root, from, to) => invoke(IPC.gitCompareRefs, root, from, to),
    gitStashDetails: (root, index) => invoke(IPC.gitStashDetails, root, index),
    gitAttribution: (root) => invoke(IPC.gitAttribution, root),
    gitOp: (root, op) => invoke(IPC.gitOp, root, op),
    gitWatch: (root) => invoke(IPC.gitWatch, root),
    gitUnwatch: (root) => invoke(IPC.gitUnwatch, root),
    onGitChanged: (cb) => on(IPC.gitChanged, cb),
    // subagent teams
    teamList: (filter) => invoke(IPC.teamList, filter),
    teamGet: (teamId) => invoke(IPC.teamGet, teamId),
    teamCancel: (teamId, agentId) => invoke(IPC.teamCancel, teamId, agentId),
    teamDelete: (teamId) => invoke(IPC.teamDelete, teamId),
    teamClearFinished: (workspace) => invoke(IPC.teamClearFinished, workspace),
    teamResume: (teamId, agentId, instruction) => invoke(IPC.teamResume, teamId, agentId, instruction),
    teamSetModel: (teamId, agentId, model, reasoningEffort) => invoke(IPC.teamSetModel, teamId, agentId, model, reasoningEffort),
    teamDoc: (teamId, doc) => invoke(IPC.teamDoc, teamId, doc),
    teamPrivateFiles: (teamId, agentId) => invoke(IPC.teamPrivateFiles, teamId, agentId),
    teamReadPrivate: (teamId, agentId, rel) => invoke(IPC.teamReadPrivate, teamId, agentId, rel),
    teamFileDiff: (teamId, agentId, path) => invoke(IPC.teamFileDiff, teamId, agentId, path),
    teamIntegrationDiff: (teamId) => invoke(IPC.teamIntegrationDiff, teamId),
    teamPromoteIntegration: (teamId, mode) => invoke(IPC.teamPromoteIntegration, teamId, mode),
    onTeamChanged: (cb) => on(IPC.teamChanged, cb),
    onTeamDeleted: (cb) => on(IPC.teamDeleted, cb),
    listWorkspaceFiles: (workspace) => invoke(IPC.workspaceFilesList, workspace),
    openWorkspaceFile: (workspace, path) => invoke(IPC.workspaceOpenFile, workspace, path),
    getWelcomeGreeting: () => invoke(IPC.welcomeGreeting),
    getWelcomeSuggestions: () => invoke(IPC.welcomeSuggestions),
    onFileOpen: (cb) => on(IPC.fileOpen, cb),
    getOpenFile: (workspace) => invoke(IPC.fileGetOpen, workspace),
    // terminal
    createTerminal: (cwd) => invoke(IPC.terminalCreate, cwd),
    sendTerminalInput: (id, data) => invoke(IPC.terminalInput, id, data),
    resizeTerminal: (id, cols, rows) => invoke(IPC.terminalResize, id, cols, rows),
    killTerminal: (id) => invoke(IPC.terminalKill, id),
    onTerminalData: (cb) => on(IPC.terminalData, cb),
    // voice
    voiceControl: (action) => invoke(IPC.voiceControl, action),
    onVoiceState: (cb) => on(IPC.voiceState, cb),
    sendVoiceAudio: (audioBase64) => invoke(IPC.voiceAudio, audioBase64),
    sendVoiceInterim: (audioBase64) => invoke(IPC.voiceAudioInterim, audioBase64),
    dictate: (audioBase64, final) => invoke(IPC.voiceDictate, audioBase64, final),
    refineDictation: (text) => invoke(IPC.voiceDictateRefine, text),
    voiceActivity: (activity) => invoke(IPC.voiceActivity, activity),
    onVoiceAudio: (cb) => on(IPC.voicePlay, cb),
    onVoiceFlush: (cb) => on(IPC.voiceFlush, cb),
    notifyVoicePlaybackIdle: () => invoke(IPC.voicePlaybackIdle),
    onVoiceTranscript: (cb) => on(IPC.voiceTranscript, cb),
    onVoiceNotice: (cb) => on(IPC.voiceNotice, cb),
    listVoices: () => invoke(IPC.voiceListVoices),
    getVoiceCatalog: () => invoke(IPC.voiceCatalog),
    previewVoice: (voice) => invoke(IPC.voicePreview, voice),
    probeCloudVoice: () => invoke(IPC.voiceCloudProbe),
    applyCloudVoice: (patch) => invoke(IPC.voiceCloudApply, patch),
    benchmarkVoice: (req) => invoke(IPC.voiceBenchmark, req),
    // voice CALLING: mint the single-use pairing code a phone redeems, and read
    // back the LAN addresses it can dial.
    createCallPairingCode: (label) => invoke(IPC.callPairingCode, label),
    callGatewayInfo: () => invoke(IPC.callGatewayInfo),
    callList: (limit) => invoke(IPC.callList, limit),
    callDevices: () => invoke(IPC.callDevices),
    callEnd: (callId) => invoke(IPC.callEnd, callId),
    onCallState: (cb) => on(IPC.callState, cb),
    // mcp
    listMcpServers: () => invoke(IPC.mcpList),
    onMcpToolsChanged: (cb) => on(IPC.mcpToolsChanged, cb),
    // BrowserOS live view-only mirror
    onBrowserFrame: (cb) => on(IPC.browserFrame, cb),
    // tool approval
    onToolApprovalRequest: (cb) => on(IPC.toolApprovalRequest, cb),
    respondToolApproval: (taskId, toolId, approved) =>
      invoke(IPC.toolApprovalRespond, taskId, toolId, approved),
    onToolApprovalResolved: (cb) => on(IPC.toolApprovalResolved, cb),
    // ask-questions
    onAskRequest: (cb) => on(IPC.askRequest, cb),
    respondAsk: (id, answers) => invoke(IPC.askRespond, id, answers),
    onAskResolved: (cb) => on(IPC.askResolved, cb),
    // whatsapp workspace
    whatsappConnect: () => invoke(IPC.whatsappConnect),
    whatsappDisconnect: () => invoke(IPC.whatsappDisconnect),
    whatsappGetState: () => invoke(IPC.whatsappGetState),
    whatsappListContacts: () => invoke(IPC.whatsappListContacts),
    whatsappListMessages: (jid) => invoke(IPC.whatsappListMessages, jid),
    whatsappSyncNow: () => invoke(IPC.whatsappSync),
    whatsappDownloadMedia: (jid, waId) => invoke(IPC.whatsappDownloadMedia, jid, waId),
    whatsappMediaSaved: (jid, waId) => invoke(IPC.whatsappMediaSaved, jid, waId),
    whatsappContextUsage: () => invoke(IPC.whatsappContextUsage),
    whatsappKnowledgeCount: (jid) => invoke(IPC.whatsappKnowledgeCount, jid),
    getWhatsAppProbe: (jid) => invoke(IPC.whatsappProbe, jid),
    getWhatsAppContactLearning: (jid) => invoke(IPC.whatsappGetContactLearning, jid),
    whatsappForgetContact: (jid) => invoke(IPC.whatsappForgetContact, jid),
    whatsappAcceptStagedWrite: (jid, stagedId) => invoke(IPC.whatsappAcceptStagedWrite, jid, stagedId),
    whatsappRejectStagedWrite: (jid, stagedId) => invoke(IPC.whatsappRejectStagedWrite, jid, stagedId),
    whatsappPauseContact: (jid, paused) => invoke(IPC.whatsappPauseContact, jid, paused),
    whatsappSetAutoReply: (enabled) => invoke(IPC.whatsappSetAutoReply, enabled),
    whatsappMasterSnapshot: () => invoke(IPC.whatsappMasterSnapshot),
    whatsappMasterWorker: (jid) => invoke(IPC.whatsappMasterWorker, jid),
    whatsappMasterInstruct: (scope, jid, text) => invoke(IPC.whatsappMasterInstruct, scope, jid, text),
    whatsappMasterRevoke: (id) => invoke(IPC.whatsappMasterRevoke, id),
    whatsappMasterAssign: (jid, text, priority) => invoke(IPC.whatsappMasterAssign, jid, text, priority),
    whatsappMasterCancelTask: (taskId) => invoke(IPC.whatsappMasterCancelTask, taskId),
    whatsappMasterControl: (jid, action) => invoke(IPC.whatsappMasterControl, jid, action),
    whatsappMasterDecideReply: (taskId, approve) => invoke(IPC.whatsappMasterDecideReply, taskId, approve),
    whatsappMasterDecideRelay: (relayId, approve) => invoke(IPC.whatsappMasterDecideRelay, relayId, approve),
    whatsappMasterArchive: (q) => invoke(IPC.whatsappMasterArchive, q),
    whatsappMasterChat: (text, atts, sessionId) => invoke(IPC.whatsappMasterChat, text, atts, sessionId),
    whatsappMasterSessionsList: () => invoke(IPC.whatsappMasterSessionsList),
    whatsappMasterSessionCreate: (title) => invoke(IPC.whatsappMasterSessionCreate, title),
    whatsappMasterSessionLoad: (sessionId) => invoke(IPC.whatsappMasterSessionLoad, sessionId),
    whatsappMasterSessionDelete: (sessionId) => invoke(IPC.whatsappMasterSessionDelete, sessionId),
    whatsappOwnerSend: (jid, text) => invoke(IPC.whatsappOwnerSend, jid, text),
    onWhatsAppMaster: (cb) => on(IPC.whatsappMasterChanged, cb),
    onWhatsAppState: (cb) => on(IPC.whatsappState, cb),
    onWhatsAppContacts: (cb) => on(IPC.whatsappContacts, cb),
    onWhatsAppMessage: (cb) => on(IPC.whatsappMessage, cb),
    // knowledge graph
    getKnowledgeGraph: (filter) => invoke(IPC.knowledgeGraph, filter),
    getKnowledgeNode: (id) => invoke(IPC.knowledgeNode, id),
    searchKnowledge: (query, filter) => invoke(IPC.knowledgeSearch, query, filter),
    reindexKnowledge: () => invoke(IPC.knowledgeReindex),
    testEmbeddings: () => invoke(IPC.embeddingsTest),
    getEmbeddingsStats: () => invoke(IPC.embeddingsStats),
    onKnowledgeChanged: (cb) => on(IPC.knowledgeChanged, cb),
    getKnowledgeHealth: () => invoke(IPC.knowledgeHealth),
    retryKnowledgeIngest: () => invoke(IPC.knowledgeRetryIngest),
    // agent workspaces (parallel-task isolation + the integration pipeline)
    listAgentWorkspaces: () => invoke(IPC.agentWorkspaces),
    reviewAgentWorkspace: (taskId) => invoke(IPC.agentWorkspaceReview, taskId),
    checkAgentWorkspace: (taskId) => invoke(IPC.agentWorkspaceChecks, taskId),
    promoteAgentWorkspace: (taskId, opts) => invoke(IPC.agentWorkspacePromote, taskId, opts),
    releaseAgentWorkspace: (taskId, opts) => invoke(IPC.agentWorkspaceRelease, taskId, opts),
    // system-stability spine — new renderer-facing signals (inert until subscribed)
    onToolFailed: (cb) => on(IPC.toolFailed, cb),
    onChannelHealth: (cb) => on(IPC.channelHealth, cb),
    getChannelHealth: () => invoke(IPC.channelGetHealth),
    getDiagnostics: () => invoke(IPC.diagnosticsSnapshot),
    getComputerUseStatus: () => invoke(IPC.computerUseStatus),
    getReportedIssues: () => invoke(IPC.reportedIssues),
    onIssueReported: (cb) => on(IPC.issueReported, cb),
    onActivityChanged: (cb) => on(IPC.activityChanged, cb),
    getActivitySnapshot: () => invoke(IPC.activitySnapshot),
    onAgentComm: (cb) => on(IPC.agentComm, cb),
    listAgentComm: () => invoke(IPC.agentCommList),
    listSchedules: () => invoke(IPC.scheduleList),
    listScheduleRuns: (limit?: number) => invoke(IPC.scheduleRuns, limit),
    onScheduleChanged: (cb) => on(IPC.scheduleChanged, cb),
    onArtifactChanged: (cb) => on(IPC.artifactChanged, cb),
    // dependency check
    onDepCheckResult: (cb) => on(IPC.depCheckResult, cb)
  }
}

contextBridge.exposeInMainWorld('codexa', createCodexaApi())

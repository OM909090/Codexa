import type { WaArchiveHit, WaInstruction, WaMasterSnapshot, WaRelay, WaWorker, WaWorkerDetail, WaWorkerTask } from './waMaster'
import type { AgentEvent, AppError, IslandState, VoiceState, VoiceOption, VoiceEngineInfo, WorkspaceId, PlatformId, Rect, BrowserFrame, AgentControl, WhatsAppContactLearning, ContactProfile, WhatsAppState, WhatsAppContact, WhatsAppMessage, WhatsAppMediaBlob, KgNodeType, KgEdgeType, ToolUseBlock, ToolResultPayload, ChannelHealth, ToolFailure, ActivitySnapshot, AgentCommRecord, OpenFile, ArtifactKind, WhiteboardDrawSpec, DiagnosticsSnapshot, ReportedIssue, CompactionReport, ContextState, BenchRequest, BenchResult } from './types'
import type { Settings, ReasoningEffort } from './settings'
import type { MediaKind } from './fileKind'
import type {
  AgentWorkspaceCheckResult,
  AgentWorkspacePromotion,
  AgentWorkspaceReview,
  AgentWorkspaceView
} from './agentWorkspace'

/**
 * The renderer ↔ main IPC contract. Three parts kept in lockstep:
 *   1. `IPC` — channel-name constants (no magic strings anywhere else).
 *   2. DTOs — payload shapes crossing the bridge.
 *   3. `CodexaApi` — the typed `window.codexa` surface exposed by preload.
 *
 * This is the frozen contract: preload, every IPC handler, and the renderer
 * all import from here. Add a feature => add a channel + a CodexaApi method.
 */

// ── Channel constants ───────────────────────────────────────────────────────
export const IPC = {
  // app
  appPing: 'app:ping',
  appError: 'app:error',
  // the MAIN renderer announcing it has subscribed to its push channels, so main
  // can replay the error reports it queued before any renderer could listen
  rendererReady: 'renderer:ready',
  // diagnostics: renderer → main structured log (route/view changes, UI faults)
  logClient: 'log:client',
  // whiteboard: persist a rasterized (tldraw) PNG into the workspace's data folder
  whiteboardSave: 'whiteboard:save',
  // whiteboard document (.tldr) two-way sync: load the workspace's board into the
  // canvas (so programmatically-drawn diagrams appear) + persist canvas edits
  whiteboardLoadDoc: 'whiteboard:load-doc',
  whiteboardSaveDoc: 'whiteboard:save-doc',
  // push: a workspace's whiteboard.tldr changed on disk → reload the open canvas
  whiteboardChanged: 'whiteboard:changed',
  // push: agent asked to draw on the editable board → canvas pulls buffered specs
  whiteboardDraw: 'whiteboard:draw',
  // pull: drain the workspace's buffered agent draw spec(s) (mount-race safe)
  whiteboardPullDraw: 'whiteboard:pull-draw',
  // export a live artifact (markdown/code/diagram/page) to a PDF/DOCX file
  artifactExport: 'artifact:export',
  // capture a region of the app window's OWN renderer (incl. file/artifact
  // viewer iframes) for the render-area clip tool
  windowCaptureRegion: 'window:capture-region',
  // settings
  settingsGet: 'settings:get',
  settingsSave: 'settings:save',
  settingsChanged: 'settings:changed',
  // window / island
  windowControl: 'window:control',
  islandSetMode: 'island:set-mode',
  islandState: 'island:state',
  // chat
  chatSend: 'chat:send',
  chatSendToWorkspace: 'chat:send-to-workspace',
  chatCancel: 'chat:cancel',
  chatCancelWorkspace: 'chat:cancel-workspace',
  /** Conversation revert: truncate a turn (+ everything after) from the transcript
   *  and the live LLM window; returns the reverted prompt text for the composer. */
  chatRevertTo: 'chat:revert-to',
  agentEvent: 'agent:event',
  agentControl: 'agent:control',
  // workspace
  workspaceSwitch: 'workspace:switch',
  workspaceActiveChanged: 'workspace:active-changed',
  // permissions (per-workspace Full-Access toggle)
  permissionsGet: 'permissions:get',
  permissionsSet: 'permissions:set',
  // sessions
  sessionList: 'session:list',
  sessionListState: 'session:list-state',
  sessionMessages: 'session:messages',
  /** Subagent sessions belonging to one master session (the drill-in list). */
  sessionChildren: 'session:children',
  sessionNew: 'session:new',
  sessionRestore: 'session:restore',
  sessionRestoreWorkspace: 'session:restore-workspace',
  sessionDelete: 'session:delete',
  /** Durable session rename — sets `sessions.custom_title` (display override
   *  only; the stored `title` is never rewritten). */
  sessionRename: 'session:rename',
  /** Durable session pin flag — sets `sessions.pinned` (0/1). */
  sessionSetPinned: 'session:set-pinned',
  /** Durable session archive flag — sets `sessions.archived` (0/1). */
  sessionSetArchived: 'session:set-archived',
  /** Migrate a past session's work into the working session's context. */
  sessionMigrate: 'session:migrate',
  sessionCreated: 'session:created',
  sessionHistory: 'session:history',
  /** A session was permanently deleted — the renderer drops it from lists and
   *  clears the transcript if it was the one being viewed (real-time). */
  sessionDeleted: 'session:deleted',
  usageTotal: 'usage:total',
  usageSession: 'usage:session',
  usageLastTurn: 'usage:lastTurn',
  /** Persisted live-context ledger for a session (context-gauge hydrate). */
  contextState: 'context:state',
  usageStats: 'usage:stats',
  /** Latest cached context-compaction report for a workspace (dropdown seed). */
  compactionReport: 'compaction:report',
  // episodic memory
  episodesList: 'episodes:list',
  // shared artifact store (assistant/code)
  artifactsList: 'artifacts:list',
  // marketplace (MCP servers + ClawHub skills)
  marketplaceCatalog: 'marketplace:catalog',
  marketplaceInstall: 'marketplace:install',
  marketplaceUninstall: 'marketplace:uninstall',
  marketplaceSetEnabled: 'marketplace:set-enabled',
  marketplaceAddMcp: 'marketplace:add-mcp',
  marketplaceBrowseSkills: 'marketplace:browse-skills',
  marketplaceInstallSkill: 'marketplace:install-skill',
  marketplaceInstallSkillRepo: 'marketplace:install-skill-repo',
  marketplaceDiscoverSkillRepos: 'marketplace:discover-skill-repos',
  marketplaceSyncLocalSkills: 'marketplace:sync-local-skills',
  marketplaceListSkills: 'marketplace:list-skills',
  marketplaceUpdateSkill: 'marketplace:update-skill',
  marketplaceDeleteSkill: 'marketplace:delete-skill',
  marketplaceChanged: 'marketplace:changed',
  // models / provider
  modelsList: 'models:list',
  /** Authoritative capabilities of the ACTIVE model, as the agent resolves them. */
  modelsActive: 'models:active',
  // apps
  appsList: 'apps:list',
  // generation revert / undo
  /** List revertable agent generations (file-touching runs), for the chat UI. */
  generationList: 'generation:list',
  /** Revert (or re-apply) one generation's file changes. */
  generationRevert: 'generation:revert',
  /** List generations with per-file REVIEW state (pending/approved/rejected). */
  generationReviewList: 'generation:review-list',
  /** Read ONE file's before/after + review decision, for the diff view. */
  generationReviewFile: 'generation:review-file',
  /** Set the review decision for ONE file in a generation. */
  generationReviewSet: 'generation:review-set',
  /** Apply hunk-level decisions: rejecting a hunk restores ONLY that hunk's old lines, leaving approved hunks in place. */
  generationReviewApplyHunks: 'generation:review-apply-hunks',
  // files / project
  projectOpen: 'project:open',
  /** Re-open a KNOWN folder by absolute path (recents click) — no native picker. */
  projectOpenPath: 'project:open-path',
  /** The persisted recents history + last-opened folder (boot auto-reopen + UI). */
  projectRecents: 'project:recents',
  fileRead: 'file:read',
  fileWrite: 'file:write',
  dirCreate: 'dir:create',
  fileDelete: 'file:delete',
  fileTree: 'file:tree',
  /** List ONE directory (the lazy explorer's read). */
  fileListDir: 'file:list-dir',
  fileSearchContent: 'file:search-content',
  /** Read a media file (image/video/audio) as bytes for the preview. */
  fileReadMedia: 'file:read-media',
  /** Download a REMOTE image (a web-search thumbnail) and return its bytes. */
  mediaFetchRemote: 'media:fetch-remote',
  /** Copy a file or directory (recursively) to a new path. */
  fileCopy: 'file:copy',
  /** The file paths the OS clipboard currently holds (copied in a file manager). */
  fileClipboardFiles: 'file:clipboard-files',
  /** Rename/move a file or directory inside the project. */
  fileRename: 'file:rename',
  /** Start/stop watching the project root for external changes. */
  fileWatch: 'file:watch',
  fileUnwatch: 'file:unwatch',
  /** Push: a watched path changed on disk. */
  fileChanged: 'file:changed',
  /** Show a file/folder in the OS file manager. */
  shellReveal: 'shell:reveal',
  /** The commands still running in the background. */
  backgroundList: 'background:list',
  /** Stop a background command. */
  backgroundTerminate: 'background:terminate',
  /** Push: the set of background commands changed. */
  backgroundChanged: 'background:changed',
  gitStatus: 'git:status',
  gitDiff: 'git:diff',
  gitRestore: 'git:restore',
  /** The HEAD version of a file — the "before" side of a working-tree diff. */
  gitHead: 'git:head',
  // workspace Git (Source Control view)
  gitRepoStatus: 'git:repo-status',
  gitRepoBranches: 'git:repo-branches',
  gitRepoLog: 'git:repo-log',
  gitRepoCommitStat: 'git:repo-commit-stat',
  gitRepoAheadBehind: 'git:repo-ahead-behind',
  gitRepoRemotes: 'git:repo-remotes',
  gitRepoStashList: 'git:repo-stash-list',
  gitRepoTags: 'git:repo-tags',
  gitRepoCompare: 'git:repo-compare',
  gitRepoBlame: 'git:repo-blame',
  gitRepoSetStaged: 'git:repo-set-staged',
  gitRepoCommit: 'git:repo-commit',
  gitRepoBranchCreate: 'git:repo-branch-create',
  gitRepoCheckout: 'git:repo-checkout',
  gitRepoBranchRename: 'git:repo-branch-rename',
  gitRepoBranchDelete: 'git:repo-branch-delete',
  gitRepoPush: 'git:repo-push',
  gitRepoPull: 'git:repo-pull',
  gitRepoFetch: 'git:repo-fetch',
  gitRepoApplyPatch: 'git:repo-apply-patch',
  gitRepoStashPush: 'git:repo-stash-push',
  gitRepoStashPop: 'git:repo-stash-pop',
  gitRepoStashDrop: 'git:repo-stash-drop',
  /** List registered worktrees of the repo (read-only). */
  gitRepoWorktrees: 'git:repo-worktrees',
  /** Create a linked worktree (new branch from baseRef, or an existing branch). */
  gitRepoWorktreeCreate: 'git:repo-worktree-create',
  // Git workspace (GitLens-style graph + working tree): structured reads, ONE
  // mutating channel (`git:op`, destructive ops need `confirmed`), the watcher
  // and its push signal.
  gitRepoState: 'git:state',
  gitGraph: 'git:graph',
  gitCommitDetails: 'git:commit-details',
  gitWorkingTree: 'git:working-tree',
  gitDiffSides: 'git:diff-sides',
  gitFilePatch: 'git:file-patch',
  gitCompareRefs: 'git:compare-refs',
  gitStashDetails: 'git:stash-details',
  gitAttribution: 'git:attribution',
  gitOp: 'git:op',
  gitWatch: 'git:watch',
  gitUnwatch: 'git:unwatch',
  /** Push: a watched repository changed (index/HEAD/refs/files). */
  gitChanged: 'git:changed',
  // Subagent teams (spawn_subagents): the launch card, drill-in and Agent Territory.
  teamList: 'team:list',
  teamGet: 'team:get',
  teamCancel: 'team:cancel',
  teamDelete: 'team:delete',
  teamClearFinished: 'team:clear-finished',
  teamResume: 'team:resume',
  teamSetModel: 'team:set-model',
  teamDoc: 'team:doc',
  teamPrivateFiles: 'team:private-files',
  teamReadPrivate: 'team:read-private',
  teamFileDiff: 'team:file-diff',
  teamIntegrationDiff: 'team:integration-diff',
  teamPromoteIntegration: 'team:promote-integration',
  /** Push: a team changed (status, stage, board, files). */
  teamChanged: 'team:changed',
  /** Push: a team was permanently deleted. */
  teamDeleted: 'team:deleted',
  // per-workspace file store: list the workspace's central folder tree, and open
  // one of its files by path in the render pane (the right-side Files dock).
  workspaceFilesList: 'workspace:files-list',
  workspaceOpenFile: 'workspace:open-file',
  // in-app file viewer (surface:'files') — push of the opened file + seed getter.
  fileOpen: 'file:open',
  fileGetOpen: 'file:get-open',
  // terminal
  terminalCreate: 'terminal:create',
  terminalInput: 'terminal:input',
  terminalResize: 'terminal:resize',
  terminalKill: 'terminal:kill',
  terminalData: 'terminal:data',
  // voice
  voiceControl: 'voice:control',
  voiceState: 'voice:state',
  voiceAudio: 'voice:audio',
  voiceAudioInterim: 'voice:audio-interim',
  voiceActivity: 'voice:activity',
  voiceTranscript: 'voice:transcript',
  voiceListVoices: 'voice:list-voices',
  voiceCatalog: 'voice:catalog',
  voicePreview: 'voice:preview',
  voiceCloudProbe: 'voice:cloud-probe',
  voiceCloudApply: 'voice:cloud-apply',
  voicePlay: 'voice:play',
  voiceFlush: 'voice:flush',
  voiceNotice: 'voice:notice',
  voicePlaybackIdle: 'voice:playback-idle',
  // dictation (speech → composer text; NOT a spoken conversation turn)
  voiceDictate: 'voice:dictate',
  voiceDictateRefine: 'voice:dictate-refine',
  // Voice CALLING: mint the single-use code that lets a phone pair, and read the
  // gateway's LAN address back. Minting is deliberately desktop-only (the
  // renderer is a trusted surface and a network client is not) — see
  // `CallGatewayServer.createPairingCode`.
  callPairingCode: 'call:pairing-code',
  callGatewayInfo: 'call:gateway-info',
  /** Recent calls, newest first (desktop history + diagnostics). */
  callList: 'call:list',
  /** Paired phones (device rows the orchestrator can ring). */
  callDevices: 'call:devices',
  /** End a call from the desktop (hang up / cancel a ring). */
  callEnd: 'call:end',
  /** Live call state changes, pushed the moment they happen. */
  callState: 'call:state',
  // one-shot latency/CPU measurement of a local STT or TTS candidate
  voiceBenchmark: 'voice:benchmark',
  // mcp
  mcpList: 'mcp:list',
  mcpToolsChanged: 'mcp:tools-changed',
  // BrowserOS live view-only mirror (external browser streamed into the render area)
  browserFrame: 'browser:frame',
  // tool approval
  toolApprovalRequest: 'tool:approval-request',
  toolApprovalRespond: 'tool:approval-respond',
  toolApprovalResolved: 'tool:approval-resolved',
  // ask-questions tool (agent → owner interactive form)
  askRequest: 'ask:request',
  askRespond: 'ask:respond',
  askResolved: 'ask:resolved',
  // welcome greeting & calendar context
  welcomeGreeting: 'welcome:greeting',
  welcomeSuggestions: 'welcome:suggestions',
  // whatsapp workspace
  whatsappConnect: 'whatsapp:connect',
  whatsappDisconnect: 'whatsapp:disconnect',
  whatsappGetState: 'whatsapp:get-state',
  whatsappListContacts: 'whatsapp:list-contacts',
  whatsappListMessages: 'whatsapp:list-messages',
  /** Force a full contacts + history + transcript re-sync from the synced store. */
  whatsappSync: 'whatsapp:sync',
  whatsappDownloadMedia: 'whatsapp:download-media',
  whatsappMediaSaved: 'whatsapp:media-saved',
  whatsappPauseContact: 'whatsapp:pause-contact',
  whatsappSetAutoReply: 'whatsapp:set-auto-reply',
  whatsappState: 'whatsapp:state',
  whatsappContacts: 'whatsapp:contacts',
  whatsappMessage: 'whatsapp:message',
  whatsappGetContactLearning: 'whatsapp:get-contact-learning',
  whatsappForgetContact: 'whatsapp:forget-contact',
  whatsappAcceptStagedWrite: 'whatsapp:accept-staged',
  whatsappRejectStagedWrite: 'whatsapp:reject-staged',
  /** Per-conversation context-window fill for the WhatsApp context bar. */
  whatsappContextUsage: 'whatsapp:context-usage',
  /** Per-chat knowledge-graph node count for the WhatsApp Memory panel. */
  whatsappKnowledgeCount: 'whatsapp:knowledge-count',
  /**
   * Owner-only observability: the LAST agent turn for one conversation — tool
   * calls, outcome, LOCAL token accounting and the external gate it ran under.
   * Never carries message bodies, tool arguments or result text.
   */
  whatsappProbe: 'whatsapp:probe',
  // WhatsApp master–worker control surface
  whatsappMasterSnapshot: 'whatsapp:master:snapshot',
  whatsappMasterWorker: 'whatsapp:master:worker',
  whatsappMasterInstruct: 'whatsapp:master:instruct',
  whatsappMasterRevoke: 'whatsapp:master:revoke',
  whatsappMasterAssign: 'whatsapp:master:assign',
  whatsappMasterCancelTask: 'whatsapp:master:cancel-task',
  whatsappMasterControl: 'whatsapp:master:control',
  whatsappMasterDecideReply: 'whatsapp:master:decide-reply',
  whatsappMasterDecideRelay: 'whatsapp:master:decide-relay',
  whatsappMasterArchive: 'whatsapp:master:archive',
  whatsappMasterChat: 'whatsapp:master:chat',
  whatsappMasterSessionsList: 'whatsapp:master:sessions:list',
  whatsappMasterSessionCreate: 'whatsapp:master:sessions:create',
  whatsappMasterSessionLoad: 'whatsapp:master:sessions:load',
  whatsappMasterSessionDelete: 'whatsapp:master:sessions:delete',
  whatsappOwnerSend: 'whatsapp:owner-send',
  /** Push: the master state changed (a hint; the renderer re-pulls the snapshot). */
  whatsappMasterChanged: 'whatsapp:master-changed',
  // knowledge graph
  knowledgeGraph: 'knowledge:graph',
  knowledgeNode: 'knowledge:node',
  knowledgeSearch: 'knowledge:search',
  knowledgeReindex: 'knowledge:reindex',
  knowledgeChanged: 'knowledge:changed',
  embeddingsTest: 'embeddings:test',
  embeddingsStats: 'embeddings:stats',
  /** Health of the RAG stack (embedder, Qdrant, LightRAG, ingest progress). */
  knowledgeHealth: 'knowledge:health',
  /** Clear backoffs and re-run the knowledge ingest now. */
  knowledgeRetryIngest: 'knowledge:retry-ingest',
  // agent workspaces (the parallel-task isolation + integration pipeline).
  // `workspaces:list` seeds the panel; the rest act on one task.
  agentWorkspaces: 'agent-workspaces:list',
  agentWorkspaceReview: 'agent-workspaces:review',
  agentWorkspaceChecks: 'agent-workspaces:checks',
  agentWorkspacePromote: 'agent-workspaces:promote',
  agentWorkspaceRelease: 'agent-workspaces:release',
  // system-stability spine — renderer-facing push signals (see events.ts / RendererFanout).
  // Each value mirrors its `BusEvents` name and is forwarded 1:1 by RendererFanout.FORWARDS.
  toolFailed: 'tool:failed',
  channelHealth: 'channel:health',
  activityChanged: 'activity:changed',
  artifactChanged: 'artifact:changed',
  // inter-agent communication (the agent network) — forwarded 1:1 like above.
  agentComm: 'agent:comm',
  // system-stability spine — request/response getters that seed the push signals
  // above. Dedicated invoke channels per getter (mirrors browserGetState /
  // whatsappGetState); their `ipcMain.handle` handlers are registered by later
  // tasks (getActivitySnapshot → 3.3, getChannelHealth → 4.1).
  activitySnapshot: 'activity:snapshot',
  channelGetHealth: 'channel:get-health',
  /**
   * Diagnostics snapshot: the retained `AppError` ring + the failure counters
   * (Wave 2.7). A pull-only getter — the live signal is still `app:error`, so
   * this adds no push channel and no parallel notification path.
   */
  diagnosticsSnapshot: 'diagnostics:snapshot',
  /**
   * Control Room: native desktop-control engine status (Cua Driver) — enabled /
   * running / MCP tools registered / driver version. Pull-only, same pattern as
   * diagnostics — no new push channel.
   */
  computerUseStatus: 'computer-use:status',
  /**
   * Control Room: the retained agent-reported-issue ring (`report_issue`). Pull
   * getter; the live signal is `issueReported` below, so the Control Room
   * re-pulls on it rather than polling (same shape as diagnostics + app:error).
   */
  reportedIssues: 'controlroom:issues',
  /** Push: an agent reported an issue about its own operation. */
  issueReported: 'issue:reported',
  // recent inter-agent communication records (seeds the UI before live pushes).
  agentCommList: 'agent:comm-list',
  /** Schedule audit trail: pending wakes + run ledger for the Control Room. */
  scheduleList: 'schedule:list',
  scheduleRuns: 'schedule:runs',
  /** Push: a schedule fired or a scheduled run settled. */
  scheduleChanged: 'schedule:changed',
  // dependency check
  depCheckResult: 'dep:check-result',
  // update availability (a newer version was found on the web feed)
  updateAvailable: 'update:available'
} as const

export type IpcChannel = (typeof IPC)[keyof typeof IPC]

// ── DTOs ──────────────────────────────────────────────────────────────────
export interface AppEntry {
  id: string
  name: string
  exec: string
  icon?: string
  categories: string[]
}

/**
 * Result of an update-availability check against the configured web feed. The
 * main process emits this on launch (and on each periodic re-check); the
 * renderer shows an "update available" banner when `available` is true. It is
 * DETECTION ONLY — no download/install is implied.
 */
export interface UpdateInfo {
  /** True when the feed advertises a newer version than the running build. */
  available: boolean
  /** The currently-running app version. */
  currentVersion: string
  /** The latest version the feed advertises (present once a check succeeds). */
  latestVersion?: string
  /** Human-readable release notes / changelog snippet. */
  notes?: string
  /** Direct download URL for THIS platform's build (the hosted website variant). */
  downloadUrl?: string
  /** Release/landing page URL (fallback when there's no direct download URL). */
  url?: string
  /** Epoch ms when the check ran. */
  checkedAt: number
}

export interface WaMasterSessionEntry {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  messageCount: number
}

export interface FileContentSearchMatch {
  path: string
  relPath: string
  line: number
  col: number
  text: string
}

export interface FileContentSearchResult {
  matches: FileContentSearchMatch[]
  truncated: boolean
  scannedFiles: number
}

export interface SessionEntry {
  id: string
  title: string
  workspace: WorkspaceId
  platform?: PlatformId
  createdAt: number
  /**
   * Set when this session belongs to a SUBAGENT launched by another session.
   *
   * A child session is navigated INTO from its parent's transcript rather than
   * listed alongside it, so every list/restore path filters on this being absent.
   * That is what keeps "one top-level session per workspace" true while a master
   * agent runs twenty subagents underneath it.
   */
  parentSessionId?: string
  /** The subagent's id within its run (child sessions only). */
  agentId?: string
  /** The subagent's role label, e.g. "Auth reader" (child sessions only). */
  agentRole?: string
  /**
   * Display-only rename (schema v42, `sessions.custom_title`). The agent's
   * auto-titling writes `title`, never this — so a rename survives the next
   * turn. Absent = no override; the renderer falls back to its local metadata,
   * then `title`.
   */
  customTitle?: string
  /**
   * Durable pin / archive flags (schema v42, `sessions.pinned/archived`).
   * Present (true or false) when the row carries a definite value; absent on
   * pre-v42 rows, where the renderer falls back to its local metadata.
   */
  pinned?: boolean
  archived?: boolean
}

export interface SessionStateEntry {
  sessionId: string
  workspace: WorkspaceId
  status: 'idle' | 'running' | 'error'
  title: string
  toolCount: number
}

export interface SessionMessage {
  role: 'user' | 'assistant' | 'system'
  content: string
  createdAt?: number
  /**
   * Durable row id (`messages.id`), when the row has been persisted. Stable for
   * the life of the row — unlike the array index, which shifts once the bounded
   * transcript read starts dropping the oldest rows — so it is what anchors the
   * compaction WATERMARK: a restored conversation replays only the rows after
   * the last one folded into the session summary.
   */
  id?: number
  /** Origin of the turn when it is not an ordinary typed desktop turn — e.g.
   *  'voice-island' marks a turn spoken through the hands-free island, so the
   *  transcript can show which stretch of the conversation was done by voice.
   *  Absent for normal typed turns (back-compat). */
  source?: string
  /** User-supplied images preserved in bounded message metadata for restore. */
  images?: string[]
  /** On-disk refs (see AttachmentStore) for images offloaded out of the capped
   *  `meta` column so they survive persistence; rehydrated back into `images`
   *  on read. Present only on the wire between the repository and the store. */
  imageRefs?: string[]
  /** Assistant reasoning replayed with tool-use history when the provider requires it. */
  reasoning?: string
  /**
   * The agent RUN (task id) this turn belongs to.
   *
   * WHY: the per-generation file REVERT is keyed by the generation id, which
   * IS the agent's task id. A restored transcript used to be rebuilt with
   * synthetic ids (`r1`, `r2`, …), so after a restart the revert state and the
   * transcript never matched — the Revert control was simply gone, and a revert
   * call would have targeted a bogus id. Carrying the real id makes the
   * restored timeline addressable again.
   */
  taskId?: string
  /**
   * Optional tool trail persisted alongside the turn (from the `messages.meta`
   * JSON column). An assistant turn carries the `toolUses` it requested; the
   * following user turn carries the COMPACT `toolResults` (text truncated,
   * images dropped). Rows without meta load as plain text (back-compat), so the
   * agent's actions/results survive a restart and "continue" works again.
   */
  toolUses?: ToolUseBlock[]
  toolResults?: ToolResultPayload[]
}

export interface UsageSummary {
  inputTokens: number
  outputTokens: number
  costUsd?: number
}

/**
 * The most recent turn's per-turn token counts for a session, sourced from the
 * append-only usage ledger. Unlike {@link UsageSummary} (which is cumulative),
 * this reflects a SINGLE turn, so it is the correct source for the composer
 * context gauge's window fill when restoring an existing session.
 */
export interface LastTurnUsage {
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  reasoningTokens: number
  /** Model id that produced the turn, when the ledger recorded it. */
  model?: string
  /**
   * Largest input-token turn this session has EVER had (MAX over the ledger),
   * so restoring a session can seed the gauge's high-water mark — which is what
   * makes the "compacted from X%" marker survive a restart instead of collapsing
   * to the (smaller) last turn. Absent when the ledger has no rows yet.
   */
  peakInputTokens?: number
}

/**
 * Context-window fill for ONE WhatsApp conversation (a user DM or a group),
 * for the per-session context bar. `inputTokens` is the most recent turn's
 * prompt size for that JID's durable session (`whatsapp#<jid>`) — the same
 * measure the desktop gauge uses — which the UI divides by the active model's
 * window to show how much of each conversation's context is used vs left.
 */
export interface WhatsAppContextUsage {
  jid: string
  /** Provider-reported input of the conversation's last request (legacy fill). */
  inputTokens: number
  /** Calibrated persistent context from the conversation's ledger (preferred). */
  contextTokens?: number
  /** Usable capacity the ledger measured against — the % denominator. */
  usableContext?: number
  /** Whether a provider-measured usage calibrated the reading. */
  calibrated?: boolean
}

/** Owner-only view of what the proxy has learned about ONE WhatsApp contact —
 *  profile lines the agent has saved about them and the notes it wrote scoped to
 *  this chat (`whatsapp#<jid>`). Empty notes list + `profile: undefined` means
 *  the proxy has not yet learned anything about this person (honest default). */
export type { WhatsAppContactLearning } from './types'

/**
 * Owner-only observability for ONE WhatsApp conversation's most recent turn.
 *
 * ── What it is for ───────────────────────────────────────────────────────────
 * The WhatsApp agent acts on a THIRD-PARTY's words with no human in the loop.
 * "Which API/tool calls does it make?" was unanswerable from inside the app:
 * the log shows fragments, the timeline shows a task, and nothing ties the two
 * together. This DTO is the one record that does — the exact tool calls, their
 * outcome, the LOCAL token estimate of the context that carried them, and the
 * external gate the turn ran under.
 *
 * ── Privacy ─────────────────────────────────────────────────────────────────
 * It deliberately carries NO message bodies, NO tool arguments, NO tool result
 * text and NO JID on the wire. Everything is a counter, a duration, an outcome
 * or a coarse class. The JID is matched in main and returned ONLY when the
 * caller already knows it (the caller chose which conversation to inspect) —
 * this getter is the same trust level as the contact list the OWNER reads.
 */
export interface WhatsAppTurnProbe {
  jid: string
  /** The task id of the turn the probe describes (absent ⇒ nothing yet). */
  taskId?: string
  /** What the turn actually was. */
  turn?: {
    kind: 'dm' | 'group'
    /** 'contact' = an external person; 'owner' = the owner from his own phone;
     *  'owner-instruction' = an owner-tagged instruction; 'relay' = the owner's
     *  other agent delegated this turn; 'group' is implicit in `kind`. */
    origin: 'contact' | 'owner' | 'owner-instruction' | 'relay'
    /** The turn was dropped by a gate before an agent ran. */
    skipped?: string
    startedAt?: number
    /** Milliseconds from turn start to the terminal event (done/error). */
    durationMs?: number
    /** The agent's final answer reached the chat (true) or was silenced. */
    delivered?: boolean
    terminal?: 'done' | 'error' | 'watchdog' | 'skipped'
  }
  /** Local (never provider-billed) token accounting for the turn. */
  context?: {
    systemPrompt: number
    memory: number
    skills: number
    tools: number
    mcp: number
    contextWindow: number
    compactionThreshold: number
    contextBefore?: number
    contextAfter?: number
    /** Blocks that had content but lost the volatile budget race. */
    omittedBlocks?: string[]
  }
  /** One row per TOOL CALL the turn made. Ordered by the order they ran. */
  tools: WhatsAppTurnProbeTool[]
  /** What reached the provider, in counts — never content. */
  provider?: {
    /** TOTAL input tokens reported by the provider on the last request. */
    lastInputTokens?: number
    /** TOTAL output tokens generated. */
    lastOutputTokens?: number
    /** Prompt tokens served from the provider cache. */
    cachedTokens?: number
    /** Requests made during the turn (compaction summarizer excluded). */
    requests?: number
  }
  /** The approval/external-drive posture this turn ran under. */
  policy: {
    /** WORKSPACE_AUTONOMY.whatsapp ('owner' | 'deny' | 'prompt'). */
    autonomy: 'prompt' | 'owner' | 'deny'
    /** true ⇒ no human could be put in front of a destructive tool call. */
    noHumanInTheLoop: boolean
    /** The contact allowlist decision for this turn's sender. */
    allowlisted: boolean
    /** The turn ran under the external (third-party) surface boundary. */
    externalSurface: boolean
  }
}

/** One tool call made during a WhatsApp turn — counts, never payloads. */
export interface WhatsAppTurnProbeTool {
  name: string
  /** Milliseconds between the tool call the model made and its result. */
  ms?: number
  isError: boolean
  /** Size of the result text the model receives (characters, not bytes). */
  resultChars: number
  /** True when the tool returned images (they then ride the next request). */
  images: number
  /** MCP tools are round trips to a second process — counted separately. */
  viaMcp: boolean
}

/**
 * A shared artifact: a named, versioned piece of work (a spec, a result, a
 * snippet) produced by a subagent or the parent and referenced by name across
 * agents — the hand-off surface that avoids dumping large text between them.
 */
export interface Artifact {
  id: string
  scope: string
  workspace?: WorkspaceId
  name: string
  kind?: string
  content: string
  producer?: string
  version: number
  createdAt: number
  updatedAt: number
}

/**
 * A retained prior version of an artifact. When a `(scope, name)` artifact is
 * overwritten, its current row is copied into version history BEFORE the head
 * row is updated (version+1), so no version is silently lost. The head row is
 * the `active` artifact; these are the `superseded` ones (see the artifact
 * lifecycle `draft → active → (versioned) → archived`).
 */
export interface ArtifactVersion {
  id: string
  /** The head artifact this version was superseded from (`Artifact.id`). */
  artifactId: string
  scope: string
  name: string
  /** The version number this content was the head at (monotonic, 1-based). */
  version: number
  content: string
  producer?: string
  /** When this version was superseded by a newer write. */
  supersededAt: number
}

// ── Marketplace (MCP servers + skills) ───────────────────────────────────────
export type MarketplaceKind = 'mcp' | 'skill'

/**
 * Launch/connect spec for an MCP server. Either a local stdio process
 * (`command`+`args`) OR a remote server (`url`, Streamable-HTTP/SSE). This is
 * the same shape a user pastes from any MCP server's docs.
 */
export interface McpInstallSpec {
  command?: string
  args?: string[]
  env?: Record<string, string>
  /** Working directory for a stdio server (e.g. a workspace folder so the tldraw
   *  MCP server's whiteboard.tldr lands where the app watches + renders it). */
  cwd?: string
  /** Remote MCP endpoint (https). When set, connects over HTTP/SSE instead of stdio. */
  url?: string
  /** Workspaces this server's tools are offered to (omitted/empty = all four).
   *  Lets a heavy server be scoped so it doesn't inflate every workspace's tool
   *  catalog. */
  workspaces?: WorkspaceId[]
  /** Extra request headers for a REMOTE (url) server — the only way to reach an
   *  MCP endpoint behind a bearer token or API key. Ignored for stdio. Header
   *  names/values are validated before use (no CRLF, bounded length). */
  headers?: Record<string, string>
  /** When present, ONLY these tool names are registered from this server. The
   *  rest of its surface stays unreachable, so a server that offers one wanted
   *  read tool alongside a dozen destructive ones can be narrowed instead of
   *  being an all-or-nothing decision. */
  toolAllow?: string[]
  /** Tool names never registered from this server. Applied after `toolAllow`. */
  toolDeny?: string[]
  /** Tool names to register as READ-ONLY (non-destructive) overrides. */
  toolReadOnly?: string[]
  /**
   * Load ONLY by explicit selector (`mcp:<server>` / `mcp:<server>:<domain>`),
   * even when the server is small enough for blanket-`mcp` behavior. The twelve
   * per-service Workspace splits (`ws-gmail`, `ws-drive`, …) set this so a
   * blanket `load_tools(["mcp"])` loads zero Workspace schemas.
   */
  explicitLoad?: boolean
}

/**
 * An INSTALLED skill, as shown in the local skills manager. Carries the full
 * body so the manager can display and edit it (the agent-facing path loads bodies
 * on demand instead — see `load_skill`).
 */
export interface InstalledSkill {
  /** Persisted record id — the handle for update/delete. */
  id: string
  name: string
  /** One-line summary shown in the list and in the agent's skill index. */
  summary: string
  category: string
  topics: string[]
  /** Where it came from: ClawHub, a git repo, or a local directory. */
  sourceKind: SkillSourceKind
  /** Origin reference (`clawhub:<slug>`, `repo:<name>/<slug>`, `local:<dir>`). */
  source?: string
  /** Absolute directory for filesystem/repo skills (holds any `references/`). */
  dir?: string
  /** Workspaces the skill is offered to. */
  workspaces: WorkspaceId[]
  enabled: boolean
  /** Full SKILL.md body (frontmatter stripped). */
  body: string
  installedAt: number
  updatedAt: number
}

/** Editable fields of an installed skill. Omitted fields are left unchanged. */
export interface SkillUpdate {
  name?: string
  summary?: string
  category?: string
  topics?: string[]
  workspaces?: WorkspaceId[]
  enabled?: boolean
  body?: string
}

/** A skill listed on ClawHub (clawhub.ai), browsed live inside the app. */
export interface ClawSkill {
  slug: string
  displayName: string
  summary: string
  author?: string
  version?: string
  updatedAt?: number
  topics?: string[]
  stars?: number
  downloads?: number
  /** Merged runtime state. */
  installed?: boolean
  enabled?: boolean
}

/** A page of ClawHub skill results (cursor-paginated). */
export interface ClawSkillPage {
  items: ClawSkill[]
  nextCursor?: string
  /** Set when the ClawHub request failed (offline / rate-limited); UI shows it. */
  error?: string
}

/**
 * A public GitHub skill repository surfaced by high-star discovery. `ref` is the
 * `owner/repo` handed straight to `installSkillRepo`; the rest is display/ranking
 * metadata. Discovery is a pure read — obtaining a candidate installs nothing.
 */
export interface SkillRepoCandidate {
  /** `owner/repo` — pass directly to installSkillRepo(). */
  ref: string
  owner: string
  name: string
  /** GitHub web URL, for display / opening in a browser. */
  url: string
  /** Star count at discovery time — the ranking signal. */
  stars: number
  /** Repo description, trimmed; '' when none. */
  description: string
  /** Declared repo topics (lowercased), capped. */
  topics: string[]
  /** ISO timestamp of the last push (freshness hint); '' when unknown. */
  pushedAt: string
  /** Set by the marketplace when this repo's skills are already installed. */
  installed?: boolean
}

/** User-supplied custom MCP server to add (stdio or remote). */
export interface AddMcpInput {
  id?: string
  name: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  /** Working directory for a stdio server (e.g. a workspace data folder so the
   *  tldraw MCP server's `whiteboard.tldr` lands where the app renders it). */
  cwd?: string
  url?: string
  headers?: Record<string, string>
  /** Workspaces the server's tools are offered to (omitted/empty = all four).
   *  Lets a custom server be scoped at add-time so it doesn't inflate every
   *  workspace's per-turn tool catalog. */
  workspaces?: WorkspaceId[]
}

/** Where an installed skill came from. Filesystem/github skills keep a `dir` so
 *  their `references/` subtree stays reachable after install. */
export type SkillSourceKind = 'clawhub' | 'filesystem' | 'github'

/**
 * A skill = a reusable playbook, loaded PROGRESSIVELY.
 *
 * Only `summary` (one line) reaches the system prompt by default; the full
 * `prompt` body is fetched on demand by the `load_skill` tool. That split is what
 * makes a large library (100+ skills) usable — concatenating every enabled skill
 * into every turn does not scale and silently starves the newest ones.
 */
export interface SkillInstallSpec {
  /**
   * LEGACY inline body. Pre-v25 installs stored the SKILL.md here, truncated to
   * 1600 chars. New installs leave this unset and put the FULL body in the
   * record's own `body` column instead (so the per-turn registry read doesn't
   * have to deserialize every skill's markdown). Read through
   * `resolveSkillBody()`, which prefers `body` and falls back to this.
   */
  prompt?: string
  /** One-line routing description shown in the always-on skill index. */
  summary?: string
  /** Topic/category used to group the index (e.g. a repo's topic pack). */
  category?: string
  /** Keywords for lexical relevance matching against the user's prompt. */
  topics?: string[]
  /** Which source installed it. */
  sourceKind?: SkillSourceKind
  /** Absolute directory on disk, for skills whose `references/` files matter. */
  dir?: string
  /** Workspaces the skill applies to (default: assistant only for 3rd-party). */
  workspaces?: WorkspaceId[]
}

/**
 * A catalog entry (installable) OR an installed item. `type` discriminates the
 * install spec. Catalog entries are bundled; installed ones are persisted with
 * `installed: true` + `enabled`.
 */
export interface MarketplaceItem {
  id: string
  type: MarketplaceKind
  name: string
  description: string
  author?: string
  category: string
  /** MCP: capability keywords; skill: focus areas. Display only. */
  capabilities?: string[]
  /** External dependencies the item needs (e.g. 'node', 'docker'). Display only. */
  requires?: string[]
  mcp?: McpInstallSpec
  skill?: SkillInstallSpec
  installed?: boolean
  enabled?: boolean
  /** Live runtime status for installed MCP servers. */
  status?: 'connected' | 'connecting' | 'error' | 'disconnected'
  statusError?: string
  /** Number of tools the connected MCP server exposes. */
  toolCount?: number
}

/**
 * How a task run terminated. Deliberately kept NARROW — it does not track the
 * extended `AgentEvent 'done'` abnormal-stop taxonomy (`src/shared/types.ts`).
 * The Orchestrator maps the extended reasons down to this set when recording an
 * episode, so `EpisodeRepository` and episode consumers stay untouched:
 *   context_exhausted / rate_limited / model_error / crashed / tool_failure → 'error'
 *   end_turn / max_steps / cancelled → unchanged.
 */
export type EpisodeOutcome = 'end_turn' | 'max_steps' | 'cancelled' | 'error'

/**
 * One completed agent task, recorded as an episode of experience. Assembled
 * deterministically from the task's turns/tool calls/results (no LLM) so the
 * agent can recall what it did, learn from failures, and avoid repeating
 * mistakes across sessions and workspaces.
 */
export interface Episode {
  id: string
  sessionId?: string
  workspace: WorkspaceId
  /** Conversation scope (`workspace` or `workspace#conversationId`). */
  scope: string
  /** The task goal (first user prompt for the task, truncated). */
  goal: string
  startedAt: number
  endedAt: number
  outcome: EpisodeOutcome
  stepCount: number
  toolsUsed: string[]
  filesTouched: string[]
  errors: { tool: string; message: string }[]
  /** Short deterministic summary built from the trail (no LLM). */
  summary: string
  createdAt: number
}

/** Welcome greeting and daily calendar context. */
export interface WelcomeGreeting {
  greeting: string
  date: string
  subtext?: string
  eventsCount?: number
  calendarSummary?: string
  /** Today's Google Calendar events fetched by the welcome handler (empty array when none / when the fetch fails). */
  events?: WelcomeEvent[]
}
/** A single Google Calendar entry surfaced to the welcome screen. */
export interface WelcomeEvent {
  startMs: number
  endMs: number
  summary: string
}

/** Persisted token/cost totals for one workspace within a bucket (e.g. a month). */
export interface WorkspaceUsage {
  workspace: WorkspaceId
  inputTokens: number
  outputTokens: number
  costUsd: number
}

/**
 * Per-model usage aggregate within a bucket (the model-distribution row). `model`
 * is the resolved model id, or `'unknown'` for pre-v15 rows recorded before
 * per-model attribution existed. `requests` is the number of recorded calls.
 */
export interface ModelUsage {
  model: string
  inputTokens: number
  outputTokens: number
  costUsd: number
  requests: number
}

/**
 * Usage aggregated into a single calendar month across all workspaces. `month`
 * is a local `YYYY-MM` key. `byWorkspace` is only populated for the current
 * month (the historical `months` list carries totals only, to stay light).
 */
export interface MonthlyUsage {
  month: string
  inputTokens: number
  outputTokens: number
  costUsd: number
  byWorkspace: WorkspaceUsage[]
  /**
   * Detailed metrics (Req 4). Populated for `currentMonth`; the historical
   * `months` list carries totals only, so these stay undefined there. All
   * OPTIONAL so existing consumers/test doubles are unaffected. Cached/reasoning
   * are provider-conditional (0 when the active provider never reported them).
   */
  requests?: number
  avgLatencyMs?: number
  avgResponseTokens?: number
  cachedTokens?: number
  reasoningTokens?: number
  /** Model distribution for the period, most-used first. */
  byModel?: ModelUsage[]
}

/**
 * Cross-workspace, persistent usage statistics surfaced to the dashboard:
 *   • `allTime`      — cumulative totals that survive restarts (never reset).
 *   • `currentMonth` — this calendar month's totals + per-workspace breakdown.
 *   • `months`       — recent months (most-recent-first) with totals only.
 */
export interface UsageStats {
  allTime: UsageSummary
  currentMonth: MonthlyUsage
  months: MonthlyUsage[]
}

/**
 * Schedule audit trail DTOs (Control Room Schedules panel).
 *
 * `ScheduleWakeInfo` = who scheduled what: the pending wake with its owning
 * workspace/conversation, prompt, label, timing, and run count. `ScheduleRunInfo`
 * = what actually ran: one fire with its task/session linkage and outcome.
 */
export interface ScheduleWakeInfo {
  id: string
  workspace: WorkspaceId
  conversationId?: string
  prompt: string
  label?: string
  createdAt: number
  fireAt: number
  everyMs?: number
  lastFiredAt?: number
  runCount: number
  /** Task that created this wake (the scheduling turn) — the "who" audit. */
  creatorTaskId?: string
  /** Durable session of the scheduling turn, when it can be resolved. */
  creatorSessionId?: string
}

export interface ScheduleRunInfo {
  id: string
  wakeId: string
  workspace: WorkspaceId
  conversationId?: string
  prompt: string
  label?: string
  firedAt: number
  taskId?: string
  /** Durable session the run's turn bound to (drill-down target). */
  sessionId?: string
  /** Task that created the wake (the scheduling turn) — the "who" audit. */
  creatorTaskId?: string
  /** Durable session of the scheduling turn, when it can be resolved. */
  creatorSessionId?: string
  status?: 'running' | 'done' | 'error'
  output?: string
  resolvedAt?: number
  /** Wall-clock run time (resolvedAt - firedAt) once settled. */
  durationMs?: number
  /** Terminal stop reason (the agent done reason) when known. */
  reason?: string
}

/**
 * Coarse category of a model, inferred from its id/name/modalities. A provider
 * like NVIDIA NIM exposes chat, embedding, rerank, and image-generation models
 * side by side in one `/models` list; `kind` lets the UI show each in its own
 * category (e.g. an embedding-model picker) instead of dumping every type into
 * the chat model dropdown. Defaults to `'chat'` when nothing else matches.
 */
export type ModelKind = 'chat' | 'embedding' | 'image' | 'rerank'

export interface ModelInfo {
  id: string
  name: string
  description?: string
  /** Maximum context window in tokens, when the provider reports it. */
  contextLength?: number
  /** Whether the model accepts image input (vision). */
  vision?: boolean
  /** Whether the model accepts audio input (when the provider reports it). */
  audio?: boolean
  /** Whether the model accepts video input (when the provider reports it). */
  video?: boolean
  /** Whether the model supports reasoning/thinking effort (when known). */
  reasoning?: boolean
  /** True when `contextLength` is INFERRED (curated registry / name heuristic)
   *  rather than reported by the provider — the UI marks it with a `~` so the
   *  number reads as an estimate, not a hard fact. */
  contextInferred?: boolean
  /** Effort levels offered for this model (derived from capability + provider
   *  format). Empty/undefined → no reasoning control. */
  efforts?: ReasoningEffort[]
  /** Category of the model (chat / embedding / image / rerank). Absent = chat. */
  kind?: ModelKind
}

export interface FileNode {
  name: string
  path: string
  type: 'file' | 'dir'
  children?: FileNode[]
  /** Set on a directory whose listing was cut short by a depth/node/entry cap
   *  (bugfix.md §2.7) so the UI can show a "…more" affordance and callers know
   *  the tree is incomplete rather than assuming the missing files don't exist. */
  truncated?: boolean
  /** Set on a directory that could NOT be listed (permission denied, I/O
   *  error). The explorer renders it as an inline, non-expandable error node
   *  instead of showing an empty folder — an unreadable folder must not look
   *  like an empty one. */
  error?: string
  /** Size in bytes (files only) — the explorer's metadata readout. */
  size?: number
  /** Last-modified time in unix milliseconds (files only). */
  modified?: number
}

/**
 * ONE directory listing — the lazy explorer's unit of work. The explorer lists
 * a directory when it is expanded (instead of pulling the whole project tree
 * up front), so this is bounded by a per-directory entry cap rather than by
 * the global tree depth/node caps.
 */export interface DirListing {
  /** The directory that was listed (absolute, validated). */
  path: string
  /** Its entries, folders first then case-insensitive alphabetical. */
  nodes: FileNode[]
  /** Set when the directory could not be read (e.g. permission denied). */
  error?: string
  /** True when the listing was cut short by the per-directory entry cap. */
  truncated?: boolean
  /** Total entries in the directory (before the cap), when known. */
  total?: number
}

/**
 * A command that is still running in the BACKGROUND — it passed its timeout
 * and was handed over instead of being killed. The owner sees these in the
 * strip above the composer, and the agent can check or stop them.
 */
export interface BackgroundCommandView {
  /** Short id (`cmd_1`) the agent and the owner address it by. */
  id: string
  /** The command line, as the agent wrote it. */
  command: string
  /** The directory it runs in. */
  cwd: string
  /** When it started (unix ms). */
  startedAt: number
  /** True while the process is still alive. */
  running: boolean
  /** The run (session) that started it — the owner only sees their own. */
  taskId?: string
  /** Set when it was terminated. */
  killed: boolean
  /** The exit code, once it finished. */
  exitCode: number | null
  /** The tail of its output (a preview). */
  tail: string
}

/**
 * One call for the desktop history / active-call view. Mirrors the gateway's
 * device-facing projection (`CallGatewayServer.publicCall`) — never internal
 * `detail`.
 */
export interface CallListEntry {
  callId: string
  correlationId: string
  workspaceId: string
  agentId: string | null
  taskId: string | null
  direction: 'agent_to_user' | 'user_to_agent'
  status: string
  endReason: string | null
  purpose: { summary: string; detail?: string }
  priority: string
  createdAt: number
  answeredAt: number | null
  endedAt: number | null
}

/** One paired phone for the desktop devices view. The push token never crosses. */
export interface CallDeviceEntry {
  deviceId: string
  label: string
  platform: string
  lastSeenAt: number | null
  createdAt: number
}

/** A live call state change, pushed the moment it happens. */
export interface CallStateChange {
  callId: string
  correlationId: string
  status: string
  event: string
}

/**
 * A user-supplied attachment crossing the IPC boundary with a chat turn.
 * Images become vision content blocks on the message; text-like files are
 * inlined into the prompt. Kept small + validated in the main process.
 */
export interface ChatAttachment {
  name: string
  mime: string
  kind: 'image' | 'text' | 'file'
  /** Image or binary file: a bounded `data:<mime>;base64,...` URL. */
  dataUrl?: string
  /** Text-like files only: decoded UTF-8 content. */
  text?: string
}

/**
 * A revertable agent generation — one `taskId` run that created or modified
 * project files. Surfaced to the renderer so a generation's chat card can offer
 * a full undo. Only this light summary crosses IPC; the heavy before/after file
 * contents stay in the main process (see GenerationSnapshotService).
 */
export interface RevertableGeneration {
  /** The run's stable id — the agent `taskId` (also the timeline task id). */
  generationId: string
  workspace: WorkspaceId
  createdAt: number
  /** Distinct files this generation created or modified. */
  fileCount: number
  /** True once the generation's file changes have been rolled back, so the UI
   *  shows "Restore again" instead of "Revert". */
  reverted: boolean
  /**
   * The snapshot is KNOWN to be incomplete — a file exceeded the capture budget,
   * or its pre-image could not be read — so reverting will not restore everything
   * this run changed. Surfaced BEFORE the user commits, because it was previously
   * only mentioned in the after-the-fact success message.
   */
  incomplete?: boolean
}

/** One file that blocked a safe revert/restore, with a human reason. */
export interface RevertConflict {
  /** Path relative to the workspace root when known, else the absolute path. */
  path: string
  reason: string
}

/**
 * Outcome of reverting (or restoring) a generation.
 *
 * `ok` is true only when the workspace was actually changed to the requested
 * state. On a `conflict` NOTHING is written — a file changed since the
 * generation, so a blind rollback would destroy unrelated work; the caller must
 * resolve or explicitly force. This is the safety contract of the revert system.
 */
export interface RevertResult {
  ok: boolean
  status: 'reverted' | 'restored' | 'conflict' | 'not-found' | 'empty'
  /** The generation's reverted-state AFTER this call (drives the UI toggle). */
  reverted: boolean
  /** Files restored to their pre-generation content (relative paths). */
  restored: string[]
  /** Created files removed to undo the generation (relative paths). */
  deleted: string[]
  /** Files that blocked a safe revert — changed after the generation. */
  conflicts: RevertConflict[]
  /** Human-readable summary for a toast / inline status. */
  message: string
}

/**
 * DevTools-grade info about the element under a normalized [0,1] browser point,
 * used by the visual clip tool to give the agent precise context.
 */
export interface ClipInspect {
  selector: string
  xpath: string
  tag: string
  classList: string[]
  id: string | null
  textPreview: string
  computedStyles: Record<string, string>
  html: string
  matchCount: number
  region: { pageX: number; pageY: number; viewportWidth: number; viewportHeight: number; scrollY: number }
  url: string
}

export interface ToolApprovalRequest {
  taskId: string
  toolId: string
  toolName: string
  workspace: WorkspaceId
  destructive: boolean
  reason?: string
  toolInput?: Record<string, unknown>
}

// ── ask_questions tool (agent → owner interactive form) ─────────────────────
// The agent raises one or more questions with optional choices; the owner
// answers in a form. Each option may be flagged `recommended`, and if the owner
// skips or does not answer in time the batch auto-resolves to the recommended
// options — so the agent never hangs. Scoped to the UI-driven workspaces
// (assistant/code); telegram/whatsapp have no form to answer.

/** One selectable option in an {@link AskQuestion}. */
export interface AskOption {
  /** The value returned to the agent when this option is chosen. */
  value: string
  /** Optional display label (defaults to `value`). */
  label?: string
  /** The agent's recommended choice — auto-selected if the owner skips or does
   *  not answer before the timeout. */
  recommended?: boolean
}

/** One question the agent asks the owner. */
export interface AskQuestion {
  /** Stable id so the answer maps back to the question. */
  id: string
  /** The question text. */
  text: string
  /** Choices. Empty ⇒ a free-text question. */
  options: AskOption[]
  /** Allow selecting more than one option. */
  multi?: boolean
  /** Allow a free-text answer in addition to any options. */
  allowText?: boolean
}

/** A batch of questions surfaced to the owner (the `ask_questions` tool). */
export interface AskRequest {
  /** Correlation id for this batch — the reply and the resolve signal use it. */
  id: string
  taskId: string
  workspace: WorkspaceId
  /** Optional short intro shown above the questions (why the agent is asking). */
  title?: string
  questions: AskQuestion[]
}

/** The owner's answer to one {@link AskQuestion}. */
export interface AskAnswer {
  /** The question id. */
  id: string
  /** Selected option value(s) — one for single-select, many for `multi`. */
  values: string[]
  /** Free-text answer, when the question allowed one. */
  text?: string
}

/** The resolved answers for an {@link AskRequest}. */
export interface AskResponse {
  id: string
  answers: AskAnswer[]
  /** True when the batch auto-resolved to the recommended options (the owner
   *  skipped, dismissed, or did not answer before the timeout). */
  auto?: boolean
}

// ── Knowledge graph DTOs ────────────────────────────────────────────────────
/** A typed entity in the cross-session knowledge graph. */
export interface KgNode {
  id: string
  type: KgNodeType | string
  name: string
  summary?: string
  scope: string
  ownerPrivate: boolean
  confidence: number
  props?: Record<string, unknown>
  mentionCount: number
  validFrom?: number
  validTo?: number
  createdAt: number
  updatedAt: number
  /** Last time this fact was CONFIRMED against a source (not merely touched by a
   *  background re-mirror — that is `updatedAt`). Absent on rows written before
   *  the evidence migration. */
  verifiedAt?: number
  /** Distinct corroborating provenance rows; log-damped into `confidence`. */
  evidenceCount?: number
  /** The node that REPLACED this one, when it was superseded. */
  supersededBy?: string
  /** How often this single-valued slot has flip-flopped (instability signal). */
  conflictCount?: number
}

/** A directed, typed relation between two nodes. */
export interface KgEdge {
  id: string
  sourceId: string
  targetId: string
  rel: KgEdgeType | string
  scope: string
  ownerPrivate: boolean
  confidence: number
  weight: number
}

/** Provenance for a node/edge — where it was derived from. */
export interface KgSource {
  sourceKind: 'message' | 'summary' | 'memory' | 'contact' | 'tool_call' | 'session' | 'owner' | 'project' | 'manual'
  sourceRef: string
  sessionId?: string
  workspace?: WorkspaceId
  quote?: string
  createdAt: number
}

/** A slice of the graph (nodes + the edges between them). */
export interface KgGraph {
  nodes: KgNode[]
  edges: KgEdge[]
}

/** Filter for graph queries and search. */
export interface KgFilter {
  workspaces?: WorkspaceId[]
  types?: string[]
  since?: number
  until?: number
  includePrivate?: boolean
  query?: string
  limit?: number
  /**
   * EXACT node scopes the search may read (e.g. `['global','assistant','code']`).
   *
   * Omitted ⇒ every scope, which is only correct for an OWNER-trusted caller.
   * `search()` had no scope concept at all, so an external (whatsapp) surface
   * calling `search_knowledge` matched the owner's nodes in every workspace —
   * session titles, the project name and absolute path, source file paths and
   * visited URLs are all stored NON-private, so `owner_private` alone did not
   * contain them. Pass this for any caller that is not the owner.
   */
  scopes?: string[]
  /**
   * Scope PREFIXES the search may additionally read (`'whatsapp#'` matches every
   * per-contact scope). Needed because per-contact scopes cannot be enumerated
   * as exact strings. One-directional by construction: only an owner caller ever
   * passes these.
   */
  scopePrefixes?: string[]
}

/** A node plus its edges, provenance, and immediate neighbors (inspector). */
export interface KgNodeDetail {
  node: KgNode
  edges: KgEdge[]
  sources: KgSource[]
  neighbors: KgNode[]
}

/** Aggregate counts for the Knowledge page header. */
export interface KgStats {
  nodes: number
  edges: number
  byType: Record<string, number>
}

// ── Knowledge / RAG health DTOs (the Knowledge view's status strip) ─────────
/** Health of the local semantic-recall embedder. */
export interface EmbeddingHealth {
  /** Semantic recall is switched on (and a store exists). */
  enabled: boolean
  state: 'off' | 'idle' | 'starting' | 'ready' | 'cooldown' | 'unavailable' | 'disposed'
  model: string
  dim: number
  queuedTexts: number
  busy: boolean
  consecutiveFailures: number
  restarts: number
  completedJobs: number
  failedJobs: number
  /** Cached vectors on disk (undefined when the store can't count). */
  cachedVectors?: number
  lastError?: string
  /** Epoch ms when a cooldown/unavailability window ends (auto-recovery). */
  retryAt?: number
}

/** Health of one external fabric backend (Qdrant / LightRAG). */
export interface FabricBackendHealth {
  configured: boolean
  state: 'off' | 'connecting' | 'ready' | 'unavailable' | 'backoff'
  detail?: string
  lastError?: string
  /** Epoch ms of the next automatic reconnect/restart attempt. */
  retryAt?: number
  extra?: Record<string, number | string | boolean>
}

/** Progress of the conversation → fabric ingestor. */
export interface FabricIngestHealth {
  running: boolean
  lastPassAt?: number
  lastPassMs?: number
  /** Sessions that still had un-ingested content at the end of the last pass. */
  sessionsPending: number
  vector: { enabled: boolean; indexed: number; pausedUntil?: number; lastError?: string }
  graph: {
    enabled: boolean
    inserted: number
    duplicates: number
    rejected: number
    pausedUntil?: number
    lastError?: string
  }
}

/** Health of the unified source-event archive (ukg_sources/ukg_assets). */
export interface UnifiedSourceHealth {
  /** Total rows archived (complete original content). */
  sourcesTotal: number
  /** Rows archived in the last 24h. */
  sourcesLast24h: number
  /** Assets left at the legacy default with no extractor to advance them. */
  assetsPending: number
  /** Assets marked completed/extracted by some extractor (none exists today). */
  assetsCompleted: number
  /** Assets explicitly registered with no extractor (registration-only). */
  assetsUnsupported: number
  /** Assets in any other status. */
  assetsOther: number
  /** Always 'pending-only' — extraction is registered-only, no worker/consumer. */
  assetsExtraction: 'pending-only'
}
/** Everything the Knowledge view needs to explain the RAG stack's health. */
export interface KnowledgeHealth {
  /** The knowledge fabric (Qdrant + LightRAG) master switch. */
  enabled: boolean
  qdrant: FabricBackendHealth
  lightrag: FabricBackendHealth
  embeddings?: EmbeddingHealth
  ingest?: FabricIngestHealth
  /** The unified source-event archive — present when the db is available. */
  unifiedSource?: UnifiedSourceHealth
}

/** Result of testing connectivity to the configured cloud embedding provider (§10.1). */
export interface EmbeddingsTestResult {
  reachable: boolean
  latencyMs?: number
  model?: string
  dim?: number
  error?: string
}

/** Observability statistics for the cloud embedding provider (§10.1). */
export interface EmbeddingsStats {
  type: string
  model: string
  dim: number
  calls: number
  successes: number
  failures: number
  lastSuccessAt?: number
  lastErrorAt?: number
  lastError?: string
  avgLatencyMs?: number
}

export type WindowControl = 'close' | 'minimize' | 'maximize' | 'to-island' | 'restore'
export type VoiceControl = 'start' | 'stop' | 'bargein'

export interface PingResult {
  pong: true
  versions: { app: string; electron: string; chrome: string; node: string; platform: string }
}

// ── The window.codexa surface ───────────────────────────────────────────────
type Unsub = () => void

/** Filters for the WhatsApp archive search (all optional). */
export interface WaArchiveQuery {
  query?: string
  chatJid?: string
  author?: 'contact' | 'owner' | 'agent'
  mediaType?: string
  /** Epoch ms bounds. */
  after?: number
  before?: number
  limit?: number
}

/**
 * Per-chat knowledge-graph node count for one WhatsApp conversation, from
 * `whatsapp:knowledge-count` (Item 4 (a)). `count` is null when the store
 * cannot count — the panel keeps its '—' then, rather than showing an
 * invented number.
 */
export interface WhatsAppKnowledgeCountResult {
  jid: string
  scope: string
  count: number | null
}

export interface CodexaApi {
  // app
  ping(): Promise<PingResult>
  /** Subscribe to the unified error stream (fail-loud contract) — surfaced as toasts. */
  onAppError(cb: (err: AppError) => void): Unsub
  /** Announce that this renderer has SUBSCRIBED to its push channels. Main replays
   *  the boot error reports it queued before any renderer could receive them.
   *  Must be called AFTER `onAppError`, or the replayed reports are lost again. */
  rendererReady(): Promise<void>
  /** Fire-and-forget structured client log → the main-process trace/file sink.
   *  Closes the "renderer never logs" gap (route/view changes, UI faults). Pass
   *  METADATA only (ids, counts, statuses) — the main handler redacts secret-ish
   *  keys and truncates values, but never send message bodies or raw secrets. */
  logClient(category: string, event: string, fields?: Record<string, unknown>): Promise<void>
  /** Persist a rasterized whiteboard PNG (a data URL from the mounted tldraw
   *  editor) into the workspace's data folder and reveal it in the viewer.
   *  Resolves to the saved relative path, or null on failure. Lets the agent
   *  then deliver it to WhatsApp/Telegram via the existing media tools. */
  saveWhiteboardImage(workspace: WorkspaceId, pngDataUrl: string): Promise<string | null>
  /** Load the workspace's whiteboard document (`whiteboard.tldr`, a tldraw
   *  snapshot) so the canvas can render a diagram drawn programmatically (the
   *  tldraw MCP server / file tools). Resolves to the JSON string, or null when
   *  the workspace has no board yet. */
  loadWhiteboardDoc(workspace: WorkspaceId): Promise<string | null>
  /** Persist the workspace's whiteboard document (the canvas' current snapshot)
   *  to the shared `whiteboard.tldr`, so edits survive + can be exported/sent. */
  saveWhiteboardDoc(workspace: WorkspaceId, json: string): Promise<void>
  /** Subscribe to live whiteboard-file changes so the open canvas reloads as the
   *  agent draws (the diagram builds up step-by-step). Fires per workspace. */
  onWhiteboardChanged(cb: (payload: { workspace: WorkspaceId }) => void): Unsub
  /** Subscribe to agent DRAW pokes (the `whiteboard_draw` tool). On each poke for
   *  this workspace the canvas pulls the buffered spec(s) and creates editable
   *  tldraw shapes on the SAME board the user edits — generation + manual canvas
   *  unified, no MCP. Fires per workspace. */
  onWhiteboardDraw(cb: (payload: { workspace: WorkspaceId }) => void): Unsub
  /** Drain + return this workspace's buffered agent draw spec(s). Buffered in
   *  main so a draw emitted before the lazy canvas mounted is still applied once
   *  it mounts (mount-race safe). Resolves to [] when nothing is pending. */
  pullWhiteboardDraw(workspace: WorkspaceId): Promise<WhiteboardDrawSpec[]>
  /** Export a live artifact's content to a PDF or DOCX in the workspace's
   *  artifacts/ folder and open it in the viewer. Markdown exports as a rich
   *  document; other kinds preserve their source. Never throws to the renderer. */
  exportArtifact(input: {
    workspace: WorkspaceId
    title: string
    kind: ArtifactKind
    content: string
    format: 'pdf' | 'docx'
  }): Promise<{ ok: boolean; path?: string; error?: string }>
  /** Capture a rectangular region (viewport CSS px) of the app window's own
   *  renderer — including the file/artifact viewer iframes — as a PNG data URL,
   *  for the render-area clip tool. Null when capture fails/empty. */
  captureWindowRegion(rect: Rect): Promise<string | null>
  // settings (returns redacted settings to the renderer)
  getSettings(): Promise<Settings>
  saveSettings(patch: DeepPartial<Settings>): Promise<Settings>
  onSettingsChanged(cb: (s: Settings) => void): Unsub
  // window / island
  windowControl(action: WindowControl): Promise<void>
  setIslandMode(mode: Settings['island']['mode']): Promise<void>
  onIslandState(cb: (s: IslandState) => void): Unsub
  // chat
  sendTask(text: string, attachments?: ChatAttachment[]): Promise<{ taskId: string }>
  sendTaskToWorkspace(workspace: WorkspaceId, text: string, attachments?: ChatAttachment[], opts?: { mode?: import('./team').CodeExecMode }): Promise<{ taskId: string }>
  cancelTask(taskId: string): Promise<void>
  cancelWorkspace(workspace: WorkspaceId): Promise<void>
  /** Revert a conversation to just before the user's `userTurnIndex`-th prompt:
   *  removes that prompt and everything after it from the transcript AND the live
   *  LLM memory window, and returns the reverted prompt text. The renderer seeds
   *  the composer from its own copy; the returned text is a fallback. */
  revertConversationTo(workspace: WorkspaceId, conversationId: string | undefined, userTurnIndex: number): Promise<{ text: string }>
  onAgentEvent(cb: (e: AgentEvent) => void): Unsub
  /** Agent-control layout signal (browser split / desktop minimize mode). */
  onAgentControl(cb: (c: AgentControl) => void): Unsub
  // workspace
  switchWorkspace(workspace: WorkspaceId): Promise<void>
  onWorkspaceActiveChanged(cb: (w: WorkspaceId) => void): Unsub
  /** Per-workspace Full-Access mode (the composer's Ask/Full toggle). When full,
   *  the agent runs without approval prompts and outside the workspace jail.
   *  Runtime-only: resets to "ask" on restart (an explicit per-session opt-in).
   *  `getFullAccess` returns the current map; `setFullAccess` flips one. */
  getFullAccess(): Promise<Partial<Record<WorkspaceId, boolean>>>
  setFullAccess(workspace: WorkspaceId, full: boolean): Promise<void>
  // sessions
  /** TOP-LEVEL sessions only. Subagent sessions are reached through their parent. */
  listSessions(limit?: number): Promise<SessionEntry[]>
  /**
   * Migrate a past session's work into the working session's context: its
   * transcript is digested and appended to the working session WITHOUT starting
   * a turn, so a running agent is never interrupted.
   */
  /**
   * Migrate a finished session's work into a destination session's context.
   *
   * `destinationSessionId` binds the destination EXPLICITLY — the handover
   * lands in THAT session, even if the user switches sessions while the
   * summary is being written. Omit it to use the currently-active session.
   */
  migrateSession(
    sourceSessionId: string,
    workspace: WorkspaceId,
    title?: string,
    destinationSessionId?: string
  ): Promise<{ ok: boolean; message: string }>
  listSessionState(): Promise<SessionStateEntry[]>
  getSessionMessages(sessionId: string): Promise<SessionMessage[]>
  /**
   * The SUBAGENT sessions one master session launched, in dispatch order.
   *
   * This is what makes a subagent reachable after a restart: the master's restored
   * timeline is rebuilt from persisted messages, which contain no live
   * `subagent` events, so without this the agents would exist on disk with no way
   * to navigate to them.
   */
  listSubAgentSessions(parentSessionId: string): Promise<SessionEntry[]>
  startNewSession(workspace: WorkspaceId): Promise<{ sessionId: string }>
  restoreSession(sessionId: string): Promise<void>
  /** Restore a workspace's continuing conversation (the session the backend owns
   *  for that workspace — activity-ordered, matching the channel bridge) by
   *  re-emitting its `session:history`. Channel views call this on mount so the
   *  transcript survives workspace switches and reflects background device turns.
   *  Resolves to the restored session id, or undefined when there is none yet. */
  restoreWorkspaceSession(workspace: WorkspaceId): Promise<string | undefined>
  /** Delete a session. Its content is mapped into the knowledge graph FIRST so
   *  nothing the agent learned is lost, then the transcript is removed. */
  deleteSession(sessionId: string): Promise<void>
  /**
   * Durable rename: sets the session's display override (`custom_title`).
   * An empty title clears the override so the stored title shows again. The
   * stored `title` itself is never rewritten — the agent's auto-titling keeps
   * working on it while the owner's rename survives. The renderer re-lists
   * after a successful call; when the backend is unavailable it falls back to
   * its local metadata instead (see `sessionMeta.ts`).
   */
  renameSession(sessionId: string, title: string): Promise<void>
  /** Durable pin flag for a session (`sessions.pinned`). */
  setSessionPinned(sessionId: string, pinned: boolean): Promise<void>
  /** Durable archive flag for a session (`sessions.archived`). */
  setSessionArchived(sessionId: string, archived: boolean): Promise<void>
  /** Get personalized greeting and calendar context for the welcome screen. */
  getWelcomeGreeting(): Promise<WelcomeGreeting>
  /** Get dynamic agent-generated starter prompt suggestions based on context, calendar, and recent work. */
  getWelcomeSuggestions(): Promise<string[]>
  getUsageTotal(): Promise<UsageSummary>
  /** Cumulative token usage for one session. */
  getSessionUsage(sessionId: string): Promise<UsageSummary>
  /** The most recent turn's per-turn token usage for one session (context-gauge fill). */
  getLastTurnUsage(sessionId: string): Promise<LastTurnUsage>
  /** The latest context-compaction report for a session (preferred) or workspace
   *  (or null when none has happened yet this run) — seeds the compaction dropdown
   *  on mount. Pass the session id so a multi-session workspace seeds each session
   *  from ITS OWN last compaction. Live updates arrive as `compaction_report` agent events. */
  getCompactionReport(workspace: WorkspaceId, sessionId?: string): Promise<CompactionReport | null>
  /**
   * The persisted live-context ledger for a session (see ContextState) — what the
   * context gauge showed when the session was last used, so a restored or
   * switched-to session hydrates with the SAME reading instead of re-deriving it
   * from the last raw input. Null when the session has never run a turn.
   */
  getContextState(sessionId: string): Promise<ContextState | null>
  /** Persistent, cross-workspace usage stats: all-time totals + monthly buckets. */
  getUsageStats(): Promise<UsageStats>
  /** Recently recorded task episodes (most-recent-first), optionally by workspace. */
  listEpisodes(workspace?: WorkspaceId, limit?: number): Promise<Episode[]>
  /** List shared artifacts for a scope (a workspace, or workspace#conversation). */
  listArtifacts(scope: string): Promise<Artifact[]>
  // marketplace — MCP servers (curated seeds + installed + custom) with live status
  /** Curated MCP seeds + every installed MCP/skill, merged with status. */
  getMarketplaceCatalog(): Promise<MarketplaceItem[]>
  /** Install a curated MCP seed by id (connects lazily). */
  installMarketplaceItem(id: string): Promise<MarketplaceItem[]>
  /** Uninstall an installed item (MCP disconnect / skill drop). */
  uninstallMarketplaceItem(id: string): Promise<MarketplaceItem[]>
  /** Enable/disable an installed item (MCP connect/disconnect; skill on/off). */
  setMarketplaceItemEnabled(id: string, enabled: boolean): Promise<MarketplaceItem[]>
  /** Add ANY MCP server (stdio command or remote URL) from anywhere. */
  addMcpServer(input: AddMcpInput): Promise<MarketplaceItem[]>
  // marketplace — skills, browsed LIVE from ClawHub (clawhub.ai)
  /** Browse/search ClawHub skills (empty query = trending/updated list). */
  browseClawHubSkills(query: string, sort?: string, cursor?: string): Promise<ClawSkillPage>
  /** Install a ClawHub skill by slug (downloads SKILL.md, injects into the agent). */
  installClawHubSkill(slug: string): Promise<MarketplaceItem[]>
  /** Install every SKILL.md from a public git repo (`owner/repo` or https URL). */
  installSkillRepo(ref: string): Promise<MarketplaceItem[]>
  /** Discover the most-starred public skill repos on GitHub for a query. */
  discoverSkillRepos(query: string, limit?: number): Promise<SkillRepoCandidate[]>
  /** Re-scan the local skills directories; resolves with the number registered. */
  syncLocalSkills(): Promise<number>
  /** Every installed skill with its full body, for the local skills manager. */
  listInstalledSkills(): Promise<InstalledSkill[]>
  /** Edit one installed skill; resolves with the updated record. */
  updateSkill(id: string, patch: SkillUpdate): Promise<InstalledSkill>
  /** Delete one installed skill; resolves true when a record was removed. */
  deleteSkill(id: string): Promise<boolean>
  /** Live refresh signal — catalog/installed/status changed. */
  onMarketplaceChanged(cb: () => void): Unsub
  onSessionCreated(cb: (sessionId: string) => void): Unsub
  onSessionHistory(cb: (sessionId: string, messages: SessionMessage[], reason?: 'revert') => void): Unsub
  /** A session was deleted (this window or elsewhere). Update lists + clear the
   *  viewed transcript in real time. */
  onSessionDeleted(cb: (sessionId: string) => void): Unsub
  // models
  listModels(): Promise<ModelInfo[]>
  /**
   * The ACTIVE model as the agent itself resolves it — same authority the context
   * budget is computed from (`contextWindowFor` / `capabilitiesFor`, including any
   * per-model override). Use this for anything that must AGREE with the agent
   * (e.g. the context meter) instead of re-deriving from {@link listModels}, which
   * omits an unreported `contextLength` and so silently falls back to a default.
   *
   * Cheap: reads warm caches only, never probes the provider. `contextLength` is
   * always populated (the documented default when the provider reported nothing).
   * Returns null when no model is selected or resolvable.
   */
  getActiveModel(): Promise<ModelInfo | null>
  // apps
  listApps(query?: string): Promise<AppEntry[]>
  // generation revert / undo
  /** Revertable agent generations (file-touching runs) for a workspace, most
   *  recent first — powers the per-generation Revert control in the chat. */
  listRevertableGenerations(workspace?: WorkspaceId): Promise<RevertableGeneration[]>
  /** Revert a generation's file changes to their exact pre-generation state (or,
   *  if already reverted, re-apply them). Aborts safely on a conflict unless
   *  `force` is set — see {@link RevertResult}. */
  revertGeneration(generationId: string, opts?: { force?: boolean; file?: string }): Promise<RevertResult>
  /** REVIEW lifecycle: list generations with per-file decisions (plus HUNKS on demand). */
  listReviewGenerations(workspace?: WorkspaceId): Promise<Array<{
    generationId: string
    createdAt: number
    status: 'pending' | 'approved' | 'rejected' | 'partial'
    incomplete: boolean
    files: Array<{ absPath: string; rel: string; status: 'pending' | 'approved' | 'rejected' }>
  }>>
  /** One file's before/after text + review decision (heavy; on demand). */
  getReviewFile(generationId: string, absPath: string): Promise<{ before: string | null; after: string | null; rel: string; beforeState?: string; review?: import('./reviewDecisions').ReviewDecision } | null>
  /** Set a file's review decision. Returns true when the generation was found. */
  setReviewFile(generationId: string, absPath: string, decision: import('./reviewDecisions').ReviewDecision): Promise<boolean>
  /**
   * Apply per-hunk decisions: for the given file, revert ONLY the rejected
   * hunks (approved hunks stay), persist the hunk-level decision, and write the
   * patched file back conflict-checked against the post-generation disk state.
   * Returns `{ applied, conflicts, message }` — `applied` is the number of
   * hunks reverted, or -1 on failure (file missing / generation not found).
   */
  applyReviewHunks(generationId: string, absPath: string, rejected: number[], force?: boolean): Promise<{ applied: number; conflicts: Array<{ path: string; reason: string }>; message: string }>
  // files
  openProject(): Promise<string | null>
  /** Re-open a KNOWN project folder by absolute path (a recents click): grants
   *  the root + re-points the agent's tools, no picker. Returns the dir, or null
   *  if it no longer exists / can't be granted (and prunes it from recents). */
  openProjectPath(dir: string): Promise<string | null>
  /** Persisted recently-opened project folders (most-recent-first) + the last
   *  one — powers the recents list and the boot auto-reopen. */
  getRecentProjects(): Promise<{ recent: string[]; last: string | null }>
  readFile(path: string): Promise<string>
  writeFile(path: string, content: string): Promise<void>
  createDirectory(path: string): Promise<void>
  deleteFile(path: string): Promise<void>
  getFileTree(root: string): Promise<FileNode[]>
  /** List ONE directory — the lazy explorer reads a folder when it opens. */
  listDir(path: string, opts?: { offset?: number; limit?: number }): Promise<DirListing>
  searchFileContent(
    root: string,
    query: string,
    opts?: { regex?: boolean; caseSensitive?: boolean; include?: string; exclude?: string; maxResults?: number }
  ): Promise<FileContentSearchResult>
  /** Read a media file (image/video/audio) as bytes, for the workspace preview. */
  readMediaFile(path: string, kind: MediaKind): Promise<{ bytes: Uint8Array; mime: string; size: number }>
  /**
   * Download a REMOTE image and return its bytes.
   *
   * WHY: the chat surface may not load a third-party host (the page's CSP
   * allows only `data:`/`blob:`), so a web-search thumbnail is fetched BY THE
   * APP and drawn from a Blob URL. The fetch goes through the same SSRF
   * firewall as every other remote read (scheme allow-list, DNS/IP validation
   * with connection pinning, validated redirect hops, byte cap).
   */
  fetchRemoteMedia(url: string): Promise<{ bytes: Uint8Array; mime: string; size: number }>
  /** Copy a file or directory (recursively) to a new path. */
  copyFile(from: string, to: string): Promise<void>
  /** The local file paths the OS clipboard holds right now (empty when none). */
  clipboardFiles(): Promise<string[]>
  /** Rename (or move) a file/directory inside the project root. */
  renameFile(from: string, to: string): Promise<void>
  /** Watch the project root for changes made outside the app (live tree). */
  watchProject(root: string): Promise<void>
  /** Stop watching a project root. */
  unwatchProject(root: string): Promise<void>
  /** A watched path changed on disk (the explorer re-lists that folder). */
  onFileChanged(cb: (p: { path: string }) => void): Unsub
  /** Reveal a file or folder in the OS file manager (Finder/Explorer/Nautilus). */
  revealInFolder(path: string): Promise<void>
  /** The commands still running in the background (handed over at their timeout). */
  listBackgroundCommands(taskId?: string): Promise<BackgroundCommandView[]>
  /** Stop a background command. */
  terminateBackgroundCommand(id: string): Promise<boolean>
  /** The set of background commands changed. */
  onBackgroundChanged(cb: (p: { commands: BackgroundCommandView[] }) => void): Unsub
  gitStatus(root?: string): Promise<{ isRepo: boolean; branch: string; clean: boolean; files: Array<{ path: string; status: 'modified' | 'added' | 'deleted' | 'untracked' | 'renamed'; staged: boolean }> }>
  gitDiff(root?: string, path?: string): Promise<string>
  gitRestore(root?: string, path?: string): Promise<{ success: boolean; message: string }>
  /** The HEAD version of a file (the "before" side of the working-tree diff). */
  gitHeadContent(root: string, path: string): Promise<string>
  /** Source Control view operations. */
  gitRepoStatus(root?: string): Promise<import('./gitTypes').GitStatusEntry[]>
  gitRepoBranches(root?: string): Promise<import('./gitTypes').GitBranches>
  gitRepoLog(root?: string, limit?: number, skip?: number): Promise<import('./gitTypes').GitLogEntry[]>
  /** Per-commit file stats for the graph drill-down. */
  gitRepoCommitStat(root: string, sha: string): Promise<import('./gitTypes').GitCommitStat>
  gitRepoAheadBehind(root?: string): Promise<import('./gitTypes').GitAheadBehind>
  gitRepoRemotes(root?: string): Promise<import('./gitTypes').GitRemoteInfo[]>
  gitRepoStashList(root?: string): Promise<import('./gitTypes').GitStashEntry[]>
  gitRepoTags(root?: string): Promise<import('./gitTypes').GitTag[]>
  gitRepoCompare(root: string, base?: string): Promise<import('./gitTypes').GitBranchCompare>
  gitRepoBlame(root: string, path: string, maxLines?: number): Promise<import('./gitTypes').GitBlameLine[]>
  gitRepoSetStaged(root: string, path: string, staged: boolean): Promise<import('./gitTypes').GitCommitResult>
  gitRepoCommit(root: string, message: string): Promise<import('./gitTypes').GitCommitResult>
  gitRepoBranchCreate(root: string, name: string, baseRef?: string): Promise<import('./gitTypes').GitCommitResult>
  gitRepoCheckout(root: string, name: string, create?: boolean): Promise<import('./gitTypes').GitCommitResult>
  gitRepoBranchRename(root: string, oldName: string, newName: string): Promise<import('./gitTypes').GitCommitResult>
  gitRepoBranchDelete(root: string, name: string, force?: boolean): Promise<import('./gitTypes').GitCommitResult>
  gitRepoPush(root: string): Promise<import('./gitTypes').GitCommitResult>
  gitRepoPull(root: string): Promise<import('./gitTypes').GitCommitResult>
  gitRepoFetch(root: string): Promise<import('./gitTypes').GitCommitResult>
  /** mode: 'worktree' (default) writes to disk; 'cached' stages only; 'index' does both. */
  gitRepoApplyPatch(root: string, patch: string, mode?: 'worktree' | 'cached' | 'index'): Promise<import('./gitTypes').GitApplyPatchResult>
  gitRepoStashPush(root: string, message?: string): Promise<import('./gitTypes').GitCommitResult>
  gitRepoStashPop(root: string): Promise<import('./gitTypes').GitCommitResult>
  gitRepoStashDrop(root: string, index: number): Promise<import('./gitTypes').GitCommitResult>
  /** Registered worktrees of the repo. `current` marks the one matching `root`. */
  gitRepoWorktrees(root?: string): Promise<import('./gitTypes').GitWorktreeInfo[]>
  /** Create a linked worktree for a new branch (from baseRef, default HEAD) or an existing branch. */
  gitRepoWorktreeCreate(root: string, req: import('./gitTypes').GitWorktreeCreateRequest): Promise<import('./gitTypes').GitWorktreeCreateResult>
  // ── Git workspace ──
  gitRepoState(root: string): Promise<import('./gitTypes').GitRepoState>
  gitGraph(root: string, query: import('./gitTypes').GitGraphQuery): Promise<import('./gitTypes').GitGraphPage>
  gitCommitDetails(root: string, sha: string): Promise<import('./gitTypes').GitCommitDetails | null>
  gitWorkingTree(root: string): Promise<import('./gitTypes').GitWorkingTree>
  gitDiffSides(root: string, target: import('./gitTypes').GitDiffTarget): Promise<import('./gitTypes').GitDiffSides | null>
  gitFilePatch(root: string, path: string, staged: boolean): Promise<import('./gitTypes').GitFilePatch | null>
  gitCompareRefs(root: string, from: string, to: string): Promise<import('./gitTypes').GitComparison | null>
  gitStashDetails(root: string, index: number): Promise<import('./gitTypes').GitStashDetails | null>
  /** Who wrote each changed path, when that is KNOWN (agent file tools / the editor's own save). */
  gitAttribution(root: string): Promise<import('./gitTypes').GitAttribution[]>
  gitOp(root: string, op: import('./gitTypes').GitOperation): Promise<import('./gitTypes').GitOpResult>
  /** Start watching a repository; resolves to its top-level (or null when not a repo). */
  gitWatch(root: string): Promise<string | null>
  gitUnwatch(root: string): Promise<void>
  onGitChanged(cb: (e: import('./gitTypes').GitChangedEvent) => void): Unsub
  // ── Subagent teams ──
  teamList(filter: { parentSessionId?: string; workspace?: WorkspaceId }): Promise<import('./team').TeamView[]>
  teamGet(teamId: string): Promise<import('./team').TeamView | null>
  teamCancel(teamId: string, agentId?: string): Promise<{ ok: boolean; message: string }>
  teamDelete(teamId: string): Promise<{ ok: boolean; message: string }>
  teamClearFinished(workspace?: WorkspaceId): Promise<{ ok: boolean; deleted: number; message: string }>
  teamResume(teamId: string, agentId?: string, instruction?: string): Promise<{ ok: boolean; message: string; resumedCount: number }>
  teamSetModel(teamId: string, agentId: string, model: string, reasoningEffort?: ReasoningEffort): Promise<{ ok: boolean; message: string }>
  teamDoc(teamId: string, doc: import('./team').TeamDocName): Promise<string>
  teamPrivateFiles(teamId: string, agentId: string): Promise<import('./team').TeamPrivateFile[]>
  teamReadPrivate(teamId: string, agentId: string, rel: string): Promise<{ content: string; truncated: boolean } | null>
  teamFileDiff(teamId: string, agentId: string, path: string): Promise<{ path: string; before: string; after: string } | null>
  teamIntegrationDiff(teamId: string): Promise<{
    ok: boolean
    branch: string
    promoted: boolean
    files: Array<{ status: string; path: string }>
    stat: string
    message?: string
  }>
  teamPromoteIntegration(
    teamId: string,
    mode?: 'merge' | 'squash'
  ): Promise<{ ok: boolean; branch: string; message: string; filesChanged: number }>
  onTeamChanged(cb: (team: import('./team').TeamView) => void): Unsub
  onTeamDeleted(cb: (payload: { teamId: string }) => void): Unsub
  /** List the per-workspace central file store (the workspace's dedicated data
   *  folder) as a tree — powers the right-side Files dock. Resolved server-side
   *  so the renderer never needs the absolute root. */
  listWorkspaceFiles(workspace: WorkspaceId): Promise<FileNode[]>
  /** Open one of the workspace store's files (by the absolute path from the
   *  tree) in the render pane — clicking a file in the Files dock renders it. */
  openWorkspaceFile(workspace: WorkspaceId, path: string): Promise<void>
  // in-app file viewer
  /** The agent opened a file in the viewer pane (created PDF/DOCX or open_file). */
  onFileOpen(cb: (file: OpenFile) => void): Unsub
  /** Seed the viewer with the last file opened for a workspace (on mount). */
  getOpenFile(workspace: WorkspaceId): Promise<OpenFile | null>
  // terminal
  createTerminal(cwd?: string): Promise<{ id: string }>
  sendTerminalInput(id: string, data: string): Promise<void>
  resizeTerminal(id: string, cols: number, rows: number): Promise<void>
  killTerminal(id: string): Promise<void>
  onTerminalData(cb: (payload: { id: string; data: string }) => void): Unsub
  // voice
  voiceControl(action: VoiceControl): Promise<void>
  onVoiceState(cb: (s: VoiceState) => void): Unsub
  /** Send captured mic audio (base64 webm/wav) to the main process for STT. */
  sendVoiceAudio(audioBase64: string): Promise<void>
  /**
   * Send a partial, mid-utterance clip (base64 webm/wav) for LIVE transcription
   * only. The engine transcribes it best-effort (dropped if the STT worker is
   * busy) and pushes the partial text as a caption — it is NEVER processed as a
   * turn. Used to show the words appearing in the island as the user speaks.
   */
  sendVoiceInterim(audioBase64: string): Promise<void>
  /**
   * DICTATION: transcribe one clip and RETURN the text — no agent turn, no TTS.
   *
   * Returns the transcript directly instead of broadcasting `voice:transcript`,
   * because a broadcast string carries no request id and no workspace: a composer
   * could not tell its own dictation from an Island caption. Empty string means
   * "nothing usable was heard" (silence, or noise the guard rejected), which is a
   * normal outcome and not an error.
   *
   * `final` = a committed utterance (may use the cloud model); `false` = a live
   * partial re-transcribed as the clip grows, kept local-only for latency.
   */
  dictate(audioBase64: string, final: boolean): Promise<string>
  /** Clean a finished dictation once (punctuation, filler, mis-hearings). Always
   *  resolves usable text — falls back to the input if refinement is unavailable
   *  or produced something untrustworthy. */
  refineDictation(text: string): Promise<string>
  /**
   * The mic's voice-activity detector saw the owner start / stop talking. Sent
   * the moment it happens (before any transcription) so the live engine can hold
   * a reply instead of talking over them, and stop its voice when they cut in.
   */
  voiceActivity(activity: import('./types').VoiceActivity): Promise<void>
  /**
   * Main pushes synthesized TTS audio (data-URL) for the renderer to play, along
   * with the silence to leave after this clip (ms) — the emotion's own pause
   * length. Optional: an older/absent value falls back to the neutral gap.
   */
  onVoiceAudio(cb: (dataUrl: string, gapMs?: number) => void): Unsub
  /** Barge-in signal — the renderer must hard-clear its audio queue + stop the current clip. */
  onVoiceFlush(cb: () => void): Unsub
  /**
   * Tell main the TTS audio queue has fully drained (the bot stopped speaking
   * aloud). The engine uses this to open the hands-free follow-up mic ONLY once
   * playback is silent, so the mic never captures the bot's own voice tail.
   */
  notifyVoicePlaybackIdle(): Promise<void>
  /** Live transcript / status text for captions. */
  onVoiceTranscript(cb: (text: string) => void): Unsub
  /** Voice-pipeline health notices (e.g. TTS unavailable → renderer surfaces a toast/chip). */
  onVoiceNotice(cb: (notice: import('./types').VoiceNotice) => void): Unsub
  /** Selectable TTS voices for the active engine. */
  listVoices(): Promise<VoiceOption[]>
  /** Runtime discovery of installed voice engines + their voices (for Settings). */
  getVoiceCatalog(): Promise<VoiceEngineInfo[]>
  /** Synthesize a demo line for `voice` → data-URL (or null if unavailable). */
  previewVoice(voice: string): Promise<string | null>
  /** Measure one local STT/TTS candidate's latency and CPU load. Expensive —
   *  spawns a python process per candidate, so it is rate-limited. */
  benchmarkVoice(req: BenchRequest): Promise<BenchResult>
  /** Probe the remote cloud TTS server (models/voices/defaults) for Settings. */
  probeCloudVoice(): Promise<import('./types').CloudTtsProbe>
  /** Apply a change (e.g. switch the active model) to the cloud server → fresh catalog. */
  applyCloudVoice(patch: import('./types').CloudServerConfigPatch): Promise<import('./types').CloudTtsProbe>
  /**
   * Mint the single-use code a phone redeems to pair with this desktop's voice
   * gateway. Deliberately a trusted-renderer call: it is the action that
   * AUTHORISES a new device, so it must not be reachable over the network.
   */
  createCallPairingCode(label: string): Promise<{ code: string; expiresAt: number } | { error: string }>
  /** Whether the gateway is running, and the LAN addresses a phone can dial. */
  callGatewayInfo(): Promise<{ running: false } | { running: true; host: string; port: number; urls: string[] }>
  /** Recent calls, newest first — the desktop history view. */
  callList(limit?: number): Promise<CallListEntry[]>
  /** Paired phones the orchestrator can ring. */
  callDevices(): Promise<CallDeviceEntry[]>
  /** End a call from the desktop (hang up a live call, cancel a ring). */
  callEnd(callId: string): Promise<{ ok: boolean }>
  /** Live call state changes — subscribe for the active-call indicator. */
  onCallState(cb: (change: CallStateChange) => void): Unsub
  // mcp
  listMcpServers(): Promise<McpServerInfo[]>
  onMcpToolsChanged(cb: () => void): Unsub
  /** Live screencast frames from BrowserOS (the external browser engine), so the
   *  render area mirrors the agent's browsing read-only without leaving Codexa. */
  onBrowserFrame(cb: (f: BrowserFrame) => void): Unsub
  // tool approval
  onToolApprovalRequest(cb: (req: ToolApprovalRequest) => void): Unsub
  respondToolApproval(taskId: string, toolId: string, approved: boolean): Promise<void>
  /** A pending approval was resolved server-side without a user click (task
   *  cancelled, or superseded by a duplicate request) — dismiss its modal. */
  onToolApprovalResolved(cb: (taskId: string, toolId: string) => void): Unsub
  // ask-questions (interactive form the agent raises; the owner answers)
  /** The agent asked one or more questions — show the form. */
  onAskRequest(cb: (req: AskRequest) => void): Unsub
  /** Submit the owner's answers for a request id (or the recommended defaults). */
  respondAsk(id: string, answers: AskAnswer[]): Promise<void>
  /** A pending ask was resolved server-side (auto-picked on timeout, or the task
   *  was cancelled) — dismiss its form. */
  onAskResolved(cb: (id: string) => void): Unsub
  // whatsapp workspace
  /** Begin (or resume) WhatsApp pairing — surfaces a QR via onWhatsAppState. */
  whatsappConnect(): Promise<void>
  /** Unlink the WhatsApp account and clear stored credentials. */
  whatsappDisconnect(): Promise<void>
  whatsappGetState(): Promise<WhatsAppState>
  whatsappListContacts(): Promise<WhatsAppContact[]>
  /** Persisted message history for one thread (oldest → newest). */
  whatsappListMessages(jid: string): Promise<WhatsAppMessage[]>
  /**
   * Force a full contacts + history + transcript re-sync from the on-disk
   * synced store (works offline). Reports what changed: new contacts picked
   * up, fresh local history rows, transcripts rewritten.
   */
  whatsappSyncNow(): Promise<{ contacts: number; freshMessages: number; transcripts: number }>
  /** Decrypt + download one message's media for inline display (image/video/
   *  audio) or a document download. Null when unavailable or too large. */
  whatsappDownloadMedia(jid: string, waId: string): Promise<WhatsAppMediaBlob | null>
  /** Is this chat's media message saved in Codexa (`ukg_assets`)? Drives the
   *  renderer's 'Saved in Codexa' badge. Chat-scoped: a waId from another
   *  chat never reads as saved here. */
  whatsappMediaSaved(jid: string, waId: string): Promise<boolean>
  whatsappPauseContact(jid: string, paused: boolean): Promise<void>
  whatsappSetAutoReply(on: boolean): Promise<void>
  /** Per-conversation context-window fill (one entry per engaged JID) — powers
   *  the WhatsApp context bar so the owner sees how much of each user's/group's
   *  session window is used. Pair `inputTokens` with the active model's window
   *  (from {@link useContextWindow}) for the percentage. */
  whatsappContextUsage(): Promise<WhatsAppContextUsage[]>
  /** Live knowledge-graph node count for ONE chat's exact scope
   *  (`whatsapp#<jid>`) — the WhatsApp Memory panel's per-chat count. Null
   *  count when the store cannot count. */
  whatsappKnowledgeCount(jid: string): Promise<WhatsAppKnowledgeCountResult>
  /**
   * Owner-only observability of the LAST turn in one conversation: the tool
   * calls made, their outcome and cost, the LOCAL token estimate, and the
   * external gate the turn ran under. Carries no message bodies, tool
   * arguments or result text. Returns a probe with `tools: []` when no turn
   * has run yet in this process.
   */
  getWhatsAppProbe(jid: string): Promise<WhatsAppTurnProbe>
  /** Owner-only read of what the proxy has learned about ONE contact — profile
   *  lines saved, scoped notes the proxy wrote. Empty/no-profile response means
   *  the proxy has learned nothing yet (honest default). */
  getWhatsAppContactLearning(jid: string): Promise<WhatsAppContactLearning | null>
  /** Owner-only hard forget: wipes the contact's per-scope notes/profile
   *  (the proxy is re-anchored to the first message next time it sees them). */
  whatsappForgetContact(jid: string): Promise<void>
  /** Owner accepts a staged profile write for ONE contact. Applies it to the profile. */
  whatsappAcceptStagedWrite(jid: string, stagedId: string): Promise<ContactProfile | null>
  /** Owner rejects a staged profile write — profile untouched. */
  whatsappRejectStagedWrite(jid: string, stagedId: string): Promise<boolean>
  // WhatsApp master–worker control surface
  whatsappMasterSnapshot(): Promise<WaMasterSnapshot>
  whatsappMasterWorker(jid: string): Promise<WaWorkerDetail | null>
  whatsappMasterInstruct(scope: 'all' | 'worker', jid: string | null, text: string): Promise<WaInstruction>
  whatsappMasterRevoke(id: string): Promise<WaInstruction | null>
  whatsappMasterAssign(jid: string, text: string, priority?: 'low' | 'normal' | 'high'): Promise<WaWorkerTask>
  whatsappMasterCancelTask(taskId: string): Promise<WaWorkerTask | null>
  whatsappMasterControl(jid: string, action: 'pause' | 'resume' | 'restart'): Promise<WaWorker | null>
  whatsappMasterDecideReply(taskId: string, approve: boolean): Promise<WaWorkerTask | null>
  whatsappMasterDecideRelay(relayId: string, approve: boolean): Promise<{ kind: string; relay: WaRelay } | null>
  whatsappMasterArchive(q: WaArchiveQuery): Promise<WaArchiveHit[]>
  whatsappMasterChat(text: string, attachments?: ChatAttachment[], sessionId?: string): Promise<{ taskId: string; sessionId: string }>
  whatsappMasterSessionsList(): Promise<WaMasterSessionEntry[]>
  whatsappMasterSessionCreate(title?: string): Promise<WaMasterSessionEntry>
  whatsappMasterSessionLoad(sessionId: string): Promise<{ session: WaMasterSessionEntry | null; messages: SessionMessage[] }>
  whatsappMasterSessionDelete(sessionId: string): Promise<{ ok: boolean }>
  whatsappOwnerSend(jid: string, text: string): Promise<{ delivered: boolean; mention: boolean }>
  onWhatsAppMaster(cb: (p: { at: number; kind: string; workerJid?: string; relayId?: string }) => void): Unsub
  onWhatsAppState(cb: (s: WhatsAppState) => void): Unsub
  onWhatsAppContacts(cb: (c: WhatsAppContact[]) => void): Unsub
  onWhatsAppMessage(cb: (m: WhatsAppMessage) => void): Unsub
  // knowledge graph
  /** Fetch a filtered slice of the graph (nodes + edges + aggregate stats). */
  getKnowledgeGraph(filter?: KgFilter): Promise<{ graph: KgGraph; stats: KgStats }>
  /** Fetch one node with its edges, provenance and neighbors (inspector). */
  getKnowledgeNode(id: string): Promise<KgNodeDetail | null>
  /** Full-text (FTS, LIKE fallback) node search. */
  searchKnowledge(query: string, filter?: KgFilter): Promise<KgNode[]>
  /** Rebuild the graph from existing sessions/messages/contacts/memories. */
  reindexKnowledge(): Promise<KgStats>
  /** Test connection to the primary cloud embedding provider (§10.1). */
  testEmbeddings(): Promise<EmbeddingsTestResult>
  /** Observability statistics for cloud embedding provider (§10.1). */
  getEmbeddingsStats(): Promise<EmbeddingsStats | null>
  /** Live refresh signal — the graph changed (extraction/reindex ran). */
  onKnowledgeChanged(cb: () => void): Unsub
  /** Health of the semantic-recall / RAG stack (embedder, Qdrant, LightRAG, ingest). */
  getKnowledgeHealth(): Promise<KnowledgeHealth>
  /** Clear every backoff and run the knowledge ingest now; resolves with fresh health. */
  retryKnowledgeIngest(): Promise<KnowledgeHealth>
  // agent workspaces — the parallel coding tasks, their isolation, and the
  // controlled path their changes take into the owner's branch.
  /**
   * Every coding task that has a workspace, with its lifecycle state.
   *
   * The ABSOLUTE worktree path is deliberately NOT included: the renderer
   * never needs it, and an absolute path in a renderer payload is a path a
   * bug or an injection could exfiltrate.
   */
  listAgentWorkspaces(): Promise<AgentWorkspaceView[]>
  /**
   * The review of one task's changes: the REAL diff, the per-file line
   * counts derived from it, the conflicts, and the mergeability.
   */
  reviewAgentWorkspace(taskId: string): Promise<AgentWorkspaceReview>
  /**
   * Run the repository's own validation commands against a task's candidate.
   * Resolves the per-check outcomes; a failure means the task is BLOCKED and
   * its changes are NOT promoted.
   */
  checkAgentWorkspace(taskId: string): Promise<{ ok: boolean; results: AgentWorkspaceCheckResult[] }>
  /**
   * Promote a task's changes onto the target branch — through a candidate
   * branch, after the review and the checks pass.
   *
   * A failed promotion PRESERVES the candidate: nothing is reset, and the
   * agent's own branch still holds every commit.
   */
  promoteAgentWorkspace(
    taskId: string,
    opts?: { target?: string }
  ): Promise<AgentWorkspacePromotion>
  /**
   * Remove a task's worktree. Refuses when it holds uncommitted or
   * untracked work, unless `force` is set.
   */
  releaseAgentWorkspace(
    taskId: string,
    opts?: { force?: boolean }
  ): Promise<{ ok: boolean; reason?: string }>
  // system-stability spine — renderer-facing consumers for the new signals.
  // Purely additive; every method above is unchanged. `on*` subscribe to the
  // push channels forwarded by RendererFanout; `get*` seed current state via
  // invoke (their handlers are owned by tasks 3.3 / 4.1).
  /** A tool returned `isError` — surfaced distinctly (toast/indicator) in ADDITION to the inline row. */
  onToolFailed(cb: (f: ToolFailure) => void): Unsub
  /** A long-lived channel (voice/telegram/whatsapp) changed liveness. */
  onChannelHealth(cb: (h: ChannelHealth) => void): Unsub
  /** Current health of every long-lived channel (seed before subscribing). */
  getChannelHealth(): Promise<ChannelHealth[]>
  /**
   * Diagnostics: the retained reported-error ring plus the failure counters
   * (Wave 2.7). Pull-only — call it when a diagnostics surface opens, and
   * refresh it off the existing `app:error` push rather than polling.
   */
  getDiagnostics(): Promise<DiagnosticsSnapshot>
  /**
   * Control Room: read-only native desktop-control engine status snapshot
   * (Cua Driver) — enabled / running / MCP tools registered / driver version.
   * Optional so older preload bridges keep compiling; the Control Room treats
   * absence as "unknown" rather than an all-clear.
   */
  getComputerUseStatus?(): Promise<{ enabled: boolean; running: boolean; mcpConnected: boolean; driverVersion: string }>
  /**
   * Control Room: the retained agent-reported issues (`report_issue`), newest
   * first. Pull-only — seed on open, then re-pull off {@link onIssueReported}.
   */
  getReportedIssues(): Promise<ReportedIssue[]>
  /** An agent reported an issue about its own operation (Control Room live signal). */
  onIssueReported(cb: (issue: ReportedIssue) => void): Unsub
  /** The live per-workspace/channel activity snapshot changed. */
  onActivityChanged(cb: (a: ActivitySnapshot) => void): Unsub
  /** Current live activity per workspace/channel (seed before subscribing). */
  getActivitySnapshot(): Promise<ActivitySnapshot[]>
  /** An inter-agent communication exchange changed state (the agent network). */
  onAgentComm(cb: (r: AgentCommRecord) => void): Unsub
  /** Recent inter-agent communication records (seed before subscribing). */
  listAgentComm(): Promise<AgentCommRecord[]>
  /** Schedule audit trail: pending wakes (who scheduled what, where, when). */
  listSchedules(): Promise<ScheduleWakeInfo[]>
  /** Schedule run ledger: what fired, where it ran, what came out. */
  listScheduleRuns(limit?: number): Promise<ScheduleRunInfo[]>
  /** A schedule fired or a scheduled run settled — re-pull the ledger. */
  onScheduleChanged(cb: () => void): Unsub
  /** An artifact was written/overwritten in the given `scope`. */
  onArtifactChanged(cb: (scope: string) => void): Unsub
  // dependency check
  onDepCheckResult(cb: (r: { missing: string[]; present: string[] }) => void): Unsub
  /** A newer version was detected on the configured update feed. Fires on launch
   *  and on each periodic re-check (only when an update is actually available). */
  onUpdateAvailable(cb: (info: UpdateInfo) => void): Unsub
}

export interface McpServerInfo {
  id: string
  name: string
  status: 'connected' | 'connecting' | 'error' | 'disconnected'
  error?: string
  tools: string[]
}

// Deep partial helper for settings patches.
export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K]
}

declare global {
  interface Window {
    codexa: CodexaApi
  }
}

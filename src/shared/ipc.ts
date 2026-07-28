import type { AgentEvent, AppError, IslandState, VoiceState, VoiceOption, VoiceEngineInfo, WorkspaceId, PlatformId, Rect, BrowserState, BrowserAction, AgentControl, WhatsAppState, WhatsAppContact, WhatsAppMessage, KgNodeType, KgEdgeType, ToolUseBlock, ToolResultPayload, ChannelHealth, ToolFailure, ActivitySnapshot, AgentCommRecord, OpenFile, ArtifactKind, WhiteboardDrawSpec, DiagnosticsSnapshot } from './types'
import type { Settings, ReasoningEffort } from './settings'
import type { OrchState, OrchRun, OrchEvent, OrchStartOptions } from './orchestration'
import type {
  Timeline,
  TimelineSummary,
  RenderResult,
  AspectRatio,
  RenderFormat,
  StudioAsset,
  StudioGathering
} from './video'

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
  sessionNew: 'session:new',
  sessionRestore: 'session:restore',
  sessionRestoreWorkspace: 'session:restore-workspace',
  sessionDelete: 'session:delete',
  sessionCreated: 'session:created',
  sessionHistory: 'session:history',
  usageTotal: 'usage:total',
  usageSession: 'usage:session',
  usageLastTurn: 'usage:lastTurn',
  usageStats: 'usage:stats',
  // episodic memory
  episodesList: 'episodes:list',
  // subagents (assistant/code) — user can steer/unblock a subagent
  subagentPrompt: 'subagent:prompt',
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
  // content studio (timeline video)
  videoList: 'video:list',
  videoGet: 'video:get',
  videoCreate: 'video:create',
  videoDelete: 'video:delete',
  videoRender: 'video:render',
  videoExport: 'video:export',
  videoImport: 'video:import',
  videoPreview: 'video:preview',
  videoAssets: 'video:assets',
  videoAssetPreview: 'video:asset-preview',
  videoApplyOp: 'video:apply-op',
  videoUpdateOp: 'video:update-op',
  videoRemoveOp: 'video:remove-op',
  studioChanged: 'studio:changed',
  studioAsset: 'studio:asset',
  studioGathering: 'studio:gathering',
  // models / provider
  modelsList: 'models:list',
  // apps
  appsList: 'apps:list',
  // files / project
  projectOpen: 'project:open',
  fileRead: 'file:read',
  fileWrite: 'file:write',
  fileTree: 'file:tree',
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
  voiceSpeak: 'voice:speak',
  voiceTranscript: 'voice:transcript',
  voiceListVoices: 'voice:list-voices',
  voiceCatalog: 'voice:catalog',
  voicePreview: 'voice:preview',
  voicePlay: 'voice:play',
  voiceFlush: 'voice:flush',
  voiceNotice: 'voice:notice',
  voicePlaybackIdle: 'voice:playback-idle',
  // mcp
  mcpList: 'mcp:list',
  mcpToolsChanged: 'mcp:tools-changed',
  // embedded browser (agent-controlled WebContentsView)
  browserNavigate: 'browser:navigate',
  browserSetBounds: 'browser:set-bounds',
  browserShow: 'browser:show',
  browserBack: 'browser:back',
  browserForward: 'browser:forward',
  browserReload: 'browser:reload',
  browserState: 'browser:state',
  browserAction: 'browser:action',
  browserGetState: 'browser:get-state',
  browserScreenshot: 'browser:screenshot',
  browserInspectAt: 'browser:inspect-at',
  // desktop control (cua-driver background engine) — status + user-initiated install
  desktopCuaStatus: 'desktop:cua-status',
  desktopCuaInstall: 'desktop:cua-install',
  // tool approval
  toolApprovalRequest: 'tool:approval-request',
  toolApprovalRespond: 'tool:approval-respond',
  toolApprovalResolved: 'tool:approval-resolved',
  // whatsapp workspace
  whatsappConnect: 'whatsapp:connect',
  whatsappDisconnect: 'whatsapp:disconnect',
  whatsappGetState: 'whatsapp:get-state',
  whatsappListContacts: 'whatsapp:list-contacts',
  whatsappListMessages: 'whatsapp:list-messages',
  whatsappPauseContact: 'whatsapp:pause-contact',
  whatsappSetAutoReply: 'whatsapp:set-auto-reply',
  whatsappState: 'whatsapp:state',
  whatsappContacts: 'whatsapp:contacts',
  whatsappMessage: 'whatsapp:message',
  // knowledge graph
  knowledgeGraph: 'knowledge:graph',
  knowledgeNode: 'knowledge:node',
  knowledgeSearch: 'knowledge:search',
  knowledgeReindex: 'knowledge:reindex',
  knowledgeChanged: 'knowledge:changed',
  // multi-agent orchestration (Swarm)
  orchestrationStart: 'orchestration:start',
  orchestrationCancel: 'orchestration:cancel',
  orchestrationState: 'orchestration:state',
  orchestrationClear: 'orchestration:clear',
  orchestrationEvent: 'orchestration:event',
  // system-stability spine — renderer-facing push signals (see events.ts / RendererFanout).
  // Each value mirrors its `BusEvents` name and is forwarded 1:1 by RendererFanout.FORWARDS.
  toolFailed: 'tool:failed',
  channelHealth: 'channel:health',
  activityChanged: 'activity:changed',
  artifactChanged: 'artifact:changed',
  browserClickmapStale: 'browser:clickmap-stale',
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
  // recent inter-agent communication records (seeds the UI before live pushes).
  agentCommList: 'agent:comm-list',
  // dependency check
  depCheckResult: 'dep:check-result'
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

export interface SessionEntry {
  id: string
  title: string
  workspace: WorkspaceId
  platform?: PlatformId
  createdAt: number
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
  /** User-supplied images preserved in bounded message metadata for restore. */
  images?: string[]
  /** Assistant reasoning replayed with tool-use history when the provider requires it. */
  reasoning?: string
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
  name: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  /** Working directory for a stdio server (e.g. a workspace data folder so the
   *  tldraw MCP server's `whiteboard.tldr` lands where the app renders it). */
  cwd?: string
  url?: string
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

/**
 * Status of the cua-driver background desktop engine. `installed` = the binary
 * is present; `available` = the daemon is confirmed usable right now (so the
 * agent drives the desktop in the background instead of the xdotool foreground
 * fallback); `binPath` = the resolved binary path; `version` best-effort.
 */
export interface CuaDriverStatus {
  installed: boolean
  available: boolean
  binPath: string
  version?: string
}

export type WindowControl = 'close' | 'minimize' | 'maximize' | 'to-island' | 'restore'
export type VoiceControl = 'start' | 'stop' | 'bargein'

export interface PingResult {
  pong: true
  versions: { app: string; electron: string; chrome: string; node: string; platform: string }
}

// ── The window.codexa surface ───────────────────────────────────────────────
type Unsub = () => void

export interface CodexaApi {
  // app
  ping(): Promise<PingResult>
  /** Subscribe to the unified error stream (fail-loud contract) — surfaced as toasts. */
  onAppError(cb: (err: AppError) => void): Unsub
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
  sendTaskToWorkspace(workspace: WorkspaceId, text: string, attachments?: ChatAttachment[]): Promise<{ taskId: string }>
  cancelTask(taskId: string): Promise<void>
  cancelWorkspace(workspace: WorkspaceId): Promise<void>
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
  listSessions(limit?: number): Promise<SessionEntry[]>
  listSessionState(): Promise<SessionStateEntry[]>
  getSessionMessages(sessionId: string): Promise<SessionMessage[]>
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
  getUsageTotal(): Promise<UsageSummary>
  /** Cumulative token usage for one session. */
  getSessionUsage(sessionId: string): Promise<UsageSummary>
  /** The most recent turn's per-turn token usage for one session (context-gauge fill). */
  getLastTurnUsage(sessionId: string): Promise<LastTurnUsage>
  /** Persistent, cross-workspace usage stats: all-time totals + monthly buckets. */
  getUsageStats(): Promise<UsageStats>
  /** Recently recorded task episodes (most-recent-first), optionally by workspace. */
  listEpisodes(workspace?: WorkspaceId, limit?: number): Promise<Episode[]>
  /** Send guidance to a subagent — to unblock it after a failure or steer it. */
  promptSubAgent(subAgentId: string, text: string): Promise<boolean>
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
  // content studio (timeline-based video)
  /** List all video timelines as lightweight summaries. */
  listTimelines(): Promise<TimelineSummary[]>
  /** Fetch one full timeline, or null. */
  getTimeline(id: string): Promise<Timeline | null>
  /** Create a new, empty timeline. */
  createTimeline(input: { title?: string; aspect?: AspectRatio; fps?: number }): Promise<Timeline>
  /** Delete a timeline and its rendered outputs. */
  deleteTimeline(id: string): Promise<boolean>
  /** Render a timeline to a video file via ffmpeg. */
  renderTimeline(id: string, format?: RenderFormat): Promise<RenderResult>
  /** Render and save the finished video to a destination path. */
  exportTimeline(id: string, format?: RenderFormat, destPath?: string): Promise<RenderResult>
  /** Open a native file picker to import local media (video/image/audio) into a
   *  timeline: the chosen files are copied into the project and added as clips
   *  (audio becomes a music bed). Resolves to the updated timeline, or null when
   *  the picker was cancelled. */
  importMedia(id: string): Promise<Timeline | null>
  /** Read the timeline's most recent render as a data URL for the inline studio
   *  player. Resolves to null when there's no render yet or it's too large to
   *  inline (the UI then points to the file path). */
  previewRender(id: string): Promise<{ dataUrl: string; format: RenderFormat; path: string } | null>
  /** Every file the studio gathered/produced for this project (newest first) —
   *  powers the live File dock. */
  listStudioAssets(id: string): Promise<StudioAsset[]>
  /** Read ONE recorded asset as a data URL so clicking it in the File dock can
   *  preview it inline. Resolves to null when missing or too large to inline. */
  previewStudioAsset(id: string, path: string): Promise<{ dataUrl: string; kind: string } | null>
  /** Apply one catalogued studio operation to a clip's effect stack (Inspector). */
  applyClipOp(id: string, clipId: string, op: string, params?: Record<string, unknown>): Promise<{ opId: string; label: string; summary: string }>
  /** Retune or bypass an applied effect. */
  updateClipOp(id: string, clipId: string, opId: string, patch: { params?: Record<string, unknown>; enabled?: boolean }): Promise<void>
  /** Remove one effect, or the clip's whole stack when opId is omitted. */
  removeClipOp(id: string, clipId: string, opId?: string): Promise<{ remaining: number }>
  /** Live refresh signal — a timeline changed (create/edit/render/delete). */
  onStudioChanged(cb: (p: { id: string }) => void): Unsub
  /** Live push — the studio recorded a new asset (download/generate/render). */
  onStudioAsset(cb: (p: { timelineId: string; asset: StudioAsset }) => void): Unsub
  /** Live push — the studio started/finished fetching or making something. */
  onStudioGathering(cb: (p: StudioGathering) => void): Unsub
  onSessionCreated(cb: (sessionId: string) => void): Unsub
  onSessionHistory(cb: (sessionId: string, messages: SessionMessage[]) => void): Unsub
  // models
  listModels(): Promise<ModelInfo[]>
  // apps
  listApps(query?: string): Promise<AppEntry[]>
  // files
  openProject(): Promise<string | null>
  readFile(path: string): Promise<string>
  writeFile(path: string, content: string): Promise<void>
  getFileTree(root: string): Promise<FileNode[]>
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
  /** Main asks the renderer to speak text via the Web Speech API (fallback). */
  onVoiceSpeak(cb: (text: string) => void): Unsub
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
  // mcp
  listMcpServers(): Promise<McpServerInfo[]>
  onMcpToolsChanged(cb: () => void): Unsub
  // embedded browser (per-workspace: each workspace drives its own view)
  browserNavigate(url: string, workspace?: WorkspaceId): Promise<void>
  browserSetBounds(rect: Rect, workspace?: WorkspaceId): Promise<void>
  browserShow(visible: boolean, workspace?: WorkspaceId): Promise<void>
  browserBack(workspace?: WorkspaceId): Promise<void>
  browserForward(workspace?: WorkspaceId): Promise<void>
  browserReload(workspace?: WorkspaceId): Promise<void>
  /** Fetch the current browser state for a workspace (to seed the UI on mount). */
  getBrowserState(workspace?: WorkspaceId): Promise<BrowserState>
  onBrowserState(cb: (s: BrowserState) => void): Unsub
  /** A live input action the agent just performed on the browser (for control visuals). */
  onBrowserAction(cb: (a: BrowserAction) => void): Unsub
  /** Capture the workspace's embedded page as a PNG data-URL (for the clip overlay). */
  browserScreenshot(workspace?: WorkspaceId): Promise<string>
  /** Inspect the element under a normalized [0,1] point (visual clip DOM data). */
  browserInspectAt(nx: number, ny: number, workspace?: WorkspaceId): Promise<ClipInspect | null>
  // desktop control (cua-driver background engine)
  /** Current cua-driver status (installed / available / path / version). */
  getCuaDriverStatus(): Promise<CuaDriverStatus>
  /** Install (or update) cua-driver via trycua's official installer, then
   *  re-probe. USER-INITIATED (Settings button). Resolves with the fresh status. */
  installCuaDriver(): Promise<CuaDriverStatus>
  // tool approval
  onToolApprovalRequest(cb: (req: ToolApprovalRequest) => void): Unsub
  respondToolApproval(taskId: string, toolId: string, approved: boolean): Promise<void>
  /** A pending approval was resolved server-side without a user click (task
   *  cancelled, or superseded by a duplicate request) — dismiss its modal. */
  onToolApprovalResolved(cb: (taskId: string, toolId: string) => void): Unsub
  // whatsapp workspace
  /** Begin (or resume) WhatsApp pairing — surfaces a QR via onWhatsAppState. */
  whatsappConnect(): Promise<void>
  /** Unlink the WhatsApp account and clear stored credentials. */
  whatsappDisconnect(): Promise<void>
  whatsappGetState(): Promise<WhatsAppState>
  whatsappListContacts(): Promise<WhatsAppContact[]>
  /** Persisted message history for one thread (oldest → newest). */
  whatsappListMessages(jid: string): Promise<WhatsAppMessage[]>
  whatsappPauseContact(jid: string, paused: boolean): Promise<void>
  whatsappSetAutoReply(on: boolean): Promise<void>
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
  /** Live refresh signal — the graph changed (extraction/reindex ran). */
  onKnowledgeChanged(cb: () => void): Unsub
  // multi-agent orchestration (Swarm)
  /** Kick off a wave-pipeline run over the open project; returns the run header. */
  startOrchestration(goal: string, opts?: OrchStartOptions): Promise<OrchRun>
  /** Abort the in-flight orchestration run. */
  cancelOrchestration(): Promise<void>
  /** Full snapshot of the active/last run (rehydrated from SQL). */
  getOrchestrationState(): Promise<OrchState>
  /** Forget the current run + its persisted knowledge base. */
  clearOrchestration(): Promise<void>
  /** Live streaming updates for the Swarm view. */
  onOrchestrationEvent(cb: (e: OrchEvent) => void): Unsub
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
  /** The live per-workspace/channel activity snapshot changed. */
  onActivityChanged(cb: (a: ActivitySnapshot) => void): Unsub
  /** Current live activity per workspace/channel (seed before subscribing). */
  getActivitySnapshot(): Promise<ActivitySnapshot[]>
  /** An inter-agent communication exchange changed state (the agent network). */
  onAgentComm(cb: (r: AgentCommRecord) => void): Unsub
  /** Recent inter-agent communication records (seed before subscribing). */
  listAgentComm(): Promise<AgentCommRecord[]>
  /** An artifact was written/overwritten in the given `scope`. */
  onArtifactChanged(cb: (scope: string) => void): Unsub
  /** A browser nav / in-page DOM change invalidated the last click-map (`reason` says why). */
  onBrowserClickmapStale(cb: (reason: string) => void): Unsub
  // dependency check
  onDepCheckResult(cb: (r: { missing: string[]; present: string[] }) => void): Unsub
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

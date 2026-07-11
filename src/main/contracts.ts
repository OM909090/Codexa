/**
 * Service interface contracts + container keys — the integration spine.
 *
 * Domain folders depend on THESE INTERFACES, never on each other's concrete
 * classes. This is what makes parallel domain implementation safe: the chat
 * domain imports `IProviderService` (interface), not the provider package's
 * class. The composition root wires concretions to keys at boot.
 *
 * Each domain agent: implement your interface, register your class under its
 * key in the composition root, and depend only on other domains' interfaces.
 */
import type {
  AgentEvent,
  IslandState,
  IslandMode,
  VoiceState,
  WorkspaceId,
  ChatMessage,
  Rect,
  BrowserState
} from '@shared/types'
import type { Settings, DeepPartialSettings, ReasoningEffort } from '@shared/settings'
import type {
  AppEntry,
  SessionEntry,
  SessionStateEntry,
  SessionMessage,
  UsageSummary,
  UsageStats,
  ModelInfo,
  FileNode,
  ToolApprovalRequest,
  McpServerInfo,
  ChatAttachment,
  ClipInspect,
  KgNode,
  KgEdge,
  KgSource,
  KgGraph,
  KgFilter,
  KgNodeDetail,
  KgStats,
  Episode,
  Artifact,
  MarketplaceItem,
  McpInstallSpec,
  SkillInstallSpec,
  AddMcpInput,
  ClawSkillPage
} from '@shared/ipc'
import type { OrchState, OrchRun, OrchStartOptions } from '@shared/orchestration'

// ── Container keys (typed registry of every service) ────────────────────────
export const KEYS = {
  config: 'core.config',
  eventBus: 'core.eventBus',
  lifecycle: 'core.lifecycle',
  fanout: 'core.fanout',
  database: 'core.database',
  security: 'security.gateway',
  pathValidator: 'security.pathValidator',
  toolRegistry: 'agent.toolRegistry',
  orchestrator: 'agent.orchestrator',
  subAgents: 'agent.subAgents',
  orchestration: 'agent.orchestration',
  artifacts: 'agent.artifacts',
  provider: 'agent.provider',
  mcp: 'agent.mcp',
  memory: 'memory.service',
  identity: 'identity.service',
  chat: 'chat.service',
  approval: 'chat.approval',
  session: 'chat.session',
  episodes: 'memory.episodes',
  workspace: 'workspace.service',
  projectRoot: 'workspace.root',
  searchEngine: 'search.engine',
  island: 'island.controller',
  voice: 'voice.engine',
  desktop: 'system.desktop',
  browser: 'system.browser',
  file: 'services.file',
  terminal: 'services.terminal',
  telegram: 'services.telegram',
  whatsapp: 'services.whatsapp',
  knowledge: 'knowledge.service',
  marketplace: 'agent.marketplace',
  appIndexer: 'system.appIndexer',
  windowMain: 'windows.main',
  windowIsland: 'windows.island'
} as const

// ── Core ────────────────────────────────────────────────────────────────────
export interface IConfigService {
  get(): Settings
  /** Returns settings with secret fields blanked — safe for the renderer. */
  redacted(): Settings
  save(patch: DeepPartialSettings): Settings
}

export interface IEventBus {
  emit<K extends string>(event: K, ...args: unknown[]): void
  on<K extends string>(event: K, fn: (...args: unknown[]) => void): () => void
  removeAllListeners(): void
}

export type LifecyclePhase = 'pre-init' | 'init' | 'post-init'
export interface ILifecycleManager {
  on(phase: LifecyclePhase, name: string, fn: () => void | Promise<void>): void
  boot(): Promise<void>
}

// ── Database ────────────────────────────────────────────────────────────────
export interface IDatabaseService {
  readonly path: string
  close(): void
}

// ── Provider ──────────────────────────────────────────────────────────────
export interface ProviderStreamEvent {
  type: 'text' | 'reasoning' | 'tool_use' | 'tool_input' | 'stop' | 'usage' | 'error' | 'notice'
  text?: string
  toolName?: string
  toolId?: string
  inputJson?: string
  usage?: { inputTokens: number; outputTokens: number; costUsd?: number }
  message?: string
}

/**
 * Per-call overrides for a provider stream. All optional; anything omitted
 * falls back to the persisted ProviderSettings. Lets subagents run on a
 * cheaper model / lower reasoning effort than the orchestrator without a
 * second provider instance.
 */
export interface ProviderCallOptions {
  /** Override the model id for this call (empty/undefined = configured model). */
  model?: string
  /** Override reasoning effort for this call. */
  reasoningEffort?: ReasoningEffort
}

export interface IProviderService {
  listModels(): Promise<ModelInfo[]>
  /** Vision capability of the currently-selected model: known yes/no, or unknown. */
  modelVision(): 'yes' | 'no' | 'unknown'
  stream(
    messages: ChatMessage[],
    tools: unknown[],
    signal: AbortSignal,
    opts?: ProviderCallOptions
  ): AsyncIterable<ProviderStreamEvent>
}

// ── Agent / tools ───────────────────────────────────────────────────────────
export interface ToolResult {
  text: string
  images?: string[]
  isError?: boolean
}

export interface IToolRegistry {
  listFor(workspace: WorkspaceId): unknown[]
  execute(name: string, input: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult>
  has(name: string): boolean
}

export interface RunOptions {
  taskId: string
  workspace: WorkspaceId
  prompt: string
  signal: AbortSignal
  /** Memory/conversation scope (defaults to the workspace). Telegram passes a
   *  per-chat key so chats don't share context. */
  memoryKey?: string
  /** Voice mode → terse, spoken-style replies. */
  voice?: boolean
  /** Island (hands-free) voice turn → use the fully-isolated island voice
   *  system prompt (act-and-respond via the `say` tool), not the assistant one. */
  island?: boolean
  /** The prompt was not appended to memory/session history by ChatService
   *  because it is an internal cue; Orchestrator must append it for this run
   *  only so the model still sees it. */
  ephemeralPrompt?: boolean
}
export interface IOrchestrator {
  run(opts: RunOptions): Promise<void>
}

// ── Shared artifact store (subagent hand-off surface) ────────────────────────

/**
 * Persistence seam for the shared artifact store (mirrors the other seams).
 * Artifacts are keyed by `(scope, name)`; writing an existing name overwrites
 * and bumps the version. Null = no database → artifact tools degrade to a note.
 */
export interface ArtifactPersistence {
  put(input: { scope: string; workspace?: WorkspaceId; name: string; kind?: string; content: string; producer?: string }): Artifact
  get(scope: string, name: string): Artifact | undefined
  list(scope: string, limit?: number): Artifact[]
}

// ── Subagents (parent-orchestrated parallel work — assistant/code only) ──────

/** A task package handed to one subagent. Deliberately minimal (no parent
 *  history): the subagent gets only what it needs to do its focused job. */
export interface SubAgentSpec {
  /** Optional stable id used to declare dependencies between subagents. */
  id?: string
  /** The subagent's role/persona, e.g. "Backend Engineer". */
  role: string
  /** The concrete task to accomplish. */
  task: string
  /** Optional higher-level goal for context. */
  goal?: string
  /** Optional hard constraints (stack, conventions, files to avoid, …). */
  constraints?: string[]
  /** Optional extra context (a spec snippet, an API contract, …). */
  context?: string
  /** Ids of subagents that must finish before this one starts (a DAG edge).
   *  Dependents receive their upstreams' summaries + produced artifacts. */
  dependsOn?: string[]
}

/** Per-subagent outcome from a batch, correlated back by the spec's `id`. */
export interface SubAgentRunResult {
  /** The spec id (echoed) so callers can map results back to their request. */
  id: string
  status: 'completed' | 'failed'
  summary: string
  /** Files the subagent actually WROTE/edited (destructive tools only). */
  filesTouched: string[]
  error?: string
}

export interface ISubAgentService {
  /**
   * Spawn a batch of subagents for a parent task, each in an isolated context
   * with a restricted tool set, running with bounded parallelism and full
   * error recovery. Streams `subagent` events for the UI and returns a compact
   * aggregated result for the parent's tool_result. Never throws.
   */
  spawnBatch(
    parentTaskId: string,
    workspace: WorkspaceId,
    specs: SubAgentSpec[],
    signal: AbortSignal
  ): Promise<string>
  /**
   * Like {@link spawnBatch} but also returns the structured per-subagent
   * outcomes (status + filesTouched), so an orchestrator can tell whether a
   * fixer actually changed anything rather than trusting the narration.
   */
  spawnBatchDetailed(
    parentTaskId: string,
    workspace: WorkspaceId,
    specs: SubAgentSpec[],
    signal: AbortSignal
  ): Promise<{ text: string; results: SubAgentRunResult[] }>
  /**
   * Inject user guidance into a subagent — to unblock it after a failure, or to
   * steer it while it works. Returns true if the subagent was found.
   */
  prompt(subAgentId: string, text: string): boolean
}

// ── Orchestration (large-codebase multi-agent waves) ─────────────────────────
export interface IOrchestrationService {
  /**
   * Kick off a wave-pipeline run over the live project root: a deterministic
   * Phase-0 scan (files → slices → dependency edges → heuristic findings),
   * then — when `deep` — LLM mapping/analysis waves delegated to isolated
   * subagents. Supersedes any in-flight run. Streams `orchestration:event`
   * updates and returns the created run header. Never throws.
   */
  start(goal: string, opts?: OrchStartOptions): Promise<OrchRun>
  /**
   * Run the full wave pipeline to completion under the caller's abort signal
   * and resolve with the compiled report. This is what the Code workspace
   * agent invokes via the `run_swarm` tool: the parent agent becomes the
   * orchestrator, delegating the whole codebase job to the swarm and getting
   * a single summary back. Streams the same `orchestration:event`s as `start`.
   */
  orchestrate(goal: string, opts: OrchStartOptions | undefined, signal: AbortSignal, parentTaskId?: string): Promise<string>
  /** Abort the in-flight run (if any). */
  cancel(): void
  /** Full snapshot of the active or most-recent run (rehydrated from SQL). */
  state(): OrchState
  /** Forget the current run + its persisted knowledge base. */
  clear(): void
}

// ── MCP ─────────────────────────────────────────────────────────────────────
export interface McpConnectSpec {
  command?: string
  args?: string[]
  env?: Record<string, string>
  /** Remote MCP endpoint (https) — connect over HTTP/SSE instead of stdio. */
  url?: string
}
/** Live status of one connected (or failed) MCP server. */
export interface McpServerStatus {
  status: 'connected' | 'connecting' | 'error' | 'disconnected'
  error?: string
  toolCount: number
}
export interface IMcpService {
  list(): McpServerInfo[]
  /** Spawn + connect an MCP server over stdio and register its tools
   *  namespaced as `mcp__<id>__<tool>`. Best-effort; errors are captured in
   *  the server's status, never thrown to the caller. */
  connect(id: string, name: string, spec: McpConnectSpec): Promise<void>
  /** Disconnect a server and unregister its tools. */
  disconnect(id: string): Promise<void>
  disconnectAll(): Promise<void>
  /** Live status for one server id (undefined if never connected). */
  serverStatus(id: string): McpServerStatus | undefined
}

// ── Marketplace (MCP servers + skills) ───────────────────────────────────────

/** A persisted installed marketplace record. */
export interface MarketplaceRecord {
  id: string
  type: 'mcp' | 'skill'
  name: string
  description: string
  source?: string
  install: {
    mcp?: McpInstallSpec
    skill?: SkillInstallSpec
    category?: string
    author?: string
    capabilities?: string[]
    requires?: string[]
  }
  enabled: boolean
  installedAt: number
  updatedAt: number
}

/** Persistence seam for the marketplace registry (null = in-memory only). */
export interface MarketplacePersistence {
  list(): MarketplaceRecord[]
  get(id: string): MarketplaceRecord | undefined
  upsert(rec: MarketplaceRecord): void
  setEnabled(id: string, enabled: boolean): void
  remove(id: string): void
}

export interface IMarketplaceService {
  /** Curated MCP catalog merged with installed/enabled/live-status per item. */
  catalog(): MarketplaceItem[]
  /** Install a curated MCP seed by id (persists; connects lazily). */
  install(id: string): MarketplaceItem[]
  /** Add ANY MCP server (stdio command or remote URL) from anywhere. */
  addMcpServer(input: AddMcpInput): MarketplaceItem[]
  /** Uninstall an item (disconnects MCP / drops skill). */
  uninstall(id: string): MarketplaceItem[]
  /** Enable/disable an installed item. */
  setEnabled(id: string, enabled: boolean): MarketplaceItem[]
  /** Browse/search ClawHub skills live (empty query = curated list). */
  browseSkills(query: string, sort?: string, cursor?: string): Promise<ClawSkillPage>
  /** Install a ClawHub skill by slug (downloads SKILL.md, injects as a playbook). */
  installSkill(slug: string): Promise<MarketplaceItem[]>
  /** Enabled skills' combined system-prompt addon for a workspace ('' if none). */
  skillContextFor(workspace: WorkspaceId): string
  /** Boot hook: connect enabled MCP servers (non-blocking, off the loop). */
  initEnabled(): Promise<void>
}

// ── Memory ──────────────────────────────────────────────────────────────────
export interface IMemoryService {
  remember(key: string, message: ChatMessage): void
  recall(key: string): ChatMessage[]
  /** Rolling, pinned summary of turns that scrolled out of the live window. */
  digest(key: string): string
  /** Clear the live window (preserves the durable rolling digest/summary). */
  clear(key: string): void
  /** Full reset: clear the live window AND the rolling digest (fresh session). */
  reset(key: string): void
}

// ── Identity (owner + per-conversation profiles + summaries) ─────────────────
export interface OwnerProfile {
  name?: string
  callMe?: string
  about?: string
  updatedAt?: number
}
export interface ContactProfile {
  scope: string
  name?: string
  callThem?: string
  relation?: string
  notes?: string
  firstSeenAt?: number
  updatedAt?: number
}
/** An arbitrary durable fact the agent was asked (or chose) to remember. */
export interface MemoryNote {
  id: string
  text: string
  /** Optional short tag/category ("command", "secret", "preference", …). */
  label?: string
  /** Optional conversation scope; absent = global (recalled everywhere). */
  scope?: string
  createdAt: number
}
export interface IIdentityService {
  getOwner(): OwnerProfile
  setOwner(patch: Partial<OwnerProfile>): void
  getProfile(scope: string): ContactProfile | undefined
  updateProfile(scope: string, patch: Partial<ContactProfile>): ContactProfile
  getSummary(scope: string): string
  saveSummary(scope: string, text: string): void
  /** Durable free-form memory: store any important fact/command/secret. */
  addMemory(text: string, opts?: { label?: string; scope?: string }): MemoryNote
  listMemories(scope?: string): MemoryNote[]
  /** Remove a memory by id (or a matching text fragment). Returns count removed. */
  forgetMemory(idOrText: string): number
  /** System-prompt identity block for a conversation (owner + contact + recall). */
  contextFor(scope: string, workspace: WorkspaceId): string
}

// ── Chat / approval / session ────────────────────────────────────────────────
export interface IChatService {
  start(
    workspace: WorkspaceId,
    text: string,
    opts?: { conversationId?: string; voice?: boolean; island?: boolean; attachments?: ChatAttachment[]; hidden?: boolean }
  ): Promise<{ taskId: string }>
  cancel(taskId: string): void
  cancelWorkspace(workspace: WorkspaceId): void
  clearSessionMemory(workspace: WorkspaceId): void
  /**
   * Ensure the single permanent voice session exists and OPEN it in the
   * frontend (emit `session:history`), so island voice reuses + displays ONE
   * session — the assistant page shows its conversation, the nav updates, and
   * turns are stored to it — instead of running only in the background against
   * a session the UI never opened. Called when entering island voice mode.
   */
  openVoiceSession(): void
}

export interface IApprovalService {
  request(req: ToolApprovalRequest, signal?: AbortSignal): Promise<boolean>
  respond(taskId: string, toolId: string, approved: boolean): void
}

export interface ISessionService {
  list(limit: number): SessionEntry[]
  listState(): SessionStateEntry[]
  /** Most recent session id for a workspace (resume the single Telegram session). */
  latestForWorkspace(workspace: WorkspaceId): string | undefined
  messages(sessionId: string): SessionMessage[]
  create(workspace: WorkspaceId): { sessionId: string }
  /**
   * Ensure a session with a FIXED id exists (create if missing, hydrate from
   * the store if present) and mark it active. Used for permanent, resumable
   * conversations like the single voice session — unlike {@link create} it does
   * NOT emit `session:created` (so it won't reset a workspace's live memory).
   */
  ensure(sessionId: string, workspace: WorkspaceId): void
  /** Bind a running task to the session that should record its output. */
  bindTask(taskId: string, sessionId: string): void
  /** The session a running task is bound to (undefined once the task ends). */
  sessionForTask(taskId: string): string | undefined
  /** Append a message to a session (persisted when a store is wired). */
  append(sessionId: string, message: ChatMessage): void
  /**
   * Append a turn produced by the orchestrator for a running task, keyed by
   * taskId. Persists the FULL tool trail (assistant `toolUses`, compact
   * `toolResults`) into `messages.meta` so it survives a restart and reseeds
   * memory on restore. No-op when the task has no bound session.
   */
  appendForTask(taskId: string, message: ChatMessage): void
  restore(sessionId: string): Promise<void>
  usageTotal(): UsageSummary
  /** Cumulative token usage for a single session (persisted across restarts). */
  usageForSession(sessionId: string): UsageSummary
  /** Persistent cross-workspace usage stats (all-time + monthly buckets). */
  usageStats(): UsageStats
}

/**
 * Persistence seam for sessions. The composition root builds an adapter over
 * the SQLite repositories and injects it into SessionService, keeping the chat
 * domain decoupled from concrete repository classes. Null = in-memory only.
 */
export interface SessionPersistence {
  insertSession(s: { id: string; title: string; workspace: WorkspaceId; createdAt: number }): void
  listRecent(limit: number): SessionEntry[]
  /** Most recent session id for a workspace (targeted query, or undefined). */
  latestForWorkspace(workspace: WorkspaceId): string | undefined
  getSession(id: string): SessionEntry | undefined
  insertMessage(m: { sessionId: string; role: 'user' | 'assistant' | 'system'; content: string; meta?: string }): void
  listMessages(sessionId: string): SessionMessage[]
  upsertUsage(d: { sessionId: string; inputTokens: number; outputTokens: number; costUsd?: number }): void
  /** Append a usage delta to the ledger, stamped with workspace + time, so
   *  totals can be bucketed by calendar month and split per workspace. */
  recordUsageEvent(d: {
    sessionId: string
    workspace: WorkspaceId
    inputTokens: number
    outputTokens: number
    costUsd?: number
  }): void
  sumUsage(): UsageSummary
  /** Cumulative usage for one session. */
  getUsage(sessionId: string): UsageSummary
  /** Persistent cross-workspace usage stats (all-time + monthly buckets). */
  usageStats(): UsageStats
}

// ── Workspace / island ────────────────────────────────────────────────────
export interface IWorkspaceService {
  active(): WorkspaceId
  switch(workspace: WorkspaceId): void
  onBeforeSwitch?: (old: WorkspaceId) => void
}

export interface IIslandController {
  setMode(mode: IslandMode): void
  setState(state: Partial<IslandState>): void
  state(): IslandState
}

// ── Voice ─────────────────────────────────────────────────────────────────
export interface IVoiceEngine {
  start(): Promise<void>
  stop(): Promise<void>
  /** Transcribe captured audio (base64 webm/wav) and route it to the agent. */
  ingestAudio(audioBase64: string): Promise<void>
  /**
   * Transcribe a partial, mid-utterance clip for LIVE captions only (dropped if
   * the STT worker is busy). Never starts an agent turn — it just pushes the
   * in-progress text so the island shows words as the user speaks.
   */
  ingestInterim(audioBase64: string): Promise<void>
  /**
   * Island barge-in: the user started speaking while the assistant was talking.
   * Cut the current spoken reply + its agent turn and return to listening so the
   * incoming utterance becomes the next input. No-op unless currently speaking.
   */
  bargeIn(): void
  /**
   * The app switched to the island. Auto-greet (a real spoken agent turn) and
   * then enter wake-word listening. By default, ambient non-wake utterances are
   * dropped; when continuousListen is enabled, real non-wake utterances may be
   * queued silently and only sent when the wake word is heard.
   */
  enterIslandMode(): void
  /**
   * The renderer reports that TTS playback has fully drained (bot is silent).
   * Gates hands-free follow-up mic capture so it never opens while the bot's
   * own voice is still audible (which would self-capture as a phantom turn).
   */
  onPlaybackIdle(): void
  state(): VoiceState
  /** Selectable TTS voices for the active engine (for Settings). */
  listVoices(): import('@shared/types').VoiceOption[]
  /** Runtime discovery of installed engines + their voices (drives Settings). */
  catalog(): Promise<import('@shared/types').VoiceEngineInfo[]>
  /** Synthesize a demo line for a voice → data-URL, or null if unavailable. */
  preview(voice: string): Promise<string | null>
}

/** Telegram bot bridge lifecycle. */
export interface ITelegramService {
  start(): Promise<void>
  stop(): Promise<void>
  reconfigure(): Promise<void>
}

/**
 * WhatsApp workspace connector (Baileys). Owns device pairing, contact sync,
 * per-JID isolated sessions routed through the shared Agent Core, and the live
 * UI state (status / QR / contacts) pushed over the bus.
 */
export interface IWhatsAppService {
  start(): Promise<void>
  stop(): Promise<void>
  reconfigure(): Promise<void>
  /** Begin or resume pairing (emits a QR on the bus when needed). */
  connect(): Promise<void>
  /** Unlink and clear stored credentials. */
  disconnect(): Promise<void>
  state(): import('@shared/types').WhatsAppState
  contacts(): import('@shared/types').WhatsAppContact[]
  /** Persisted message history for a single thread (oldest → newest). */
  messages(jid: string): import('@shared/types').WhatsAppMessage[]
  setPaused(jid: string, paused: boolean): void
  setAutoReply(on: boolean): void
}

/**
 * Persistence seam for the WhatsApp workspace. The composition root builds an
 * adapter over {@link WhatsAppRepository} and injects it so the bridge stays
 * decoupled from concrete repository classes. Null = in-memory only.
 */
export interface WhatsAppPersistence {
  upsertContact(c: import('@shared/types').WhatsAppContact): void
  listContacts(): import('@shared/types').WhatsAppContact[]
  insertMessage(m: import('@shared/types').WhatsAppMessage): void
  listMessages(jid: string): import('@shared/types').WhatsAppMessage[]
  /** Remove all persisted contacts + messages (called when the user unlinks). */
  clearAll(): void
}

// ── Knowledge graph ─────────────────────────────────────────────────────────

/** A candidate node before insertion/resolution (heuristic extraction output). */
export interface KgNodeDraft {
  type: string
  name: string
  summary?: string
  scope: string
  ownerPrivate: boolean
  confidence: number
  props?: Record<string, unknown>
  validFrom?: number
  /** Optional natural key used for exact-match entity resolution (jid/path/url). */
  naturalKey?: { field: string; value: string }
}

/** A candidate directed edge before insertion/resolution. */
export interface KgEdgeDraft {
  sourceId: string
  targetId: string
  rel: string
  scope: string
  ownerPrivate: boolean
  confidence?: number
  props?: Record<string, unknown>
}

/** A provenance record tying a node/edge to the row it was derived from. */
export interface KgSourceDraft {
  nodeId?: string
  edgeId?: string
  sourceKind: KgSource['sourceKind']
  sourceRef: string
  sessionId?: string
  workspace?: WorkspaceId
  quote?: string
}

/** Incremental extraction high-water marks for a scope. */
export interface KgExtractState {
  lastMessageId: number
  lastWaMessageId: number
}

/** Read-only projections of the existing corpus the extractor consumes. */
export interface KgSourceSession {
  id: string
  title: string
  workspace: WorkspaceId
  createdAt: number
}
export interface KgSourceMessage {
  id: number
  sessionId: string
  role: string
  content: string
  createdAt: number
}
export interface KgSourceContact {
  jid: string
  name: string
  phone?: string
  country?: string
  lastActiveAt?: number
}

/**
 * Persistence seam for the knowledge graph (mirrors SessionPersistence /
 * WhatsAppPersistence). The composition root builds an adapter over
 * KnowledgeRepository so the service/extractor stay decoupled from SQLite.
 * Null = no database → the service degrades to a no-op.
 */
export interface KnowledgePersistence {
  // writes + entity resolution
  insertNode(draft: KgNodeDraft): string
  reinforceNode(id: string, opts?: { confidence?: number; summary?: string; props?: Record<string, unknown> }): void
  /** Temporal supersession — mark a live node invalidated (kept for history). */
  invalidateNode(id: string): void
  findByProp(type: string, field: string, value: string): KgNode | undefined
  findByNormName(type: string, norm: string, scope?: string): KgNode | undefined
  getNode(id: string): KgNode | undefined
  insertEdge(draft: KgEdgeDraft): string
  reinforceEdge(id: string): void
  findEdge(sourceId: string, targetId: string, rel: string): KgEdge | undefined
  addSource(draft: KgSourceDraft): void
  // reads for the UI
  sources(nodeId: string): KgSource[]
  edgesForNode(nodeId: string): KgEdge[]
  neighborNodes(nodeId: string): KgNode[]
  graph(filter: KgFilter): KgGraph
  neighborhood(nodeId: string, hops: number, allowPrivate: boolean): KgGraph
  search(query: string, filter: KgFilter): KgNode[]
  stats(): KgStats
  // retrieval for the agent context block
  retrieve(scopes: string[], allowPrivate: boolean, limit: number, types?: string[]): KgNode[]
  // person names already known (seeds the message-corpus linker)
  personNodes(): KgNode[]
  // recent `task` nodes for the given scopes (episode enrichment / RESOLVED_BY)
  recentTaskNodes(scopes: string[], limit: number): KgNode[]
  // extraction cursors
  getExtractState(scope: string): KgExtractState
  setExtractState(scope: string, state: KgExtractState): void
  // read-only corpus projections (for backfill/extraction)
  listSessions(limit: number): KgSourceSession[]
  messagesForSessionAfter(sessionId: string, afterId: number, limit: number): KgSourceMessage[]
  listSourceContacts(): KgSourceContact[]
}

export interface IKnowledgeService {
  /** Filtered slice of the graph + aggregate stats (for the Knowledge page). */
  graph(filter: KgFilter): { graph: KgGraph; stats: KgStats }
  /** One node with edges, provenance and neighbors (inspector panel). */
  node(id: string): KgNodeDetail | null
  /** FTS/LIKE node search. */
  search(query: string, filter?: KgFilter): KgNode[]
  /** Rebuild from existing corpus (manual "Reindex"); returns fresh stats. */
  reindex(): Promise<KgStats>
  /** Bounded catch-up run if extraction cursors are behind (boot lifecycle). */
  reindexIfBehind(): Promise<void>
  /**
   * Pinned system-prompt block for a conversation, scope- + privacy-filtered
   * and token-budgeted. Injected by the Orchestrator right after the identity
   * block. Returns '' when there is nothing useful/allowed to inject.
   */
  contextFor(scope: string, workspace: WorkspaceId, query: string): string
}

// ── Episodic memory (procedural recall across sessions/workspaces) ───────────

/**
 * Persistence seam for episodes (mirrors SessionPersistence). Built over
 * EpisodeRepository at the composition root. Null = no database → the episode
 * service degrades to a no-op (records nothing, injects nothing).
 */
export interface EpisodePersistence {
  insert(ep: Episode): void
  recentByWorkspace(workspace: WorkspaceId | undefined, limit: number): Episode[]
  searchRelevant(workspace: WorkspaceId, goalText: string, limit: number): Episode[]
  failuresRelevant(workspace: WorkspaceId, goalText: string, limit: number): Episode[]
}

/** A finished task's raw material, handed to {@link IEpisodeService.record}. */
export interface EpisodeDraft {
  taskId: string
  workspace: WorkspaceId
  scope: string
  goal: string
  startedAt: number
  outcome: Episode['outcome']
  stepCount: number
  toolsUsed: string[]
  filesTouched: string[]
  errors: { tool: string; message: string }[]
}

export interface IEpisodeService {
  /** Record a finished task as an episode (off the ReAct loop, at finish). */
  record(draft: EpisodeDraft): void
  /** Recently recorded episodes (most-recent-first), optionally by workspace. */
  recent(workspace: WorkspaceId | undefined, limit: number): Episode[]
  /**
   * Token-budgeted "Relevant past experience" system-prompt block for the
   * current task: prior successes to imitate and failures to avoid (with their
   * resolution when a later run fixed the same files/goal). Returns '' when
   * nothing relevant — saves tokens. Injected right after the knowledge block.
   */
  experienceFor(scope: string, workspace: WorkspaceId, goal: string): string
  dispose(): void
}

// ── Desktop control (computer-use, X11) ─────────────────────────────────────
export interface DesktopShot {
  /** PNG data-URL of the current screen. */
  dataUrl: string
  width: number
  height: number
}

/** Coordinates are normalized [0,1] (UI-TARS style) and scaled to screen size. */
export interface IDesktopController {
  screenshot(): Promise<DesktopShot>
  click(nx: number, ny: number, opts?: { button?: 'left' | 'right' | 'middle'; double?: boolean }): Promise<void>
  move(nx: number, ny: number): Promise<void>
  /** Press-hold-drag from one normalized point to another (selections, drag-drop). */
  drag(fromNx: number, fromNy: number, toNx: number, toNy: number, opts?: { button?: 'left' | 'right' | 'middle' }): Promise<void>
  /** Press a mouse button down at the current pointer (for manual drag sequences). */
  mouseDown(button?: 'left' | 'right' | 'middle'): Promise<void>
  /** Release a held mouse button. */
  mouseUp(button?: 'left' | 'right' | 'middle'): Promise<void>
  /** Current pointer position in normalized [0,1] coordinates. */
  cursorPosition(): Promise<{ x: number; y: number }>
  type(text: string): Promise<void>
  key(combo: string): Promise<void>
  scroll(nx: number, ny: number, amount: number): Promise<void>
  /** Pause for `ms` so the UI can settle between actions (bounded). */
  wait(ms: number): Promise<void>
  /** Non-visual orientation: list of open windows (id + title). */
  listWindows(): Promise<string>
  /** Focus/raise a window whose title contains `query`. Returns success. */
  focusWindow(query: string): Promise<boolean>
  /** Title of the currently focused window. */
  activeWindow(): Promise<string>
}

// ── Embedded browser control (agent-driven WebContentsView) ──────────────────

export interface IBrowserController {
  navigate(url: string): Promise<void>
  setBounds(rect: Rect): void
  show(visible: boolean): void
  goBack(): void
  goForward(): void
  reload(): void
  /** Click at normalized [0,1] coordinates within the browser viewport. */
  click(nx: number, ny: number): Promise<void>
  type(text: string): Promise<void>
  key(combo: string): Promise<void>
  scroll(nx: number, ny: number, dy: number): Promise<void>
  /** PNG data-URL of the current page. */
  screenshot(): Promise<string>
  extractText(): Promise<string>
  /** Vision-free DOM map: numbered interactive elements (links/buttons/inputs). */
  snapshot(): Promise<string>
  /** Click an element by its snapshot ref number. Returns success. */
  clickRef(ref: number): Promise<boolean>
  /** Type `text` into an input element by its snapshot ref. Returns success. */
  fillRef(ref: number, text: string): Promise<boolean>
  /** DevTools-grade inspection of the element at a normalized [0,1] point. */
  inspectAt(nx: number, ny: number): Promise<ClipInspect | null>
  state(): BrowserState
}

// ── Files / terminal / apps ──────────────────────────────────────────────────
export interface IFileService {
  read(path: string): Promise<string>
  write(path: string, content: string): Promise<void>
  tree(root: string): Promise<FileNode[]>
}

export interface ITerminalService {
  create(cwd?: string): { id: string }
  input(id: string, data: string): void
  resize(id: string, cols: number, rows: number): void
  kill(id: string): void
  killAll(): void
}

export interface IAppIndexer {
  refresh(): AppEntry[]
  list(query?: string): AppEntry[]
}

// re-export AgentEvent for convenience to domains that emit it
export type { AgentEvent }

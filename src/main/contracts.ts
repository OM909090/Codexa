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
  ActivitySnapshot,
  AgentEvent,
  IslandState,
  IslandMode,
  VoiceState,
  WorkspaceId,
  ChatMessage,
  Rect,
  BrowserState,
  AgentCommRecord,
  AgentCommStatus,
  TodoItem
} from '@shared/types'
import type { Settings, DeepPartialSettings, ReasoningEffort, SettingsChange } from '@shared/settings'
import type {
  AppEntry,
  SessionEntry,
  SessionStateEntry,
  SessionMessage,
  UsageSummary,
  LastTurnUsage,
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
  ArtifactVersion,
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
  channelHealth: 'core.channelHealth',
  database: 'core.database',
  security: 'security.gateway',
  pathValidator: 'security.pathValidator',
  /** Runtime per-workspace Full-Access flags (composer toggle). Not persisted —
   *  full access is an explicit per-session opt-in that resets to "ask" on
   *  restart. Shape: `{ full: Partial<Record<WorkspaceId, boolean>> }`. */
  access: 'security.access-mode',
  toolRegistry: 'agent.toolRegistry',
  orchestrator: 'agent.orchestrator',
  subAgents: 'agent.subAgents',
  orchestration: 'agent.orchestration',
  artifacts: 'agent.artifacts',
  provider: 'agent.provider',
  mcp: 'agent.mcp',
  memory: 'memory.service',
  workingMemory: 'memory.working',
  recipes: 'memory.recipes',
  profile: 'memory.profile',
  identity: 'identity.service',
  chat: 'chat.service',
  approval: 'chat.approval',
  session: 'chat.session',
  episodes: 'memory.episodes',
  embeddings: 'memory.embeddings',
  workspace: 'workspace.service',
  projectRoot: 'workspace.root',
  searchEngine: 'search.engine',
  island: 'island.controller',
  voice: 'voice.engine',
  desktop: 'system.desktop',
  cuaDriver: 'system.cuaDriver',
  browser: 'system.browser',
  file: 'services.file',
  documents: 'services.documents',
  fileViewer: 'services.fileViewer',
  terminal: 'services.terminal',
  telegram: 'services.telegram',
  whatsapp: 'services.whatsapp',
  knowledge: 'knowledge.service',
  marketplace: 'agent.marketplace',
  appIndexer: 'system.appIndexer',
  agentComm: 'agent.comm',
  windowMain: 'windows.main',
  windowIsland: 'windows.island',
  windowOverlay: 'windows.overlay'
} as const

// ── Core ────────────────────────────────────────────────────────────────────
export interface IConfigService {
  get(): Settings
  /** Returns settings with secret fields blanked — safe for the renderer. */
  redacted(): Settings
  save(patch: DeepPartialSettings): Settings
  /**
   * Redacted diff of the most recent {@link save} for the settings diagnostics
   * trace (§2.24); null until the first save. Secret values are redacted — never
   * the raw secret. Consumers of `settings:changed` read this to log which key
   * made them react.
   */
  lastChange(): SettingsChange | null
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
  usage?: ProviderUsage
  message?: string
}

/**
 * Token usage reported for a single provider response. `inputTokens` /
 * `outputTokens` are always present; every other field is OPTIONAL and only
 * populated when the active provider actually reports it (Req 2). Consumers
 * MUST degrade gracefully when an optional dimension is absent — never block or
 * corrupt the base input/output metrics.
 */
export interface ProviderUsage {
  inputTokens: number
  outputTokens: number
  /** Computed USD cost for this response (from registry per-token pricing). */
  costUsd?: number
  /** The resolved model id that produced this response (per-model metrics). */
  model?: string
  /** Wall-clock request latency in milliseconds (request start → stream end). */
  latencyMs?: number
  /** Prompt tokens served from a provider-side prompt cache, when reported. */
  cachedTokens?: number
  /** Reasoning/thinking tokens spent, when the provider reports them. */
  reasoningTokens?: number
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
  /** Context capacity for the active or specified model. */
  contextWindowFor(model?: string): number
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
  /**
   * Optional machine-readable failure classifier accompanying `isError: true`
   * (e.g. `'requires_vision'` when a desktop pointer action is refused because
   * the active model cannot see the screen — §2.31/§2.32). Additive: existing
   * tools/consumers ignore it; it lets a caller branch on the KIND of failure
   * without string-matching `text`. Surfaced through the same inline
   * `tool_result`/`tool:failed` spine as any other error — no new channel.
   */
  code?: string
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
 * the head row and bumps its version. Before an overwrite, the prior row is
 * copied into version history so no version is silently lost (§2.16); that
 * history is retrievable via {@link listVersions} / {@link getVersion}. Null =
 * no database → artifact tools degrade to a note.
 */
export interface ArtifactPersistence {
  put(input: { scope: string; workspace?: WorkspaceId; name: string; kind?: string; content: string; producer?: string }): Artifact
  get(scope: string, name: string): Artifact | undefined
  list(scope: string, limit?: number): Artifact[]
  /** Retained prior versions for `(scope, name)`, newest superseded first. */
  listVersions(scope: string, name: string): ArtifactVersion[]
  /** A specific retained prior version, or undefined if never superseded. */
  getVersion(scope: string, name: string, version: number): ArtifactVersion | undefined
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

/**
 * A persisted per-subagent result row (the read shape of {@link SubAgentPersistence}).
 * Keyed by `parentTaskId` so a completed batch's individual outcomes survive
 * beyond the aggregate summary string — parent↔swarm coordination + later audit
 * (§2.18). `subAgentId` is the runtime subagent id; `filesTouched` is decoded
 * from the stored JSON column.
 */
export interface SubAgentResultRecord {
  id: string
  parentTaskId: string
  subAgentId: string
  role: string
  title: string
  status: 'completed' | 'failed'
  summary: string
  filesTouched: string[]
  error?: string
  createdAt: number
}

/**
 * Persistence seam for per-subagent results (mirrors {@link ArtifactPersistence}
 * / {@link SessionPersistence}). The composition root builds an adapter over
 * `SubAgentResultsRepository` and injects it into {@link SubAgentService}, which
 * persists EACH final `SubAgentRunResult` after a batch settles — keyed by the
 * parent task id — so the batch's individual outcomes are recoverable (§2.18).
 * Additive to the aggregate summary + `spawnBatchDetailed` results; never
 * replaces them. Null = no database → the service degrades to a no-op (persists
 * nothing; the batch still runs and returns its aggregate exactly as before).
 */
export interface SubAgentPersistence {
  /** Persist ONE subagent's final result, keyed by the parent task id. */
  insert(result: {
    parentTaskId: string
    subAgentId: string
    role: string
    title: string
    status: 'completed' | 'failed'
    summary: string
    filesTouched: string[]
    error?: string
  }): void
  /** All persisted per-subagent results for a parent task (oldest → newest). */
  listByParent(parentTaskId: string): SubAgentResultRecord[]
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
  /** Working directory for a stdio server. Lets a server that writes files
   *  relative to its cwd (e.g. the tldraw MCP server saving `whiteboard.tldr`)
   *  target a workspace's data folder so its output lands where the app watches
   *  + renders it. Ignored for remote (url) servers. */
  cwd?: string
  /** Remote MCP endpoint (https) — connect over HTTP/SSE instead of stdio. */
  url?: string
  /** Workspaces this server's tools are offered to. Omitted/empty = all four
   *  (backward-compatible). Set e.g. ['assistant','code'] so a heavy server's
   *  tools don't load in every workspace (WhatsApp/Telegram), cutting per-turn
   *  tool-catalog tokens. */
  workspaces?: WorkspaceId[]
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
  /** Fold oldest turns into the durable digest until the live history fits the
   * supplied approximate token budget. */
  compactToTokenBudget(key: string, maxTokens: number): { compactedMessages: number; estimatedTokens: number }
}

/**
 * Tier-1 WORKING memory: the agent's CURRENT PLAN (its `write_todos` checklist)
 * per conversation scope. `write_todos` writes it (via the orchestrator-injected
 * `__scope`); the ContextAssembler reads {@link planFor} and pins it into the
 * next turn's system prompt so the plan survives a compaction/restart instead of
 * evaporating. Lifecycle mirrors the digest — cleared only on a genuine reset.
 */
export interface IWorkingMemoryService {
  /** Store the latest plan for a scope (overwrite semantics; empty = clear). */
  setPlan(scope: string, items: TodoItem[]): void
  /** Rendered, status-marked "Current plan" block for the prompt, or '' when none. */
  planFor(scope: string): string
  /** Drop a scope's plan (in memory + durable store) — used by the reset path. */
  clear(scope: string): void
}

/**
 * Persistence seam for {@link IWorkingMemoryService}, backed by the
 * WorkingMemoryRepository at the composition root. Null = no database → working
 * memory degrades to an in-memory-only cache (plan is lost on restart, nothing
 * else changes).
 */
export interface WorkingMemoryPersistence {
  getPlan(scope: string): TodoItem[] | null
  setPlan(scope: string, items: TodoItem[]): void
  clear(scope: string): void
}

// ── Procedural memory (reusable recipes / workflows) ─────────────────────────
/** A saved, re-runnable PROCEDURE: a named, ordered list of steps the agent
 *  authored from work it did and can follow again (adapting to live state). */
export interface Recipe {
  id: string
  name: string
  description: string
  steps: string[]
  tags: string[]
  /** Owner scope — 'global' (shared across the owner's workspaces) by default. */
  scope: string
  /** Times {@link IRecipeService.markUsed} bumped this (ranks the discovery list). */
  useCount: number
  createdAt: number
  updatedAt: number
}
/** Lightweight recipe view for listing/discovery (omits the step bodies). */
export interface RecipeSummary {
  name: string
  description: string
  tags: string[]
  /** Number of steps (not the steps themselves). */
  steps: number
  useCount: number
}
/** What `save_recipe` hands to {@link IRecipeService.save}. */
export interface RecipeDraft {
  name: string
  description?: string
  steps: string[]
  tags?: string[]
  scope?: string
}
export interface IRecipeService {
  /** Upsert a recipe by name (overwrite semantics). Returns a summary. */
  save(draft: RecipeDraft): RecipeSummary
  /** List saved recipes (most-used first), optionally filtered by a query. */
  list(opts?: { scope?: string; query?: string; limit?: number }): RecipeSummary[]
  /** Fetch one recipe (with its full steps) by name, or null. */
  get(name: string, scope?: string): Recipe | null
  /** Bump a recipe's use counter (called when it is re-run). */
  markUsed(name: string, scope?: string): void
  /** Bounded "saved procedures you can run" discovery block for the prompt
   *  (names + descriptions only) — owner workspaces only, '' otherwise. */
  contextFor(workspace: WorkspaceId): string
}
/**
 * Persistence seam for {@link IRecipeService}, backed by the RecipeRepository at
 * the composition root. Null = no database → procedural memory degrades to a
 * no-op (saves nothing, lists nothing, injects nothing).
 */
export interface RecipePersistence {
  upsert(recipe: Recipe): void
  getByName(scope: string, name: string): Recipe | null
  list(scope: string, limit: number): Recipe[]
  incrementUse(scope: string, name: string): void
}

// ── Long-term profile (frequent commands + coding style) ─────────────────────
/**
 * Tier-2 long-term "how the owner works" profile. Adds the two dimensions the
 * app lacked — auto-captured, frequency-ranked shell COMMANDS and owner-recorded
 * CODING-STYLE notes — rendered as one injected block. General preferences /
 * interests / projects stay in the knowledge graph (this does NOT duplicate them).
 */
export interface IProfileService {
  /** Record a run of a shell command (reduced to a secret-safe stem internally). */
  recordCommand(command: string): void
  /** Record a durable coding-style preference note. */
  addCodingStyle(note: string): void
  /** Bounded long-term-profile block for the prompt — owner workspaces only. */
  contextFor(workspace: WorkspaceId): string
}
/**
 * Persistence seam for {@link IProfileService}, backed by the ProfileRepository
 * at the composition root. Null = no database → the profile degrades to a no-op.
 */
export interface ProfilePersistence {
  record(entry: { id: string; scope: string; kind: string; text: string; norm: string; now: number }): void
  topByKind(scope: string, kind: string, limit: number): Array<{ text: string; count: number }>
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
   * Start a genuinely fresh conversation for a workspace (optionally a specific
   * `conversationId`): cancel any in-flight task for it, create a NEW session
   * (the previous one stays persisted in storage), rebind it as active, and
   * reset the live memory window + rolling digest so the next turn starts from
   * a clean slate. Used by the Telegram `/reset` command — the single-owner
   * bridge otherwise never rolls its one continuing session. Does NOT touch the
   * knowledge graph or durable identity memories. Returns the new session id.
   */
  /**
   * Reset a conversation's context.
   *   • telegram / whatsapp (single-session channels): REUSE the one persistent
   *     session — never spawn a new session row. Always clears the live memory
   *     window + rolling digest. When `opts.fresh` is set (owner-initiated
   *     `/new` on Telegram), it ALSO maps the old transcript into the knowledge
   *     graph and then wipes the transcript so the reused session starts fully
   *     clean (knowledge preserved, no session proliferation).
   *   • assistant / code (multi-session): opens a genuinely NEW session (the
   *     previous one stays in the sidebar), matching the "New Task" model.
   * Never touches durable identity memories. Returns the active session id.
   */
  resetConversation(workspace: WorkspaceId, conversationId?: string, opts?: { fresh?: boolean }): string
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

/** One directed agent→agent relay request (the agent network). */
export interface AgentCommRelayInput {
  fromWorkspace: WorkspaceId
  fromTaskId: string
  toWorkspace: WorkspaceId
  /** Per-conversation target: a WhatsApp JID / Telegram chat id. */
  toConversation?: string
  intent: string
  /** Optional caller-supplied provenance; the service supplies a default. */
  provenance?: string
}

export interface AgentCommResult {
  id: string
  status: AgentCommStatus
  response?: string
  error?: string
}

/**
 * The inter-agent communication router (the "agent network"). A workspace agent
 * relays a task to a neighbour agent, which wakes with its FULL context/tools,
 * processes it, and returns a response — recorded + surfaced in the UI. Modelled
 * on the subagent pattern but targeting real, persistent workspace agents.
 */
export interface IAgentCommService {
  relay(input: AgentCommRelayInput, signal?: AbortSignal): Promise<AgentCommResult>
  /** Most-recent exchanges (newest first) to seed the UI before live pushes. */
  recent(limit?: number): AgentCommRecord[]
}

export interface ISessionService {
  list(limit: number): SessionEntry[]
  listState(): SessionStateEntry[]
  /**
   * Live per-workspace/channel activity snapshot: one entry per active
   * workspace ({@link ActivitySnapshot}) derived from the same session state
   * `listState()` reads. Seeds the renderer's `useActivitySnapshot` hook before
   * it subscribes to `activity:changed` pushes.
   */
  activitySnapshot(): ActivitySnapshot[]
  /**
   * Boot-time restore: re-register the most-recent persisted session per
   * workspace as active so the frontend's `listState()` snapshot reflects
   * resumed sessions immediately after a restart (fixes S4). Idempotent; no-op
   * without a store.
   */
  restoreActiveSessions(): void
  /** Most recent session id for a workspace (resume the single Telegram session). */
  latestForWorkspace(workspace: WorkspaceId): string | undefined
  /** Persisted session assigned to a logical conversation key such as
   * `whatsapp#<jid>`. This is what preserves per-contact identity on restart. */
  sessionForConversation(key: string): string | undefined
  /** Assign a logical conversation key to one durable session. */
  bindConversation(key: string, sessionId: string, workspace: WorkspaceId): void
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
  /**
   * Restore a workspace's CONTINUING conversation (its attached active session,
   * else the most recently-ACTIVE persisted one — the same activity-ordered
   * lookup the channel bridge resumes with) by emitting `session:history`.
   * Channel views (Telegram) call this on mount so switching workspaces, or
   * receiving turns on the device while unmounted, always re-surfaces the one
   * persisted conversation instead of a divergent `listRecent` (created_at)
   * pick. Returns the restored session id, or undefined when the workspace has
   * no session yet.
   */
  restoreWorkspace(workspace: WorkspaceId): string | undefined
  /** Permanently delete a session + its messages (in-memory + persisted). The
   *  caller is responsible for ensuring the session is mapped into the knowledge
   *  graph BEFORE calling this, so its knowledge survives the deletion. */
  deleteSession(sessionId: string): void
  /** Clear a session's transcript (all messages) while KEEPING the session row
   *  and its conversation binding. Used to roll a reused single-session channel
   *  (Telegram) to a fresh conversation without spawning a new session id. */
  clearTranscript(sessionId: string): void
  usageTotal(): UsageSummary
  /** Cumulative token usage for a single session (persisted across restarts). */
  usageForSession(sessionId: string): UsageSummary
  /** The most recent turn's per-turn token usage for a session (context-gauge fill). */
  lastTurnUsage(sessionId: string): LastTurnUsage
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
  /** Durable logical-conversation lookup (for per-contact/channel continuity). */
  sessionForConversation(key: string): string | undefined
  /** Atomically create or replace a logical-conversation binding. */
  bindConversation(key: string, sessionId: string, workspace: WorkspaceId): void
  getSession(id: string): SessionEntry | undefined
  insertMessage(m: { sessionId: string; role: 'user' | 'assistant' | 'system'; content: string; meta?: string }): void
  listMessages(sessionId: string): SessionMessage[]
  /** Delete a session and all its messages. */
  deleteSession(id: string): void
  /** Delete all messages for a session but KEEP the session row (fresh
   *  transcript for a reused single-session channel). */
  clearMessages(sessionId: string): void
  upsertUsage(d: { sessionId: string; inputTokens: number; outputTokens: number; costUsd?: number }): void
  /** Append a usage delta to the ledger, stamped with workspace + time (and,
   *  when known, the model + provider-conditional cached/reasoning tokens +
   *  response latency), so totals can be bucketed by month, workspace, and
   *  model. The extra fields are OPTIONAL — a caller that omits them records a
   *  base row exactly as before. */
  recordUsageEvent(d: {
    sessionId: string
    workspace: WorkspaceId
    inputTokens: number
    outputTokens: number
    costUsd?: number
    model?: string
    cachedTokens?: number
    reasoningTokens?: number
    latencyMs?: number
  }): void
  sumUsage(): UsageSummary
  /** Cumulative usage for one session. */
  getUsage(sessionId: string): UsageSummary
  /** The most recent turn's per-turn token counts for one session (context-gauge fill). */
  lastTurn(sessionId: string): LastTurnUsage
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
  /** Insert a message; returns true when a NEW row was written. `waId` (the
   *  WhatsApp message id) dedups inbound + offline/history-synced messages so a
   *  re-sync never duplicates the log or re-triggers a reply. */
  insertMessage(m: import('@shared/types').WhatsAppMessage, waId?: string | null): boolean
  listMessages(jid: string): import('@shared/types').WhatsAppMessage[]
  /**
   * Per-thread anchors (oldest stored message id + thread depth), newest-active
   * thread first, for WhatsApp's ON-DEMAND history sync. WhatsApp pushes its
   * bulk history bundle only once at link time, so a restart must REQUEST older
   * messages per chat, anchored on the oldest message we already hold.
   */
  historyAnchors(limit: number): Array<{ jid: string; waId: string; fromMe: boolean; createdAt: number; count: number }>
  /** Pending replies grouped by contact, in FIFO order. */
  listOutbound(): Array<{ jid: string; texts: string[] }>
  /** Replace one contact's durable pending-reply queue atomically. */
  replaceOutbound(jid: string, texts: string[]): void
  /**
   * Persist an inbound turn that crashed/timed out before producing a reply so
   * no inbound message is silently lost (§2.12). `attempts` is a bounded retry
   * counter carried on the record (1 on first capture) so a later retry can be
   * capped — this is a recovery store, not an auto-redelivery loop.
   */
  insertDeadLetter(entry: { jid: string; text: string; reason: string; attempts: number }): void
  /** All dead-lettered inbound turns (oldest → newest) for inspection/retry. */
  listDeadLetters(): import('@shared/types').WhatsAppDeadLetter[]
  /** Remove all persisted contacts + messages (called when the user unlinks). */
  clearAll(): void
}

/**
 * Durable persistence for the inter-agent communication network. The composition
 * root builds an adapter over `AgentCommRepository` and injects it so
 * {@link IAgentCommService} stays decoupled from concrete repository classes.
 * Null = in-memory only (records are lost on restart).
 */
export interface AgentCommPersistence {
  /** Insert-or-update one relay record, keyed by its correlation id. */
  record(rec: import('@shared/types').AgentCommRecord): void
  /** Most recent relay records, NEWEST FIRST — used to seed the in-memory ring
   *  on startup so the network log survives a restart. */
  recent(limit: number): import('@shared/types').AgentCommRecord[]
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
   *
   * `queryVector` (optional) is the caller-precomputed LOCAL embedding of the
   * query. When present (semantic recall enabled + local model loaded), it
   * blends a cosine-similarity boost into the otherwise-lexical ranking so
   * relevantly-worded-but-lexically-distinct facts still surface. Absent ⇒
   * unchanged lexical behavior. Kept SYNC (vectors are read synchronously).
   */
  contextFor(scope: string, workspace: WorkspaceId, query: string, queryVector?: Float32Array): string
}

/**
 * Fully-OFFLINE semantic-recall service (Tier 3). Owns a LOCAL embedding model
 * (zero provider/chat dependency) + a SQLite vector cache. Inert unless enabled
 * in settings AND a local model is installed; every method degrades gracefully
 * (null/empty, never throws) so retrieval falls back to lexical and the chat is
 * never affected. Built at the composition root; injected into KnowledgeService
 * (sync vector reads) and the ContextAssembler (async query embedding).
 */
export interface IEmbeddingService {
  /** Semantic recall is active (store present + user-enabled in settings). */
  enabled(): boolean
  /** Embed texts → one Float32 vector each; null when unavailable/failed. */
  embed(texts: string[]): Promise<Float32Array[] | null>
  /** SYNC lookup of cached vectors by key ("<kind>:<id>"); missing keys absent. */
  getVectors(keys: string[]): Map<string, Float32Array>
  /** Embed + persist vectors for uncached/changed items (bounded; background). */
  cacheVectors(items: Array<{ key: string; scope: string; text: string }>): Promise<void>
  /** Tear down the local model worker. */
  dispose(): void
}

/**
 * Persistence seam for the embedding vector cache (built over
 * EmbeddingRepository at the composition root). Null ⇒ no database ⇒ the
 * embedding service stays inert.
 */
export interface EmbeddingPersistence {
  getMany(keys: string[], model: string): Map<string, { vec: Float32Array; textHash: string | null }>
  upsert(entry: { key: string; scope: string; model: string; vec: Float32Array; textHash: string }): void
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
   *
   * `queryVector` (optional) is the caller-precomputed LOCAL embedding of the
   * goal. Present ⇒ a cosine-similarity boost is blended into the otherwise-
   * lexical ranking (semantic recall of relevant past experience); absent ⇒
   * unchanged lexical behavior. Kept SYNC (vectors read synchronously).
   */
  experienceFor(scope: string, workspace: WorkspaceId, goal: string, queryVector?: Float32Array): string
  dispose(): void
}

// ── Desktop control (computer-use, X11) ─────────────────────────────────────
export interface DesktopShot {
  /** PNG data-URL of the current screen. */
  dataUrl: string
  width: number
  height: number
}

/**
 * One enumerated on-screen UI element from the desktop accessibility / element
 * tree (§2.32) — the non-vision analogue of a `browser_snapshot` row. A stable
 * `ref` + role/label + a normalized center the agent can target WITHOUT a
 * screenshot, so a text-only model can orient on the desktop. `bounds`
 * (normalized) is optional extra context.
 */
export interface DesktopElement {
  /** Stable index the model targets (analogous to the browser `data-codexa-ref`). */
  ref: number
  /** Accessibility role (e.g. 'button', 'text', 'menu item', 'window'). */
  role: string
  /** Human-readable name/label ('' when the element is unlabeled). */
  label: string
  /** Normalized [0,1] center point for pointer targeting. */
  center: { x: number; y: number }
  /** Optional normalized [0,1] bounds of the element. */
  bounds?: { x: number; y: number; width: number; height: number }
}

/**
 * Result of a desktop element-tree read. `available` is false whenever the
 * accessibility bridge is absent (no AT-SPI, no display — the headless/CI
 * condition) OR the read failed; in that case `elements` is empty and the read
 * NEVER throws. When `available` is true, this is the non-vision
 * "element-coordinate source" that relaxes the requires-vision pointer guard
 * (§2.31/§2.32) — a text-only model can target the listed elements.
 */
export interface DesktopElementTree {
  available: boolean
  elements: DesktopElement[]
  /** Optional human-readable reason (e.g. why the read is unavailable). */
  detail?: string
}

/** Coordinates are normalized [0,1] (UI-TARS style) and scaled to screen size. */
export interface IDesktopController {
  screenshot(): Promise<DesktopShot>
  /**
   * Optional: capture a SPECIFIC window matched by a title/app substring, rather
   * than the whole screen — for "show me that application" requests. Returns
   * null when the engine can't target windows or nothing matches (the caller
   * then falls back to a full-screen capture). Implemented by both the cua
   * (get_window_state) and xdotool (`import -window`) engines.
   */
  screenshotTarget?(query: string): Promise<DesktopShot | null>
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
  /**
   * Whether the non-vision element/accessibility read is usable right now (a
   * bridge is present + a display). Synchronous, cheap, and NEVER throws so the
   * desktop tools can consult it as `hasElementCoordinateSource` on every call.
   * When true, a no-vision model's coordinate pointer tools are no longer gated
   * because {@link elementTree} gives it a way to target elements (§2.32).
   */
  elementSourceAvailable(): boolean
  /**
   * Read the desktop accessibility / element tree as coordinate-bearing
   * elements so a text-only model can orient WITHOUT a screenshot (the
   * `desktop_snapshot` tool, analogous to `browser_snapshot`). GUARDED: returns
   * `{ available: false, elements: [] }` when no bridge/display is present — it
   * never assumes a live X session and never throws (headless/CI-safe). The
   * LIVE AT-SPI/window-tree enumeration on a real X session is deferred to
   * Task 11 (Requirement 3.17).
   */
  elementTree(): Promise<DesktopElementTree>
}

// ── Embedded browser control (agent-driven WebContentsView) ──────────────────

export interface IBrowserController {
  // Every method is scoped to a workspace (default 'assistant') so each
  // workspace drives its OWN embedded browser view with no cross-workspace bleed.
  navigate(url: string, workspace?: WorkspaceId): Promise<void>
  setBounds(rect: Rect, workspace?: WorkspaceId): void
  show(visible: boolean, workspace?: WorkspaceId): void
  goBack(workspace?: WorkspaceId): void
  goForward(workspace?: WorkspaceId): void
  reload(workspace?: WorkspaceId): void
  /** Click at normalized [0,1] coordinates within the browser viewport. */
  click(nx: number, ny: number, workspace?: WorkspaceId): Promise<void>
  type(text: string, workspace?: WorkspaceId): Promise<void>
  key(combo: string, workspace?: WorkspaceId): Promise<void>
  scroll(nx: number, ny: number, dy: number, workspace?: WorkspaceId): Promise<void>
  /** PNG data-URL of the current page. */
  screenshot(workspace?: WorkspaceId): Promise<string>
  extractText(workspace?: WorkspaceId): Promise<string>
  /** Vision-free DOM map: numbered interactive elements (links/buttons/inputs). */
  snapshot(workspace?: WorkspaceId): Promise<string>
  /** Click an element by its snapshot ref number. Returns success. */
  clickRef(ref: number, workspace?: WorkspaceId): Promise<boolean>
  /** Type `text` into an input element by its snapshot ref. Returns success. */
  fillRef(ref: number, text: string, workspace?: WorkspaceId): Promise<boolean>
  /** DevTools-grade inspection of the element at a normalized [0,1] point. */
  inspectAt(nx: number, ny: number, workspace?: WorkspaceId): Promise<ClipInspect | null>
  state(workspace?: WorkspaceId): BrowserState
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

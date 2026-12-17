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
import type { ToolExecutionContext } from './agent/toolDispatchHelpers'
import type {
  ActivitySnapshot,
  AgentEvent,
  IslandState,
  IslandMode,
  VoiceState,
  ChatMessage,
  ToolExecutionEvidence,
  ChatMediaItem,
  CompactionReport,
  ContextState,
  AgentCommRecord,
  AgentCommStatus,
  TodoItem,
  WorkspaceId,
  VoiceActivity,
  VoiceOption,
  VoiceEngineInfo,
  CloudTtsProbe,
  CloudServerConfigPatch,
  WhatsAppState,
  WhatsAppContact,
  WhatsAppMessage,
  WhatsAppMediaBlob,
  WhatsAppDeadLetter
} from '@shared/types'
import type { Settings, DeepPartialSettings, ReasoningEffort, SettingsChange } from '@shared/settings'
import type { BusEvents } from '@shared/events'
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
  AskRequest,
  AskAnswer,
  AskResponse,
  McpServerInfo,
  ChatAttachment,
  KgNode,
  KgEdge,
  KgSource,
  KgGraph,
  KgFilter,
  KgNodeDetail,
  KgStats,
  EmbeddingHealth,
  FabricBackendHealth,
  FabricIngestHealth,
  KnowledgeHealth,
  Episode,
  Artifact,
  ArtifactVersion,
  MarketplaceItem,
  McpInstallSpec,
  SkillInstallSpec,
  AddMcpInput,
  ClawSkillPage,
  DirListing,
  SkillRepoCandidate,
  InstalledSkill,
  SkillUpdate,
  WhatsAppTurnProbe
} from '@shared/ipc'
import type { CodeExecMode } from '@shared/team'
import type { MediaKind } from '@shared/fileKind'

// ── Container keys (typed registry of every service) ────────────────────────
export const KEYS = {
  config: 'core.config',
  eventBus: 'core.eventBus',
  lifecycle: 'core.lifecycle',
  fanout: 'core.fanout',
  channelHealth: 'core.channelHealth',
  /** Bounded ring of the last reported AppErrors (Wave 2.7 diagnostics). */
  errorLog: 'core.errorLog',
  /** Counters over the failure events already on the bus (Wave 2.7). */
  metrics: 'core.metrics',
  /** Bounded ring of agent-reported issues (`report_issue` → Control Room). */
  issues: 'core.issues',
  database: 'core.database',
  security: 'security.gateway',
  pathValidator: 'security.pathValidator',
  /** Runtime per-workspace Full-Access flags (composer toggle). Not persisted —
   *  full access is an explicit per-session opt-in that resets to "ask" on
   *  restart. Shape: `{ full: Partial<Record<WorkspaceId, boolean>> }`. */
  access: 'security.access-mode',
  toolRegistry: 'agent.toolRegistry',
  orchestrator: 'agent.orchestrator',
  artifacts: 'agent.artifacts',
  provider: 'agent.provider',
  mcp: 'agent.mcp',
  /** Generation-scoped file snapshots for full revert/undo of an agent run. */
  generationSnapshots: 'agent.generationSnapshots',
  memory: 'memory.service',
  workingMemory: 'memory.working',
  recipes: 'memory.recipes',
  profile: 'memory.profile',
  identity: 'identity.service',
  chat: 'chat.service',
  approval: 'chat.approval',
  /** Interactive agent→owner question batches (the `ask_questions` tool). */
  ask: 'chat.ask',
  session: 'chat.session',
  episodes: 'memory.episodes',
  embeddings: 'memory.embeddings',
  workspace: 'workspace.service',
  /** The MUTABLE `{ path }` holder the builtin tools read on every call.
   *  `project:open` re-points `.path`. Distinct from `workspaceRootResolver`
   *  below — registering both under one key silently replaced this holder with
   *  the resolver function, so `project:open` set `.path` on a function and the
   *  agent's tools stayed pinned to the home directory. */
  projectRoot: 'workspace.root',
  /** `(ws?: WorkspaceId) => string` — resolves a workspace's absolute data root
   *  (project folder for `code`, dedicated store for everything else). */
  workspaceRootResolver: 'workspace.rootResolver',
  searchEngine: 'search.engine',
  /** Lifecycle-managed local Crawl4AI extraction engine (web_extract backend). */
  extractEngine: 'search.extractEngine',
  island: 'island.controller',
  voice: 'voice.engine',
  /** The voice-call orchestrator — owns call lifecycle, independent of any
   *  single agent session (see `main/calls/CallOrchestrator.ts`). */
  calls: 'voice.calls',
  /** The authenticated HTTP/WS control plane a paired phone connects to. */
  callGateway: 'voice.gateway',
  file: 'services.file',
  /** The media store — writes the media an agent posts into a chat to disk. */
  media: 'services.media',
  /** Watches a project root for changes made outside the app (live explorer). */
  fileWatcher: 'services.fileWatcher',
  /** Commands that outlived their timeout and keep running in the background. */
  background: 'services.backgroundCommands',
  documents: 'services.documents',
  fileViewer: 'services.fileViewer',
  /** Git operations (status, diff, worktrees, branches) for the Code workspace. */
  git: 'services.git',
  /** The Git workspace service (graph, working tree, the serialized op channel). */
  workspaceGit: 'services.workspaceGit',
  /** Watches repositories and pushes `git:changed`. */
  gitWatcher: 'services.gitWatcher',
  /** Who wrote each working-tree change, when it is known. */
  changeAttribution: 'services.changeAttribution',
  /** Subagent teams (spawn_subagents) — runs, ownership, shared docs. */
  teams: 'agent.teams',
  /** Per-task Git worktree allocation for parallel agent isolation. */
  agentWorkspaces: 'services.agentWorkspaces',
  /** The controlled review → validate → promote pipeline for task changes. */
  integration: 'services.integration',
  /** The shared conflict / edit-loop detector. */
  loopDetector: 'services.loopDetector',
  terminal: 'services.terminal',
  telegram: 'services.telegram',
  whatsapp: 'services.whatsapp',
  /** The WhatsApp master: worker registry, instructions, tasks, relays, timeline. */
  whatsappMaster: 'services.whatsapp.master',
  /** The workspace → WhatsApp relay gateway (the only path into WhatsApp from other workspaces). */
  whatsappRelayGateway: 'services.whatsapp.relayGateway',
  /** The master's UI/IPC facade. */
  whatsappMasterFacade: 'services.whatsapp.masterFacade',
  knowledge: 'knowledge.service',
  /** Canonical unified source-event store (durable archive of every event). */
  unifiedSources: 'knowledge.unifiedSources',
  /** Shared ingestion lifecycle: archive → normalize → index → retrieve. */
  ingestion: 'knowledge.ingestion',
  /** Scope resolver + memory-book index service for the unified KG. */
  memoryBook: 'knowledge.memoryBook',
  /** ONE retrieval door over the knowledge graph + episodes + recipes + profile. */
  knowledgeGateway: 'knowledge.gateway',
  /** Knowledge FABRIC: the LightRAG + Qdrant retrieval layer behind the gateway
   *  (graph-RAG + hybrid vectors), alongside the always-present SQLite graph. */
  knowledgeFabric: 'knowledge.fabric',
  /** Local Qdrant hybrid-vector backend (dense + sparse). */
  qdrant: 'knowledge.qdrant',
  /** LightRAG graph-RAG backend (managed Python sidecar over local REST). */
  lightrag: 'knowledge.lightrag',
  /** Loopback OpenAI-compatible bridge exposing Codexa's own LLM + local embedder
   *  to the LightRAG sidecar. */
  knowledgeFabricBridge: 'knowledge.fabric.bridge',
  /** Conversation → fabric ingestor (status + "retry now" for the Knowledge view). */
  knowledgeFabricIngestor: 'knowledge.fabric.ingestor',
  marketplace: 'agent.marketplace',
  /** MCP capability discovery (registry mirror + probe + gated install). */
  mcpDiscovery: 'agent.mcpDiscovery',
  appIndexer: 'system.appIndexer',
  /** Native desktop-control engine (Cua Driver MCP). Registered so IPC can
   *  serve the Control Room a read-only status snapshot. */
  computerUse: 'system.computerUse',
  /** Live runtime: the event-sourced background-task store. */
  liveTasks: 'live.tasks',
  /** Live runtime: runs background tasks; the Orchestrator's live hooks. */
  liveSupervisor: 'live.supervisor',
  /** Leases on the shared engines / MCP servers (every run goes through it). */
  resourceBroker: 'live.broker',
  agentComm: 'agent.comm',
  windowMain: 'windows.main',
  windowIsland: 'windows.island'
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
  /**
   * Dotted `SECRET_PATHS` entries that are present (sealed) on disk but could not
   * be decrypted in this session. The UI uses this to say "stored credential is
   * locked on this machine" instead of showing an empty field that reads as
   * "never configured" — and it is the observable half of the guarantee that a
   * keyring-less session preserves rather than destroys stored secrets.
   *
   * OPTIONAL so existing test doubles keep type-checking.
   */
  lockedSecretPaths?(): string[]
}

/**
 * The main-process event bus.
 *
 * TYPED against {@link BusEvents}. It previously declared `emit<K extends string>`
 * with `...args: unknown[]`, which type-checks *any* channel name with *any*
 * payload — so `bus.emit('agent:event', {})` (missing every required field) and
 * `bus.emit('agnet:event', …)` (a typo, therefore a silently dead emit) both
 * compiled. The `BusEvents` map existed and was simply not referenced, so the
 * one contract that the renderer fanout, the island, and every service agree on
 * had no enforcement behind it.
 *
 * `keyof BusEvents` + `Parameters<>` makes the channel name and the payload
 * shape checked at every call site, which is what turns the map into the frozen
 * spine it is documented to be.
 */
export interface IEventBus {
  emit<K extends keyof BusEvents>(event: K, ...args: Parameters<BusEvents[K]>): void
  on<K extends keyof BusEvents>(event: K, fn: BusEvents[K]): () => void
  removeAllListeners(): void
  /**
   * How many subscribers an event currently has.
   *
   * OPTIONAL so existing test doubles keep type-checking. Used by the error
   * reporter to detect a report emitted BEFORE its sinks were wired (which is
   * unavoidable: the database is constructed near the top of composition and can
   * fail there, while the `app:error` subscribers are registered much later) and
   * hold it for replay instead of dropping it.
   */
  listenerCount?<K extends keyof BusEvents>(event: K): number
}

export type LifecyclePhase = 'pre-init' | 'init' | 'post-init'
export interface ILifecycleManager {
  /** A hook `boot()` AWAITS. Use for cheap, ordered work the next phase needs. */
  on(phase: LifecyclePhase, name: string, fn: () => void | Promise<void>): void
  /**
   * A hook that is STARTED during its phase but not awaited — for slow work
   * (network connects, index catch-up) that must not delay boot. Its rejection
   * is still routed to the same failure sink as {@link on}, which is the whole
   * point: the previous pattern (`() => { void service.start() }`) started the
   * work and then discarded any error, so `lifecycle.hook_failed` could never
   * fire for it. Pass `delayMs` to defer the start off the boot critical path.
   */
  onDetached(
    phase: LifecyclePhase,
    name: string,
    fn: () => void | Promise<void>,
    delayMs?: number
  ): void
  boot(): Promise<void>
  /**
   * Resolve once every detached hook has settled. Test-only — production never
   * waits on this (that would defeat the purpose of detaching).
   */
  settleDetached(): Promise<void>
}

// ── Database ────────────────────────────────────────────────────────────────
export interface IDatabaseService {
  readonly path: string
  close(): void
}

// ── Provider ──────────────────────────────────────────────────────────────
/**
 * Typed classification of a provider `error` event, decided AT THE SOURCE where
 * the HTTP status is actually known (see `provider/errorKind.ts`). Downstream
 * consumers (the Orchestrator's stop-reason logic) branch on this instead of
 * re-parsing the human-readable message with substring matching, which is
 * brittle across providers, proxies, and locales.
 *
 *   • rate_limit       — 429 / quota; recoverable after a backoff
 *   • overloaded       — 5xx / transient upstream failure; recoverable
 *   • network          — transport failure before/around the response; recoverable
 *   • auth             — 401/403 bad or missing key; NOT recoverable by resending
 *   • context_overflow — request exceeded the model window; NOT recoverable as-is
 *   • image_rejected   — a vision input was rejected; resending the same is futile
 *   • cooldown         — the model/account is in a rejection cooldown; do NOT resend
 *   • permanent        — other 4xx client error; NOT recoverable
 *   • busy             — no local concurrency slot (queue full or wait timed
 *                        out); nothing was sent. NOT auto-resumed, since that
 *                        would just queue again behind the same work
 *   • unknown          — could not be classified; treated as recoverable model_error
 */
export type ProviderErrorKind =
  | 'rate_limit'
  | 'overloaded'
  | 'network'
  | 'auth'
  | 'context_overflow'
  | 'image_rejected'
  | 'cooldown'
  | 'permanent'
  | 'busy'
  | 'model_mismatch'
  | 'unknown'

export interface ProviderStreamEvent {
  type: 'text' | 'reasoning' | 'tool_use' | 'tool_input' | 'stop' | 'usage' | 'error' | 'notice'
  text?: string
  toolName?: string
  /**
   * Typed classification for an `error` event, set at the emission site when the
   * HTTP status (or a known local failure) is available. Optional so an adapter
   * that cannot classify still emits a plain error (consumers fall back to
   * message-based classification, preserving the prior behaviour).
   */
  kind?: ProviderErrorKind
  /** HTTP status code for an `error` event, when the failure carried one. */
  status?: number
  /**
   * The model id the PROVIDER says produced this response, when it reports one
   * (OpenAI-compatible `model`, Anthropic `message.model`).
   *
   * WHY THIS EXISTS: a gateway can serve a DIFFERENT model than the one asked
   * for — free tiers re-route under load — and the answer then comes from a
   * different brain AND a different context window than the caller believes.
   * Observed in the wild: a request for `inkling-2-small-free` was answered by
   * `mimo-v2.6-flash-free` with a prompt truncated to ~56% of what was sent,
   * and the model confidently answered the FIRST request in the session instead
   * of the current one. That read as a hallucination; it was a silent model
   * swap, and nothing in the app could see it because the REQUESTED model was
   * echoed back everywhere instead of the served one.
   *
   * Optional: providers that do not report a model simply omit it.
   */
  servedModel?: string
  /**
   * Set on an `error` event when the provider layer already retried this
   * request with backoff and gave up (or the shared endpoint breaker kept it
   * from being sent until its retry budget ran out). The Orchestrator does not
   * auto-resume such a stop. Resuming would run the whole retry ladder again
   * against the same failing endpoint, and before this flag that is exactly
   * what tripled the time to a visible failure.
   */
  retriesExhausted?: boolean
  /**
   * Which tool call this event belongs to.
   *
   * Required on `tool_use`. REQUIRED IN PRACTICE on `tool_input` too (Wave 3.2):
   * OpenAI-compatible providers interleave argument deltas for several
   * `tool_calls[].index` values in one stream, and without an id the consumer can
   * only guess — the previous code appended every delta to the most RECENTLY
   * started call, so with two parallel calls tool 0's arguments were written onto
   * tool 1. That produces a confidently wrong action, not an error.
   *
   * Consumers must still tolerate its absence and fall back to the newest call,
   * so an adapter that cannot supply it degrades to the old behaviour rather than
   * dropping arguments.
   */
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
  /**
   * Prompt tokens served from a provider-side prompt cache (cache READS), when
   * reported.
   *
   * ALWAYS A SUBSET OF {@link inputTokens}. The two providers disagree natively —
   * OpenAI's `prompt_tokens` includes cached tokens, Anthropic's `input_tokens`
   * excludes both cache reads and cache writes — so each parser NORMALIZES to
   * this rule before yielding. Without that, the same two numbers meant
   * different things depending on the provider, and the cost formula was wrong in
   * opposite directions for each (Wave 3.7).
   */
  cachedTokens?: number
  /**
   * Prompt tokens spent WRITING to the provider-side prompt cache, when reported
   * (Anthropic `cache_creation_input_tokens`; OpenAI does not bill these
   * separately, so it stays 0/absent there).
   *
   * Also a subset of {@link inputTokens}. Billed at a PREMIUM over normal input,
   * which is why it needs its own tier rather than being folded into the base
   * rate — writing a large cache is the most expensive kind of prompt token.
   */
  cacheWriteTokens?: number
  /** Reasoning/thinking tokens spent, when the provider reports them. */
  reasoningTokens?: number
  /**
   * True when this usage was ESTIMATED locally because the provider reported no
   * usage at all (many OpenAI-compatible / proxied servers omit it). Lets the UI
   * mark the figure approximate rather than presenting a guess as measured.
   */
  estimated?: boolean
  /** The model originally requested when different from served model. */
  requestedModel?: string
  /** The model reported by the server as having served the response. */
  servedModel?: string
  /** True when upstream provider truncated context (reportedInput << expectedTokens). */
  upstreamTruncated?: boolean
  /** Estimated tokens sent from Codexa when upstream truncation was detected. */
  expectedTokens?: number
  /** Drop percentage [0-100] when upstream truncation was detected. */
  dropPercent?: number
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
  /**
   * `interactive` (default) — a user-facing turn. `background` — housekeeping
   * that must never delay one (LightRAG graph extraction through the knowledge
   * bridge). A background call only takes a concurrency slot while at least one
   * other slot is free AND no interactive caller is waiting, so a backfill can
   * never occupy the whole provider.
   */
  priority?: 'interactive' | 'background'
  /**
   * How long this caller can wait on a slow provider. `interactive` (default):
   * someone is waiting on the answer — the standard first-byte timeout and the
   * configured retry budget. `background`: nobody waits on this one request (a
   * delegated live task, whose supervisor tells the owner if it stalls). It waits
   * longer for the first byte, because aborting a slow generation that was about
   * to answer and re-sending it only doubles the load on a slow provider, and it
   * keeps retrying longer, because giving up throws the task's progress away.
   * Independent of `priority`: a background TASK is still the owner's work.
   */
  patience?: 'interactive' | 'background'
  /** For capture/debug labeling only — which workspace issued this call. */
  workspace?: string
  /** For capture/debug labeling only — the run's task id. */
  taskId?: string
  /**
   * WhatsApp compaction-only context (non-privileged runs only — set by the
   * Orchestrator, never by a direct caller): the wire fitter must NEVER drop
   * oldest turns to fit the window. When the budget would force a cut, the
   * full history is sent instead and the provider's context-overflow rejection
   * (or the 85% compaction seam) handles the shrink through compaction. Absent
   * ⇒ the historical drop-to-fit behaviour (every other workspace, and the
   * owner-privileged wa-master).
   */
  preserveHistory?: boolean
  /**
   * WhatsApp compaction-only context (non-privileged runs only — set by the
   * Orchestrator, never by a direct caller): keep EVERY image in the live turn
   * instead of pruning to the most recent image-bearing turns. Absent ⇒ the
   * historical prune (every other workspace, and wa-master).
   */
  keepAllImages?: boolean
  /**
   * Explicit per-call output token ceiling (overrides settings.provider.maxTokens).
   * Used by compaction and subagents so they can request the model's full output
   * capacity instead of inheriting a small default cap.
   */
  maxTokens?: number
  /**
   * Request the model's full resolved maxOutputTokens ceiling on this call
   * (clamped safely to remaining window room). Used for compaction summaries
   * and subagent/team final handbacks so detailed output is never truncated.
   */
  requestMaxOutput?: boolean
  /**
   * Optional stable routing key for provider-side prompt cache affinity
   * (e.g. OpenAI `prompt_cache_key`, derived from workspace/session scope).
   */
  cacheKey?: string
}

export interface IProviderService {
  listModels(): Promise<ModelInfo[]>
  /** Vision capability of the active or specified model: known yes/no, or unknown. */
  modelVision(model?: string): 'yes' | 'no' | 'unknown'
  /** Context capacity for the active or specified model. */
  contextWindowFor(model?: string): number
  /** Maximum single-response output tokens for the active or specified model. */
  maxOutputTokensFor?(model?: string): number
  /**
   * Ensure the model registry is warm for `model` (default: the active one) so the
   * SYNCHRONOUS capability getters — {@link contextWindowFor}, {@link modelVision}
   * — return PROVIDER-REPORTED values instead of the synthetic id-only fallbacks
   * (a 200K default window, `vision: 'unknown'`).
   *
   * Must be awaited before anything sizes a budget from the context window. The
   * per-turn context assembly does exactly that: without it the FIRST turn after
   * a cold start (or after a provider/endpoint/key change flushes the caches)
   * budgeted a 1M-window model as if it were 200K, so compaction fired at ~5x the
   * intended rate and the meter disagreed with the agent.
   *
   * Cheap and safe to call every turn: it no-ops once warm, de-duplicates
   * concurrent calls, rate-limits retries after a failure, and never throws
   * (a provider that cannot be listed just leaves the defaults in place).
   * Optional so lightweight provider doubles remain valid.
   */
  warmModel?(model?: string): Promise<void>
  /**
   * The ACTIVE model resolved through the same authority the agent budgets
   * against (context window + modalities + overrides), for callers that must
   * AGREE with the agent rather than re-deriving from `listModels()`.
   * Optional so lightweight provider doubles remain valid.
   */
  activeModelInfo?(): ModelInfo | null
  /**
   * Tokens the WIRE will hold back for the response before it fits history into
   * the window — i.e. the `maxTokens` argument `fitToContext` is called with on
   * the next request, computed from the same wire format + `maxTokens` setting.
   *
   * Exists so the context engine can size compaction against the room history
   * ACTUALLY gets. Without it the compaction trigger was a flat fraction of the
   * RAW window while the wire fitted against `window − output − prompt − tools`,
   * so on the Anthropic wire (which reserves up to 32k for output) `fitToContext`
   * silently dropped the oldest turns — with no digest fold — for many turns
   * before compaction ever fired. See `compactTriggerFor`.
   *
   * Optional so lightweight provider doubles remain valid (0 ⇒ no reservation).
   */
  outputReserveFor?(model?: string): number
  /**
   * Tokens the wire will hold back for the response (plus any reasoning
   * headroom) before it fits history — i.e. the EXACT `maxTokens` argument
   * `fitToContext` receives on the next request, mirroring both wire builders:
   * the Anthropic path's output cap (+ native thinking headroom) and the
   * OpenAI path's `maxOut || 8192` fallback.
   *
   * Exists so the compaction trigger is sized against the room history REALLY
   * has. `outputReserveFor` alone was not enough: the OpenAI wire fits with an
   * 8192 fallback when the cap is omitted (auto), and the Anthropic wire adds a
   * thinking-budget headroom for native reasoning turns — both larger than the
   * plain output reserve, so on those paths `fitToContext` silently trimmed
   * turns (no digest fold) below the compaction trigger. Sizing the trigger
   * from this closes that gap on every path.
   *
   * Optional so lightweight provider doubles remain valid (absent ⇒ callers
   * fall back to `outputReserveFor`).
   */
  fitReserveFor?(model?: string, reasoningEffort?: ReasoningEffort): number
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
  execution?: ToolExecutionEvidence
  images?: string[]
  /**
   * The line-level change this tool made to a file (how many lines it added
   * and removed). The Orchestrator turns these into `diff` agent events, so
   * the transcript's tool card can show a green `+N` / red `-M` next to the
   * edit — and so a click on it can open the REAL change, not just a count.
   */
  diffs?: Array<{ path: string; added: number; removed: number; before?: string; after?: string; line?: number }>
  /**
   * Media the tool POSTED into the conversation (see `ChatMediaItem`). The
   * Orchestrator turns this into a `media` agent event, which the transcript
   * renders inline — the path a tool takes to put a picture, a video or a file
   * in front of the owner instead of describing it.
   */
  media?: ChatMediaItem[]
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
  /**
   * The content revision this tool produced.
   *
   * Only the file tools set it. The orchestrator feeds it to the conflict
   * detector, which is how a task that restores a PEER's version of a file is
   * recognised as a revert — a conflict no per-file check can see, because
   * each write is individually valid.
   */
  revision?: string
}

export interface IToolRegistry {
  catalogRevision?(): number
  registeredAt?(name: string): number | undefined
  /** Project visible tools for a workspace. `activeGroups` (optional) gates the
   *  heavy lazy tool groups: omitted ⇒ full catalog (catalog ENUMERATION only —
   *  manifests, indexes, menus; no production run offers tools this way, the
   *  Orchestrator always passes an explicit set); provided ⇒ CORE tools plus
   *  only the tools whose lazy group is in the set. `partitioned` names the MCP
   *  servers whose tools load BY DOMAIN (explicit `mcp:<server>` selectors only);
   *  omitted ⇒ legacy blanket `mcp` behavior. */
  listFor(workspace: WorkspaceId, activeGroups?: ReadonlySet<string>, partitioned?: ReadonlySet<string>, ownerPrivileged?: boolean): unknown[]
  execute(
    name: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
    ctx?: ToolExecutionContext
  ): Promise<ToolResult>
  has(name: string): boolean
  /** Resolve a possibly-mangled tool name (e.g. a model that wrote
   *  `mcp_x_y` for the registered `mcp__x__y`) to the exact registered name,
   *  or `undefined` when it can't be resolved unambiguously. Optional: callers
   *  consult it structurally and fall back to verbatim matching when absent. */
  resolve?(name: string): string | undefined
}

export interface RunOptions {
  taskId: string
  workspace: WorkspaceId
  prompt: string
  signal: AbortSignal
  /** Memory/conversation scope (defaults to the workspace). Telegram passes a
   *  per-chat key so chats don't share context. */
  memoryKey?: string
  /**
   * The durable session this run's conversation is bound to. Recorded with the
   * live-context ledger so a restored session's gauge can be hydrated by session
   * id — including the bare-key channels whose events carry no session stamp.
   */
  sessionId?: string
  /**
   * The PARENT session a subagent (team member) run's token spend is charged
   * to for the SESSION token budget (`limits.sessionTokenBudget`). TeamService
   * sets this from the team's `parentSessionId`; the member's own `sessionId`
   * above is its child session. Absent ⇒ the run charges its own session
   * (every ordinary typed / live / channel turn).
   */
  parentSessionId?: string
  /**
   * The parent session's conversation scope (its ledger entry owns the session
   * budget record). TeamService sets this from the team's `parentMemKey`
   * alongside {@link parentSessionId}; absent ⇒ the budget scope is resolved
   * from the session id (the multi-session `<workspace>#<sessionId>` shape, or
   * the in-memory ledger entry already bound to that session).
   */
  parentMemKey?: string
  /** A spoken turn: a tighter per-turn history budget (time-to-first-token) and
   *  first-token latency logging. The spoken PROMPT comes from `live`. */
  voice?: boolean
  /** Spoken through the hands-free island (a transcript marker only). */
  island?: boolean
  /** The prompt was not appended to memory/session history by ChatService
   *  because it is an internal cue; Orchestrator must append it for this run
   *  only so the model still sees it. */
  ephemeralPrompt?: boolean
  /** Clean user-facing text for titles, episode goals and triviality checks.
   *  When the model prompt carries internal steering (style calibration,
   *  relay envelopes), this is the raw user text — so titles/goals never
   *  leak internal blocks. Falls back to `prompt` when absent. */
  displayPrompt?: string
  /**
   * True once ANOTHER task has taken over this conversation (the user sent a new
   * prompt, superseding this run).
   *
   * The orchestrator consults this before writing its closing "tool did not
   * complete" seal turn. `cancel()` is synchronous, so a superseding `start()`
   * can append the new user message before this run's `finally` gets to run — and
   * a seal written after that message lands out of order, which makes
   * `repairToolPairs` drop the tool_use AND its results. When superseded, the
   * seal is skipped: the unpaired tool_use is repaired on the next read, and the
   * transcript stays chronological.
   */
  isSuperseded?: () => boolean
  /**
   * LIVE RUNTIME role of this run. `main` = the voice session's main assistant
   * (holds the conversation, delegates work); `worker` = a delegated background
   * task (sandboxed, autopilot). Absent for every ordinary typed turn. See
   * `src/main/live/`.
   */
  live?: LiveRunRef
  /** True when this turn was relayed from an owner workspace (assistant/code/telegram). */
  ownerRelay?: boolean
  /** Execution mode for the Code workspace ('default' | 'collaborative'). */
  mode?: CodeExecMode
  /**
   * Per-run Code Mode override. When true (and the workspace is `code`), MCP
   * tools are never blanket-loaded: the run gets the compact MCP tool index
   * plus `find_mcp_tools` and loads single tools on demand. Absent ⇒ the
   * Orchestrator falls back to the persisted `settings.code.codeMode` toggle.
   * Never auto-enabled by the agent or by keyword matching.
   */
  codeMode?: boolean
  /**
   * Request the model's full maximum output token ceiling on steps of this run.
   * Enabled by TeamService for subagent/team runs so subagents return complete,
   * detailed findings without hitting a low default output cap.
   */
  requestMaxOutput?: boolean
  /**
   * Per-run budget overrides from the launching runtime (team members).
   * Absent ⇒ the settings limits. `taskTokenBudget` overrides the per-run
   * fresh-input + output token ceiling; 0 = UNLIMITED. `maxSteps` overrides
   * the ReAct step ceiling; 0 = UNLIMITED. `ignoreSessionTokenBudget` makes
   * this run neither charge nor be stopped by the PARENT session's token
   * budget — used only for members of an unlimited-budget team so no limit
   * stops them working on the goal the orchestrator gave them.
   */
  taskTokenBudget?: number
  maxSteps?: number
  ignoreSessionTokenBudget?: boolean
  /** Explicit model for this run. Team members inherit the parent model unless
   * TeamService supplies an explicit per-member override. */
  model?: string
  /** Optional per-run reasoning override, paired with `model`. */
  reasoningEffort?: ReasoningEffort
}

/** Which live-runtime role a run plays. */
export interface LiveRunRef {
  role: 'main' | 'worker'
  /** The live task a worker run belongs to. */
  liveTaskId?: string
}

/** A live run's system prompt: the role base (stable) and a per-turn block. */
export interface LivePromptParts {
  base: string
  volatile: string
}

/**
 * What the Orchestrator needs from the live runtime during a live run. The
 * TaskSupervisor implements it; the Orchestrator never imports the supervisor.
 */
export interface ILiveRunHooks {
  /** The role prompt for this run (main: character + capability manifest + TASKS;
   *  worker: its sandbox and reporting contract). */
  promptFor(run: LiveRunRef, ctx: { workspace: WorkspaceId; memKey: string; taskId: string }): LivePromptParts
  /** May this live run call `toolName`? Enforced when offering AND executing. */
  allows(run: LiveRunRef, toolName: string): boolean
  /** Instructions queued for the run's next model step (steering), drained. */
  takeGuidance(run: LiveRunRef): string[]
  /** Owner-recognizable label for a run holding or waiting on a shared engine. */
  holderLabel(run: LiveRunRef | undefined, taskId: string, workspace: WorkspaceId): string
  /** A worker is waiting for (or just got) a shared engine another run held. */
  noteResourceWait(run: LiveRunRef | undefined, resource: string, holder: string): void
  noteResourceAcquired(run: LiveRunRef | undefined, resource: string): void
}

/** Leases on shared engines / MCP servers (see live/ResourceBroker). */
export interface IResourceLeases {
  acquireForTool(
    holder: { id: string; label: string },
    toolName: string,
    signal: AbortSignal,
    onWait?: (resource: string, heldBy: { id: string; label: string }) => void
  ): Promise<{ ok: true } | { ok: false; reason: string }>
  releaseAll(holderId: string): void
}
/**
 * The subagent-team runtime's hooks into the agent loop (see `main/team/`).
 *
 * Every member of a team is an ordinary Orchestrator run; these hooks are how a
 * run learns it IS a member — its role prompt, its tool gate (no nested spawns,
 * no history-rewriting git), its private/shared folders, and the board messages
 * addressed to it, delivered between steps. A run that is not a member gets
 * only the tool gate (member-only tools stay hidden from it).
 */
export interface ITeamRunHooks {
  /** A stable prompt block for this run ('' when none). */
  promptBlockFor(ctx: { taskId: string; workspace: WorkspaceId }): string
  /** Whether this run may see / call a tool. */
  allows(taskId: string, toolName: string): boolean
  /** A refusal message for one specific call (e.g. a destructive git command), or null. */
  vetCall(taskId: string, toolName: string, input: Record<string, unknown>): string | null
  /** Board messages for this member since the last step (delivered as user turns). */
  takeInbox(taskId: string): string[]
  /**
   * Team updates (reports, questions) for an ORCHESTRATOR run — a run whose
   * conversation launched a team that keeps working in the background. Drained:
   * each update is handed out once, then persisted by the caller as a
   * `team-note` turn. Members and conversations without a team get none.
   */
  takeLeadInbox?(taskId: string): Array<{ teamId: string; title: string; content: string }>
  /** Mark lead updates as delivered so they are not re-drained. */
  markLeadDelivered?(taskId: string, teamIds: string[]): void
  /** The member's own folders (overrides the session defaults), or null. */
  dirsFor(taskId: string): { privateDir: string; sharedDir: string } | null
  /** Record the model selected by a parent run. Teams launched by the run
   * inherit this value unless a team/member model override is configured. */
  setParentModel?(taskId: string, model: string): void
  /** Release the transient parent-run model binding when its run terminates. */
  clearParentModel?(taskId: string): void
  /** Resolve the current member model policy. Read at every generation
   * boundary so in-flight subagents can switch models without restarting. */
  modelFor?(taskId: string): { model?: string; reasoningEffort?: ReasoningEffort } | null
}

export interface IOrchestrator {
  run(opts: RunOptions): Promise<void>
  /**
   * Drop per-conversation runtime state (token high-water, tool-group runs,
   * retained frames) for a memory scope. Called when a conversation is reset
   * so a fresh session starts clean and the maps cannot grow without bound.
   * Optional so lightweight orchestrator doubles remain valid.
   */
  forgetScope?(memKey: string): void
  /**
   * The latest live-context reading for a session (in-memory ledger first, then
   * the persisted snapshot). Optional so lightweight orchestrator doubles remain
   * valid; the IPC handler returns null when absent.
   */
  contextStateForSession?(sessionId: string): ContextState | null
  /** The latest live-context reading for one memory scope (e.g. `whatsapp#<jid>`). */
  contextStateForScope?(scope: string): ContextState | null
  /**
   * Growth accounting for the live-context ledger's in-memory scopes (P4-1) —
   * how many are held now, how many were evicted since boot, and the cap.
   * Optional so lightweight doubles remain valid; the diagnostics snapshot
   * omits the field when absent.
   */
  ledgerAccounting?(): { live: number; evicted: number; cap: number } | null
  /**
   * Attach the live runtime (voice main assistant + background tasks) and the
   * shared-engine lease broker. Optional so lightweight doubles remain valid.
   */
  attachLive?(live: { hooks?: ILiveRunHooks; leases?: IResourceLeases }): void
  /** Attach the subagent-team runtime (prompts, tool gate, inbox for member runs). */
  attachTeam?(hooks: ITeamRunHooks): void
  /**
   * The newest image any tool returned in this conversation scope.
   *
   * The `post_media` tool uses it to put a CAPTURED picture in front of the
   * owner: the bytes of a tool result never reach the transcript, only the
   * model's context, so the model has no handle it could copy — this is it.
   */
  lastFrameImages?(scope: string): string[]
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
  /** Extra request headers for a REMOTE (url) server (bearer token / API key).
   *  Ignored for stdio. Validated before use — see `sanitizeMcpHeaders`. */
  headers?: Record<string, string>
  /** Allow-list of tool names to register from this server (omitted = all). */
  toolAllow?: string[]
  /** Deny-list of tool names, applied after `toolAllow`. */
  toolDeny?: string[]
  /**
   * Load ONLY by explicit selector (`mcp:<server>` / `mcp:<server>:<domain>`),
   * even when the server is small enough to keep legacy blanket-`mcp` behavior.
   * The twelve per-service Workspace splits (`ws-gmail`, `ws-drive`, …) set
   * this so a blanket `load_tools(["mcp"])` loads zero Workspace schemas —
   * without it, splitting the two big servers would re-flood the catalog with
   * twelve small ones. Pure admission control: it changes nothing about
   * registration, health, or drift detection.
   */
  explicitLoad?: boolean
  /** Tool names to treat as READ-ONLY (non-destructive) regardless of their MCP
   *  annotations. MCP tools fail closed to "destructive" (approval-gated), which
   *  in a third-party autonomy workspace (e.g. `whatsapp`, driven by an outside
   *  contact with no owner present to approve) means they are auto-DENIED. For a
   *  FIRST-PARTY, vendored server whose read tools are known-safe (they only read
   *  the owner's own synced data), this override lets the reactive agent call
   *  them to gather context before replying. Use ONLY for audited read tools —
   *  never for anything that sends, writes, or executes. */
  toolReadOnly?: string[]
}
/** Live status of one connected (or failed) MCP server. */
export interface McpServerStatus {
  status: 'connected' | 'connecting' | 'error' | 'disconnected'
  error?: string
  toolCount: number
}
/** One tool as reported by a server during a {@link IMcpService.probe}. */
export interface ProbedTool {
  name: string
  description: string
  /** Fail-closed destructiveness, from MCP annotations (same rule as live tools). */
  destructive: boolean
  /** Env/argument surface, already run through the schema sanitizer. */
  inputSchema: Record<string, unknown>
}
/** The result of inspecting a server WITHOUT activating it. */
export interface McpProbeResult {
  ok: boolean
  tools: ProbedTool[]
  error?: string
  /**
   * Stable digest of the tool surface (names + destructive flags). Persisted at
   * approval so a later connect that GAINS or renames tools can be detected and
   * re-prompted, instead of silently widening what the owner agreed to.
   */
  surfaceHash: string
}
/** Liveness of an already-connected server. */
export interface McpHealth {
  ok: boolean
  toolCount: number
  error?: string
  /** Round-trip time of the health probe, in ms. */
  latencyMs: number
  /**
   * Digest of the tool surface the server is reporting RIGHT NOW. Compared against
   * the hash recorded at approval to detect a server that gained, renamed, or
   * re-classified tools after being trusted — the MCP analogue of an app silently
   * expanding its permissions. Empty when the surface could not be read.
   */
  surfaceHash: string
  /**
   * True when the server is still handshaking (or was never connected this boot)
   * and its liveness simply cannot be judged yet. This is NOT a failure — the
   * caller must retry later rather than count it toward the circuit breaker.
   * Optional so pre-existing doubles still satisfy the contract.
   */
  pending?: boolean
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
  /**
   * INSPECT a server without activating it: connect in a throwaway client, list
   * its tools, then always close. Registers nothing and does not appear in
   * {@link list}. This is what makes informed consent possible — the approval
   * prompt can show the real tool surface BEFORE anything is armed.
   * Optional so a pre-existing double still satisfies the contract.
   */
  probe?(spec: McpConnectSpec): Promise<McpProbeResult>
  /** Re-list tools on a LIVE server as a smoke check (never throws). */
  health?(id: string): Promise<McpHealth>
  /**
   * Domain inventory over connected servers: server id → domain → tool count.
   * Optional so pre-existing doubles still satisfy the contract. The
   * Orchestrator reads it to partition big servers by domain in `load_tools`;
   * absent ⇒ legacy blanket `mcp` behavior everywhere.
   */
  domainInventory?(): Record<string, Record<string, number>>
  /**
   * Pre-cap offered tool counts (see McpService.offeredToolCounts): sanitized
   * server segment → tools the server offered at `listTools` time, for
   * connected servers where the 100-tool cap bit. Optional so pre-existing
   * doubles still satisfy the contract. Absent ⇒ the index lists registered
   * counts only (the pre-fix behaviour).
   */
  offeredToolCounts?(): Record<string, number>
}

// ── MCP capability discovery ─────────────────────────────────────────────────
/** Health of one installed MCP server, PERSISTED across restarts. */
export type McpHealthState = 'ok' | 'degraded' | 'quarantined'
export interface McpHealthRecord {
  id: string
  state: McpHealthState
  lastOkAt?: number
  lastError?: string
  /** CONSECUTIVE failures — the circuit-breaker counter. */
  errorCount: number
  callCount: number
  latencyMs?: number
  /** Tool surface the owner APPROVED; drift means re-approval is required. */
  toolSurfaceHash?: string
  riskScore?: number
  riskBand?: string
  pinnedVersion?: string
}

/** Persistence seam for the registry mirror + per-install health. */
export interface McpDiscoveryPersistence {
  upsertMany(servers: readonly RegistryServerLike[], syncedAt?: number): number
  get(name: string): RegistryServerLike | undefined
  list(limit?: number): RegistryServerLike[]
  names(): string[]
  count(): number
  syncState(): { lastSyncedAt?: number; highWaterAt?: number; lastError?: string; serverCount: number }
  recordSync(opts: { highWaterAt?: number; error?: string; serverCount: number }): void
  health(id: string): McpHealthRecord | undefined
  setHealth(
    id: string,
    patch: { state: McpHealthState; lastOkAt?: number; lastError?: string; errorCount: number; latencyMs?: number }
  ): void
  setApproval(
    id: string,
    approval: { surfaceHash: string; riskScore: number; riskBand: string; pinnedVersion?: string }
  ): void
}

/**
 * Structural stand-in for `RegistryServer` (defined in the marketplace layer).
 * Declared here so `contracts.ts` — which every layer imports — does not depend
 * on the marketplace module and create a cycle.
 */
export interface RegistryServerLike {
  name: string
  description: string
  version: string
  status: string
  publisher: string
  repositoryUrl?: string
  websiteUrl?: string
  packages: Array<{
    registryType: string
    identifier: string
    version: string
    runtimeArguments?: string[]
    packageArguments?: string[]
    envKeys: string[]
    transport?: string
  }>
  remotes: Array<{ type: string; url: string; headerKeys: string[] }>
  updatedAt?: number
}

/** One ranked discovery candidate, relevance and risk kept SEPARATE. */
export interface McpCandidate {
  name: string
  description: string
  version: string
  status: string
  publisher: string
  repositoryUrl?: string
  /** Lexical match against the requested capability. */
  relevance: number
  /** [0,1], HIGHER IS SAFER. */
  riskScore: number
  riskBand: 'trusted' | 'caution' | 'untrusted'
  /** Why the risk score is not 1.0 — shown to the owner verbatim. */
  riskReasons: string[]
  /** Present ⇒ disqualified from agent-initiated install entirely. */
  blocked?: string
  /** The concrete pinned launch spec, when one could be derived. */
  spec?: McpInstallSpec
  /** Why no spec could be derived. */
  specProblem?: string
  /** Env/header names the server declares it needs (names only, never values). */
  envKeys: string[]
  /** True when this server is already installed locally. */
  installed: boolean
}

export interface McpInspection {
  name: string
  ok: boolean
  error?: string
  tools: ProbedTool[]
  surfaceHash: string
  candidate?: McpCandidate
}

export interface McpInstallOutcome {
  ok: boolean
  /** Local marketplace record id, when one was created. */
  id?: string
  message: string
  /** Tools registered after a successful health check. */
  toolNames: string[]
}

/**
 * Capability discovery for MCP servers: search the official registry (cached
 * locally), inspect a candidate's real tool surface without activating it, and
 * install one through a gated pipeline that always ends in a health check.
 */
export interface IMcpDiscoveryService {
  /** Ranked candidates for a capability. Cache-first; refreshes in background. */
  discover(capability: string, opts?: { limit?: number; signal?: AbortSignal }): Promise<McpCandidate[]>
  /** Probe one server's real tool surface. Registers nothing. */
  inspect(name: string, opts?: { signal?: AbortSignal }): Promise<McpInspection>
  /**
   * Install ONE server: verify → persist DISABLED → connect → health check →
   * enable, or quarantine + roll back. Approval is the caller's responsibility
   * (the tool layer is `destructive`, so the Orchestrator gates it).
   */
  install(name: string, opts?: { version?: string; toolAllow?: string[] }): Promise<McpInstallOutcome>
  /** Background refresh of the local registry mirror. Never throws. */
  sync(opts?: { force?: boolean; signal?: AbortSignal }): Promise<{ count: number; error?: string }>
  /** Re-check health of every installed server; quarantine the persistently bad. */
  auditInstalled(): Promise<void>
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
  /**
   * FULL SKILL.md body, persisted in its own column and deliberately NOT
   * returned by {@link MarketplacePersistence.list} — that runs per agent turn,
   * and deserializing every skill's markdown there would cost hundreds of KB of
   * parsing per turn. Fetch on demand with
   * {@link MarketplacePersistence.getBody}.
   */
  body?: string
}

/**
 * Resolve a skill record's body, preferring the dedicated `body` column and
 * falling back to the legacy inline `install.skill.prompt` (pre-v25 installs,
 * which were truncated to 1600 chars). Returns '' when neither is present.
 */
export function resolveSkillBody(rec: Pick<MarketplaceRecord, 'body' | 'install'>): string {
  const full = typeof rec.body === 'string' ? rec.body.trim() : ''
  if (full) return full
  const legacy = rec.install?.skill?.prompt
  return typeof legacy === 'string' ? legacy.trim() : ''
}

/** Persistence seam for the marketplace registry (null = in-memory only). */
export interface MarketplacePersistence {
  /** Registry metadata for every installed item. Excludes skill bodies by
   *  design — this is a per-turn hot path. */
  list(): MarketplaceRecord[]
  get(id: string): MarketplaceRecord | undefined
  upsert(rec: MarketplaceRecord): void
  setEnabled(id: string, enabled: boolean): void
  remove(id: string): void
  /** The full SKILL.md body for one record, loaded on demand. */
  getBody(id: string): string | undefined
}

export interface IMarketplaceService {
  /** Curated MCP catalog merged with installed/enabled/live-status per item. */
  catalog(): MarketplaceItem[]
  /** Install a curated MCP seed by id (persists; connects lazily). */
  install(id: string): MarketplaceItem[]
  /** Add ANY MCP server (stdio command or remote URL) from anywhere. */
  addMcpServer(input: AddMcpInput): MarketplaceItem[]
  /** Add ANY MCP server asynchronously, awaiting connection and returning registered tool names. */
  addMcpServerAsync?(input: AddMcpInput): Promise<{ item: MarketplaceItem; tools: string[] }>
  /** Reload hand-edited mcp-servers.json configuration file live. */
  reloadMcpConfigFile?(): Promise<{ imported: string[]; updated: string[]; skipped: string[]; disabled: string[]; connected: string[]; errors: string[] }>
  /** Uninstall an item (disconnects MCP / drops skill). */
  uninstall(id: string): MarketplaceItem[]
  /** Enable/disable an installed item. */
  setEnabled(id: string, enabled: boolean): MarketplaceItem[]
  /** Browse/search ClawHub skills live (empty query = curated list). */
  browseSkills(query: string, sort?: string, cursor?: string): Promise<ClawSkillPage>
  /** Install a ClawHub skill by slug (downloads SKILL.md, stores it whole). */
  installSkill(slug: string): Promise<MarketplaceItem[]>
  /** Install every SKILL.md in a public git repo (`owner/repo` or https URL). */
  installSkillRepo(ref: string): Promise<MarketplaceItem[]>
  /**
   * Discover the most-starred public skill repositories on GitHub for a query.
   * A pure read (no clone/install) — hand a returned `ref` to `installSkillRepo`.
   */
  discoverSkillRepos(query: string, limit?: number): Promise<SkillRepoCandidate[]>
  /** Register skills already on disk in the conventional directories. */
  syncLocalSkills(roots?: string[]): Promise<number>
  /**
   * TIER 0 of skill disclosure — the always-on prompt block: a category census
   * plus any skill confidently matching `prompt`. Only names and one-line
   * summaries; never full bodies. `prompt` is optional (omitted ⇒ census only).
   */
  skillContextFor(workspace: WorkspaceId, prompt?: string): string
  /** TIER 1 — ranked search over installed skill metadata (the `find_skills` tool). */
  findSkills(workspace: WorkspaceId, query: string, limit?: number): string
  /** TIER 2 — one skill's full body, on demand (the `load_skill` tool). */
  loadSkill(workspace: WorkspaceId, name: string): string
  /**
   * Every installed skill WITH its full body, for the local skills manager UI.
   * Distinct from the agent-facing tiers: the manager needs bodies to display and
   * edit, whereas the agent loads them one at a time on demand.
   */
  listInstalledSkills(): InstalledSkill[]
  /** Apply an edit to one installed skill. Returns the updated record. */
  updateSkill(id: string, patch: SkillUpdate): InstalledSkill
  /** Delete one installed skill. Returns true when a record was removed. */
  deleteSkill(id: string): boolean
  /** Boot hook: connect enabled MCP servers (non-blocking, off the loop). */
  initEnabled(): Promise<void>
}

// ── Memory ──────────────────────────────────────────────────────────────────

/**
 * A durable reference to one transcript row: its session and `messages.id`.
 * Carried alongside a remembered turn so compaction can record exactly which
 * rows the session summary covers (the compaction WATERMARK).
 */
export interface MessageRef {
  sessionId: string
  id: number
}

/** One transcript row being re-adopted into a live window (see `adoptWindow`). */
export interface WindowSeed {
  message: ChatMessage
  ref?: MessageRef
}

/**
 * Persistence for the compaction watermark (backed by the `context_state` table).
 * Optional seam: without it compaction still works, it just does not survive a
 * restart (the whole transcript is replayed, as before).
 */
export interface WatermarkStore {
  getWatermark(scope: string): MessageRef | null
  setWatermark(scope: string, ref: MessageRef): void
  clearWatermark(scope: string): void
}

/** The persisted half of the live-context ledger for one scope. */
export interface PersistedContextLedger {
  /** Real ÷ estimated input ratio (EWMA). */
  calibration: number
  /** Whether a provider-measured usage has set the ratio. */
  calibrated: boolean
  /** Number of accepted calibration samples. */
  samples: number
  /** Model the ratio was measured on. */
  model?: string
  peakContextTokens: number
  compactions: number
  lastCompaction?: ContextState['lastCompaction']
  /**
   * The session this scope's budget record belongs to. Duplicates the
   * `context_state.session_id` column inside the JSON so a cold load can tell
   * a scope rebound to a different session (reset the spent total) from the
   * same session resuming (keep it) — `getLedger` reads only this blob.
   */
  sessionId?: string
  /**
   * Cumulative FRESH-input + output tokens charged to this scope's SESSION
   * token budget (see `limits.sessionTokenBudget`): the same accounting as
   * the per-run TokenBudget — fresh (non-cache-read) input + output, across
   * every run of the session. Persisted in the same JSON blob as the rest of
   * the ledger, so a restart never resets it; a scope rebound to a different
   * session resets it to zero (a new session starts at zero).
   */
  sessionSpent?: number
  /**
   * The session-budget value the 80% warning was issued against. The warning
   * re-arms when the configured budget changes (raising the limit lets the
   * session warn again at the new 80% line); exhaustion is NOT latched — it
   * is derived live from `sessionSpent` vs the configured budget, so raising
   * the limit un-blocks a spent session.
   */
  sessionWarned80Budget?: number
}

/** Persistence for the live-context ledger (backed by the `context_state` table). */
export interface ContextStatePersistence extends WatermarkStore {
  getLedger(scope: string): PersistedContextLedger | null
  saveLedger(scope: string, sessionId: string | undefined, ledger: PersistedContextLedger, snapshot: ContextState | null): void
  snapshotForSession(sessionId: string): ContextState | null
  snapshotForScope(scope: string): ContextState | null
  deleteScope(scope: string): void
  deleteBySession(sessionId: string): void
}

export interface IMemoryService {
  /**
   * Append a turn to a scope's live window. `ref` names the transcript row the
   * turn was persisted as, when it was — it is what lets a compaction record
   * which rows the summary now covers.
   */
  remember(key: string, message: ChatMessage, ref?: MessageRef): void
  recall(key: string): ChatMessage[]
  /** Rolling, pinned summary of turns that scrolled out of the live window. */
  digest(key: string): string
  /** Clear the live window (preserves the durable rolling digest/summary). */
  clear(key: string): void
  /** Full reset: clear the live window AND the rolling digest (fresh session). */
  reset(key: string): void
  /**
   * Local token estimate for a scope's live window. A pure READ — it never
   * evicts. Optional so lightweight memory doubles stay valid; the context seam
   * degrades to the provider-reported input alone when absent.
   */
  estimatedTokensFor?(key: string): number
  /**
   * Fold oldest turns into the durable digest until the live history fits the
   * supplied approximate token budget (`maxTokens` = the post-compaction TARGET).
   *
   * CALL IT ONLY WHEN YOU MEAN IT. The compact-or-not decision belongs to the
   * caller (`ContextAssembler`, which compares the provider's REPORTED input
   * against the 85% threshold); this method unconditionally compacts down to
   * `maxTokens`. `triggerTokens` is the legacy in-method hysteresis and is
   * retained only for callers that have no real token reading — passing it makes
   * the window a no-op until its LOCAL estimate reaches that mark, which is the
   * behaviour the assembler deliberately moved out.
   */
  compactToTokenBudget(
    key: string,
    maxTokens: number,
    triggerTokens?: number,
    opts?: {
      /**
       * The request the conversation is continuing (normally the current run's
       * prompt). When the cut leaves the window starting mid tool-chain — no clean
       * user turn to land on — a short synthetic user turn quoting this is placed
       * at the front, so the provider receives a valid conversation that still
       * states the task instead of stripping the whole verbatim tail.
       */
      anchor?: string
    }
  ): {
    compactedMessages: number
    estimatedTokens: number
    /** The raw turns evicted THIS cycle, so a caller can feed them to an LLM
     *  summarizer. Present only when compaction actually ran. */
    evicted?: ChatMessage[]
    /** The rolling digest as it stood BEFORE this cycle folded the evicted turns
     *  in — the base the LLM summary should build on. */
    priorDigest?: string
    /** Digest generation right after this fold — pass it to {@link applyLlmDigest}
     *  so a summary that lands after a LATER fold (or a reset) is discarded
     *  instead of overwriting the newer digest. */
    generation?: number
  }
  /**
   * The compaction watermark for a scope: the last transcript row already folded
   * into the digest, or undefined when nothing has been folded (or the scope has
   * no persisted rows). A conversation re-adopted from its transcript replays only
   * the rows AFTER it. Optional so lightweight memory doubles remain valid.
   */
  watermark?(key: string): MessageRef | undefined
  /**
   * Replace a scope's live window with rows re-adopted from its transcript (a
   * restart, a workspace switch, a restore). Applies the window cap, and — when the
   * first row is not a clean user turn — the same `anchor` continuation turn
   * compaction uses. Optional; callers fall back to `clear` + `remember`.
   */
  adoptWindow?(key: string, seeds: WindowSeed[], opts?: { anchor?: string }): void
  /** Monotonic digest generation for a scope (bumped by every fold/seed/reset). */
  digestGeneration?(key: string): number
  /** The resolved token budget the digest is rendered to (window-scaled unless configured). */
  digestTokenBudget?(): number
  /**
   * Seed a freshly-{@link reset} scope's digest with a pre-built session HANDOFF
   * (see `agent/context/handoff.ts`), so rolling a context-exhausted conversation
   * into a new session carries what was done / decided / left instead of wiping
   * it. Optional so lightweight memory doubles remain valid; the reset path skips
   * the carryover when absent (the prior, lossy behaviour).
   */
  seedCarryover?(key: string, text: string): void
  /**
   * Replace a scope's rolling digest with an LLM-written summary (the async
   * refinement of a just-run compaction). Semantically identical to
   * {@link seedCarryover} — it re-seeds the structured state so subsequent
   * evictions append to the new summary — but named for the in-session refinement
   * path. Optional so lightweight memory doubles remain valid.
   *
   * `expectedGeneration` (from the compaction result) makes the apply CONDITIONAL:
   * when the digest has moved on since — another fold, a handoff seed, a reset —
   * the summary describes a state that no longer exists and is discarded. Returns
   * whether it was applied. */
  applyLlmDigest?(key: string, text: string, expectedGeneration?: number): boolean | void
  /** Cache the latest compaction report for a workspace so a late-mounting UI
   *  dropdown can seed itself (live updates ride the `compaction_report` event). */
  recordCompactionReport?(report: CompactionReport): void
  /** The latest cached compaction report for a session (preferred) or workspace,
   *  or null. Passing the session id seeds a multi-session workspace's dropdown
   *  from ITS OWN last compaction rather than a sibling session's. */
  getCompactionReport?(workspace: WorkspaceId, sessionId?: string): CompactionReport | null
  /** Drop the cached compaction report for a session (preferred) or workspace
   *  (fresh session starts with no stale "last compaction" seed). Optional;
   *  absent ⇒ the cache is left in place (prior behaviour). */
  clearCompactionReport?(workspace: WorkspaceId, sessionId?: string): void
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
  /**
   * Tier-1 working memory, NOTES lane: append to the agent's durable free-form
   * scratchpad for a scope (its `update_notes` memory-file). Returns the total
   * character length AFTER the write so the tool can report growth/trimming.
   */
  appendNote(scope: string, text: string): number
  /** Overwrite a scope's notes wholesale (empty = clear). Returns the new length. */
  setNotes(scope: string, text: string): number
  /** Raw notes text for a scope ('' when none) — the `read_notes` tool's source. */
  notesFor(scope: string): string
  /** Rendered "Session notes" block for the prompt, or '' when none. */
  notesBlockFor(scope: string): string
  /** Drop a scope's notes (in memory + durable store). */
  clearNotes(scope: string): void
  /** Drop a scope's plan AND notes (in memory + durable store) — the reset path. */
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
  /** NOTES lane (separate `working_notes` table): raw notes text or null. */
  getNotes(scope: string): string | null
  /** Overwrite a scope's notes ('' clears the text but keeps the row). */
  setNotes(scope: string, notes: string): void
  /** Drop a scope's notes row entirely. */
  clearNotes(scope: string): void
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
  /**
   * STRUCTURED read of the profile — frequency-ranked entries of one kind, for
   * the recall gateway to score against a query. `contextFor` only ever emitted
   * a rendered string, which made the profile the one memory tier that could be
   * INJECTED but never SEARCHED. Optional so a pre-existing double still
   * satisfies the contract.
   */
  entries?(kind: ProfileEntryKind, limit: number): ProfileEntry[]
}
/** The two long-term dimensions the profile tracks. */
export type ProfileEntryKind = 'command' | 'coding_style'
/** One frequency-counted profile entry. */
export interface ProfileEntry {
  kind: ProfileEntryKind
  text: string
  /** Times this entry was observed (ranks it). */
  count: number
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
/**
 * The shelves of the user memory book — every durable memory belongs to exactly
 * one chapter so an agent can check out one shelf at a time instead of the whole
 * store. `note` is the catch-all.
 */
export type MemoryChapter =
  | 'preference'
  | 'decision'
  | 'fact'
  | 'project'
  | 'person'
  | 'command'
  | 'secret'
  | 'note'
/** Canonical chapter order — used for the counts index and the rendered index. */
export const MEMORY_CHAPTERS: readonly MemoryChapter[] = [
  'preference',
  'decision',
  'fact',
  'project',
  'person',
  'command',
  'secret',
  'note'
]
/** Arguments for {@link IIdentityService.getUserMemoryBook}. */
export interface MemoryBookQuery {
  /** Restrict to one chapter; absent/invalid = all chapters. */
  chapter?: string
  /** 1-based page (clamped into range). Defaults to 1. */
  page?: number
  /** Entries per page, clamped to 1–100. Defaults to 20. */
  pageSize?: number
  /** Restrict to global + this conversation scope (mirrors `listMemories`). */
  scope?: string
  /**
   * Privacy gate: on the external `whatsapp` surface the owner book is NEVER
   * readable — only notes scoped to `scope` are visible (empty without one).
   */
  workspace?: WorkspaceId
}
/** One page of the user memory book plus the chapter counts index. */
export interface MemoryBookPage {
  entries: MemoryNote[]
  page: number
  pageSize: number
  totalEntries: number
  totalPages: number
  chapters: Record<MemoryChapter, number>
}
export interface IIdentityService {
  getOwner(): OwnerProfile
  setOwner(patch: Partial<OwnerProfile>): void
  getProfile(scope: string): ContactProfile | undefined
  updateProfile(scope: string, patch: Partial<ContactProfile>): ContactProfile
  getSummary(scope: string): string
  saveSummary(scope: string, text: string): void
  /** Erase a scope's persisted digest (see `DigestStore.deleteSummary`). */
  deleteSummary(scope: string): void
  /** Durable free-form memory: store any important fact/command/secret. */
  addMemory(text: string, opts?: { label?: string; scope?: string }): MemoryNote
  listMemories(scope?: string): MemoryNote[]
  /** Remove a memory by id (or a matching text fragment). Returns count removed. */
  forgetMemory(idOrText: string): number
  /**
   * Paged checkout of the user memory book. `chapter` narrows to one shelf
   * (absent/invalid = all); `chapters` counts the whole scope-filtered set so
   * the agent sees the index before paging deeper. `whatsapp` callers only ever
   * see notes scoped to their own conversation (see the implementation).
   */
  getUserMemoryBook(query?: MemoryBookQuery): MemoryBookPage
  /**
   * Compact rendered book-index block grouped by chapter (non-empty chapters
   * only, canonical order): the table of contents the agent reads before
   * checking out a chapter page. Returns '' when the shelf is empty.
   */
  renderMemoryBookIndex(scope?: string, workspace?: WorkspaceId): string
  /** System-prompt identity block for a conversation (owner + contact + recall). */
  contextFor(scope: string, workspace: WorkspaceId): string
  /** Stage a profile write the owner must accept before it applies. */
  stageProfileWrite(scope: string, patch: Partial<ContactProfile>, provenance: string): string
  /** Owner accepts a staged profile write for a scope — applies it. */
  acceptStagedWrite(scope: string, stagedId: string): ContactProfile | null
  /** Owner rejects a staged profile write — profile untouched. */
  rejectStagedWrite(scope: string, stagedId: string): boolean
  /** Owner modifies a staged profile write before accepting — applies with modifications. */
  editStagedWrite(scope: string, stagedId: string, modifiedPatch: Partial<ContactProfile>): ContactProfile | null
  /** Owner reads the staged queue for a scope — bounded, owner-only. */
  listStagedWrites(scope: string): Array<{ id: string; patch: Partial<ContactProfile>; provenance: string; stagedAt: number }>
}

// ── Chat / approval / session ────────────────────────────────────────────────
export interface ChatStartOptions {
  conversationId?: string
  /** Clean user-facing text to display in timeline and persist in transcript (omits internal steering/style blocks). */
  displayText?: string
  /** A spoken turn (tighter history budget for time-to-first-token). */
  voice?: boolean
  /** Spoken through the hands-free island (its transcript rows are marked so). */
  island?: boolean
  attachments?: ChatAttachment[]
  hidden?: boolean
  /** Run the turn as the live voice session's MAIN assistant (see RunOptions.live). */
  live?: 'main'
  /** Name the task (unique). Lets a caller match the run's events from its very
   *  first one; ignored when that id is already running. */
  taskId?: string
  /**
   * LIVE VOICE: the owner talked over a reply that was still being generated.
   * This is what they actually heard of it; it is recorded (as the assistant's
   * cut-off turn) before their new words, because the superseded run persists
   * nothing after its abort.
   */
  interruptedReply?: string
  /** True when this turn was relayed from an owner workspace (assistant/code/telegram). */
  ownerRelay?: boolean
  /**
   * Run in THIS session of a multi-session workspace (assistant/code) without
   * making it the workspace's active session — a background runtime continuing
   * a known conversation (the subagent team waking its orchestrator) must not
   * redirect the owner's next prompt into it.
   */
  sessionId?: string
  /** Origin tag persisted with the user turn and carried on `user_message`
   *  (e.g. `team-update`): a turn the owner did not type. */
  source?: string
  /** Execution mode for the Code workspace ('default' | 'collaborative'). */
  mode?: CodeExecMode
}

/** What `IChatService.start` hands back: the run, and the conversation it joined. */
export interface ChatStartResult {
  taskId: string
  /** The conversation (memory) key the run belongs to. */
  conversationKey?: string
  /** The durable session the conversation is bound to. */
  sessionId?: string
}

export interface IChatService {
  start(
    workspace: WorkspaceId,
    text: string,
    opts?: ChatStartOptions
  ): Promise<ChatStartResult>
  cancel(taskId: string): void
  cancelWorkspace(workspace: WorkspaceId): void
  /**
   * Is `taskId` a run that is still in flight?
   *
   * Exists so operations that would race a live run can refuse instead of
   * corrupting it — specifically generation revert, which plans against a
   * snapshot of the run's file set and would both miss its later writes and
   * poison the baseline those writes are captured against.
   */
  isTaskActive(taskId: string): boolean
  /** Is any task currently active or settling in `sessionId`? */
  isSessionActive?(sessionId: string): boolean
  /** Return every conversation currently running an in-flight task across all workspaces. */
  getActiveConversations?(): Array<{ workspace: WorkspaceId; sessionId: string; key: string; taskId: string }>
  /**
   * Rebuild a conversation scope's live window from its session transcript
   * (honouring the compaction watermark) WITHOUT adopting the session as its
   * workspace's active one. The subagent runtime calls it before resuming a
   * member whose window is empty (after a restart), so the member continues with
   * its whole history. Optional so lightweight doubles stay valid.
   */
  rehydrateScope?(key: string, sessionId: string): void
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
   * Revert a conversation to just before the user's `userTurnIndex`-th prompt:
   * cancel any in-flight turn, remove that prompt and every message after it from
   * BOTH the persisted transcript and the live LLM memory window (so the model
   * forgets what it did for the reverted prompt), and return the reverted prompt
   * text so the caller can drop it back into the composer. A no-op returning
   * `{ text: '' }` when the turn can't be resolved. Optional so lightweight chat
   * doubles remain valid.
   */
  revertTo?(workspace: WorkspaceId, conversationId: string | undefined, userTurnIndex: number): { text: string }
  /**
   * MIGRATE a past session's work into the working session's context.
   *
   * The source transcript is carried to the MODEL, which writes the handover,
   * and that handover is appended to the working session (transcript + live
   * memory window) WITHOUT starting a turn: a running agent is never
   * interrupted — it simply sees the handover in the context of its next turn.
   *
   * Async because the handover is a model call (bounded by a deadline); the
   * deterministic digest is the fallback when it cannot be written.
   */
  /**
   * Migrate a finished session's work into a destination session's context.
   *
   * `destinationSessionId` binds the destination EXPLICITLY. When it is
   * omitted the currently-active session is used — but the destination is
   * resolved BEFORE the (slow) summarization and re-verified before the
   * handover is committed, so a session switch mid-flight cannot redirect it.
   */
  migrate?(
    sourceSessionId: string,
    targetWorkspace: WorkspaceId,
    title?: string,
    destinationSessionId?: string
  ): Promise<{ ok: boolean; message: string }>
}

export interface ApprovalContext {
  ownerPrivileged?: boolean
  conversationId?: string
  scope?: string
  ownerRelay?: boolean
}

export interface IApprovalService {
  request(req: ToolApprovalRequest, signal?: AbortSignal, context?: ApprovalContext): Promise<boolean>
  respond(taskId: string, toolId: string, approved: boolean): void
  /**
   * Is any approval prompt currently parked (optionally: for this workspace)?
   * Optional so existing test doubles keep type-checking.
   */
  hasPending?(workspace?: WorkspaceId): boolean
}

/**
 * Interactive agent→owner questions (the `ask_questions` tool). `ask` emits the
 * batch to the UI and parks a promise keyed by the request id; the renderer's
 * answers arrive via {@link respond}. If the owner never answers (timeout) or
 * the task is cancelled, the batch auto-resolves to the RECOMMENDED options so
 * the agent never hangs.
 */
export interface IAskService {
  ask(req: AskRequest, signal?: AbortSignal): Promise<AskResponse>
  respond(id: string, answers: AskAnswer[]): void
}

/**
 * One FILE carried by a relay. Deliberately metadata + an ABSOLUTE PATH rather
 * than bytes: a relayed video can be hundreds of megabytes, and base64-inlining
 * it into the target's prompt would blow the context window. The target agent
 * reads or forwards the path directly (it is already firewall-validated by
 * {@link FileTransferService}); IMAGES are ALSO inlined as a vision attachment
 * so the receiving agent can actually SEE what it was handed.
 */
export interface RelayFile {
  /** Absolute, firewall-validated path readable from any workspace. */
  path: string
  name: string
  mime: string
  size: number
  kind: 'image' | 'video' | 'audio' | 'document'
}

/** One directed agent→agent relay request (the agent network). */
export interface AgentCommRelayInput {
  fromWorkspace: WorkspaceId
  fromTaskId: string
  /**
   * The conversation the INITIATING agent is in (a Telegram chat id / WhatsApp
   * JID for a channel, or a workspace conversation key otherwise). Threaded so a
   * later report-back can be delivered INTO that same conversation rather than a
   * generic relay lane — which is what lets a gateway contact's reply reach the
   * ORIGINATING chat (and stay in its session) instead of vanishing. Optional:
   * omitted ⇒ the report-back falls back to the dedicated relay lane (prior
   * behaviour).
   */
  fromConversation?: string
  /** The initiator's real session id (`__sessionId`), so workspace-session
   *  report-backs continue the exact originating session. */
  fromSession?: string
  toWorkspace: WorkspaceId
  /** Per-conversation target: a WhatsApp JID / Telegram chat id. */
  toConversation?: string
  /**
   * Explicit target SESSION id (`ws:<target>-<uuid>`) for ANY workspace with
   * real sessions: assistant, code, telegram (via its bound chat conversation),
   * and WhatsApp MASTER sessions (`ws:whatsapp-<uuid>`). When set, the relay runs
   * in EXACTLY that session and its in-flight lock is keyed to it. Must exist and
   * belong to `toWorkspace`; otherwise the relay is declined. Absent ⇒ the
   * default routing (stable per-origin relay session for assistant/code, channel
   * lane for telegram, worker/master route for WhatsApp).
   */
  toSession?: string
  intent: string
  /**
   * Files handed to the target agent. Stated EXPLICITLY in the wrapped prompt
   * (absolute path + type + size) so the target never has to parse a path out of
   * prose — which is what made cross-workspace file sending unreliable.
   */
  files?: RelayFile[]
  /** Optional caller-supplied provenance; the service supplies a default. */
  provenance?: string
  /** When false, this relay is a one-shot NOTIFICATION (e.g. a target's reply
   *  routed back to the sender) — the service will NOT route a further reply
   *  back, so two agents can never ping-pong. Defaults to true (a request that
   *  gets an async reply-back). */
  expectReply?: boolean
  /**
   * Start a FRESH dedicated session on the target and return its id (reuse it
   * with `toSession` for follow-ups). Supported for assistant/code and WhatsApp
   * master sessions; ignored when `toSession` already names a session.
   */
  newProject?: boolean
}

export interface AgentCommResult {
  id: string
  status: AgentCommStatus
  response?: string
  error?: string
  /** The concrete target session this relay ran in (session-addressed relays). */
  sessionId?: string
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
  /** Discovery: real sessions of a workspace (WhatsApp = master sessions only). */
  listWorkspaceSessions?(
    workspace: WorkspaceId,
    limit?: number
  ): Promise<
    Array<{ id: string; title: string; createdAt: number; updatedAt: number; messageCount: number; active?: boolean; master?: boolean }>
  >
}

export interface ISessionService {
  list(limit: number): SessionEntry[]
  listState(): SessionStateEntry[]
  /**
   * Optional durable-ingestion hook (unified knowledge graph, §4).
   *
   * Invoked from the single durable write path (`persistMessage`) AFTER the
   * store write with the exact row persisted — session, role, full content and
   * meta. The composition root sets it post-construction so test doubles that
   * construct SessionService directly keep compiling (absent ⇒ no-op).
   *
   * The hook MUST never throw: it runs on the hot persistence path and any
   * error is swallowed by the caller. Ingestion itself is synchronous SQLite
   * (archive-first) so it cannot block the turn.
   */
  onPersistedTurn?: ((row: {
    sessionId: string
    role: 'user' | 'assistant' | 'system'
    content: string
    meta?: string
    /** The `messages.id` when the store assigned one (0/undefined otherwise). */
    messageId?: number
  }) => void) | null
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
  /**
   * The session CURRENTLY attached to a workspace (the one the UI is showing), or
   * undefined when the workspace has none yet.
   *
   * Distinct from {@link latestForWorkspace}, which is a persisted-recency query:
   * this is the live in-memory attachment that `session:created` and a restore
   * both update. ChatService uses it to scope a conversation to the session the
   * user is actually looking at, so two sessions in one workspace do not share a
   * single-flight slot (which made a prompt in a new session cancel the run in the
   * old one). Optional so lightweight session doubles remain valid.
   */
  activeFor?(workspace: WorkspaceId): string | undefined
  /**
   * The workspace that OWNS a session (probe 4 — adoption isolation gate).
   * Live record first, then the durable store; undefined when unknown.
   * Optional so lightweight session doubles remain valid.
   */
  workspaceForSession?(sessionId: string): WorkspaceId | undefined
  /** Persisted session assigned to a logical conversation key such as
   * `whatsapp#<jid>`. This is what preserves per-contact identity on restart. */
  sessionForConversation(key: string): string | undefined
  /** Latest logical conversation key bound to one session, or undefined. */
  conversationForSession?(sessionId: string): string | undefined
  /** Sessions bound under a conversation-key prefix for a workspace, newest activity first. */
  listConversationSessions?(workspace: WorkspaceId, keyPrefix: string): ConversationSessionBinding[]
  /** Update a session's base title (auto-title / master-session first message). */
  setTitle?(sessionId: string, title: string): void
  /** Assign a logical conversation key to one durable session. */
  bindConversation(key: string, sessionId: string, workspace: WorkspaceId): void
  messages(sessionId: string): SessionMessage[]
  create(workspace: WorkspaceId, opts?: NewSessionOptions): { sessionId: string }
  /** The subagent sessions launched by one master session, in dispatch order. */
  listChildren(parentSessionId: string, limit?: number): SessionEntry[]
  /**
   * The master session a SUBAGENT session belongs to, or undefined for a
   * top-level session. Callers use this to refuse the master-only side effects
   * (adopting a workspace's active session, wiping its live memory) for a child.
   */
  parentOf(sessionId: string): string | undefined
  /**
   * Ensure a session with a FIXED id exists (create if missing, hydrate from
   * the store if present) and mark it active. Used for permanent, resumable
   * conversations like the single voice session — unlike {@link create} it does
   * NOT emit `session:created` (so it won't reset a workspace's live memory).
   */
  ensure(sessionId: string, workspace: WorkspaceId, activate?: boolean): void
  /** Bind a running task to the session that should record its output. */
  bindTask(taskId: string, sessionId: string): void
  /** Mark a running task as originating from the hands-free voice island, so the
   *  assistant turns it persists carry a 'voice-island' source marker. Optional
   *  so it doubles as a feature-detect for services/mocks that predate it. */
  markVoiceIslandTask?(taskId: string): void
  /** The session a running task is bound to (undefined once the task ends). */
  sessionForTask(taskId: string): string | undefined
  /** Append a message to a session (persisted when a store is wired). `source`
   *  tags the turn's origin (e.g. 'voice-island') in its persisted meta.
   *  Returns the durable row reference when the row was written. */
  append(sessionId: string, message: ChatMessage, source?: string): MessageRef | undefined | void
  /**
   * Append a turn produced by the orchestrator for a running task, keyed by
   * taskId. Persists the FULL tool trail (assistant `toolUses`, compact
   * `toolResults`) into `messages.meta` so it survives a restart and reseeds
   * memory on restore. No-op when the task has no bound session. Returns the
   * durable row reference when the row was written.
   */
  appendForTask(taskId: string, message: ChatMessage, source?: string): MessageRef | undefined | void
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
  /**
   * Durable rename: sets the session's display override (`custom_title`) in
   * the store (when one is wired) and on the in-memory record, so a re-list
   * and the live status both show it. An empty title clears the override so
   * the stored title shows again. The stored `title` is NEVER rewritten — the
   * agent's auto-titling keeps working on it while the owner's rename
   * survives. Optional so lightweight session doubles remain valid.
   */
  renameSession?(sessionId: string, title: string): void
  /** Durable pin flag (`sessions.pinned`, store + in-memory record).
   *  Optional — see {@link renameSession}. */
  setSessionPinned?(sessionId: string, pinned: boolean): void
  /** Durable archive flag (`sessions.archived`, store + in-memory record).
   *  Optional — see {@link renameSession}. */
  setSessionArchived?(sessionId: string, archived: boolean): void
  /** Clear a session's transcript (all messages) while KEEPING the session row
   *  and its conversation binding. Used to roll a reused single-session channel
   *  (Telegram) to a fresh conversation without spawning a new session id. */
  clearTranscript(sessionId: string): void
  /**
   * Truncate a session's transcript to the first `index` messages — removing the
   * message at `index` and everything after it — keeping the session row and its
   * binding. Emits `session:history` with the surviving prefix and returns it.
   * The durable half of a conversation revert. Optional so lightweight session
   * doubles remain valid.
   */
  truncateAfter?(sessionId: string, index: number): SessionMessage[]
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
/**
 * Options for {@link ISessionService.create}.
 *
 * Passing `parentSessionId` makes the new session a SUBAGENT session: it is
 * excluded from the sidebar list, from `latestForWorkspace`, and from the
 * workspace's single "active session" slot, and its creation is announced on
 * `session:childCreated` rather than the context-wiping `session:created`.
 */
export interface ConversationSessionBinding {
  conversationKey: string
  sessionId: string
  workspace: WorkspaceId
  updatedAt: number
  messageCount: number
  lastActivityAt: number
  session: SessionEntry
}

export interface NewSessionOptions {
  parentSessionId?: string
  /** The subagent's id within its run. */
  agentId?: string
  /** The subagent's role label, shown in the drill-in breadcrumb. */
  agentRole?: string
  /** Initial title. Defaults to 'New session'. */
  title?: string
}

export interface SessionPersistence {
  insertSession(s: {
    id: string
    title: string
    workspace: WorkspaceId
    createdAt: number
    /** Set only for a subagent's nested session (see SessionEntry.parentSessionId). */
    parentSessionId?: string
    agentId?: string
    agentRole?: string
  }): void
  /** TOP-LEVEL sessions only — child (subagent) sessions are excluded. */
  listRecent(limit: number): SessionEntry[]
  /** The subagent sessions launched by one master session, in dispatch order. */
  listChildren(parentSessionId: string, limit?: number): SessionEntry[]
  /** Ids of every child session, so deleting a master can cascade. */
  childIds(parentSessionId: string): string[]
  /** Most recent session id for a workspace (targeted query, or undefined). */
  latestForWorkspace(workspace: WorkspaceId): string | undefined
  /** Durable logical-conversation lookup (for per-contact/channel continuity). */
  sessionForConversation(key: string): string | undefined
  /** Latest logical conversation key bound to one session, or undefined. */
  conversationForSession?(sessionId: string): string | undefined
  /** Sessions bound under a conversation-key prefix for a workspace, newest activity first. */
  listConversationSessions?(workspace: WorkspaceId, keyPrefix: string): ConversationSessionBinding[]
  /** Update a session's base title. */
  setTitle?(sessionId: string, title: string): void
  /** Atomically create or replace a logical-conversation binding. */
  bindConversation(key: string, sessionId: string, workspace: WorkspaceId): void
  getSession(id: string): SessionEntry | undefined
  /** Persist one transcript row. Returns its `messages.id` when the store knows it. */
  insertMessage(m: { sessionId: string; role: 'user' | 'assistant' | 'system'; content: string; meta?: string }): number | void
  listMessages(sessionId: string): SessionMessage[]
  /** Delete a session and all its messages. */
  deleteSession(id: string): void
  /**
   * Set the display-only rename (`sessions.custom_title`). `null` clears the
   * override. Never touches `title` itself. Optional so simpler store doubles
   * remain valid (see `deleteMessagesFromEnd?`).
   */
  renameSession?(id: string, customTitle: string | null): void
  /** Set the pin flag (`sessions.pinned`, 1/0). Optional — see above. */
  setSessionPinned?(id: string, pinned: boolean): void
  /** Set the archive flag (`sessions.archived`, 1/0). Optional — see above. */
  setSessionArchived?(id: string, archived: boolean): void
  /** Delete all messages for a session but KEEP the session row (fresh
   *  transcript for a reused single-session channel). */
  clearMessages(sessionId: string): void
  /** Delete the newest `count` messages of a session (conversation revert),
   *  keeping the older prefix + the session row. Optional so simpler store
   *  doubles remain valid. */
  deleteMessagesFromEnd?(sessionId: string, count: number): void
  upsertUsage(d: { sessionId: string; inputTokens: number; outputTokens: number; costUsd?: number }): void
  /** Append a usage delta to the ledger, stamped with workspace + time (and,
   *  when known, the model + provider-conditional cached/reasoning tokens +
   *  response latency), so totals can be bucketed by month, workspace, and
   *  model. The extra fields are OPTIONAL — a caller that omits them records a
   *  base row exactly as before. */
  recordUsageEvent(d: {
    sessionId: string
    estimated?: boolean
    workspace: WorkspaceId
    inputTokens: number
    outputTokens: number
    costUsd?: number
    model?: string
    cachedTokens?: number
    reasoningTokens?: number
    latencyMs?: number
    /** `compaction` tags the summarizer's own call (excluded from last-turn reads). */
    purpose?: 'compaction' | 'narration'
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
   * The explicit Stop: silence the voice and drop the current spoken turn (and a
   * between-turn update in progress). Background tasks keep running.
   */
  bargeIn(): void
  /**
   * The renderer's voice-activity detector: the owner started / stopped talking.
   * Arrives before the utterance is transcribed, so a reply can be held rather
   * than spoken over them, and the assistant's own voice stops when they cut in.
   */
  activity(event: VoiceActivity): void
  /**
   * The app switched to the island. Auto-greet (a real spoken agent turn) and
   * then enter wake-word listening. By default, ambient non-wake utterances are
   * dropped; when continuousListen is enabled, real non-wake utterances may be
   * queued silently and only sent when the wake word is heard.
   */
  enterIslandMode(originWorkspace?: WorkspaceId): void
  /**
   * The renderer reports that TTS playback has fully drained (bot is silent).
   * Gates hands-free follow-up mic capture so it never opens while the bot's
   * own voice is still audible (which would self-capture as a phantom turn).
   */
  onPlaybackIdle(): void
  state(): VoiceState
  /** Selectable TTS voices for the active engine (for Settings). */
  listVoices(): VoiceOption[]
  /** Runtime discovery of installed engines + their voices (drives Settings). */
  catalog(): Promise<VoiceEngineInfo[]>
  /** Synthesize a demo line for a voice → data-URL, or null if unavailable. */
  preview(voice: string): Promise<string | null>
  /** Probe the remote cloud TTS server (models/voices/defaults) for Settings. */
  probeCloud(): Promise<CloudTtsProbe>
  /** Apply a runtime change (e.g. switch the active model) to the remote server. */
  applyCloud(patch: CloudServerConfigPatch): Promise<CloudTtsProbe>
}

/** Telegram bot bridge lifecycle. */
export interface ITelegramService {
  start(): Promise<void>
  stop(): Promise<void>
  reconfigure(): Promise<void>
}

/**
 * WhatsApp workspace connector (backed by the supervised whatsapp-mcp Go bridge
 * / whatsmeow). Owns device pairing, contact sync, per-JID isolated sessions
 * routed through the shared Agent Core, and the live UI state (status / QR /
 * contacts) pushed over the bus.
 */
export interface IWhatsAppService {
  start(): Promise<void>
  stop(): Promise<void>
  reconfigure(): Promise<void>
  /** Begin or resume pairing (emits a QR on the bus when needed). */
  connect(): Promise<void>
  /** Unlink and clear stored credentials. */
  disconnect(): Promise<void>
  state(): WhatsAppState
  contacts(): WhatsAppContact[]
  /** Persisted message history for a single thread (oldest → newest). */
  messages(jid: string): WhatsAppMessage[] | Promise<WhatsAppMessage[]>
  /**
   * Full re-sync (contacts + history + transcripts) from the on-disk synced
   * store. Works connected AND offline, so the UI refresh button and agents
   * can force the workspace current on demand. Reports what changed.
   */
  syncNow(): Promise<{ contacts: number; freshMessages: number; transcripts: number }>
  /** Decrypt + download one message's media for inline viewing in the workspace;
   *  null when unavailable (not connected, too large, or no such media). */
  downloadMedia(jid: string, waId: string): Promise<WhatsAppMediaBlob | null>
  setPaused(jid: string, paused: boolean): void
  setAutoReply(on: boolean): void
  /**
   * Owner-only observability of the LAST agent turn for this conversation: the
   * tools it called, their outcome/size, the local token estimate, and the
   * external gate the turn ran under. Never message bodies / tool arguments /
   * result text. Empty probe when no turn has run yet.
   */
  getProbe(jid: string): WhatsAppTurnProbe
  /**
   * Is this chat's media message saved in Codexa (`ukg_assets`)? Backs the
   * renderer's 'Saved in Codexa' badge (`whatsapp:media-saved`, Item 4 (b)).
   * Chat-scoped: a waId from another chat never reads as saved here. Optional
   * so existing doubles keep compiling; the IPC handler answers false when
   * absent.
   */
  isMediaSaved?(jid: string, waId: string): Promise<boolean>
}

/**
 * Durable persistence for Telegram's relay outbox — the messages that already
 * exhausted their retries and are waiting out a Telegram outage. Mirrors the
 * WhatsApp durable outbox (in-memory was the documented F-12 gap: a restart
 * mid-outage silently dropped queued replies). Null = in-memory only.
 */
export interface TelegramPersistence {
  /** Pending replies grouped by chat id, in FIFO order. */
  listOutbound(): Array<{ chatId: string; texts: string[] }>
  /** Replace one chat's durable pending-reply queue atomically. */
  replaceOutbound(chatId: string, texts: string[]): void
}

/**
 * Persistence seam for the WhatsApp workspace. The composition root builds an
 * adapter over {@link WhatsAppRepository} and injects it so the bridge stays
 * decoupled from concrete repository classes. Null = in-memory only.
 */
export interface WhatsAppPersistence {
  upsertContact(c: WhatsAppContact): void
  listContacts(): WhatsAppContact[]
  /** Insert a message; returns true when a NEW row was written. `waId` (the
   *  WhatsApp message id) dedups inbound + offline/history-synced messages so a
   *  re-sync never duplicates the log or re-triggers a reply. */
  insertMessage(m: WhatsAppMessage, waId?: string | null): boolean
  /**
   * Record one sender's CURRENT reaction to a message in this chat (upsert by
   * (message_id, sender)). Optional; absent ⇒ reactions live in memory only
   * for this store (the bridge still records them live, they just do not
   * survive a restart).
   */
  upsertReaction?(messageId: string, chatJid: string, sender: string, emoji: string, timestamp: number): void
  /** Remove one sender's reaction (an empty emoji on the wire). Optional — see above. */
  removeReaction?(messageId: string, sender: string): void
  /** Stored reactions for one chat, aggregated per (message, emoji). Optional — see above. */
  listReactions?(jid: string): Array<{ messageId: string; emoji: string; count: number }>
  /**
   * Fill a row's quote ONLY when it has none (the backfill path: a row first
   * written before quotes gains the quote the synced store holds). Returns
   * true when a row was actually updated. Optional — see above.
   */
  updateMessageQuote?(jid: string, waId: string, quoted: NonNullable<WhatsAppMessage['quoted']>): boolean
  listMessages(jid: string): WhatsAppMessage[]
  /**
   * Per-thread anchors (oldest stored message id + thread depth), newest-active
   * thread first, for WhatsApp's ON-DEMAND history sync. WhatsApp pushes its
   * bulk history bundle only once at link time, so a restart must REQUEST older
   * messages per chat, anchored on the oldest message we already hold.
   */
  historyAnchors(limit: number): Array<{ jid: string; waId: string; fromMe: boolean; createdAt: number; count: number }>
  /** WhatsApp proxy (R1d): full sender JIDs observed per wa_id, newest first.
   *  Optional; absent ⇒ the bridge degrades to its liveSightings map built at boot
   *  from nothing, and restart attribution falls back to written-time sender_jid
   *  alone (still exact for post-v28 rows — this exists to accelerate legacy rows). */
  senderSightings?(limit: number): Array<{ waId: string; senderJid: string }>
  /** Capture high-water (optional — absent ⇒ capture always runs, no skip). */
  getCaptureCursor?(jid: string): { jid: string; lastWaId: string | null; lastTs: number } | null
  /** Advance the capture high-water after a turn has been offered to capture. */
  advanceCaptureCursor?(jid: string, lastWaId: string | null, lastTs: number): void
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
  listDeadLetters(): WhatsAppDeadLetter[]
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
  record(rec: AgentCommRecord): void
  /** Most recent relay records, NEWEST FIRST — used to seed the in-memory ring
   *  on startup so the network log survives a restart. */
  recent(limit: number): AgentCommRecord[]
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
/** One row of the WhatsApp per-thread message log (for KG extraction). */
export interface KgSourceWhatsAppMessage {
  id: number
  jid: string
  direction: string
  text: string
  createdAt: number
  waId?: string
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
  /**
   * Reinforce an existing node. `ownerPrivate: true` RATCHETS the node private;
   * `false`/omitted leaves the stored privacy untouched. Privacy is monotonic —
   * reinforcement can never make a private node public.
   */
  reinforceNode(
    id: string,
    opts?: {
      confidence?: number
      summary?: string
      props?: Record<string, unknown>
      ownerPrivate?: boolean
      /** Distinct new sources this reinforcement adds (drives corroboration). */
      evidence?: number
      /** True only when this reinforcement CONFIRMED the fact against a source —
       *  the sole thing that advances `verified_at`. A no-op re-mirror passes
       *  false, which is what keeps staleness meaningful. */
      verified?: boolean
    }
  ): void
  /** Temporal supersession — mark a live node invalidated (kept for history).
   *  `supersededBy` records WHICH node replaced it, so the successor stays
   *  discoverable instead of the old fact simply vanishing from every query. */
  invalidateNode(id: string, supersededBy?: string): void
  invalidateScope?(scope: string): number
  /** Sweep-invalidate every live node + edge whose scope equals `scope` (the
   *  forget-contact path) and reset its extraction cursor. Returns the number of
   *  nodes invalidated. Optional so lightweight doubles still satisfy the type. */
  invalidateScope?(scope: string): number
  findByProp(type: string, field: string, value: string): KgNode | undefined
  findByNormName(type: string, norm: string, scope?: string): KgNode | undefined
  getNode(id: string): KgNode | undefined
  insertEdge(draft: KgEdgeDraft): string
  reinforceEdge(id: string, opts?: { confidence?: number; evidence?: number; verified?: boolean }): void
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
  /**
   * Exact count of live (non-invalidated) nodes in ONE exact scope — the
   * per-chat knowledge count (`whatsapp#<jid>`) the WhatsApp Memory panel
   * shows (Item 4 (a)). Optional so lighter persistence doubles keep
   * compiling (absent ⇒ the service reports null and the panel keeps '—').
   */
  countForScope?(scope: string): number
  // retrieval for the agent context block
  retrieve(scopes: string[], allowPrivate: boolean, limit: number, types?: string[], scopePrefixes?: string[]): KgNode[]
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
  /**
   * WhatsApp per-thread messages after a row id (for the WhatsApp KG cursor,
   * §8 E1). Bounded; empty when the table is missing. Optional so lighter
   * persistence doubles keep compiling (absent ⇒ WhatsApp corpus linking
   * degrades to session transcripts only).
   */
  whatsappMessagesAfter?(afterId: number, limit: number): KgSourceWhatsAppMessage[]
}

/**
 * One search hit with the query-relevance the ranker computed for it.
 *
 * `relevance` is the node's similarity to the QUERY in [0,1] — the greater of
 * its lexical token overlap and (when a vector exists) its cosine similarity —
 * NOT the fused salience/recency score. It is the signal a cross-store ranker
 * (the gateway) needs to compare a graph hit against a recipe or a profile row
 * on one scale; every node returned has already cleared the relevance floor, so
 * `relevance` is always > 0.
 */
export interface KgSearchHit {
  node: KgNode
  relevance: number
}

/** Options for {@link IKnowledgeService.searchSemantic}. */
export interface KnowledgeSearchOptions {
  /** Max nodes to return (clamped by the implementation). */
  limit?: number
  /** Restrict to these node types (person/project/decision/fact/…). */
  types?: string[]
  /** Owner surface — may read owner-private nodes. Defaults to false (external). */
  allowPrivate?: boolean
  /** The calling workspace, used to scope retrieval when not cross-workspace. */
  workspace?: WorkspaceId
  /**
   * The calling CONVERSATION scope (`whatsapp#<jid>`, `code#<sessionId>`, …).
   * Only consulted for an EXTERNAL surface, where it is the one extra scope that
   * surface may read besides its own workspace — so a contact recalls its own
   * thread without gaining a `whatsapp#` prefix match over every OTHER contact.
   */
  scope?: string
  /**
   * Search every OWNER workspace rather than just `workspace`. Defaults to
   * `allowPrivate`, i.e. on by default for owner surfaces and never for an
   * external contact surface (which must not see other workspaces at all).
   */
  crossWorkspace?: boolean
}

/** Options for the direct-id read {@link IKnowledgeService.node}. */
export interface KnowledgeReadOptions {
  /**
   * The calling workspace. Supply it for any UNTRUSTED caller (an agent tool):
   * an EXTERNAL surface is then confined to its own scopes, matching the SQL
   * boundary `searchSemantic` enforces, so a direct-id lookup can't be used to
   * step around scope gating. Omit ONLY for owner-side callers (the Knowledge
   * inspector over IPC), which read the graph unrestricted.
   */
  workspace?: WorkspaceId
  /**
   * The calling CONVERSATION scope (`whatsapp#<jid>`, …) for an EXTERNAL
   * caller. When supplied, the direct-id read admits ONLY nodes whose scope is
   * exactly this or the bare workspace — never a `whatsapp#` prefix match over
   * every other contact's nodes. Omit only when the caller genuinely has no
   * conversation identity; every production agent-tool caller threads its
   * scope (see KnowledgeTools), so a scope-less external read is a
   * misconfiguration, not a supported path.
   */
  scope?: string
}

export interface IKnowledgeService {
  /** Filtered slice of the graph + aggregate stats (for the Knowledge page). */
  graph(filter: KgFilter): { graph: KgGraph; stats: KgStats }
  /**
   * Live node count for ONE exact scope (`whatsapp#<jid>`) — the WhatsApp
   * Memory panel's per-chat count (Item 4 (a)). Null when the store cannot
   * count. Optional so a service/double that predates it still satisfies the
   * contract.
   */
  countForScope?(scope: string): number | null
  /**
   * One node with edges, provenance and neighbors (inspector panel).
   *
   * Returns null when the node does not exist OR is not visible to
   * `opts.workspace` — indistinguishable on purpose, so an external surface
   * cannot probe for the existence of the owner's nodes by id.
   */
  node(id: string, opts?: KnowledgeReadOptions): KgNodeDetail | null
  /** FTS/LIKE node search. */
  search(query: string, filter?: KgFilter): KgNode[]
  /**
   * HYBRID (lexical + LOCAL-semantic) retrieval over the whole graph — the
   * agent-facing RAG entry point behind `search_knowledge`.
   *
   * Differs from {@link search} in three ways that matter for recall:
   *   1. it re-ranks with a LOCAL embedding of `query`, so a node worded
   *      differently from the question still surfaces (FTS alone misses it);
   *   2. it searches ACROSS WORKSPACES by default on owner surfaces, so "what
   *      have I done about X" spans assistant/code/telegram rather than
   *      only the current one; and
   *   3. it opportunistically fills the local vector cache for what it read, so
   *      the index builds itself from real queries.
   *
   * Async because embedding the query is async. Degrades to pure lexical when
   * semantic recall is disabled or the local model is unavailable — never throws.
   */
  searchSemantic(query: string, opts?: KnowledgeSearchOptions): Promise<KgNode[]>
  /**
   * As {@link searchSemantic}, but each hit carries its query-relevance so a
   * cross-store caller (the gateway) can rank graph nodes against other tiers by
   * actual relevance instead of falling back to frequency. Same pipeline, same
   * floor, same order — it just does not discard the score. Optional so a
   * store/double that predates it still satisfies the contract (callers feature-
   * detect and fall back to `searchSemantic`).
   */
  searchSemanticScored?(query: string, opts?: KnowledgeSearchOptions): Promise<KgSearchHit[]>
  /**
   * Re-verify or refute ONE fact — the write half of evidence-grounded recall.
   * `confirmed` resets its decay clock and records the check as provenance;
   * `refuted` supersedes it (kept as history, dropped from live recall).
   * OWNER surfaces only — a contact must never be able to poison owner memory.
   * Optional so a store/double that predates it still satisfies the contract.
   */
  verify?(
    id: string,
    outcome: 'confirmed' | 'refuted',
    opts?: { workspace?: WorkspaceId; note?: string; supersededBy?: string }
  ): { ok: boolean; detail: string }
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
  /**
   * Invalidate every live node/edge whose scope equals `scope` — the
   * "forget this person" teardown. Keeps history (nothing is deleted), nodes
   * are marked `invalidated_at`/`valid_to` so retrieval stops surfacing them,
   * and the `kg_extract_state` cursor for the scope is reset.
   * Returns the number of nodes invalidated.
   *
   * OWNER surfaces only — a contact must never be able to use this to erase
   * someone else's data. Optional so existing doubles satisfy the contract.
   */
  forgetScope?(scope: string): number
}

// ── Knowledge gateway (ONE door over every memory store) ─────────────────────
/** The memory stores the gateway can recall from. */
export type RecallStore = 'knowledge' | 'experience' | 'recipe' | 'profile'

/** One recalled item, normalized across stores and decorated with evidence. */
export interface RecallItem {
  store: RecallStore
  /** Stable handle: KG node id, episode id, recipe name, or profile stem. */
  ref: string
  name: string
  summary?: string
  /**
   * Sub-classification within the store — the graph node type (`tool`, `person`,
   * `decision`, …), or the profile dimension (`command` / `coding_style`). Absent
   * where the store has only one kind of thing.
   */
  kind?: string
  /** Fused relevance in [0,1] — COMPARABLE across stores (see fuse.ts). */
  score: number
  /** Rendered evidence suffix, e.g. `(id: n1 · conf 0.60 · stale 18d · ×3)`. */
  evidence: string
  /** True when `knowledge_neighbors(ref)` can expand this item (KG nodes only). */
  followable: boolean
  /** Other stores that held the SAME item, collapsed into this one by dedup. */
  alsoIn?: RecallStore[]
}

export interface RecallOptions {
  /** Calling surface. Decides owner-vs-external scoping. Absent ⇒ fails CLOSED. */
  workspace?: WorkspaceId
  /** Calling conversation scope (`whatsapp#<jid>`) — the extra scope an EXTERNAL
   *  surface may read besides its own workspace. */
  scope?: string
  /** Max items returned (default 8, max 20). */
  limit?: number
  /** Restrict the knowledge-graph leg to these node types. */
  types?: string[]
  /** Restrict the fan-out to these stores (default: all available). */
  stores?: RecallStore[]
}

export interface RecallResult {
  query: string
  items: RecallItem[]
  /** Stores that were queried and legitimately held nothing relevant. */
  emptyStores: RecallStore[]
  /**
   * Stores that could NOT be consulted — not wired, no database, or not readable
   * by this surface. Reported separately from `emptyStores` because "I looked and
   * found nothing" and "I could not look" must never be conflated: the first is
   * evidence of absence, the second is absence of evidence.
   */
  unavailableStores: RecallStore[]
}

/**
 * The ONE retrieval door over every memory tier — knowledge graph, episodic
 * experience, procedural recipes and the long-term profile — fused into a single
 * ranked, evidence-decorated result set.
 */
export interface IKnowledgeGateway {
  recall(query: string, opts?: RecallOptions): Promise<RecallResult>
}

// ── Knowledge fabric (LightRAG + Qdrant behind the gateway) ──────────────────

/**
 * A Qdrant sparse vector (parallel dims + weights). Inlined here — structurally
 * identical to `SparseVector` in knowledge/fabric/sparse.ts — so this root
 * contract file stays free of a dependency on a concrete impl module.
 */
export interface FabricSparseVector {
  indices: number[]
  values: number[]
}

/**
 * ONE document ingested into the fabric (mirrored to Qdrant + LightRAG, alongside
 * the SQLite graph). Carries the temporal + session + workspace + provenance
 * structure that makes a later retrieval MEANINGFUL and auditable rather than a
 * bare string match — which is the whole point of "structure the data so recall
 * is useful".
 */
export interface IngestDoc {
  /** Stable upsert key (a KG node id, `msg:<id>`, `doc:<path>`, …). */
  id: string
  /** The text that is embedded (dense), hashed (sparse) and graph-extracted. */
  text: string
  /** Short human label rendered in results. */
  title?: string
  /** Entity/node type when this mirrors a KG node (person/decision/file/…). */
  type?: string
  /** Owner surface + conversation scope — the retrieval scope gate keys on these. */
  workspace?: WorkspaceId
  scope?: string
  /** Session/conversation of origin (the session link). */
  sessionId?: string
  /** When it happened / was learned (ms) and when last confirmed (ms). */
  createdAt?: number
  verifiedAt?: number
  /** Owner-private ⇒ never returned to an external surface. */
  ownerPrivate?: boolean
  /** Compact provenance (source kind/ref) for the audit line. */
  provenance?: string
  /**
   * The document's identity inside LightRAG (its `file_source`). LightRAG dedups
   * on the BASENAME of this value and answers 409 for a name it already holds,
   * so it must be unique per document and filename-safe. Derived from `id` when
   * absent (see `lightRagFileSource`).
   */
  fileSource?: string
}

/** Result of one graph (LightRAG) insert — a classification, never a throw, so
 *  the ingestor can advance, skip, or back off precisely. */
export type GraphInsertOutcome =
  /** Accepted into LightRAG's pipeline. */
  | { status: 'inserted' }
  /** LightRAG already holds this document — idempotent success. */
  | { status: 'duplicate' }
  /** Permanently refused (bad payload / unsafe source): skip it, never retry. */
  | { status: 'rejected'; reason: string }
  /** Backpressure (pipeline busy / queue full): retry later, do not advance. */
  | { status: 'busy'; reason: string; retryAfterMs?: number }
  /** Server down / unreachable / erroring: back off, do not advance. */
  | { status: 'unavailable'; reason: string }
  /** Graph ingestion is switched off or not configured. */
  | { status: 'disabled' }

/** Result of one vector-leg (embed + Qdrant upsert) batch. */
export type VectorIndexOutcome =
  | { status: 'indexed'; count: number }
  /** Nothing to do / leg not configured (semantic recall off, no Qdrant). */
  | { status: 'disabled' }
  /** Embedder or Qdrant not usable right now: back off, do not advance. */
  | { status: 'unavailable'; reason: string }

/** Health of one external fabric backend (Knowledge UI + diagnostics). */
export type FabricBackendStatus = FabricBackendHealth

/** Progress of the conversation → fabric ingestor. */
export type FabricIngestStatus = FabricIngestHealth

/** Everything the Knowledge view needs to explain the RAG stack's health. */
export type KnowledgeFabricStatus = KnowledgeHealth

/** Which backend surfaced a hit — carried on the hit so the fabric never has to
 *  widen the gateway's `RecallStore` union. */
export type FabricBackend = 'graphrag' | 'vector' | 'sqlite'

/** One fused retrieval hit, normalized across all three backends. */
export interface FabricHit {
  id: string
  title: string
  snippet?: string
  backend: FabricBackend
  /** Fused relevance in [0,1] (RRF / normalized). */
  score: number
  type?: string
  workspace?: WorkspaceId
  scope?: string
  sessionId?: string
  /** When the underlying fact was learned/updated (ms). */
  when?: number
  provenance?: string
}

export interface FabricRetrieveOptions {
  workspace?: WorkspaceId
  scope?: string
  limit?: number
  types?: string[]
  /** Owner surface ⇒ may read owner-private + span workspaces. Fails CLOSED. */
  allowPrivate?: boolean
}

export interface FabricRetrieveResult {
  query: string
  hits: FabricHit[]
  /** LightRAG's synthesized graph-aware answer (empty when unavailable). */
  answer?: string
  /** Backends consulted vs. not-reachable this call (never conflated). */
  consulted: FabricBackend[]
  unavailable: FabricBackend[]
}

/**
 * Local Qdrant hybrid-vector backend (dense + sparse, RRF fusion). Every method
 * degrades to a no-op/empty when Qdrant is disabled or unreachable, so a missing
 * server never breaks retrieval — it falls back to the SQLite graph.
 */
export interface IQdrantBackend {
  /** Ready + reachable per the last probe (cheap cached flag). */
  available(): boolean
  /** Connect + ensure the collection exists. Idempotent; false when unavailable. */
  ensureReady(): Promise<boolean>
  /** Upsert points (batched). Resolves `{ok:false}` — never throws — so the
   *  caller knows whether the content actually landed. */
  upsert(points: Array<{ doc: IngestDoc; dense: Float32Array; sparse: FabricSparseVector }>): Promise<{ ok: boolean; reason?: string } | void>
  search(opts: {
    dense?: Float32Array
    sparse?: FabricSparseVector
    limit: number
    scopes?: string[]
    scopePrefixes?: string[]
    types?: string[]
    allowPrivate?: boolean
  }): Promise<FabricHit[]>
  delete(ids: string[]): Promise<void>
  /** Health snapshot (optional so test doubles need not implement it). */
  status?(): FabricBackendStatus
  dispose(): void
}

/**
 * LightRAG graph-RAG backend (a managed Python sidecar over local REST). Degrades
 * to a no-op/empty when the server is not installed or not reachable.
 */
export interface ILightRagBackend {
  available(): boolean
  ensureReady(): Promise<boolean>
  /** Insert one document. Classifies the result instead of throwing (a legacy
   *  implementation resolving `void` is treated as `inserted`). */
  insert(doc: IngestDoc): Promise<GraphInsertOutcome | void>
  query(text: string, opts?: { mode?: string; onlyContext?: boolean }): Promise<{ answer: string; hits: FabricHit[] }>
  /** Health snapshot (optional so test doubles need not implement it). */
  status?(): FabricBackendStatus
  dispose(): void
}

/**
 * THE KNOWLEDGE FABRIC — triple-write ingest + fused hybrid retrieval over
 * LightRAG (graph relationships) + Qdrant (dense+sparse vectors) + the SQLite
 * knowledge graph (durable evidence/provenance + offline fallback).
 *
 * `enabled()` is the owner's switch. Nothing in production calls `retrieve()`
 * yet — the agent's knowledge door is `search_knowledge`, which reads the
 * SQLite graph. The fabric is therefore ingest-only today: it keeps Qdrant
 * (free, local embeddings) fed for when a query door is wired, while the
 * LightRAG graph leg (costly, runs on the connected model) is opt-in via
 * `knowledgeFabric.lightrag.ingest`. Ingest is split into two independent
 * LEGS (vector / graph) with classified outcomes, so the ingestor can
 * advance, skip, or back off each one separately.
 */
export interface IKnowledgeFabric {
  enabled(): boolean
  /** The vector leg can run (fabric on + Qdrant configured + semantic recall on). */
  vectorIngestEnabled(): boolean
  /** The graph leg can run (fabric on + LightRAG configured + `lightrag.ingest`). */
  graphIngestEnabled(): boolean
  /** Vector leg: embed (background priority) + upsert into Qdrant. Never throws. */
  indexVectors(docs: IngestDoc[]): Promise<VectorIndexOutcome>
  /** Graph leg: one LightRAG insert, classified. Never throws. */
  insertGraph(doc: IngestDoc): Promise<GraphInsertOutcome>
  /** Fused hybrid retrieval with datetime/session/workspace/provenance per hit. */
  retrieve(query: string, opts?: FabricRetrieveOptions): Promise<FabricRetrieveResult>
  /** Health of the whole stack (optional so test doubles need not implement it). */
  status?(): KnowledgeFabricStatus
  dispose(): void
}

/** The conversation → fabric ingestor, as seen by IPC/diagnostics. */
export interface IKnowledgeFabricIngestor {
  status(): FabricIngestStatus
  /** Clear any backoff and run a pass now (the Knowledge view's "Retry now"). */
  retryNow(): Promise<void>
}

/**
 * Loopback OpenAI-compatible bridge that exposes Codexa's OWN connected LLM
 * (`/v1/chat/completions` → ProviderService) and LOCAL embedding model
 * (`/v1/embeddings` → EmbeddingService) to the LightRAG sidecar — so LightRAG's
 * graph extraction + query synthesis run on Codexa's provider and its vectors on
 * Codexa's local embedder, instead of a separate Ollama/OpenAI. Bound to
 * 127.0.0.1 and gated by a per-session bearer token handed only to the sidecar.
 */
export interface IKnowledgeFabricBridge {
  /** Start the loopback server (idempotent). Returns its base URL + bearer token,
   *  or null when it cannot start or there is no usable provider. */
  ensureStarted(): Promise<{ baseUrl: string; token: string } | null>
  dispose(): void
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
  embed(texts: string[], opts?: EmbedOptions): Promise<Float32Array[] | null>
  /** SYNC lookup of cached vectors by key ("<kind>:<id>"); missing keys absent. */
  getVectors(keys: string[]): Map<string, Float32Array>
  /**
   * SCOPE-GATED scan of cached vectors — the vector-FIRST retrieval branch.
   * Lets a semantically-matching item be FOUND rather than merely re-ranked,
   * which is what embeddings are for. Returns an empty map when semantic recall
   * is off, or when the caller supplies no scope (fails closed).
   * Optional so an older implementation still satisfies the interface.
   */
  scopedVectors?(
    scopes: readonly string[],
    prefixes?: readonly string[],
    limit?: number,
    /** Restrict the scan to one kind of vector (e.g. `kg:`) so other kinds
     *  sharing the table cannot crowd it out of the scan window. */
    keyPrefix?: string
  ): Map<string, Float32Array>
  /** Embed + persist vectors for uncached/changed items (bounded; background). */
  cacheVectors(items: Array<{ key: string; scope: string; text: string }>): Promise<void>
  /** Current health (optional so test doubles need not implement it). */
  status?(): EmbeddingStatus
  /** Start the local model ahead of the first query (best-effort). */
  warm?(): void
  /** Tear down the local model worker. */
  dispose(): void
}

/** Who is waiting on an embedding (see LocalEmbedder): a user turn
 *  (`interactive`, always served first) or indexing (`background`). */
export type EmbedPriority = 'interactive' | 'background'

export interface EmbedOptions {
  /** Defaults to `background`. Query-time embeddings must pass `interactive`. */
  priority?: EmbedPriority
  /** Abort a request that has not produced vectors yet (a queued request is
   *  dropped before it ever reaches the worker). */
  signal?: AbortSignal
}

/** Health of the local semantic-recall stack (diagnostics + Knowledge UI).
 *  The DTO lives in `@shared/ipc` so the renderer and main cannot drift. */
export type EmbeddingStatus = EmbeddingHealth

/**
 * Persistence seam for the embedding vector cache (built over
 * EmbeddingRepository at the composition root). Null ⇒ no database ⇒ the
 * embedding service stays inert.
 */
export interface EmbeddingPersistence {
  getMany(keys: string[], model: string): Map<string, { vec: Float32Array; textHash: string | null }>
  upsert(entry: { key: string; scope: string; model: string; vec: Float32Array; textHash: string }): void
  /** Batched write in one transaction (optional; callers fall back to `upsert`). */
  upsertMany?(entries: Array<{ key: string; scope: string; model: string; vec: Float32Array; textHash: string }>): void
  /** Row count for diagnostics (optional). */
  count?(): number
  /** SCOPE-GATED vector scan for the vector-first retrieval branch. Optional so
   *  a store/double predating it still satisfies the contract. */
  allForScopes?(
    model: string,
    scopes: readonly string[],
    prefixes?: readonly string[],
    limit?: number,
    keyPrefix?: string
  ): Map<string, { vec: Float32Array; textHash: string | null }>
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

// ── Files / terminal / apps ──────────────────────────────────────────────────
export interface IFileService {
  read(path: string): Promise<string>
  write(path: string, content: string): Promise<void>
  createDirectory(path: string): Promise<void>
  delete(path: string): Promise<void>
  tree(root: string): Promise<FileNode[]>
  /** List ONE directory (the lazy explorer's read). */
  listDir(path: string, opts?: { offset?: number; limit?: number }): Promise<DirListing>
  /** Read a media file (image/video/audio) as bytes, for the workspace preview. */
  readMedia(path: string, kind: MediaKind): Promise<{ bytes: Uint8Array; mime: string; size: number }>
  /** Copy a file or directory (recursively) to a new path. */
  copy(from: string, to: string): Promise<void>
  /** Rename/move a file or directory; refuses to overwrite an existing target. */
  rename(from: string, to: string): Promise<void>
}

/** Watches a project root for changes made outside the app's own file tools. */
export interface IFileWatcher {
  /** Start watching a root (idempotent). */
  watch(root: string): void
  /** Stop watching a root. */
  unwatch(root: string): void
  /** Stop every watcher (app shutdown). */
  dispose(): void
}

/**
 * Terminal sessions backed by a real PTY.
 *
 * Every method that DRIVES a terminal takes the `webContents.id` of the calling
 * window. A PTY belongs to the window that created it: these shells intentionally
 * inherit the user's full environment (they are the human's shell, so
 * `scrubSecretEnv` is deliberately not applied), and without an owner check
 * `terminal:input` let any window — or any script running in one — execute
 * commands in another window's shell, while `terminal:data` broadcast that
 * shell's output to all of them.
 */
export interface ITerminalService {
  create(cwd?: string, ownerId?: number): { id: string }
  input(id: string, data: string, ownerId?: number): void
  resize(id: string, cols: number, rows: number, ownerId?: number): void
  kill(id: string, ownerId?: number): void
  killAll(): void
  /** `webContents.id` of the owning window, for point-to-point output routing. */
  ownerOf?(id: string): number | undefined
  /** Kill every terminal owned by a window that has gone away. */
  killOwnedBy?(ownerId: number): void
}

export interface IAppIndexer {
  refresh(): AppEntry[]
  list(query?: string): AppEntry[]
}

// re-export AgentEvent for convenience to domains that emit it
export type { AgentEvent }

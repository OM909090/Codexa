import { BrowserWindow, session as electronSession } from 'electron'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { createLogger } from '@shared/logger'
import { IPC } from '@shared/ipc'
import { Container } from '../di/Container'
import type { ChatMessage, WorkspaceId } from '@shared/types'
import {
  KEYS,
  type SessionPersistence,
  type IVoiceEngine,
  type WhatsAppPersistence,
  type AgentCommPersistence,
  type KnowledgePersistence,
  type EpisodePersistence,
  type EmbeddingPersistence,
  type WorkingMemoryPersistence,
  type RecipePersistence,
  type ProfilePersistence,
  type MarketplacePersistence,
  type SubAgentPersistence,
  type IMarketplaceService,
  type ISessionService
} from '../contracts'

import { ConfigService } from '../core/ConfigService'
import { EventBus } from '../core/EventBus'
import { LifecycleManager } from '../core/LifecycleManager'
import { RendererFanout } from '../core/RendererFanout'
import { ChannelHealthRegistry } from '../core/channelHealth'
import { ErrorLogRegistry, MetricsRegistry } from '../core/diagnostics'
import { changedUnder } from '../core/settingsDiagnostics'
import { report, reportError, setErrorSink } from '../core/ErrorReporter'
import { DatabaseService } from '../core/DatabaseService'
import { SessionRepository } from '../db/repositories/SessionRepository'
import { MessageRepository } from '../db/repositories/MessageRepository'
import { UsageRepository } from '../db/repositories/UsageRepository'
import { WhatsAppRepository } from '../db/repositories/WhatsAppRepository'
import { AgentCommRepository } from '../db/repositories/AgentCommRepository'
import { KnowledgeRepository } from '../db/repositories/KnowledgeRepository'
import { EpisodeRepository } from '../db/repositories/EpisodeRepository'
import { EmbeddingRepository } from '../db/repositories/EmbeddingRepository'
import { WorkingMemoryRepository } from '../db/repositories/WorkingMemoryRepository'
import { RecipeRepository } from '../db/repositories/RecipeRepository'
import { ProfileRepository } from '../db/repositories/ProfileRepository'
import { MarketplaceRepository } from '../db/repositories/MarketplaceRepository'
import { OrchestrationRepository, type OrchestrationPersistence } from '../db/repositories/OrchestrationRepository'
import { SubAgentResultsRepository } from '../db/repositories/SubAgentResultsRepository'
import { buildArtifactStore } from './artifactStore'

import { PathValidator } from '../security/PathValidator'
import { SecurityGateway } from '../security/SecurityGateway'

import { ProviderService } from '../provider/ProviderService'
import { ToolRegistry, createBuiltinTools } from '../agent/tools'
import { workspaceRootDirs, resolveWorkspaceRoot } from '../agent/tools/workspaceRoots'
import { createSubAgentTools } from '../agent/tools/builtin/SubAgentTools'
import { createAgentCommTools } from '../agent/tools/builtin/AgentCommTools'
import { AgentCommService } from '../agent/AgentCommService'
import { ContentGatewayService } from '../agent/ContentGatewayService'
import { createContentGatewayTools } from '../agent/tools/builtin/ContentGatewayTools'
import { createOrchestrationTools } from '../agent/tools/builtin/OrchestrationTools'
import { createArtifactTools } from '../agent/tools/builtin/ArtifactTools'
import { createRenderDocumentTools } from '../agent/tools/builtin/RenderDocumentTools'
import { createWhiteboardTools } from '../agent/tools/builtin/WhiteboardTools'
import { createTodoTools } from '../agent/tools/builtin/TodoTools'
import { createRecipeTools } from '../agent/tools/builtin/RecipeTools'
import { createProfileTools } from '../agent/tools/builtin/ProfileTools'
import { createVoiceTools } from '../agent/tools/builtin/VoiceTools'
import { Orchestrator } from '../agent/Orchestrator'
import { SubAgentService } from '../agent/SubAgentService'
import { selectSubAgentModel, inferRequiresVision } from '../agent/subAgentModelSelect'
import { OrchestrationService } from '../agent/OrchestrationService'
import { McpService } from '../agent/mcp/McpService'
import { AgentControlCoordinator } from '../agent/AgentControlCoordinator'
import { SearchEngineService } from '../search/SearchEngineService'

import { MemoryService } from '../memory/MemoryService'
import { WorkingMemoryService } from '../memory/WorkingMemoryService'
import { RecipeService } from '../memory/RecipeService'
import { LongTermProfileService } from '../memory/LongTermProfileService'
import { EpisodeService } from '../memory/EpisodeService'
import { EmbeddingService } from '../memory/EmbeddingService'
import { MarketplaceService } from '../marketplace/MarketplaceService'
import { IdentityService } from '../identity/IdentityService'
import { KnowledgeService } from '../knowledge/KnowledgeService'
import { ApprovalService } from '../chat/ApprovalService'
import { SessionService } from '../chat/SessionService'
import { ChatService } from '../chat/ChatService'

import { WorkspaceService } from '../workspace/WorkspaceService'
import { IslandController } from '../island/IslandController'
import { VoiceEngine } from '../voice/VoiceEngine'
import { WakeWordEngine } from '../voice/WakeWordEngine'
import { AppIndexer } from '../system/AppIndexer'
import { DesktopController } from '../system/DesktopController'
import { CuaDriverService } from '../system/cua/CuaDriverService'
import { CuaDesktopController } from '../system/cua/CuaDesktopController'
import { DesktopControlRouter } from '../system/DesktopControlRouter'
import { BrowserController } from '../browser/BrowserController'
import { createDesktopTools } from '../agent/tools/builtin/DesktopTools'
import { createBrowserTools } from '../agent/tools/builtin/BrowserTools'
import { createDocumentTools } from '../agent/tools/builtin/DocumentTools'
import { DocumentService } from '../documents/DocumentService'
import { createPdfRenderer } from '../documents/pdfRender'
import { FileViewer } from '../documents/FileViewer'
import { WhiteboardWatcher } from '../documents/WhiteboardWatcher'
import { WhiteboardDrawBuffer } from '../documents/WhiteboardDrawBuffer'
import { createIdentityTools } from '../agent/tools/builtin/IdentityTools'
import { createKnowledgeTools } from '../agent/tools/builtin/KnowledgeTools'
import { createSkillTools } from '../agent/tools/builtin/SkillTools'
import { createSkillDiscoveryTools } from '../agent/tools/builtin/SkillDiscoveryTools'
import { createVideoStudioTools } from '../agent/tools/builtin/VideoStudioTools'
import { VideoService } from '../video/VideoService'
import { createMessagingTools } from '../agent/tools/builtin/MessagingTools'
import { createWebSearchTools } from '../agent/tools/builtin/WebSearchTools'
import { FileService } from '../services/FileService'
import { TerminalService } from '../services/TerminalService'
import { TelegramBotService } from '../services/TelegramBridge'
import { WhatsAppBridge } from '../services/WhatsAppBridge'

import { createMainWindow } from '../windows/mainWindow'
import { createIslandWindow } from '../windows/islandWindow'
import { createOverlayWindow } from '../windows/overlayWindow'
import { applyCspHeaders } from '../windows/lockdown'
import { registerIpc } from './ipc'

const log = createLogger('backend')

export interface BackendContext {
  container: Container
  mainWindow: BrowserWindow
  islandWindow: BrowserWindow
  config: ConfigService
  /** The event bus, exposed so the process-level crash handlers can report
   *  uncaught failures through the unified error contract (fail-loud spine). */
  bus: EventBus
}

/**
 * The single composition root. Constructs every service, registers it in the
 * Container under its typed key, wires lifecycle / IPC / event-fanout, creates
 * the windows, and boots. Nothing else touches the Container directly.
 */
export async function createBackend(container = new Container()): Promise<BackendContext> {
  // ── core + security ──────────────────────────────────────────────────────
  const config = container.register(KEYS.config, new ConfigService())
  const bus = container.register(KEYS.eventBus, new EventBus())
  // Install the process-wide error sink FIRST, so `report(...)` works from the
  // many modules that hold no bus (DatabaseService, IdentityService,
  // WorkingMemoryService, ProviderService, …) — including for failures raised
  // during the rest of this composition, like SQLite being unavailable below.
  setErrorSink(bus)
  container.registerDisposable('error-sink', () => setErrorSink(null))

  const pathValidator = new PathValidator()
  pathValidator.grantRoot(homedir())
  // The agent's OWN private working directory — where it stores files/images it
  // decides to keep for its own workflows (distinct from the user's project).
  // Granted + created up front so the agent always has a place it fully controls.
  const agentHome = join(homedir(), '.config', 'codexa', 'agent-home')
  try {
    mkdirSync(agentHome, { recursive: true })
    pathValidator.grantRoot(agentHome)
  } catch (err) {
    log.warn('could not create agent home dir:', (err as Error).message)
  }
  container.register(KEYS.pathValidator, pathValidator)
  // `.seal()` freezes the gateway so nothing can later swap a validator for a
  // no-op stub — the tamper-resistance the class documents. It had ZERO call
  // sites, so that guarantee did not exist; it also could not be turned on until
  // the audit cursor stopped being a frozen own property (see SecurityGateway).
  container.register(KEYS.security, new SecurityGateway(pathValidator).seal())

  // ── database (optional — missing native binding is non-fatal) ────────────
  let db: DatabaseService | null = null
  try {
    db = new DatabaseService()
  } catch (err) {
    // The app still boots, but with NO persistence: sessions, transcripts,
    // memory, the knowledge graph and usage all become in-memory-only and vanish
    // on quit. That is far too consequential to leave as a log line the user
    // never sees — it was previously indistinguishable from a healthy launch.
    report({
      code: 'db.unavailable',
      source: 'database',
      severity: 'error',
      userMessage:
        'The local database could not be opened. This session will not be saved — sessions, memory and history are unavailable.',
      suggestedAction: 'Run `npm run rebuild` to rebuild the native SQLite binding, then restart.',
      error: err,
      recoverable: false
    })
  }
  container.register(KEYS.database, db)

  // ── agent brain ──────────────────────────────────────────────────────────
  // The provider is the single choke point for every LLM call. It owns a
  // PER-MODEL cooldown internally (via the ProviderGateway), so a model the
  // upstream rejects can't lock out the models that are still working — one bad
  // model no longer breaks every workspace.
  const provider = container.register(KEYS.provider, new ProviderService(config))
  const tools = new ToolRegistry()
  // Mutable workspace root the builtin tools resolve on every call. Defaults to
  // home; opening a project folder (project:open) re-points it so the agent's
  // file/shell/search tools operate on the folder the user actually loaded.
  const projectRoot = container.register(KEYS.projectRoot, { path: homedir() })
  // Runtime per-workspace Full-Access flags (the composer's Ask/Full toggle,
  // set via the `permissions:set` IPC). When a workspace is "full", approval
  // prompts are skipped AND the file/shell/search tools operate outside the
  // workspace jail. NOT persisted — resets to "ask" on restart, so full access
  // is always an explicit per-session opt-in.
  const access = container.register(KEYS.access, { full: {} as Partial<Record<WorkspaceId, boolean>> })
  // Telegram + WhatsApp are the owner's own single-purpose bridges (Telegram is
  // owner-only; WhatsApp is gated by the contact allowlist), so they run with
  // FULL ACCESS ALWAYS — no workspace jail, no path/credential firewall, no
  // approval gate — by design. assistant/code stay opt-in via the composer's
  // "Full access" toggle. This is what makes an agent on those channels able to
  // reach any path/location the owner asks for (e.g. /home/om/portfolio-cyber)
  // instead of hitting "escapes the workspace root".
  const isFullAccess = (w: WorkspaceId): boolean =>
    w === 'telegram' || w === 'whatsapp' || access.full[w] === true
  // Per-workspace data roots: each workspace gets its OWN folder so agents in
  // different workspaces create/store/retrieve files in isolated spaces that
  // never collide. Created + granted to the PathValidator up front (they live
  // under ~/.codexa/workspaces, NOT the PathValidator-blocked ~/.config/codexa).
  // The CODE workspace instead follows the explicitly-opened project when one is
  // loaded (its purpose); every other workspace always uses its dedicated folder.
  const homeDefault = homedir()
  const wsRootDirs = workspaceRootDirs(homeDefault)
  for (const dir of Object.values(wsRootDirs)) {
    try {
      mkdirSync(dir, { recursive: true })
      pathValidator.grantRoot(dir)
    } catch (err) {
      log.warn('could not create workspace data dir:', (err as Error).message)
    }
  }
  const workspaceRoot = (ws?: WorkspaceId): string =>
    resolveWorkspaceRoot(ws, projectRoot.path, homeDefault, wsRootDirs)
  // Expose the resolver so IPC handlers (the right-side Files dock) can list +
  // open a workspace's central file store without knowing the absolute root.
  container.register('workspace.root', workspaceRoot)
  tools.registerAll(createBuiltinTools((ws) => workspaceRoot(ws), () => config.get().limits, pathValidator, isFullAccess))

  // Auto-managed local SearXNG engine (Podman/Docker), started on boot and
  // stopped on quit. Constructed before the web-search tools for clarity.
  const searchEngine = container.register(KEYS.searchEngine, new SearchEngineService(config))

  // Free, unlimited web search over the self-hosted SearXNG endpoint (70+
  // engines, parallel queries) plus SSRF-hardened page extraction. Reads live
  // search settings each call.
  tools.registerAll(createWebSearchTools(() => config.get().search))

  // computer-use surfaces: desktop + embedded browser (WebContentsView).
  //
  // Desktop control has TWO coexisting engines behind one IDesktopController:
  //   • BACKGROUND (cua-driver) — the default; drives apps without moving the
  //     user's real pointer or stealing focus, element-aware (AT-SPI), with a
  //     painted agent cursor + trajectory "live tracks".
  //   • FOREGROUND (xdotool, the existing DesktopController) — the visible
  //     takeover, used when the user explicitly asks for foreground.
  // The router picks per the configured default mode and transparently falls
  // back to foreground when cua-driver isn't installed/running, so control
  // never dead-ends. CuaDriverService owns the daemon lifecycle + availability.
  const dcSettings = config.get().desktopControl
  const cuaDriver = container.register(KEYS.cuaDriver, new CuaDriverService({ binPath: dcSettings.cuaBinPath }))
  const foregroundDesktop = new DesktopController()
  const backgroundDesktop = new CuaDesktopController({ binPath: cuaDriver.binPath() })
  const desktop = container.register(
    KEYS.desktop,
    new DesktopControlRouter({
      background: backgroundDesktop,
      foreground: foregroundDesktop,
      defaultMode: dcSettings.cuaEnabled ? dcSettings.defaultMode : 'foreground',
      backgroundAvailable: () => dcSettings.cuaEnabled && cuaDriver.isAvailable()
    })
  )
  // Bring the cua daemon up in the background (non-blocking). Until it's
  // confirmed, background requests fall back to the foreground engine; once
  // ready, background control engages automatically.
  if (dcSettings.cuaEnabled) {
    void cuaDriver
      .ensureRunning()
      .then((ok) => log.info(`cua-driver background desktop engine ${ok ? 'ready' : 'unavailable — using xdotool foreground fallback'}`))
      .catch((err) => log.warn('cua-driver ensureRunning failed', err))
  }
  const browser = container.register(KEYS.browser, new BrowserController(bus))
  // Gate the coordinate-driven desktop pointer tools on the active model's
  // vision capability (§2.31/§2.32): a no-vision model with no element-
  // coordinate source cannot aim, so those tools fail loud with a structured
  // `requires_vision` error (surfaced via `tool:failed`) instead of a false
  // "Clicked at (x,y)". Both getters are read LIVE each call so switching models
  // (vision) or gaining/losing the a11y bridge (element source) updates the
  // guard immediately. `hasElementCoordinateSource` reflects the controller's
  // real element-tree availability (§2.32) — when present, the `desktop_snapshot`
  // element read gives a text-only model a non-vision way to target elements, so
  // the pointer guard relaxes; when absent, pointer tools stay gated.
  tools.registerAll(
    createDesktopTools(desktop, {
      modelVision: () => provider.modelVision(),
      hasElementCoordinateSource: () => desktop.elementSourceAvailable(),
      // Let the agent read/switch the background(cua)↔foreground(xdotool) mode.
      modeControl: {
        get: () => desktop.getMode(),
        set: (mode) => desktop.setMode(mode),
        backgroundAvailable: () => dcSettings.cuaEnabled && cuaDriver.isAvailable()
      }
    })
  )
  tools.registerAll(createBrowserTools(browser))

  // Documents: create/read PDF + DOCX + batch extraction, and reveal a created
  // or opened file in the right-side viewer pane (surface:'files'). PDF creation
  // uses Chromium's printToPDF via an offscreen window; every path is jailed to
  // the workspace root (+ PathValidator firewall) exactly like the file tools.
  const documents = container.register(
    KEYS.documents,
    new DocumentService({ getRoot: (ws) => workspaceRoot(ws), renderPdf: createPdfRenderer(), paths: pathValidator, isFullAccess })
  )
  const fileViewer = container.register(KEYS.fileViewer, new FileViewer({ documents, bus, isFullAccess }))
  tools.registerAll(
    createDocumentTools(documents, {
      // Fire-and-forget: revealing the viewer must never fail the tool.
      openInViewer: (rel, ws) => {
        void fileViewer.open(rel, ws)
      }
    })
  )
  // Live artifact render surface (render_document): the orchestrator streams
  // this tool's `content` input to a dedicated dock pane AS IT IS TYPED, and the
  // tool persists a durable copy under artifacts/ via DocumentService's jailed,
  // size-capped writes. Distinct from the subagent artifact STORE above.
  tools.registerAll(createRenderDocumentTools({ persist: documents }))
  // Whiteboard PERCEPTION + DRAW on ONE shared, user-editable canvas (no MCP):
  //   • whiteboard_read summarizes the current board (verify what landed / see
  //     the user's hand edits), and
  //   • whiteboard_draw hands a simple node/edge spec to the OPEN canvas, which
  //     creates real, editable tldraw shapes on the SAME board — so the agent's
  //     generated diagram and the manual canvas are unified, not two surfaces.
  // The draw spec is buffered per-workspace (mount-race safe) and the canvas is
  // poked to pull it; the tool_call also reveals the pane (AgentControlCoordinator).
  const whiteboardDraws = container.register('whiteboard.draws', new WhiteboardDrawBuffer())
  tools.registerAll(
    createWhiteboardTools(documents, {
      enqueue: (ws, spec) => {
        if (!ws) return
        whiteboardDraws.push(ws, spec)
        bus.emit('whiteboard:draw', { workspace: ws })
      }
    })
  )

  // Long-term identity: owner profile + per-conversation profiles + summaries,
  // stored in a dedicated directory so the agent remembers who it serves and
  // who it talks to across restarts.
  const identity = container.register(KEYS.identity, new IdentityService())
  tools.registerAll(createIdentityTools(identity))
  container.register(KEYS.toolRegistry, tools)

  // Memory persists its rolling digest through the identity summary store, so a
  // conversation's gist survives a restart.
  const memory = container.register(KEYS.memory, new MemoryService(db, identity, () => config.get().limits.memoryWindowSize))
  // Tier-1 working memory: persists the agent's current plan (write_todos
  // checklist) per scope so it survives a restart and is re-pinned into the
  // next turn (instead of only streaming to the UI and evaporating).
  const workingMemory = container.register(KEYS.workingMemory, new WorkingMemoryService(buildWorkingMemoryStore(db)))
  const approval = container.register(KEYS.approval, new ApprovalService(bus, isFullAccess))
  // Shared artifact store (assistant + code): the durable hand-off surface for
  // subagents — write once, reference by name. Degrades to a no-op without a db.
  const artifactStore = container.register(KEYS.artifacts, buildArtifactStore(db, bus))
  if (artifactStore) tools.registerAll(createArtifactTools(artifactStore))
  // Live task checklist (assistant + code) — the agent's plan, streamed to the UI.
  tools.registerAll(createTodoTools(bus, workingMemory))
  // `say` — the agent's spoken output channel for voice turns (scoped to voice
  // turns by the orchestrator). Routes chosen lines to the VoiceEngine.
  tools.registerAll(createVoiceTools(bus))
  // Subagents (assistant + code only): the parent orchestrator can delegate
  // focused subtasks to isolated, parallel subagents (dependency-DAG scheduled)
  // with full error recovery, artifact hand-off, a supervisor pass, and live UI
  // streaming. Registered as mutable tools so `listFor` picks them up.
  const subAgents = container.register(
    KEYS.subAgents,
    new SubAgentService(provider, tools, bus, () => projectRoot.path, approval, artifactStore ?? undefined, {
      // Lazy: knowledge + episodes are constructed just below, so resolve them
      // at spawn time. This lets each subagent inherit the SAME durable memory
      // (owner identity, knowledge graph, past experience) the parent uses.
      identity: () => identity,
      knowledge: () => container.resolveOptional<import('../contracts').IKnowledgeService>(KEYS.knowledge),
      episodes: () => container.resolveOptional<import('../contracts').IEpisodeService>(KEYS.episodes),
      marketplace: () => container.resolveOptional<IMarketplaceService>(KEYS.marketplace)
    }, () => config.get().limits, (ctx) => {
      // Subagent model tier (§2.20 / Property 17). The explicit
      // `provider.subAgentModel` override wins VERBATIM; otherwise the model is
      // AUTO-SELECTED from the provider's cached registry by task type /
      // required capability / context size — never blindly the main model.
      // `cachedModels()` reads the model cache SYNCHRONOUSLY (no per-spawn
      // network probe); an empty cache → undefined → the main model, exactly as
      // before (no regression). Reasoning effort is unchanged: always
      // `subAgentReasoningEffort`.
      // NOTE (Task 7): route `provider.cachedModels()` through the consolidated
      // `capabilitiesFor` registry once ProviderService exposes it.
      const prov = config.get().provider
      const requiresVision =
        ctx?.requiresVision ?? inferRequiresVision(`${ctx?.role ?? ''} ${ctx?.task ?? ''} ${ctx?.context ?? ''}`)
      const model = selectSubAgentModel({
        override: prov.subAgentModel,
        role: ctx?.role,
        task: ctx?.task,
        context: ctx?.context,
        requiresVision,
        models: provider.cachedModels()
      })
      return {
        ...(model && model.trim() ? { model } : {}),
        reasoningEffort: prov.subAgentReasoningEffort
      }
    // Per-subagent result persistence (§2.18): each settled result is stored
    // keyed by the parent task id. null (no db) → undefined → no-op persistence.
    }, buildSubAgentStore(db) ?? undefined)
  )
  tools.registerAll(createSubAgentTools(subAgents))
  // Multi-agent codebase orchestrator (Swarm): runs the deterministic Phase-0
  // scan (files → slices → dependency edges → heuristic findings) over the open
  // project, then optional LLM mapping/analysis waves delegated to the very
  // same subagents. Streams `orchestration:event`; persists its knowledge base
  // to SQL (degrades to in-memory when there's no db).
  const orchestration = container.register(
    KEYS.orchestration,
    new OrchestrationService(bus, () => projectRoot.path, subAgents, buildOrchestrationStore(db), artifactStore ?? undefined)
  )
  // Expose the swarm as a tool so the Code/Assistant workspace agent is the
  // PARENT orchestrator: it decides when a job is big enough to delegate to the
  // full wave pipeline, then manages it via `run_swarm`. Registered mutably so
  // `listFor` picks it up alongside the other builtins.
  tools.registerAll(createOrchestrationTools(orchestration))
  // Fully-OFFLINE semantic recall (Tier 3). Owns a LOCAL embedding model + a
  // SQLite vector cache; NEVER the chat provider. Inert unless the owner enables
  // `limits.semanticRecall` AND a local model is installed — otherwise every
  // call no-ops and retrieval stays purely lexical (so the chat is never
  // affected). Constructed before the knowledge graph so it can be injected.
  const embeddings = container.register(
    KEYS.embeddings,
    new EmbeddingService(buildEmbeddingStore(db), () => config.get().limits.semanticRecall)
  )
  container.registerDisposable('embeddings', () => embeddings.dispose())
  // Cross-session knowledge graph. Constructed before the orchestrator so its
  // context block can be pinned into the system prompt. The session lookup is
  // lazy (resolved from the container at call time) to avoid a construction
  // cycle — SessionService is registered just below.
  const knowledge = container.register(
    KEYS.knowledge,
    new KnowledgeService(
      buildKnowledgeStore(db),
      bus,
      identity,
      () => projectRoot.path,
      (w) => container.resolveOptional<ISessionService>(KEYS.session)?.latestForWorkspace(w),
      embeddings
    )
  )
  // Expose the graph as PULL tools (search + neighbor expansion) so every
  // workspace agent — and its subagents — can recall a specific durable fact
  // mid-task that the always-on injected context block didn't include. Privacy
  // is gated inside the tools identically to that block (owner-private nodes
  // stay hidden from whatsapp/telegram threads).
  tools.registerAll(createKnowledgeTools(knowledge))
  // Episodic + procedural memory. Records every finished task as an episode and
  // feeds prior experience (successes to imitate, failures to avoid) back into
  // the next task's system prompt. The session lookup is lazy (SessionService is
  // registered just below) to avoid a construction cycle.
  const episodes = container.register(
    KEYS.episodes,
    new EpisodeService(
      buildEpisodeStore(db),
      bus,
      (taskId) => container.resolveOptional<ISessionService>(KEYS.session)?.sessionForTask(taskId),
      embeddings
    )
  )
  // Tier-4 procedural memory: reusable, named PROCEDURES the owner's agent saves
  // and re-runs. Owner-scoped (global); a small discovery block (names +
  // descriptions) is pinned into owner workspaces, full steps pulled on demand.
  const recipes = container.register(KEYS.recipes, new RecipeService(buildRecipeStore(db)))
  tools.registerAll(createRecipeTools(recipes))
  // Tier-2 long-term profile: auto-captures the owner's frequently-run command
  // stems (off the bus) + owner-recorded coding-style notes, injected as one
  // "how you work" block. Subscribes to the bus, so register a disposable.
  const profile = container.register(KEYS.profile, new LongTermProfileService(buildProfileStore(db), bus))
  container.registerDisposable('profile', () => profile.dispose())
  tools.registerAll(createProfileTools(profile))
  // The orchestrator persists each remembered turn (assistant tool_use turn +
  // compact tool_result turn) to the active session WITH its tool trail, so the
  // agent's actions/results survive a restart. Lazy resolve for the same reason.
  const persistTurn = (taskId: string, message: ChatMessage): void =>
    container.resolveOptional<ISessionService>(KEYS.session)?.appendForTask(taskId, message)
  const orchestrator = container.register(
    KEYS.orchestrator,
    new Orchestrator(
      provider, tools, bus, approval, memory, identity, () => projectRoot.path, knowledge, episodes, persistTurn,
      // Lazy: marketplace is constructed just below; installed skills' playbooks
      // are injected into the system prompt at run time.
      (w, prompt) => container.resolveOptional<IMarketplaceService>(KEYS.marketplace)?.skillContextFor(w, prompt) ?? '',
      () => config.get().limits,
      workingMemory,
      (w) => recipes.contextFor(w),
      (w) => profile.contextFor(w),
      embeddings,
      // Full Access ⇒ the loop guard never hard-blocks repeated tool calls
      // (owner-driven, unrestricted). Same source the tools/approval use.
      isFullAccess
    )
  )
  const session = container.register(KEYS.session, new SessionService(db, bus, buildSessionStore(db)))
  // `knowledge` is registered above; pass its bounded reindex as the "map the
  // old transcript into the graph before wiping it" hook for Telegram `/new`
  // (so a fresh conversation never loses what the agent learned).
  const chat = container.register(
    KEYS.chat,
    new ChatService(orchestrator, memory, session, bus, () => knowledge.reindex(), workingMemory)
  )
  // Live MCP client: connects stdio/remote MCP servers and registers their
  // tools (`mcp__<id>__<tool>`) into the agent's registry.
  const mcp = container.register(KEYS.mcp, new McpService(tools, bus))
  // Marketplace: curated MCP catalog + custom servers + skills from ClawHub, git
  // repositories, and the local conventional skills directories.
  const marketplace = container.register(
    KEYS.marketplace,
    new MarketplaceService(buildMarketplaceStore(db), mcp, bus)
  )
  // Skills are disclosed PROGRESSIVELY: the prompt carries only a category census
  // plus this turn's best matches, and these two tools let the agent search and
  // then read one in full on demand.
  tools.registerAll(createSkillTools(marketplace))
  // Skill GROWTH (assistant + code only): discover the most-starred public skill
  // repos on GitHub and install the good ones on demand, so the agent can expand
  // its own library. Installing is destructive (network clone) + approval-gated.
  tools.registerAll(createSkillDiscoveryTools(marketplace))
  // Register skills already present on disk, off the boot path. Best-effort: a
  // missing directory is normal and must never delay or fail startup.
  void marketplace
    .syncLocalSkills()
    .catch((err) => log.warn('local skill sync failed', err))

  // Content Studio: the timeline-based video engine the `studio` workspace drives
  // via the video_* tools (create timeline → add clips → subtitles/voiceover/music
  // → render/export). Projects persist under the agent's own home (a PathValidator
  // -granted root), and it renders with the system ffmpeg (degrades loudly when
  // ffmpeg is absent). The tools are scoped to the studio workspace only.
  // The Content-workspace MASTER GATEWAY: the single stable destination for all
  // data other workspaces send INTO the content workspace. It stores each item
  // provenance-tagged (WHO sent it), serves it back to the content agents on
  // referral (recording WHO retrieved it), and is the safe harbour a deleted
  // project's folder is moved into so nothing is lost on delete. Its data dir
  // sits beside the studio projects under the already-granted agent home.
  const studioRoot = join(homedir(), '.config', 'codexa', 'agent-home', 'content-studio')
  const contentGateway = container.register(KEYS.contentGateway, new ContentGatewayService(join(studioRoot, '_gateway'), bus))
  tools.registerAll(createContentGatewayTools(contentGateway))
  const video = container.register(
    KEYS.video,
    new VideoService(
      studioRoot,
      bus,
      () => {
        // Default a studio voiceover to the SAME voice the user selected for the
        // assistant (e.g. the Hindi `hm_omega`), so narration matches their pick
        // unless the agent passes an explicit voice.
        const v = config.get().voice
        return v?.voices?.[v.engine]
      },
      // Delete-with-transfer: a deleted project's folder is archived into the
      // gateway BEFORE removal, so its gathered/produced data is never lost.
      (input) => contentGateway.archiveFolder(input)
    )
  )
  tools.registerAll(createVideoStudioTools(video))

  // ── workspace / island / voice / services ────────────────────────────────
  const workspace = new WorkspaceService(bus)
  workspace.onBeforeSwitch = (old) => chat.clearSessionMemory(old)
  container.register(KEYS.workspace, workspace)

  const current = config.get()
  container.register(KEYS.island, new IslandController(bus, current.island.mode, current.appearance.accent))
  // The voice layer is a simple, half-duplex state machine (src/main/voice/VoiceEngine.ts):
  // listen → aggregate a short window of speech → one agent turn → stream the reply
  // to TTS → barge-in returns to listening. It reuses the hardened low-level pieces
  // (renderer VAD capture, the persistent Whisper worker, and the generate-ahead
  // VoiceRuntime) and does exactly one turn at a time — new speech is a barge-in,
  // not a second conversation.
  const voice = container.register(KEYS.voice, new VoiceEngine(bus, chat, config))
  // Fully-offline "Hey Jarvis" wake word (openWakeWord + local mic). On wake it
  // reflects 'listening' in the UI and hands the captured utterance WAV to the
  // voice engine for local STT → agent. Started/stopped from the voice.wakeWord
  // setting. Degrades to a no-op when the voice venv isn't installed.
  const wakeWord = new WakeWordEngine({
    onWake: () => voice.onWakeDetected(),
    onUtterance: (wav) => { void voice.ingestWavFile(wav) }
  })
  const syncWakeWord = (): void => {
    // Settings diagnostics (§2.24): record which voice key made this consumer
    // react, so the save→consume trace shows the wake-word sync firing for a
    // real voice change (vs. a voice control that drives nothing = unwired).
    const reacted = changedUnder(config.lastChange(), 'voice')
    if (reacted.length > 0) log.info('wakeword sync reacting to settings change:', reacted.join(', '))
    const v = config.get().voice
    if (v.enabled && v.wakeWord) void wakeWord.start()
    else void wakeWord.stop()
  }
  bus.on('settings:changed', syncWakeWord)
  container.registerDisposable('wakeword', () => wakeWord.dispose())
  container.register(KEYS.appIndexer, new AppIndexer())
  container.register(KEYS.file, new FileService(pathValidator, () => config.get().limits))
  container.register(KEYS.terminal, new TerminalService(bus))
  const telegram = container.register(KEYS.telegram, new TelegramBotService(config, chat, bus, pathValidator))
  // Restart the bot when telegram settings change (no-op if unchanged).
  bus.on('settings:changed', () => { void telegram.reconfigure() })

  const whatsapp = container.register(KEYS.whatsapp, new WhatsAppBridge(config, chat, bus, buildWhatsAppStore(db), pathValidator))
  // Connect/disconnect WhatsApp when its enabled flag changes.
  bus.on('settings:changed', () => { void whatsapp.reconfigure() })

  // Rich-media messaging tools need both bridges, so they're registered here
  // (the tool registry is mutable; listFor reads the live set at call time).
  // Capture providers let a "screen"/"browser" media source be captured
  // server-side (data URL) so the agent can send a screenshot to a chat without
  // piping a huge base64 blob through the model.
  tools.registerAll(
    createMessagingTools(
      whatsapp,
      telegram,
      pathValidator,
      {
        // `null` means "no media available", which the messaging tool surfaces as
        // "could not attach". Returning it for a genuine capture FAILURE erased
        // the reason, so a broken desktop/browser capture was indistinguishable
        // from having nothing to send — reported (quietly) so it is diagnosable.
        screen: async () => {
          try {
            return (await desktop.screenshot()).dataUrl
          } catch (err) {
            report({
              code: 'messaging.screen_capture_failed',
              source: 'desktop',
              severity: 'warning',
              userMessage: 'A screen capture for a chat attachment failed.',
              error: err,
              recoverable: true,
              notify: false
            })
            return null
          }
        },
        browser: async () => {
          try {
            return await browser.screenshot()
          } catch (err) {
            report({
              code: 'messaging.browser_capture_failed',
              source: 'browser',
              severity: 'warning',
              userMessage: 'A browser capture for a chat attachment failed.',
              error: err,
              recoverable: true,
              notify: false
            })
            return null
          }
        }
      },
      // Resolve a relative media `source` against the calling workspace's data
      // folder, so the agent can send a file it just created (e.g. an exported
      // whiteboard PNG) to the current WhatsApp/Telegram chat by bare name.
      (ws) => workspaceRoot(ws)
    )
  )

  // ── inter-agent communication (the agent network) ────────────────────────
  // Routes a task from one workspace agent to a neighbour agent (e.g. assistant
  // → whatsapp gateway → deliver to a contact) via ChatService, collects the
  // reply, records it, and emits `agent:comm` for the UI. `knowledge` is
  // registered above; passed lazily so a completed relay can be mapped into the
  // graph. The `message_agent` tool is the owner-facing edge (assistant/code/
  // telegram only — a whatsapp contact's agent is a target, never an initiator).
  const agentComm = container.register(
    KEYS.agentComm,
    // The gateway getter lets a relay INTO the content workspace auto-deposit its
    // payload with the master gateway (provenance-tagged), so the content agents
    // can pull it on referral. `contentGateway` is constructed above.
    new AgentCommService(chat, bus, () => knowledge, buildAgentCommStore(db), () => contentGateway)
  )
  tools.registerAll(createAgentCommTools(agentComm))

  // ── renderer fanout (bus → all windows) ──────────────────────────────────
  const fanout = new RendererFanout(bus, () => BrowserWindow.getAllWindows())
  // Audio ownership, tracked in MAIN so a synthesized clip is sent to exactly the
  // window that will play it (see the fanout.route calls after window creation).
  //
  // Registered BEFORE fanout.start() on purpose: the bus is synchronous and
  // dispatches in subscription order, so these three trackers must run ahead of
  // the fanout's own forwarders. Otherwise a clip emitted in the same tick as the
  // state change that transferred ownership would be routed to the previous owner.
  const audio = { islandPinned: config.get().island.mode === 'persistent', desktopControl: false, islandVoice: false }
  bus.on('island:state', (s) => {
    audio.islandPinned = (s as import('@shared/types').IslandState).mode === 'persistent'
  })
  bus.on('agent:control', (c) => {
    const ctrl = c as import('@shared/types').AgentControl
    if (ctrl.surface === 'desktop') audio.desktopControl = ctrl.active
  })
  bus.on('voice:state', (v) => {
    const st = v as import('@shared/types').VoiceState
    audio.islandVoice = st.island === true || st.continuous === true
  })
  /** True when the island pill — not the main window — should play speech. This
   *  is the exact predicate both renderers already compute for themselves
   *  (App.tsx `islandOwnsAudio`, IslandView's `useVoicePlayback` argument). */
  const islandOwnsAudio = (): boolean => audio.islandPinned || audio.desktopControl || audio.islandVoice
  fanout.start()
  container.register(KEYS.fanout, fanout)

  // Live whiteboard: watch each workspace's whiteboard.tldr so the OPEN canvas
  // reloads as the agent draws (the diagram builds up step-by-step, instead of
  // only appearing when the pane is reopened). Uses the SAME per-workspace data
  // dirs the file tools + DocumentService write to.
  const whiteboardWatcher = new WhiteboardWatcher(bus, wsRootDirs)
  whiteboardWatcher.start()
  container.registerDisposable('whiteboard.watcher', () => whiteboardWatcher.dispose())

  // Passive channel-health cache: subscribes to `channel:health` at boot and
  // records the latest health per channel (voice/telegram/whatsapp). Kept a
  // pure bus-subscriber so the emit sites never import it. Seeds the renderer's
  // useChannelHealth() hook via the channel:get-health IPC getter (2.3).
  const channelHealth = container.register(KEYS.channelHealth, new ChannelHealthRegistry(bus))
  container.registerDisposable('channel-health', () => channelHealth.dispose())

  // Diagnostics (2.7): two more passive bus subscribers, same shape as the
  // channel-health cache above. Wave 2 made failures loud (reportError, swallow,
  // loud catches) — these make them VISIBLE, retaining the last 200 reported
  // errors and counting them by code/tool/channel/swallow-context so the app can
  // answer "what has been going wrong?" without opening the log file. Registered
  // this early on purpose: a boot-time failure is the one most worth keeping.
  const errorLog = container.register(KEYS.errorLog, new ErrorLogRegistry(bus))
  container.registerDisposable('error-log', () => errorLog.dispose())
  const metrics = container.register(KEYS.metrics, new MetricsRegistry(bus))
  container.registerDisposable('metrics', () => metrics.dispose())

  // ── lifecycle ─────────────────────────────────────────────────────────────
  // Surface a boot hook that fails to start through the unified error contract
  // (fail-loud spine) — a channel/subsystem that can't start is no longer
  // silent. Marked recoverable:false + warning severity (boot is best-effort;
  // one broken domain doesn't brick the app).
  const lifecycle = new LifecycleManager((_phase, name, err) =>
    reportError(bus, {
      code: 'lifecycle.hook_failed',
      source: 'startup',
      severity: 'warning',
      userMessage: `A startup step failed to run (${name}). That feature may be unavailable this session.`,
      error: err,
      recoverable: false
    })
  )
  container.register(KEYS.lifecycle, lifecycle)
  container.registerDisposable('lifecycle', () => lifecycle.dispose())
  // ── boot hooks ────────────────────────────────────────────────────────────
  // `on` is AWAITED; `onDetached` is started but not awaited (with an optional
  // start delay) and still routes its rejection to `lifecycle.hook_failed`.
  //
  // Every slow hook below used to be `() => { void thing() }` or
  // `() => { setTimeout(() => void thing(), N) }`. Both return `undefined`
  // synchronously, so LifecycleManager's `await hook.fn()` completed instantly
  // and its try/catch could never observe the real failure — `hook_failed` was
  // structurally unreachable for exactly the hooks most likely to fail. They are
  // detached now: identical non-blocking behaviour, failures finally reported.
  lifecycle.onDetached(
    'post-init',
    'app-indexer.refresh',
    // `refresh()` is SYNCHRONOUS and returns the app list; the hook only cares
    // that it ran, so the value is discarded to satisfy the void-returning hook
    // signature. Detached purely for the 100 ms delay — a synchronous throw is
    // still caught and reported by `startDetached`.
    () => {
      container.resolve<AppIndexer>(KEYS.appIndexer).refresh()
    },
    100
  )
  // Re-register the active session per workspace from persisted state so the
  // frontend's live/fleet snapshot (session.listState) attaches to the resumed
  // sessions right after a restart instead of showing nothing (fixes S4). Runs
  // before the channels start so an inbound message finds its session already
  // registered. Synchronous + cheap (indexed latest-per-workspace lookups).
  lifecycle.on('post-init', 'sessions.restore', () => session.restoreActiveSessions())
  // Both start() calls connect over the NETWORK, so awaiting them would let a
  // slow/stalled connect block `lifecycle.boot()` — which in turn delays
  // createBackend resolving and the post-boot window/quit wiring. Detached keeps
  // that property while making a failed connect visible instead of relying on
  // the generic global unhandledRejection handler.
  lifecycle.onDetached('post-init', 'telegram.start', () => telegram.start())
  lifecycle.on('post-init', 'whatsapp.start', () => { void whatsapp.start() })
  // Bounded knowledge-graph catch-up over existing sessions/messages/contacts
  // (non-blocking; high-water marks in kg_extract_state keep it cheap).
  lifecycle.onDetached('post-init', 'kg.backfill', () => knowledge.reindexIfBehind(), 1_500)
  // Reconnect MCP servers the user enabled. Per-server failures are already
  // isolated (each shows 'error' status in the marketplace); a rejection here
  // means the reconnect pass ITSELF failed, which nothing used to report.
  lifecycle.onDetached(
    'post-init',
    'marketplace.init',
    () => container.resolve<IMarketplaceService>(KEYS.marketplace).initEnabled(),
    2_000
  )
  // Bring the local web-search engine up on boot (non-blocking).
  lifecycle.onDetached('post-init', 'search.start', () => searchEngine.start())
  // Arm the offline wake word if the user enabled it (non-blocking).
  lifecycle.on('post-init', 'wakeword.start', () => { const v = config.get().voice; if (v.enabled && v.wakeWord) void wakeWord.start() })
  // Probe for the optional native tools the voice/desktop features rely on and
  // report which are missing so the renderer can warn the user (the event had
  // no producer before, so the dependency banner never fired).
  lifecycle.onDetached('post-init', 'dep.check', () => checkDependencies(bus))
  registerCleanup(container, fanout, bus, db)

  // ── windows + IPC ─────────────────────────────────────────────────────────
  // Content-Security-Policy on the app's own (default) session — PROD ONLY. In
  // dev the renderer is served by Vite over http with HMR (needs ws: + eval),
  // which a strict CSP would break; the security boundary is the packaged
  // build. The embedded agent browser runs on its own partition, so this CSP
  // never touches arbitrary browsed pages.
  if (!process.env.ELECTRON_RENDERER_URL) {
    applyCspHeaders(electronSession.defaultSession)
  }

  const mainWindow = createMainWindow()
  const islandWindow = createIslandWindow()
  container.register(KEYS.windowMain, mainWindow)
  container.register(KEYS.windowIsland, islandWindow)
  // Speech is point-to-point, not broadcast. A clip is a ~100 KB base64 data URL
  // that exactly one window plays; every other window paid a full structured
  // clone to throw it away — including the offscreen PDF window and the 220×420
  // island pill. The two playing windows still keep their own gate as
  // defense-in-depth (a hidden BrowserWindow's AudioContext is unreliable on
  // Linux Electron), but this predicate is computed from the same three signals
  // they are, so main now decides who receives the bytes at all.
  // `voice:flush` stays broadcast — stopping playback in a window that isn't
  // playing is a harmless no-op, and a missed flush would leak audio.
  const audioWindow = (): BrowserWindow => (islandOwnsAudio() ? islandWindow : mainWindow)
  fanout.route(IPC.voicePlay, audioWindow)
  fanout.route(IPC.voiceSpeak, audioWindow)
  // Full-screen transparent click-through overlay for desktop-control visuals
  // (sparkling border + foreground cursor glide). Created hidden; shown only
  // while a desktop-control task is active. RendererFanout (getAllWindows)
  // already delivers agent:control/agent:event to it.
  const overlayWindow = createOverlayWindow()
  container.register(KEYS.windowOverlay, overlayWindow)
  bus.on('agent:control', (c) => {
    const ctrl = c as import('@shared/types').AgentControl
    if (ctrl.surface !== 'desktop' || overlayWindow.isDestroyed()) return
    // The overlay is the FOREGROUND takeover visual (sparkling border + cursor
    // glide). Background (cua) control drives invisibly with no focus steal, so
    // show it ONLY in foreground; any other signal (inactive, or a background
    // action) hides it — so background never paints a "controlling" overlay.
    if (ctrl.active && ctrl.mode === 'foreground') {
      if (!overlayWindow.isVisible()) overlayWindow.showInactive()
    } else if (overlayWindow.isVisible()) {
      overlayWindow.hide()
    }
  })
  browser.attach(mainWindow)
  // Persist the embedded browser's login cookies on shutdown. The app hard-exits
  // via app.exit() without Chromium's graceful session shutdown, and cookies
  // commit lazily — so without flushing on dispose, an account signed into just
  // before closing is gone on next launch (the "logins keep disappearing" bug).
  container.registerDisposable(KEYS.browser, () => browser.flushSessions())

  // Terminals are hosted only in the main window. If its renderer crashes or the
  // window closes, the PTYs it owned would otherwise leak as orphaned shell
  // processes — kill them so a renderer crash doesn't accumulate zombies.
  const killTerminals = (): void =>
    container.resolveOptional<TerminalService>(KEYS.terminal)?.killAll()
  mainWindow.webContents.on('render-process-gone', killTerminals)
  mainWindow.on('closed', killTerminals)

  // Drives browser-split / desktop-minimize / voice from the agent stream.
  const agentControl = new AgentControlCoordinator({
    bus,
    browser,
    island: container.resolve<import('../contracts').IIslandController>(KEYS.island),
    getMainWindow: () => container.resolveOptional<BrowserWindow>(KEYS.windowMain),
    getIslandWindow: () => container.resolveOptional<BrowserWindow>(KEYS.windowIsland),
    // Desktop control unlocked voice; when it ends the main window is restored,
    // so voice must be torn down (see exitDesktopMode). `voice` is registered
    // above, so hand it over directly.
    getVoice: () => voice,
    // Stamp the EFFECTIVE engine (background=cua / foreground=xdotool) onto the
    // desktop control signal so the overlay + live-tracks UI know which is REALLY
    // driving. effectiveMode() (not getMode()) accounts for the transparent
    // fallback: a 'background' request while cua is unavailable actually runs in
    // the foreground (xdotool moves the real pointer), so the overlay must show
    // its glide cursor — getMode() would have said 'background' and painted nothing.
    getDesktopMode: () => desktop.effectiveMode()
  })
  container.register('agent.control', agentControl)
  container.registerDisposable('agent.control', () => agentControl.dispose())

  registerIpc(container)

  await lifecycle.boot()

  if (current.island.mode === 'persistent') {
    // Show the persistent island pill once its renderer is ready. `ready-to-show`
    // is a ONE-SHOT event that has very likely ALREADY fired during the awaited
    // `lifecycle.boot()` above (the island renderer is tiny), in which case a
    // freshly-attached `.once` listener would never run and the configured pill
    // would silently never appear. So also show immediately when the renderer
    // has already finished loading; isVisible() guards against a double-show.
    const showIsland = (): void => {
      if (!islandWindow.isDestroyed() && !islandWindow.isVisible()) islandWindow.showInactive()
    }
    islandWindow.once('ready-to-show', showIsland)
    if (!islandWindow.webContents.isLoading()) showIsland()
  }

  return { container, mainWindow, islandWindow, config, bus }
}

/** Builds the SQLite-backed session persistence adapter (null when no db). */
function buildSessionStore(db: DatabaseService | null): SessionPersistence | null {
  if (!db) return null
  const sessions = new SessionRepository(db)
  const messages = new MessageRepository(db)
  const usage = new UsageRepository(db)
  return {
    insertSession: (s) => sessions.insert(s),
    listRecent: (limit) => sessions.listRecent(limit),
    latestForWorkspace: (workspace) => sessions.latestForWorkspace(workspace),
    sessionForConversation: (key) => sessions.sessionForConversation(key),
    bindConversation: (key, sessionId, workspace) => sessions.bindConversation(key, sessionId, workspace),
    getSession: (id) => sessions.get(id),
    insertMessage: (m) => messages.insert(m),
    listMessages: (id) => messages.listBySession(id),
    deleteSession: (id) => { messages.deleteBySession(id); sessions.delete(id) },
    clearMessages: (id) => messages.deleteBySession(id),
    upsertUsage: (d) => usage.upsert(d),
    recordUsageEvent: (d) => usage.insertEvent(d),
    sumUsage: () => usage.sum(),
    getUsage: (id) => usage.get(id),
    lastTurn: (id) => usage.lastTurn(id),
    usageStats: () => usage.stats(Date.now())
  }
}

/**
 * Builds the SQLite-backed knowledge-graph persistence adapter (null when no
 * db). Delegates every seam method to the prepared-statement repository so the
 * KnowledgeService/Extractor stay decoupled from the concrete SQLite layer.
 */
function buildEmbeddingStore(db: DatabaseService | null): EmbeddingPersistence | null {
  if (!db) return null
  const repo = new EmbeddingRepository(db)
  return {
    getMany: (keys, model) => repo.getMany(keys, model),
    upsert: (entry) => repo.upsert(entry)
  }
}

function buildKnowledgeStore(db: DatabaseService | null): KnowledgePersistence | null {
  if (!db) return null
  const repo = new KnowledgeRepository(db)
  return {
    insertNode: (draft) => repo.insertNode(draft),
    reinforceNode: (id, opts) => repo.reinforceNode(id, opts),
    invalidateNode: (id) => repo.invalidateNode(id),
    findByProp: (type, field, value) => repo.findByProp(type, field, value),
    findByNormName: (type, norm, scope) => repo.findByNormName(type, norm, scope),
    getNode: (id) => repo.getNode(id),
    insertEdge: (draft) => repo.insertEdge(draft),
    reinforceEdge: (id) => repo.reinforceEdge(id),
    findEdge: (s, t, rel) => repo.findEdge(s, t, rel),
    addSource: (draft) => repo.addSource(draft),
    sources: (nodeId) => repo.sources(nodeId),
    edgesForNode: (nodeId) => repo.edgesForNode(nodeId),
    neighborNodes: (nodeId) => repo.neighborNodes(nodeId),
    graph: (filter) => repo.graph(filter),
    neighborhood: (id, hops, allowPrivate) => repo.neighborhood(id, hops, allowPrivate),
    search: (query, filter) => repo.search(query, filter),
    stats: () => repo.stats(),
    retrieve: (scopes, allowPrivate, limit, types) => repo.retrieve(scopes, allowPrivate, limit, types),
    personNodes: () => repo.personNodes(),
    recentTaskNodes: (scopes, limit) => repo.recentTaskNodes(scopes, limit),
    getExtractState: (scope) => repo.getExtractState(scope),
    setExtractState: (scope, state) => repo.setExtractState(scope, state),
    listSessions: (limit) => repo.listSessions(limit),
    messagesForSessionAfter: (sessionId, afterId, limit) => repo.messagesForSessionAfter(sessionId, afterId, limit),
    listSourceContacts: () => repo.listSourceContacts()
  }
}

/** Builds the SQLite-backed marketplace-registry adapter (null → no db). */
function buildMarketplaceStore(db: DatabaseService | null): MarketplacePersistence | null {
  if (!db) return null
  const repo = new MarketplaceRepository(db)
  return {
    list: () => repo.list(),
    get: (id) => repo.get(id),
    upsert: (rec) => repo.upsert(rec),
    setEnabled: (id, enabled) => repo.setEnabled(id, enabled),
    remove: (id) => repo.remove(id),
    getBody: (id) => repo.getBody(id)
  }
}

/** Builds the SQLite-backed orchestration KB adapter (null → in-memory only). */
function buildOrchestrationStore(db: DatabaseService | null): OrchestrationPersistence | null {
  return db ? new OrchestrationRepository(db) : null
}

/**
 * Builds the SQLite-backed per-subagent results adapter (§2.18; null → no db →
 * no-op persistence). Delegates the two seam methods to the prepared-statement
 * repository so {@link SubAgentService} stays decoupled from the SQLite layer.
 */
function buildSubAgentStore(db: DatabaseService | null): SubAgentPersistence | null {
  if (!db) return null
  const repo = new SubAgentResultsRepository(db)
  return {
    insert: (result) => repo.insert(result),
    listByParent: (parentTaskId) => repo.listByParent(parentTaskId)
  }
}

/** Builds the SQLite-backed episode persistence adapter (null when no db). */
function buildEpisodeStore(db: DatabaseService | null): EpisodePersistence | null {
  if (!db) return null
  const repo = new EpisodeRepository(db)
  return {
    insert: (ep) => repo.insert(ep),
    recentByWorkspace: (ws, limit) => repo.recentByWorkspace(ws, limit),
    searchRelevant: (ws, goal, limit) => repo.searchRelevant(ws, goal, limit),
    failuresRelevant: (ws, goal, limit) => repo.failuresRelevant(ws, goal, limit)
  }
}

/** Builds the SQLite-backed working-memory (current-plan) adapter (null when no
 *  db) — persists the agent's write_todos checklist per scope so it survives a
 *  restart and is re-pinned into the next turn. */
function buildWorkingMemoryStore(db: DatabaseService | null): WorkingMemoryPersistence | null {
  if (!db) return null
  const repo = new WorkingMemoryRepository(db)
  return {
    getPlan: (scope) => repo.getPlan(scope),
    setPlan: (scope, items) => repo.setPlan(scope, items),
    clear: (scope) => repo.clear(scope)
  }
}

/** Builds the SQLite-backed procedural-recipe adapter (null when no db) —
 *  persists the agent's reusable named procedures so they survive a restart. */
function buildRecipeStore(db: DatabaseService | null): RecipePersistence | null {
  if (!db) return null
  const repo = new RecipeRepository(db)
  return {
    upsert: (recipe) => repo.upsert(recipe),
    getByName: (scope, name) => repo.getByName(scope, name),
    list: (scope, limit) => repo.list(scope, limit),
    incrementUse: (scope, name) => repo.incrementUse(scope, name)
  }
}

/** Builds the SQLite-backed long-term-profile adapter (null when no db) —
 *  frequency-counted command stems + coding-style notes. */
function buildProfileStore(db: DatabaseService | null): ProfilePersistence | null {
  if (!db) return null
  const repo = new ProfileRepository(db)
  return {
    record: (entry) => repo.record(entry),
    topByKind: (scope, kind, limit) => repo.topByKind(scope, kind, limit)
  }
}

/** Builds the SQLite-backed WhatsApp persistence adapter (null when no db). */
function buildWhatsAppStore(db: DatabaseService | null): WhatsAppPersistence | null {
  if (!db) return null
  const repo = new WhatsAppRepository(db)
  return {
    upsertContact: (c) => repo.upsertContact(c),
    listContacts: () => repo.listContacts(),
    insertMessage: (m, waId) => repo.insertMessage(m, waId),
    listMessages: (jid) => repo.listMessages(jid),
    historyAnchors: (limit) => repo.historyAnchors(limit),
    listOutbound: () => repo.listOutbound(),
    replaceOutbound: (jid, texts) => repo.replaceOutbound(jid, texts),
    insertDeadLetter: (entry) => repo.insertDeadLetter(entry),
    listDeadLetters: () => repo.listDeadLetters(),
    clearAll: () => repo.clearAll()
  }
}
/** Builds the SQLite-backed agent-communication persistence adapter (null when
 *  no db) — durably records every inter-agent relay so the network log survives
 *  a restart, and seeds the in-memory ring on startup. */
function buildAgentCommStore(db: DatabaseService | null): AgentCommPersistence | null {
  if (!db) return null
  const repo = new AgentCommRepository(db)
  return {
    record: (rec) => repo.record(rec),
    recent: (limit) => repo.recent(limit)
  }
}

/** LIFO disposers: db closes last so everything above can still write. */
function registerCleanup(
  container: Container,
  fanout: RendererFanout,
  bus: EventBus,
  db: DatabaseService | null
): void {
  container.registerDisposable('db', () => {
    try {
      db?.close()
    } catch (err) {
      // SILENT-OK (Wave 2.2): log-only ON PURPOSE. This runs during shutdown —
      // there is no window left to show a report and no next turn to degrade.
      log.error('db close failed', err)
    }
  })
  container.registerDisposable('search', () => container.resolve<SearchEngineService>(KEYS.searchEngine).stop())
  container.registerDisposable('telegram', () => container.resolve<TelegramBotService>(KEYS.telegram).stop())
  container.registerDisposable('whatsapp', () => container.resolve<WhatsAppBridge>(KEYS.whatsapp).stop())
  container.registerDisposable('mcp', () => container.resolve<McpService>(KEYS.mcp).disconnectAll())
  container.registerDisposable('knowledge', () => {
    const kg = container.resolveOptional<{ dispose?: () => void }>(KEYS.knowledge)
    kg?.dispose?.()
  })
  container.registerDisposable('episodes', () => {
    const ep = container.resolveOptional<{ dispose?: () => void }>(KEYS.episodes)
    ep?.dispose?.()
  })
  container.registerDisposable('terminal', () => container.resolve<TerminalService>(KEYS.terminal).killAll())
  container.registerDisposable('voice', () => {
    const voice = container.resolveOptional<IVoiceEngine & { dispose?: () => Promise<void> }>(KEYS.voice)
    return voice?.dispose?.()
  })
  container.registerDisposable('fanout', () => fanout.stop())
  container.registerDisposable('bus', () => bus.removeAllListeners())
}

/**
 * Probe for the optional native tools the voice + desktop features depend on
 * and broadcast which are missing so the renderer can warn the user. Best
 * effort: a probe failure just marks that tool missing.
 */
async function checkDependencies(bus: EventBus): Promise<void> {
  // `ffmpeg` is deliberately NOT probed any more. The renderer captures 16 kHz
  // mono PCM directly, so speech-to-text no longer converts anything — ffmpeg
  // survives only as a fallback for audio no current code path produces, and
  // listing it here told users to install a binary the app does not need.
  const required = ['xdotool', 'wmctrl', 'import']
  const present: string[] = []
  const missing: string[] = []
  await Promise.all(
    required.map(
      (bin) =>
        new Promise<void>((resolve) => {
          execFile('which', [bin], { timeout: 4_000, env: pathAugmentedEnv() }, (err, stdout) => {
            if (!err && String(stdout).trim()) present.push(bin)
            else missing.push(bin)
            resolve()
          })
        })
    )
  )
  bus.emit('dep:check-result', { missing, present })
  if (missing.length) log.warn('missing optional dependencies:', missing.join(', '))
}

/** PATH augmented with common user install dirs (GUI launch has a thin PATH). */
function pathAugmentedEnv(): NodeJS.ProcessEnv {
  const extra = ['/usr/local/bin', '/opt/homebrew/bin', `${process.env.HOME ?? ''}/.local/bin`]
  const merged = [process.env.PATH ?? '', ...extra].filter(Boolean).join(':')
  return { ...process.env, PATH: merged }
}

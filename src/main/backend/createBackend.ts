import { BrowserWindow, session as electronSession } from 'electron'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { createLogger } from '@shared/logger'
import { Container } from '../di/Container'
import type { ChatMessage } from '@shared/types'
import {
  KEYS,
  type SessionPersistence,
  type IVoiceEngine,
  type WhatsAppPersistence,
  type KnowledgePersistence,
  type EpisodePersistence,
  type MarketplacePersistence,
  type SubAgentPersistence,
  type RetrievalPersistence,
  type IMarketplaceService,
  type ISessionService
} from '../contracts'

import { ConfigService } from '../core/ConfigService'
import { EventBus } from '../core/EventBus'
import { LifecycleManager } from '../core/LifecycleManager'
import { RendererFanout } from '../core/RendererFanout'
import { ChannelHealthRegistry } from '../core/channelHealth'
import { changedUnder } from '../core/settingsDiagnostics'
import { reportError } from '../core/ErrorReporter'
import { DatabaseService } from '../core/DatabaseService'
import { SessionRepository } from '../db/repositories/SessionRepository'
import { MessageRepository } from '../db/repositories/MessageRepository'
import { UsageRepository } from '../db/repositories/UsageRepository'
import { WhatsAppRepository } from '../db/repositories/WhatsAppRepository'
import { KnowledgeRepository } from '../db/repositories/KnowledgeRepository'
import { EpisodeRepository } from '../db/repositories/EpisodeRepository'
import { MarketplaceRepository } from '../db/repositories/MarketplaceRepository'
import { OrchestrationRepository, type OrchestrationPersistence } from '../db/repositories/OrchestrationRepository'
import { SubAgentResultsRepository } from '../db/repositories/SubAgentResultsRepository'
import { RetrievalRepository } from '../db/repositories/RetrievalRepository'
import { buildArtifactStore } from './artifactStore'

import { PathValidator } from '../security/PathValidator'
import { SecurityGateway } from '../security/SecurityGateway'

import { ProviderService } from '../provider/ProviderService'
import { EmbeddingService } from '../embedding/EmbeddingService'
import { ToolRegistry, createBuiltinTools } from '../agent/tools'
import { createSubAgentTools } from '../agent/tools/builtin/SubAgentTools'
import { createOrchestrationTools } from '../agent/tools/builtin/OrchestrationTools'
import { createArtifactTools } from '../agent/tools/builtin/ArtifactTools'
import { createTodoTools } from '../agent/tools/builtin/TodoTools'
import { createVoiceTools } from '../agent/tools/builtin/VoiceTools'
import { Orchestrator } from '../agent/Orchestrator'
import { SubAgentService } from '../agent/SubAgentService'
import { selectSubAgentModel, inferRequiresVision } from '../agent/subAgentModelSelect'
import { OrchestrationService } from '../agent/OrchestrationService'
import { McpService } from '../agent/mcp/McpService'
import { AgentControlCoordinator } from '../agent/AgentControlCoordinator'
import { SearchEngineService } from '../search/SearchEngineService'

import { MemoryService } from '../memory/MemoryService'
import { RetrievalService } from '../memory/RetrievalService'
import { EpisodeService } from '../memory/EpisodeService'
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
import { BrowserController } from '../browser/BrowserController'
import { createDesktopTools } from '../agent/tools/builtin/DesktopTools'
import { createBrowserTools } from '../agent/tools/builtin/BrowserTools'
import { createIdentityTools } from '../agent/tools/builtin/IdentityTools'
import { createKnowledgeTools } from '../agent/tools/builtin/KnowledgeTools'
import { createMessagingTools } from '../agent/tools/builtin/MessagingTools'
import { createWebSearchTools } from '../agent/tools/builtin/WebSearchTools'
import { FileService } from '../services/FileService'
import { TerminalService } from '../services/TerminalService'
import { TelegramBotService } from '../services/TelegramBridge'
import { WhatsAppBridge } from '../services/WhatsAppBridge'

import { createMainWindow } from '../windows/mainWindow'
import { createIslandWindow } from '../windows/islandWindow'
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
  container.register(KEYS.security, new SecurityGateway(pathValidator))

  // ── database (optional — missing native binding is non-fatal) ────────────
  let db: DatabaseService | null = null
  try {
    db = new DatabaseService()
  } catch (err) {
    log.error('SQLite unavailable (run `npm run rebuild`):', err)
  }
  container.register(KEYS.database, db)

  // ── agent brain ──────────────────────────────────────────────────────────
  const provider = container.register(KEYS.provider, new ProviderService(config))
  const tools = new ToolRegistry()
  // Mutable workspace root the builtin tools resolve on every call. Defaults to
  // home; opening a project folder (project:open) re-points it so the agent's
  // file/shell/search tools operate on the folder the user actually loaded.
  const projectRoot = container.register(KEYS.projectRoot, { path: homedir() })
  tools.registerAll(createBuiltinTools(() => projectRoot.path, () => config.get().limits, pathValidator))

  // Auto-managed local SearXNG engine (Podman/Docker), started on boot and
  // stopped on quit. Constructed before the web-search tools for clarity.
  const searchEngine = container.register(KEYS.searchEngine, new SearchEngineService(config))

  // Free, unlimited web search over the self-hosted SearXNG endpoint (70+
  // engines, parallel queries) plus SSRF-hardened page extraction. Reads live
  // search settings each call.
  tools.registerAll(createWebSearchTools(() => config.get().search))

  // computer-use surfaces: desktop (X11) + embedded browser (WebContentsView)
  const desktop = container.register(KEYS.desktop, new DesktopController())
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
      hasElementCoordinateSource: () => desktop.elementSourceAvailable()
    })
  )
  tools.registerAll(createBrowserTools(browser))

  // Long-term identity: owner profile + per-conversation profiles + summaries,
  // stored in a dedicated directory so the agent remembers who it serves and
  // who it talks to across restarts.
  const identity = container.register(KEYS.identity, new IdentityService())
  tools.registerAll(createIdentityTools(identity))
  container.register(KEYS.toolRegistry, tools)

  // Memory persists its rolling digest through the identity summary store, so a
  // conversation's gist survives a restart.
  const memory = container.register(KEYS.memory, new MemoryService(db, identity, () => config.get().limits.memoryWindowSize))
  const approval = container.register(KEYS.approval, new ApprovalService(config, bus))
  // Shared artifact store (assistant + code): the durable hand-off surface for
  // subagents — write once, reference by name. Degrades to a no-op without a db.
  const artifactStore = container.register(KEYS.artifacts, buildArtifactStore(db, bus))
  if (artifactStore) tools.registerAll(createArtifactTools(artifactStore))
  // Live task checklist (assistant + code) — the agent's plan, streamed to the UI.
  tools.registerAll(createTodoTools(bus))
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
      (w) => container.resolveOptional<ISessionService>(KEYS.session)?.latestForWorkspace(w)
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
      (taskId) => container.resolveOptional<ISessionService>(KEYS.session)?.sessionForTask(taskId)
    )
  )
  // The orchestrator persists each remembered turn (assistant tool_use turn +
  // compact tool_result turn) to the active session WITH its tool trail, so the
  // agent's actions/results survive a restart. Lazy resolve for the same reason.
  const persistTurn = (taskId: string, message: ChatMessage): void =>
    container.resolveOptional<ISessionService>(KEYS.session)?.appendForTask(taskId, message)
  // Semantic retrieval (vector-embedding RAG): embeds turns and retrieves the
  // most relevant past memories for each prompt as an extra context layer.
  // EmbeddingService talks to an OpenAI-compatible /embeddings endpoint (the
  // chat provider's by default); both degrade to a no-op when embeddings are
  // unavailable, so the orchestrator's existing memory layers are never lost.
  const embedding = container.register(KEYS.embedding, new EmbeddingService(config))
  const retrieval = container.register(
    KEYS.retrieval,
    new RetrievalService(embedding, buildRetrievalStore(db), () => config.get().retrieval)
  )
  const orchestrator = container.register(
    KEYS.orchestrator,
    new Orchestrator(
      provider, tools, bus, approval, memory, identity, () => projectRoot.path, knowledge, episodes, persistTurn,
      // Lazy: marketplace is constructed just below; installed skills' playbooks
      // are injected into the system prompt at run time.
      (w) => container.resolveOptional<IMarketplaceService>(KEYS.marketplace)?.skillContextFor(w) ?? '',
      () => config.get().limits,
      retrieval
    )
  )
  const session = container.register(KEYS.session, new SessionService(db, bus, buildSessionStore(db)))
  const chat = container.register(KEYS.chat, new ChatService(config, orchestrator, memory, session, bus))
  // Live MCP client: connects stdio/remote MCP servers and registers their
  // tools (`mcp__<id>__<tool>`) into the agent's registry.
  const mcp = container.register(KEYS.mcp, new McpService(tools, bus))
  // Marketplace: curated MCP catalog + custom servers + live ClawHub skills.
  // Skills become prompt playbooks injected into the assistant/code agents.
  container.register(KEYS.marketplace, new MarketplaceService(buildMarketplaceStore(db), mcp, bus))

  // ── workspace / island / voice / services ────────────────────────────────
  const workspace = new WorkspaceService(bus)
  workspace.onBeforeSwitch = (old) => chat.clearSessionMemory(old)
  container.register(KEYS.workspace, workspace)

  const current = config.get()
  container.register(KEYS.island, new IslandController(bus, current.island.mode, current.appearance.accent))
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
    createMessagingTools(whatsapp, telegram, pathValidator, {
      screen: async () => {
        try { return (await desktop.screenshot()).dataUrl } catch { return null }
      },
      browser: async () => {
        try { return await browser.screenshot() } catch { return null }
      }
    })
  )

  // ── renderer fanout (bus → all windows) ──────────────────────────────────
  const fanout = new RendererFanout(bus, () => BrowserWindow.getAllWindows())
  fanout.start()
  container.register(KEYS.fanout, fanout)

  // Passive channel-health cache: subscribes to `channel:health` at boot and
  // records the latest health per channel (voice/telegram/whatsapp). Kept a
  // pure bus-subscriber so the emit sites never import it. Seeds the renderer's
  // useChannelHealth() hook via the channel:get-health IPC getter (2.3).
  const channelHealth = container.register(KEYS.channelHealth, new ChannelHealthRegistry(bus))
  container.registerDisposable('channel-health', () => channelHealth.dispose())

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
  lifecycle.on('post-init', 'app-indexer.refresh', () => {
    setTimeout(() => container.resolve<AppIndexer>(KEYS.appIndexer).refresh(), 100)
  })
  // Re-register the active session per workspace from persisted state so the
  // frontend's live/fleet snapshot (session.listState) attaches to the resumed
  // sessions right after a restart instead of showing nothing (fixes S4). Runs
  // before the channels start so an inbound message finds its session already
  // registered. Synchronous + cheap (indexed latest-per-workspace lookups).
  lifecycle.on('post-init', 'sessions.restore', () => session.restoreActiveSessions())
  // Fire-and-forget (like search.start / marketplace.init below): both start()
  // calls connect over the NETWORK, and awaiting them here would let a slow/
  // stalled connect block `lifecycle.boot()` — which in turn delays createBackend
  // resolving and the post-boot window/quit wiring. Both services handle their
  // own connect errors internally; a stray rejection is caught by the global
  // unhandledRejection handler.
  lifecycle.on('post-init', 'telegram.start', () => { void telegram.start() })
  lifecycle.on('post-init', 'whatsapp.start', () => { void whatsapp.start() })
  // Bounded knowledge-graph catch-up over existing sessions/messages/contacts
  // (non-blocking; high-water marks in kg_extract_state keep it cheap).
  lifecycle.on('post-init', 'kg.backfill', () => {
    setTimeout(() => { void knowledge.reindexIfBehind() }, 1_500)
  })
  // Reconnect MCP servers the user enabled (non-blocking; failures show as
  // 'error' status in the marketplace, never block boot).
  lifecycle.on('post-init', 'marketplace.init', () => {
    setTimeout(() => { void container.resolve<IMarketplaceService>(KEYS.marketplace).initEnabled() }, 2_000)
  })
  // Bring the local web-search engine up on boot (non-blocking).
  lifecycle.on('post-init', 'search.start', () => { void searchEngine.start() })
  // Arm the offline wake word if the user enabled it (non-blocking).
  lifecycle.on('post-init', 'wakeword.start', () => { const v = config.get().voice; if (v.enabled && v.wakeWord) void wakeWord.start() })
  // Probe for the optional native tools the voice/desktop features rely on and
  // report which are missing so the renderer can warn the user (the event had
  // no producer before, so the dependency banner never fired).
  lifecycle.on('post-init', 'dep.check', () => { void checkDependencies(bus) })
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
  browser.attach(mainWindow)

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
    getIslandWindow: () => container.resolveOptional<BrowserWindow>(KEYS.windowIsland)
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

/**
 * Builds the SQLite-backed semantic-retrieval vector store (null → no db → the
 * RetrievalService degrades to a no-op). Delegates the seam methods to the
 * prepared-statement repository so the service stays decoupled from SQLite.
 */
function buildRetrievalStore(db: DatabaseService | null): RetrievalPersistence | null {
  if (!db) return null
  const repo = new RetrievalRepository(db)
  return {
    insert: (row) => repo.insert(row),
    hasHash: (scope, hash) => repo.hasHash(scope, hash),
    listByScope: (scope, limit) => repo.listByScope(scope, limit),
    pruneScope: (scope, keep) => repo.pruneScope(scope, keep)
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
    remove: (id) => repo.remove(id)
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

/** Builds the SQLite-backed WhatsApp persistence adapter (null when no db). */
function buildWhatsAppStore(db: DatabaseService | null): WhatsAppPersistence | null {
  if (!db) return null
  const repo = new WhatsAppRepository(db)
  return {
    upsertContact: (c) => repo.upsertContact(c),
    listContacts: () => repo.listContacts(),
    insertMessage: (m) => repo.insertMessage(m),
    listMessages: (jid) => repo.listMessages(jid),
    listOutbound: () => repo.listOutbound(),
    replaceOutbound: (jid, texts) => repo.replaceOutbound(jid, texts),
    insertDeadLetter: (entry) => repo.insertDeadLetter(entry),
    listDeadLetters: () => repo.listDeadLetters(),
    clearAll: () => repo.clearAll()
  }
}

/** LIFO disposers: db closes last so everything above can still write. */
function registerCleanup(
  container: Container,
  fanout: RendererFanout,
  bus: EventBus,
  db: DatabaseService | null
): void {
  container.registerDisposable('db', () => { try { db?.close() } catch (err) { log.error('db close failed', err) } })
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
  const required = ['ffmpeg', 'xdotool', 'wmctrl', 'import']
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

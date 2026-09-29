import { app, BrowserWindow, desktopCapturer, screen as electronScreen, session as electronSession } from 'electron'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { dataDir, augmentedPath } from '../core/paths'
import { mkdirSync, existsSync, statSync, readdirSync, renameSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { createLogger } from '@shared/logger'
import { IPC } from '@shared/ipc'
import { Container } from '../di/Container'
import { isHardIsolatedWorkspace, type ChatMessage, type WorkspaceId } from '@shared/types'
import {
  KEYS,
  type SessionPersistence,
  type WhatsAppPersistence,
  type AgentCommPersistence,
  type KnowledgePersistence,
  type EpisodePersistence,
  type EmbeddingPersistence,
  type WorkingMemoryPersistence,
  type ContextStatePersistence,
  type MessageRef,
  type RecipePersistence,
  type ProfilePersistence,
  type MarketplacePersistence,
  type McpDiscoveryPersistence,
  type SwarmPersistence,
  type IMarketplaceService,
  type ISessionService,
  type IChatService
} from '../contracts'

import { ConfigService } from '../core/ConfigService'
import { EventBus } from '../core/EventBus'
import { LifecycleManager } from '../core/LifecycleManager'
import { RendererFanout, registeredAppWindowAudience } from '../core/RendererFanout'
import { ChannelHealthRegistry } from '../core/channelHealth'
import { ErrorLogRegistry, MetricsRegistry } from '../core/diagnostics'
import { IssueRegistry } from '../core/controlRoom'
import { changedUnder } from '../core/settingsDiagnostics'
import { report, reportError, setErrorSink } from '../core/ErrorReporter'
import { DatabaseService } from '../core/DatabaseService'
import { SessionRepository } from '../db/repositories/SessionRepository'
import { MessageRepository } from '../db/repositories/MessageRepository'
import { AttachmentStore, offloadMessageImages, rehydrateMessageImages } from '../chat/AttachmentStore'
import { UsageRepository } from '../db/repositories/UsageRepository'
import { WhatsAppRepository } from '../db/repositories/WhatsAppRepository'
import { AgentCommRepository } from '../db/repositories/AgentCommRepository'
import { KnowledgeRepository } from '../db/repositories/KnowledgeRepository'
import { EpisodeRepository } from '../db/repositories/EpisodeRepository'
import { EmbeddingRepository } from '../db/repositories/EmbeddingRepository'
import { WorkingMemoryRepository } from '../db/repositories/WorkingMemoryRepository'
import { ContextStateRepository } from '../db/repositories/ContextStateRepository'
import { RecipeRepository } from '../db/repositories/RecipeRepository'
import { ProfileRepository } from '../db/repositories/ProfileRepository'
import { MarketplaceRepository } from '../db/repositories/MarketplaceRepository'
import { McpRegistryRepository } from '../db/repositories/McpRegistryRepository'
import { SwarmRepository } from '../db/repositories/SwarmRepository'
import { buildArtifactStore } from './artifactStore'
import { registerDatabaseOwnership } from './databaseOwnership'

import { PathValidator } from '../security/PathValidator'
import { SecurityGateway } from '../security/SecurityGateway'

import { ProviderService } from '../provider/ProviderService'
import { ToolRegistry, createBuiltinTools } from '../agent/tools'
import { GenerationSnapshotService } from '../agent/GenerationSnapshotService'
import { createToolLoaderTools } from '../agent/tools/toolGroups'
import { workspaceRootDirs, resolveWorkspaceRoot, workspacesRoot, perUserSubdir } from '../agent/tools/workspaceRoots'
import { currentSandbox, pinnedProjectRoot } from '../core/correlation'
import { createSwarmTools } from '../agent/tools/builtin/SwarmTools'
import { createAgentCommTools } from '../agent/tools/builtin/AgentCommTools'
import { createAskTools } from '../agent/tools/builtin/AskTools'
import { createControlRoomTools } from '../agent/tools/builtin/ControlRoomTools'
import { createTransferTools } from '../agent/tools/builtin/TransferTools'
import { FileTransferService } from '../transfer/FileTransferService'
import { AgentCommService } from '../agent/AgentCommService'
import { createArtifactTools } from '../agent/tools/builtin/ArtifactTools'
import { createRenderDocumentTools } from '../agent/tools/builtin/RenderDocumentTools'
import { createWhiteboardTools } from '../agent/tools/builtin/WhiteboardTools'
import { createTodoTools } from '../agent/tools/builtin/TodoTools'
import { createNotesTools } from '../agent/tools/builtin/NotesTools'
import { createRecipeTools } from '../agent/tools/builtin/RecipeTools'
import { createProfileTools } from '../agent/tools/builtin/ProfileTools'
import { createSpeechTools } from '../agent/tools/builtin/SpeechTools'
import { Orchestrator } from '../agent/Orchestrator'
import { SwarmService } from '../swarm/SwarmService'
import { selectSubAgentModel, inferRequiresVision } from '../swarm/modelSelect'
import { McpService } from '../agent/mcp/McpService'
import { AgentControlCoordinator } from '../agent/AgentControlCoordinator'
import { SearchEngineService } from '../search/SearchEngineService'
import { UpdateService } from '../services/UpdateService'

import { MemoryService } from '../memory/MemoryService'
import { digestBudgetFor } from '../agent/context/volatileBudget'
import { WorkingMemoryService } from '../memory/WorkingMemoryService'
import { RecipeService } from '../memory/RecipeService'
import { LongTermProfileService } from '../memory/LongTermProfileService'
import { EpisodeService } from '../memory/EpisodeService'
import { EmbeddingService } from '../memory/EmbeddingService'
import { MarketplaceService } from '../marketplace/MarketplaceService'
import { McpDiscoveryService } from '../marketplace/McpDiscoveryService'
import { createMcpDiscoveryTools } from '../agent/tools/builtin/McpDiscoveryTools'
import { IdentityService } from '../identity/IdentityService'
import { KnowledgeService } from '../knowledge/KnowledgeService'
import { KnowledgeGateway } from '../knowledge/KnowledgeGateway'
import { ApprovalService } from '../chat/ApprovalService'
import { AskService } from '../chat/AskService'
import { SessionService } from '../chat/SessionService'
import { SessionJournal } from '../chat/SessionJournal'
import { ChatService } from '../chat/ChatService'

import { WorkspaceService } from '../workspace/WorkspaceService'
import { IslandController } from '../island/IslandController'
import { LiveVoiceEngine } from '../voice/LiveVoiceEngine'
import { WakeWordEngine } from '../voice/WakeWordEngine'
import { AppIndexer } from '../system/AppIndexer'
import { TaskStore, type LiveTaskPersistence } from '../live/TaskStore'
import { ResourceBroker } from '../live/ResourceBroker'
import { TaskSupervisor } from '../live/TaskSupervisor'
import { createLiveMainTools, createLiveWorkerTools } from '../live/LiveTools'
import { LiveTaskRepository } from '../db/repositories/LiveTaskRepository'
import { BrowserOsEngine } from '../browser/BrowserOsEngine'
import { ComputerUseEngine } from '../system/ComputerUseEngine'
import { RemotionEngine } from '../remotion/RemotionEngine'
import { createBrowserEngineTools } from '../agent/tools/builtin/BrowserEngineTools'
import { createComputerUseTools } from '../agent/tools/builtin/ComputerUseTools'
import { createRemotionTools } from '../agent/tools/builtin/RemotionTools'
import { createDocumentTools } from '../agent/tools/builtin/DocumentTools'
import { createScheduleTools } from '../agent/tools/builtin/ScheduleTools'
import { SchedulerService, createFileSchedulerStore } from '../schedule/SchedulerService'
import { DocumentService } from '../documents/DocumentService'
import { createPdfRenderer } from '../documents/pdfRender'
import { FileViewer } from '../documents/FileViewer'
import { WhiteboardWatcher } from '../documents/WhiteboardWatcher'
import { WhiteboardDrawBuffer } from '../documents/WhiteboardDrawBuffer'
import { createIdentityTools } from '../agent/tools/builtin/IdentityTools'
import { createKnowledgeTools } from '../agent/tools/builtin/KnowledgeTools'
import { createRecallTools } from '../agent/tools/builtin/RecallTools'
import { createKnowledgeFabricTools } from '../agent/tools/builtin/KnowledgeFabricTools'
import { QdrantBackend } from '../knowledge/fabric/QdrantBackend'
import { LightRagBackend } from '../knowledge/fabric/LightRagBackend'
import { KnowledgeFabric } from '../knowledge/fabric/KnowledgeFabric'
import { KnowledgeFabricBridge } from '../knowledge/fabric/KnowledgeFabricBridge'
import { KnowledgeFabricIngestor } from '../knowledge/fabric/KnowledgeFabricIngestor'
import { createSkillTools } from '../agent/tools/builtin/SkillTools'
import { createSkillDiscoveryTools } from '../agent/tools/builtin/SkillDiscoveryTools'
import { createSkillMarketplaceTools } from '../agent/tools/builtin/SkillMarketplaceTools'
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
  // Install the process-wide error sink FIRST, so `report(...)` works from the
  // many modules that hold no bus (DatabaseService, IdentityService,
  // WorkingMemoryService, ProviderService, …) — including for failures raised
  // during the rest of this composition, like SQLite being unavailable below.
  setErrorSink(bus)
  container.registerDisposable('error-sink', () => setErrorSink(null))
  // Registered HERE, at the very top, so LIFO disposal tears the bus down LAST.
  // It used to be registered at the END of composition, which made it the 2nd
  // disposer to run — every one of the ~20 disposers after it then emitted its
  // shutdown events (channel health going offline, final status, error reports)
  // into a bus with no listeners left. Anything that depends on the bus during
  // teardown must be able to use it.
  container.registerDisposable('bus', () => bus.removeAllListeners())

  const pathValidator = new PathValidator()
  pathValidator.grantRoot(homedir())
  // The agent's OWN private working directory — where it stores files/images it
  // decides to keep for its own workflows (distinct from the user's project).
  // Granted + created up front so the agent always has a place it fully controls.
  const agentHome = join(dataDir(), 'agent-home')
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
  registerDatabaseOwnership(container, db)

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
  // Restore the last-opened CODE project folder so a restart resumes in the same
  // workspace instead of dropping back to the home dir. Grant it to the
  // PathValidator + re-point the holder (exactly what project:open does) — but
  // only if it still exists; a deleted/renamed folder is skipped here and pruned
  // lazily when the user next clicks it in the recents list. Sessions restore
  // separately (post-init 'sessions.restore').
  try {
    const lastProjectDir = config.get().code.lastProjectDir
    if (
      lastProjectDir &&
      lastProjectDir !== homedir() &&
      existsSync(lastProjectDir) &&
      statSync(lastProjectDir).isDirectory()
    ) {
      pathValidator.grantRoot(lastProjectDir)
      projectRoot.path = lastProjectDir
      log.info('restored last project root:', lastProjectDir)
    }
  } catch (err) {
    log.warn('could not restore last project root:', (err as Error).message)
  }
  // Runtime per-workspace Full-Access flags (the composer's Ask/Full toggle,
  // set via the `permissions:set` IPC). When a workspace is "full", approval
  // prompts are skipped AND the file/shell/search tools operate outside the
  // workspace jail. NOT persisted — resets to "ask" on restart, so full access
  // is always an explicit per-session opt-in.
  // TYPED at the registration site. It was `{ full: {} }`, so `access.full` was
  // inferred as `{}` and every read/write went through an implicit-any index —
  // `access.full['telegran']` (a typo) would have compiled and silently answered
  // undefined. `ipc.ts` already declared the intended shape when resolving it;
  // stating it here too means the producer and the consumer agree.
  const access = container.register(KEYS.access, { full: {} as Partial<Record<WorkspaceId, boolean>> })
  // Telegram is the owner's OWN single-purpose bridge (one authorized chat id),
  // so it runs with FULL ACCESS ALWAYS — no workspace jail, no path/credential
  // firewall — by design. That is what lets an agent on that channel reach any
  // path the owner asks for (e.g. /home/om/portfolio-cyber) instead of hitting
  // "escapes the workspace root". assistant/code stay opt-in via the
  // composer's "Full access" toggle.
  //
  // WhatsApp was ALSO in this list and is now excluded at the source. It is
  // other people's messages, and the contact allowlist only decides WHO may
  // talk to the agent — not what their words are then permitted to do. Four
  // consumers (file, shell and search tools, DocumentService) had each patched
  // the answer back to `false` with their own inline ternary; two others did
  // not, and so honoured Full-Access for a third party: FileViewer read outside
  // the jail, and the Orchestrator's repeat-tool-call loop guard stopped
  // hard-blocking. Excluding it HERE makes every present and future consumer
  // correct by default; the tool-level checks stay as defense in depth (a tool
  // must not have to trust an injected predicate — see audit-regressions).
  // A SANDBOXED run (a live background task, see src/main/live) never has Full
  // Access: it runs on autopilot, so the sandbox is its only boundary.
  const isFullAccess = (w: WorkspaceId): boolean =>
    !currentSandbox() && !isHardIsolatedWorkspace(w) && (w === 'telegram' || access.full[w] === true)
  // Per-workspace data roots: each workspace gets its OWN folder so agents in
  // different workspaces create/store/retrieve files in isolated spaces that
  // never collide. Created + granted to the PathValidator up front (they live
  // under ~/.codexa/workspaces, NOT the PathValidator-blocked ~/.config/codexa).
  // The CODE workspace instead follows the explicitly-opened project when one is
  // loaded (its purpose); every other workspace always uses its dedicated folder.
  const homeDefault = homedir()
  // ONE-TIME MIGRATION (must run BEFORE the dirs are re-created below, or the
  // move target already exists). Earlier builds put the agent-data layout
  // (`sessions/<id>/{agents,shared}`, `MANIFEST.jsonl`) under
  // `~/.config/codexa/workspaces` — the app data dir, which the PathValidator
  // blocks and the Files dock never lists, so an agent's shared project records
  // were written where nobody could see them. The layout now lives under
  // `~/.codexa/workspaces` (the same root the dock shows). Carry any legacy
  // content across once so in-progress work and its provenance survive.
  migrateLegacyWorkspaceData(join(dataDir(), 'workspaces'), workspacesRoot(homeDefault))
  const wsRootDirs = workspaceRootDirs(homeDefault)
  for (const dir of Object.values(wsRootDirs)) {
    try {
      mkdirSync(dir, { recursive: true })
      pathValidator.grantRoot(dir)
    } catch (err) {
      log.warn('could not create workspace data dir:', (err as Error).message)
    }
  }
  // Resolve against the root PINNED for the current turn when there is one, else
  // the live holder. `project:open` re-points the holder at any time and the
  // builtin tools resolve fresh on every call, so an unpinned read let a folder
  // switch silently re-target an in-flight agent's next file/shell call — with no
  // error, because the previous root stays granted in the PathValidator.
  // ChatService pins the snapshot per turn (see its `getProjectRoot`), so a switch
  // now takes effect from the NEXT turn. IPC handlers and scheduled wakes run
  // outside a pinned scope and keep reading the live holder, which is correct for
  // them: they ARE the "current project" surface.
  // A sandboxed background task resolves to its own working folder, so every tool
  // that asks "where do I work" (files, shell, documents, speech, transfers) lands
  // inside the sandbox rather than the workspace root.
  const workspaceRoot = (ws?: WorkspaceId): string =>
    currentSandbox()?.root ?? resolveWorkspaceRoot(ws, pinnedProjectRoot() ?? projectRoot.path, homeDefault, wsRootDirs)
  // Expose the resolver so IPC handlers (the right-side Files dock) can list +
  // open a workspace's central file store without knowing the absolute root.
  container.register(KEYS.workspaceRootResolver, workspaceRoot)
  // Generation-scoped file snapshots → full revert/undo of an agent run. The
  // pre-write hook is threaded into the file tools so every write_file/edit_file
  // is captured under its run's taskId and can later be rolled back safely.
  const generationSnapshots = container.register(
    KEYS.generationSnapshots,
    new GenerationSnapshotService(
      join(dataDir(), 'generations'),
      pathValidator,
      // Refuse to revert a run that is still going. Resolved LAZILY from the
      // container because ChatService is constructed further down this function;
      // `false` before it exists is correct (nothing can be running yet).
      (taskId) => container.resolveOptional<IChatService>(KEYS.chat)?.isTaskActive(taskId) ?? false
    )
  )
  tools.registerAll(
    createBuiltinTools(
      (ws) => workspaceRoot(ws),
      () => config.get().limits,
      pathValidator,
      isFullAccess,
      (info) => generationSnapshots.onFileWrite(info),
      () => currentSandbox()
    )
  )
  // `load_tools` — the lazy tool-group loader. CORE tools ship every step; the
  // heavy groups (LAZY_GROUPS in toolGroups.ts) are activated on demand via this
  // meta-tool (intercepted by the Orchestrator, which also rebuilds its menu per
  // workspace), so the per-turn tool schema stays small.
  tools.registerAll(createToolLoaderTools())

  // Auto-managed local SearXNG engine (Podman/Docker), started on boot and
  // stopped on quit. Constructed before the web-search tools for clarity.
  const searchEngine = container.register(KEYS.searchEngine, new SearchEngineService(config))
  container.registerDisposable('search', () => searchEngine.stop())
  // Update detection: on launch (+ periodically) checks the configured web feed
  // for a newer version and emits `update:available`. Detection-only (never
  // downloads/installs), and inert until settings.updates.feedUrl is set.
  const updateService = new UpdateService({ config, bus, currentVersion: app.getVersion() })
  container.registerDisposable('update', () => updateService.stop())
  // (Its settings:changed re-arm is wired with the other settings consumers,
  // after the channel bridges.)

  // Free, unlimited web search over the self-hosted SearXNG endpoint (70+
  // engines, parallel queries) plus SSRF-hardened page extraction. Reads live
  // search settings each call.
  tools.registerAll(createWebSearchTools(() => config.get().search))

  // Computer-use surfaces are BOTH external engines now (no in-process browser
  // or desktop engine). The BROWSER is BrowserOS — the owner's real Chrome
  // profile, driven via its own mcp__browseros__* tools and mirrored read-only
  // into the render area (see the BrowserOS wiring below). Native DESKTOP control
  // (apps, windows, pointer, keyboard, AT-SPI element reads) is the Cua Driver
  // MCP server, wired through the MCP layer. Both surface to agents as MCP tools;
  // the only builtin browser tools are the engine lifecycle (start/stop/status).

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
  // The WhatsApp bridge is built later; identity tools reach its "who wrote the
  // message I am answering" through this late-bound ref (per-person memory in groups).
  const whatsappTurnRef: {
    current: ((chatJid: string) => { senderJid: string; senderName: string; isOwner: boolean; isGroup: boolean } | undefined) | null
  } = { current: null }
  tools.registerAll(createIdentityTools(identity, { currentTurn: (chatJid) => whatsappTurnRef.current?.(chatJid) }))
  container.register(KEYS.toolRegistry, tools)

  // The live-context ledger + compaction watermark (`context_state`, schema v32),
  // shared by memory (watermark) and the orchestrator (calibration, readings).
  const contextStore = buildContextStateStore(db)

  // Memory persists its rolling digest through the identity summary store, so a
  // conversation's gist survives a restart.
  const memory = container.register(
    KEYS.memory,
    new MemoryService(
      db,
      identity,
      () => config.get().limits.memoryWindowSize,
      // Digest budget AUTO-SCALES with the active model's context window (a 1M
      // model affords a far richer carryover summary than a 32k one); an explicit
      // memoryDigestTokenBudget still wins. Resolved per-call so a model switch or
      // settings edit applies immediately. MUST use the same resolver the
      // Orchestrator feeds into the volatile ceiling, or a digest rendered larger
      // than the shared volatile budget would be dropped from the prompt entirely.
      () => digestBudgetFor(provider.contextWindowFor(), config.get().limits.memoryDigestTokenBudget),
      // The compaction watermark: which transcript rows the digest now covers, so
      // a restored conversation replays only what came after.
      contextStore
    )
  )
  // Tier-1 working memory: persists the agent's current plan (write_todos
  // checklist) per scope so it survives a restart and is re-pinned into the
  // next turn (instead of only streaming to the UI and evaporating).
  const workingMemory = container.register(KEYS.workingMemory, new WorkingMemoryService(buildWorkingMemoryStore(db)))
  const approval = container.register(KEYS.approval, new ApprovalService(bus, isFullAccess))
  // Interactive agent→owner questions (the `ask_questions` tool): the agent
  // raises a form, the owner answers, or the recommended options are auto-picked
  // on timeout/cancel so the agent never hangs. UI workspaces only (the tool's
  // own `workspaces` restricts it to assistant/code).
  const ask = container.register(KEYS.ask, new AskService(bus))
  tools.registerAll(createAskTools(ask))
  // `report_issue` (every workspace + sub-agents): an agent surfaces a problem it
  // hit in its OWN operation to the Control Room. Emits `issue:reported`, which
  // the IssueRegistry above retains and the fanout forwards for a live update.
  tools.registerAll(createControlRoomTools((issue) => bus.emit('issue:reported', issue)))
  // Shared artifact store (assistant + code): the durable hand-off surface for
  // subagents — write once, reference by name. Degrades to a no-op without a db.
  const artifactStore = container.register(KEYS.artifacts, buildArtifactStore(db, bus))
  if (artifactStore) tools.registerAll(createArtifactTools(artifactStore))
  // Live task checklist (assistant + code) — the agent's plan, streamed to the UI.
  tools.registerAll(createTodoTools(bus, workingMemory))
  // Durable free-form NOTES scratchpad (update_notes / read_notes) — the agent's
  // own decisions/state per session, pinned back into every turn so it survives a
  // context compaction/restart (the structured note-taking long-horizon lever).
  tools.registerAll(createNotesTools(workingMemory))
  // `transcribe_audio` + `synthesize_speech` (every workspace + sub-agents): the
  // built-in LOCAL STT (Whisper) + TTS (Kokoro), jailed to the workspace root, so
  // any agent can read an audio file or reply BY VOICE (synthesize → send media).
  tools.registerAll(
    createSpeechTools({ getRoot: (ws) => workspaceRoot(ws), paths: pathValidator, voice: () => config.get().voice })
  )
  // The SWARM — multi-agent work on the CODE workspace's open project, and
  // nowhere else. `projectRoot.path` IS that directory (project:open re-points
  // it), so the swarm's root always tracks what the Code workspace has loaded.
  //
  // The orchestrator is the real Code agent: it calls `swarm_map` to see the
  // project's shape and `swarm_dispatch` to launch agents over a dependency DAG.
  // This service owns everything they share — the deterministic repo index (so no
  // agent ever needs the whole tree in context), the append-only shared progress
  // document with per-agent awareness cursors, per-agent tool isolation, the
  // message log the panel animates, and the knowledge-graph links. Its tools are
  // `workspaces: ['code']`, so no other surface can reach it.
  const swarm = container.register(
    KEYS.swarm,
    new SwarmService(
      bus,
      provider,
      tools,
      () => projectRoot.path,
      () => {
        const limits = config.get().limits
        return {
          maxParallel: limits.subAgentMaxParallel,
          maxSteps: limits.subAgentMaxSteps,
          tokenBudget: limits.subAgentTokenBudget
        }
      },
      buildSwarmStore(db),
      // Lazy: KnowledgeService is constructed below. Agents are linked to the
      // graph nodes they actually touched — existing nodes only.
      () => container.resolveOptional<import('../contracts').IKnowledgeService>(KEYS.knowledge),
      (agent) => {
        // Per-agent model + effort.
        //
        // DEFAULT: a subagent INHERITS the master agent's model and reasoning
        // effort. It is the same assistant doing a delegated piece of the same
        // task, so it must not silently run on a different brain with different
        // capabilities — that produced subagents whose answers, vision support and
        // context window disagreed with the master that launched them, which is
        // impossible to reason about from the UI.
        //
        // Two explicit opt-outs remain, both owner-driven:
        //   • `provider.subAgentModel`          — pin a specific model verbatim;
        //   • `provider.subAgentModelAuto`      — re-enable the task-shape tier
        //     heuristic (cheaper model for read/summarize work, stronger for
        //     build work) for owners who want to optimise cost over uniformity.
        // Returning no `model` makes the runner fall back to the main model, which
        // is exactly "inherit the master".
        const prov = config.get().provider
        const text = `${agent.role} ${agent.task}`
        const model =
          prov.subAgentModel?.trim() || prov.subAgentModelAuto
            ? selectSubAgentModel({
                override: prov.subAgentModel,
                role: agent.role,
                task: agent.task,
                requiresVision: inferRequiresVision(text),
                models: provider.cachedModels()
              })
            : undefined
        // Effort: inherit the master's unless the owner set a subagent-specific
        // one. `''` (the schema default) ⇒ inherit.
        const sub = prov.subAgentReasoningEffort
        const effort = sub && sub.trim().length > 0 ? sub : prov.reasoningEffort
        return {
          ...(model && model.trim() ? { model } : {}),
          reasoningEffort: effort
        }
      },
      // Lazy: EpisodeService is constructed below. A settled agent's outcome is
      // recorded as an episode, so what worked and what failed feeds the
      // "relevant past experience" block later runs are given.
      () => container.resolveOptional<import('../contracts').IEpisodeService>(KEYS.episodes),
      // Lazy: SessionService is constructed below. Each agent gets its OWN nested
      // session, parented to the master session that dispatched it, so the owner
      // can navigate into it, read what it thought, and send it a follow-up.
      () => container.resolveOptional<import('../contracts').ISessionService>(KEYS.session)
    )
  )
  tools.registerAll(createSwarmTools(swarm))
  // Fully-OFFLINE semantic recall (Tier 3). Owns a LOCAL embedding model + a
  // SQLite vector cache; NEVER the chat provider. Inert unless the owner enables
  // `limits.semanticRecall` AND a local model is installed — otherwise every
  // call no-ops and retrieval stays purely lexical (so the chat is never
  // affected). Constructed before the knowledge graph so it can be injected.
  const embeddings = container.register(
    KEYS.embeddings,
    new EmbeddingService(buildEmbeddingStore(db), () => config.get().limits.semanticRecall)
  )
  // Warm the local model OFF the boot path, so the first recall of the session
  // does not pay a cold model load (the query embed is deadline-bounded, so a
  // cold model used to silently cost the first turns their semantic recall).
  const embedWarmTimer = setTimeout(() => embeddings.warm(), 6_000)
  embedWarmTimer.unref?.()
  container.registerDisposable('embeddings', () => {
    clearTimeout(embedWarmTimer)
    embeddings.dispose()
  })
  // Cross-session knowledge graph. Constructed before the orchestrator so its
  // context block can be pinned into the system prompt. The session lookup is
  // lazy (resolved from the container at call time) to avoid a construction
  // cycle — SessionService is registered just below.
  const knowledgeStore = buildKnowledgeStore(db)
  const knowledge = container.register(
    KEYS.knowledge,
    new KnowledgeService(
      knowledgeStore,
      bus,
      identity,
      () => projectRoot.path,
      (w) => container.resolveOptional<ISessionService>(KEYS.session)?.latestForWorkspace(w),
      embeddings
    )
  )
  container.registerDisposable('knowledge', () => knowledge.dispose())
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
  container.registerDisposable('episodes', () => episodes.dispose())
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
  // THE KNOWLEDGE GATEWAY — one door over all four memory tiers, fused onto a
  // single comparable relevance scale. Three of those tiers (experience, recipes,
  // profile) were previously PUSH-only: they could be injected into the prompt but
  // never asked for, so anything that missed the turn's token budget was
  // unreachable. `recall` makes them pullable. Registered AFTER all four stores
  // exist so the fan-out never sees a half-built dependency; scope/privacy
  // enforcement stays inside each store's own query path (the gateway is not a
  // second, weaker boundary).
  const knowledgeGateway = container.register(
    KEYS.knowledgeGateway,
    new KnowledgeGateway(knowledge, episodes, recipes, profile)
  )
  tools.registerAll(createRecallTools(knowledgeGateway))
  // ── KNOWLEDGE FABRIC (LightRAG + Qdrant) behind the gateway ────────────────
  // Strictly the LightRAG + Qdrant + SQLite stack: LightRAG (a managed local
  // Python sidecar) supplies graph-RAG relationships, Qdrant (local, dense +
  // sparse) supplies hybrid vectors, and the existing SQLite graph stays the
  // durable/provenance store + offline fallback. OFF by default and self-
  // disabling (settings.knowledgeFabric.enabled + reachability), so a machine
  // without the two out-of-process services is completely unaffected — recall
  // stays on the built-in graph. Exposed to the agent as `knowledge_query`
  // (+ knowledge_recent / knowledge_workspace).
  const fabricCfg = () => config.get().knowledgeFabric
  // The bridge exposes Codexa's OWN connected provider (LLM) + LOCAL embedding
  // model to the LightRAG sidecar over loopback, so LightRAG uses exactly the
  // model you connected and the same 384-dim local embedder that feeds Qdrant —
  // not a separate Ollama/OpenAI. It only starts when LightRAG actually spawns
  // with a `codexa` binding (lazy, off by default with the fabric).
  const fabricBridge = container.register(
    KEYS.knowledgeFabricBridge,
    // The endpoint (port + token) is persisted so a LightRAG sidecar that
    // outlived a crashed Codexa still reaches a live bridge on the next boot.
    new KnowledgeFabricBridge(provider, embeddings, join(dataDir(), 'knowledge-fabric', 'bridge.json'))
  )
  container.registerDisposable('knowledge.fabric.bridge', () => fabricBridge.dispose())
  const qdrantBackend = container.register(KEYS.qdrant, new QdrantBackend(fabricCfg))
  const lightragBackend = container.register(KEYS.lightrag, new LightRagBackend(fabricCfg, fabricBridge))
  const knowledgeFabric = container.register(
    KEYS.knowledgeFabric,
    new KnowledgeFabric(fabricCfg, qdrantBackend, lightragBackend, embeddings, knowledge)
  )
  // fabric.dispose() tears down BOTH backends (and kills the LightRAG sidecar), so
  // a single LIFO disposable is sufficient.
  container.registerDisposable('knowledge.fabric', () => knowledgeFabric.dispose())
  tools.registerAll(createKnowledgeFabricTools(knowledgeFabric, knowledge))
  // CONTENT INGESTOR — the "also-write" half of the triple-write. The SQLite graph
  // is written by KnowledgeExtractor; this feeds the actual CONVERSATION CONTENT
  // into the fabric so recall finds what was SAID, not just artifact node labels:
  // per-message → Qdrant (local dense+sparse, free); per-session batch → LightRAG
  // (graph extraction, gated by knowledgeFabric.lightrag.ingest). Incremental
  // (persisted cursor), bounded + throttled, and a no-op unless the fabric is
  // enabled — so a default install pays nothing. Runs on a periodic backfill timer
  // AND promptly on `knowledge:changed`.
  if (knowledgeStore) {
    const fabricIngestor = container.register(
      KEYS.knowledgeFabricIngestor,
      new KnowledgeFabricIngestor(
        knowledgeFabric,
        knowledgeStore,
        join(dataDir(), 'knowledge-fabric', 'ingest-cursor.json'),
        () => config.get().knowledgeFabric.enabled
      )
    )
    fabricIngestor.start()
    const unsubFabricIngest = bus.on('knowledge:changed', () => void fabricIngestor.runPass())
    container.registerDisposable('knowledge.fabric.ingestor', () => {
      unsubFabricIngest()
      fabricIngestor.dispose()
    })
  }
  // The orchestrator persists each remembered turn (assistant tool_use turn +
  // compact tool_result turn) to the active session WITH its tool trail, so the
  // agent's actions/results survive a restart. Lazy resolve for the same reason.
  // Returns the row reference so the orchestrator's memory entry carries it (the
  // compaction watermark's anchor).
  const persistTurn = (taskId: string, message: ChatMessage): MessageRef | undefined =>
    container.resolveOptional<ISessionService>(KEYS.session)?.appendForTask(taskId, message) || undefined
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
      isFullAccess,
      // The live-context ledger's durable home (calibration, last reading).
      contextStore
    )
  )
  // Crash-safe append-only history journal: every persisted message is written
  // here first, so a swallowed SQLite write is recoverable (SessionService
  // self-heals the store's missing tail from it) instead of being silent loss.
  const session = container.register(KEYS.session, new SessionService(db, bus, buildSessionStore(db), new SessionJournal()))
  // `knowledge` is registered above; pass its bounded reindex as the "map the
  // old transcript into the graph before wiping it" hook for Telegram `/new`
  // (so a fresh conversation never loses what the agent learned).
  const chat = container.register(
    KEYS.chat,
    new ChatService(orchestrator, memory, session, bus, () => knowledge.reindex(), workingMemory, () => projectRoot.path)
  )
  // Self-wake scheduler (the agent's personal cron): lets the agent schedule its
  // FUTURE self to run a prompt it wrote — reminders, follow-ups, periodic
  // checks. Durable across restarts (a JSON file under the app data dir) and
  // re-armed on startup; a due wake fires by starting a normal turn in the target
  // workspace/conversation via chat.start. NOT a Dashboard/cron surface — an
  // agent capability exposed only through the schedule_wake tool.
  const scheduler = new SchedulerService({
    store: createFileSchedulerStore(join(dataDir(), 'scheduled-wakes.json')),
    fire: (wake) => {
      void chat
        .start(wake.workspace, wake.prompt, wake.conversationId ? { conversationId: wake.conversationId } : {})
        .catch((err) => log.warn('scheduled wake chat.start failed', err))
    }
  })
  container.register('schedule.service', scheduler)
  scheduler.start()
  container.registerDisposable('schedule.service', () => scheduler.dispose())
  tools.registerAll(createScheduleTools(scheduler))
  // Live MCP client: connects stdio/remote MCP servers and registers their
  // tools (`mcp__<id>__<tool>`) into the agent's registry.
  const mcp = container.register(KEYS.mcp, new McpService(tools, bus))
  container.registerDisposable('mcp', () => mcp.disconnectAll())
  // Marketplace: curated MCP catalog + custom servers + skills from ClawHub, git
  // repositories, and the local conventional skills directories.
  const marketplace = container.register(
    KEYS.marketplace,
    new MarketplaceService(buildMarketplaceStore(db), mcp, bus, (id) =>
      // QUARANTINE VETO, resolved lazily because McpDiscoveryService is built just
      // below (it needs `mcp` + the marketplace store). Absent ⇒ allow, which is
      // both the pre-gate behaviour and the only safe default when the service does
      // not exist (no database ⇒ no persisted health to consult).
      container.resolveOptional<McpDiscoveryService>(KEYS.mcpDiscovery)?.enableVerdict(id) ?? { ok: true }
    )
  )
  // BrowserOS integration (opt-in via settings.browser.engine = 'browseros' |
  // 'both'): registers BrowserOS's own MCP server so the agent drives it with
  // BrowserOS's 53 tools + 40 app integrations, and streams a READ-ONLY live
  // mirror of the active tab into the render area. No browser action is
  // reimplemented here. Started in a detached post-init hook below.
  const browserOs = new BrowserOsEngine(bus, config, mcp)
  container.registerDisposable('browseros', () => browserOs.dispose())
  // Browser lifecycle tools: the agent OPENS BrowserOS (browser_engine_start),
  // works in it via its own mcp__browseros__* tools, and CLOSES it when done.
  // Starting BrowserOS is what registers those tools, so this is the entry point
  // for driving it. All live in the lazy `browser` tool group.
  tools.registerAll(createBrowserEngineTools(browserOs))
  // Native COMPUTER control (apps / windows / mouse / keyboard / screenshots /
  // AT-SPI element reads, plus gated shell) is the EXTERNAL Cua Driver
  // (trycua/cua) MCP server — background input via AT-SPI + XTEST that does not
  // steal focus. The agent opens it with computer_use_start (which registers its
  // mcp__cua-driver__* tools) and closes it with computer_use_stop; all three
  // lifecycle tools live in the lazy `computer` group. The MCP service owns the
  // stdio child process (spawned as `node <shim> mcp`, which execs the
  // owner-installed `cua-driver` binary — see ComputerUseEngine).
  const computerUse = new ComputerUseEngine(config, mcp)
  container.registerDisposable('computer-use', () => computerUse.dispose())
  tools.registerAll(createComputerUseTools(computerUse))
  // Remotion Studio (opt-in via settings.remotion.enabled): a bundled Remotion
  // project + stdio MCP server that renders motion-graphics video (spring
  // entrances, Ken Burns, dissolves, kinetic captions) from the assistant/code
  // workspaces. The agent opens it with remotion_start, which provisions it on
  // first use (copy + npm install + render browser) and registers its
  // mcp__remotion-studio__* tools (lazy `video` group), and closes it with
  // remotion_stop. Inert until enabled in settings. Any other video-editing MCP
  // server the owner configures works through the generic MCP integration.
  const remotion = new RemotionEngine(config, mcp)
  container.registerDisposable('remotion', () => remotion.dispose())
  tools.registerAll(createRemotionTools(remotion))
  // Skills are disclosed PROGRESSIVELY: the prompt carries only a category census
  // plus this turn's best matches, and these two tools let the agent search and
  // then read one in full on demand.
  tools.registerAll(createSkillTools(marketplace))
  // Skill GROWTH (assistant + code only): discover the most-starred public skill
  // repos on GitHub and install the good ones on demand, so the agent can expand
  // its own library. Installing is destructive (network clone) + approval-gated.
  tools.registerAll(createSkillDiscoveryTools(marketplace))
  // Skill MARKETPLACE: the single-skill counterpart to repo discovery. When
  // `find_skills` misses, the agent searches the live ClawHub catalog (a pure read,
  // offered on every owner surface) and can install ONE playbook by slug (gated to
  // assistant/code, where an approval prompt actually reaches a human). Without
  // this the shipped catalog had no agent-facing route at all — a library miss was
  // a dead end even though the skill existed one search away.
  tools.registerAll(createSkillMarketplaceTools(marketplace))
  // MCP CAPABILITY DISCOVERY: the agent can search the official registry, probe a
  // candidate's real tool surface WITHOUT arming it, and install one only through
  // the gated pipeline (validate → pin → probe → persist disabled → connect →
  // health check → enable, else roll back completely). Owner workspaces only — see
  // McpDiscoveryTools for why that restriction is a security control rather than a
  // preference. Registered after `mcp` + `marketplace` because it drives both.
  const mcpDiscovery = container.register(
    KEYS.mcpDiscovery,
    new McpDiscoveryService(buildMcpDiscoveryStore(db), buildMarketplaceStore(db), mcp, bus)
  )
  tools.registerAll(createMcpDiscoveryTools(mcpDiscovery))
  // Register skills already present on disk, off the boot path. Best-effort: a
  // missing directory is normal and must never delay or fail startup.
  void marketplace
    .syncLocalSkills()
    .catch((err) => log.warn('local skill sync failed', err))


  // ── workspace / island / voice / services ────────────────────────────────
  const workspace = new WorkspaceService(bus)
  workspace.onBeforeSwitch = (old) => chat.clearSessionMemory(old)
  container.register(KEYS.workspace, workspace)

  const current = config.get()
  container.register(KEYS.island, new IslandController(bus, current.island.mode, current.appearance.accent))
  const appIndexer = container.register(KEYS.appIndexer, new AppIndexer())
  // ── live runtime (voice main assistant ↔ sandboxed background tasks) ─────
  // The main voice assistant delegates real work to background tasks that run on
  // autopilot in a sandbox and report structured events (TaskStore); it reaches
  // their questions through answer_subagent and never waits on them. The broker
  // leases the process-wide engines (browser, desktop driver, video studio) and
  // tracks MCP use for EVERY run, typed turns included, so two agents never
  // drive one browser at once. See src/main/live/.
  const liveStore = container.register(KEYS.liveTasks, new TaskStore(buildLiveTaskStore(db)))
  const resourceBroker = container.register(KEYS.resourceBroker, new ResourceBroker())
  const supervisor = container.register(
    KEYS.liveSupervisor,
    new TaskSupervisor({
      store: liveStore,
      broker: resourceBroker,
      bus,
      orchestrator,
      session,
      memory,
      tools,
      getProjectRoot: () => projectRoot.path,
      homeDir: homeDefault,
      workspaceDataDir: (w) => wsRootDirs[w]
    })
  )
  tools.registerAll(createLiveMainTools(supervisor, appIndexer))
  tools.registerAll(createLiveWorkerTools(supervisor))
  orchestrator.attachLive({ hooks: supervisor, leases: resourceBroker })
  supervisor.init()
  container.registerDisposable(KEYS.liveSupervisor, () => supervisor.shutdown())
  // The live voice engine (src/main/voice/LiveVoiceEngine.ts): every spoken turn
  // runs as the live MAIN assistant of the workspace the owner is in; it delegates
  // real work to background tasks and keeps talking. No aggregation window — an
  // utterance is dispatched the moment it is transcribed, and a reply is held
  // (never spoken over the owner) while they keep talking. Background tasks'
  // news is spoken in natural gaps (src/main/live/LiveConversation.ts). It reuses
  // the hardened low-level pieces: renderer VAD capture, the persistent Whisper
  // worker, and the generate-ahead VoiceRuntime.
  const voice = container.register(KEYS.voice, new LiveVoiceEngine({
    bus, chat, config, store: liveStore, supervisor, provider, memory, session
  }))
  container.registerDisposable('voice', () => voice.dispose())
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
  container.registerDisposable('wakeword', () => wakeWord.dispose())
  container.register(KEYS.file, new FileService(pathValidator, () => config.get().limits))
  const terminal = container.register(KEYS.terminal, new TerminalService(bus))
  container.registerDisposable('terminal', () => terminal.killAll())
  // `provider` powers the in-chat `/model` and `/context` commands: the model
  // registry to switch between, and the context-window authority the report is
  // measured against (so it agrees with what the agent actually budgets).
  const telegram = container.register(KEYS.telegram, new TelegramBotService(config, chat, bus, pathValidator, provider))
  container.registerDisposable('telegram', () => telegram.stop())
  bus.on('settings:changed', syncWakeWord)
  // Restart the bot when telegram settings change (no-op if unchanged).
  bus.on('settings:changed', () => { void telegram.reconfigure() })

  const whatsapp = container.register(
    KEYS.whatsapp,
    // `mcp` (registered above) lets the bridge register the vendored whatsapp-mcp
    // Python server so all `mcp__whatsapp__*` tools are available to the owner.
    // `provider` backs the owner-only `/model` + `/context` chat commands.
    // `identity` lets each turn name the owner and what is known about the person
    // writing; `chatDir` is the per-chat folder the file tools already use, where
    // the bridge keeps full transcripts, inbound media and captured screenshots.
    new WhatsAppBridge(config, chat, bus, buildWhatsAppStore(db), pathValidator, {
      mcp,
      provider,
      identity,
      chatDir: (jid) => join(wsRootDirs.whatsapp, perUserSubdir('whatsapp', jid))
    })
  )
  whatsappTurnRef.current = (chatJid) => whatsapp.currentTurn(chatJid)
  container.registerDisposable('whatsapp', () => whatsapp.stop())
  // Connect/disconnect WhatsApp when its enabled flag changes.
  bus.on('settings:changed', () => { void whatsapp.reconfigure() })
  // Re-arm the update re-check when its interval is changed in Settings (a
  // no-op until post-init has started the service).
  bus.on('settings:changed', () => updateService.reconfigure())

  // Rich-media messaging tools need both bridges, so they're registered here
  // (the tool registry is mutable; listFor reads the live set at call time).
  // Capture providers let a "screen"/"browser" media source be captured
  // server-side (data URL) so the agent can send a screenshot to a chat without
  // piping a huge base64 blob through the model.
  // Server-side capture providers, SHARED by the messaging media tools and the
  // cross-network `send_file` transfer tool so "screen"/"browser" means the same
  // thing everywhere. `null` means "no media available", which the callers surface
  // as "could not attach". Returning it for a genuine capture FAILURE erased the
  // reason, so a broken desktop/browser capture was indistinguishable from having
  // nothing to send — reported (quietly) so it stays diagnosable.
  const captureScreen = async (): Promise<string | null> => {
    try {
      // Full-screen grab via Electron's built-in desktopCapturer (no external
      // engine): request the primary display's native-resolution thumbnail and
      // return it as a PNG data-URL. Returns null when no source is available
      // (headless / no display / permission), which callers surface as
      // "could not attach".
      const primary = electronScreen.getPrimaryDisplay()
      const scale = primary.scaleFactor || 1
      const width = Math.max(1, Math.round(primary.size.width * scale))
      const height = Math.max(1, Math.round(primary.size.height * scale))
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width, height } })
      const shot = sources[0]?.thumbnail
      if (!shot || shot.isEmpty()) return null
      return shot.toDataURL()
    } catch (err) {
      report({
        code: 'messaging.screen_capture_failed',
        source: 'system',
        severity: 'warning',
        userMessage: 'A screen capture for a chat attachment failed.',
        error: err,
        recoverable: true,
        notify: false
      })
      return null
    }
  }
  tools.registerAll(
    createMessagingTools(
      whatsapp,
      telegram,
      pathValidator,
      { screen: captureScreen },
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
    new AgentCommService(chat, bus, () => knowledge, buildAgentCommStore(db))
  )
  tools.registerAll(createAgentCommTools(agentComm))

  // ── universal file transfer (send_file) ──────────────────────────────────
  // ONE tool that moves a file anywhere in the network: it materializes any
  // source (absolute path / a bare name the agent just created / a data: URL /
  // a live screen or browser capture) into a firewall-validated file, then either
  // DELIVERS it to a channel chat as real media or HANDS it to another workspace
  // agent over the relay (which states the exact path and inlines images).
  //
  // Captures land in `~/.codexa/transfers`, deliberately NOT under the app data
  // dir: the PathValidator blocks its own data directory as a credential store,
  // and `isProtected` is checked BEFORE granted roots — so even a granted
  // subdirectory of it would be refused. `~/.codexa` is where the per-workspace
  // roots already live.
  const fileTransfer = container.register(
    'transfer.service',
    new FileTransferService({
      paths: pathValidator,
      resolveRoot: (ws) => workspaceRoot(ws),
      captureScreen
    })
  )
  try {
    mkdirSync(fileTransfer.dir(), { recursive: true })
    pathValidator.grantRoot(fileTransfer.dir())
  } catch (err) {
    log.warn('could not prepare the transfers dir:', (err as Error).message)
  }
  tools.registerAll(
    createTransferTools({
      transfer: fileTransfer,
      comm: agentComm,
      wa: whatsapp,
      tg: telegram,
      // Attach an image preview only when the model can actually use it.
      modelVision: () => provider.modelVision()
    })
  )

  // ── renderer fanout (bus → all windows) ──────────────────────────────────
  // Audience = the two windows THIS composition root registered, resolved at send
  // time. It used to be every BrowserWindow in the process, which silently
  // included the offscreen PDF-render window: it received terminal output,
  // synthesized speech and every transcript, and paid a structured clone for each.
  const fanout = container.register(KEYS.fanout, new RendererFanout(bus, () =>
    registeredAppWindowAudience(
      container.resolveOptional<BrowserWindow>(KEYS.windowMain) ?? null,
      container.resolveOptional<BrowserWindow>(KEYS.windowIsland) ?? null
    )
  ))
  container.registerDisposable('fanout', () => fanout.stop())
  // Audio ownership, tracked in MAIN so a synthesized clip is sent to exactly the
  // window that will play it (see the fanout.route calls after window creation).
  //
  // Registered BEFORE fanout.start() on purpose: the bus is synchronous and
  // dispatches in subscription order, so these three trackers must run ahead of
  // the fanout's own forwarders. Otherwise a clip emitted in the same tick as the
  // state change that transferred ownership would be routed to the previous owner.
  const audio = { islandPinned: config.get().island.mode === 'persistent', islandVoice: false }
  bus.on('island:state', (s) => {
    audio.islandPinned = (s as import('@shared/types').IslandState).mode === 'persistent'
  })
  bus.on('voice:state', (v) => {
    const st = v as import('@shared/types').VoiceState
    audio.islandVoice = st.island === true || st.continuous === true
  })
  /** True when the island pill — not the main window — should play speech. This
   *  is the exact predicate both renderers already compute for themselves
   *  (App.tsx `islandOwnsAudio`, IslandView's `useVoicePlayback` argument). */
  const islandOwnsAudio = (): boolean => audio.islandPinned || audio.islandVoice
  fanout.start()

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
  // Control Room: the one NEW observability signal — issues an agent reports
  // about its own operation (`report_issue`). Same passive-subscriber shape as
  // the diagnostics registries; the rest of the Control Room reuses existing
  // getters (diagnostics, usage:stats, agent:comm).
  const issues = container.register(KEYS.issues, new IssueRegistry(bus))
  container.registerDisposable('issue-log', () => issues.dispose())

  // Boot errors queued before any `app:error` sink existed are replayed by the
  // `renderer:ready` invoke (see `backend/ipc.ts`), NOT here.
  //
  // The two main-process sinks (error log, metrics) exist by this line, but the
  // renderer does not: no window has been created yet, and even after creation the
  // React tree has not mounted its `onAppError` listener. Flushing here therefore
  // seeded diagnostics and metrics correctly and then sent the user-facing
  // `app:error` events into a renderer that could not possibly be listening — so
  // the most diagnostic reports we produce (`db.unavailable`, which puts the whole
  // app in degraded mode) never reached a toast. The main renderer announces
  // readiness AFTER subscribing, and the flush runs then, exactly once, with the
  // same registries already attached.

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
  // Warm the persisted generation snapshots so the revert UI can list revertable
  // generations right after a restart. Capture also lazy-inits on first write, so
  // this is purely to make the list available immediately. Non-blocking disk read.
  lifecycle.onDetached('post-init', 'generation-snapshots.load', () => generationSnapshots.init())
  // Restore the last swarm run so subagent SESSIONS survive a restart. Without
  // this the persisted swarm tables were write-only: a subagent's session row and
  // transcript were still on disk, but the runtime had forgotten the agent, so
  // drilling into it reported an agent that was "no longer part of the live run"
  // and it could not be resumed. Runs AFTER sessions.restore so the parent
  // sessions those agents hang off are already registered. Synchronous, one
  // indexed read of the latest run.
  lifecycle.on('post-init', 'swarm.hydrate', () => swarm.hydrate())
  // Both start() calls connect over the NETWORK, so awaiting them would let a
  // slow/stalled connect block `lifecycle.boot()` — which in turn delays
  // createBackend resolving and the post-boot window/quit wiring. Detached keeps
  // that property while making a failed connect visible instead of relying on
  // the generic global unhandledRejection handler.
  lifecycle.onDetached('post-init', 'telegram.start', () => telegram.start())
  // `onDetached`, matching telegram directly above. The `on(... () => { void
  // whatsapp.start() })` form was a hook that returned INSTANTLY and discarded the
  // promise: a failed WhatsApp connect surfaced only as a global
  // `unhandledRejection`, never as `lifecycle.hook_failed`, so the channel-health
  // chip and the boot trace both showed a bridge that had started fine while it
  // was actually dead. `onDetached` keeps the non-blocking property AND routes the
  // rejection to the same failure sink every other hook uses.
  lifecycle.onDetached('post-init', 'whatsapp.start', () => whatsapp.start())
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
  // Audit every enabled MCP server once the reconnect pass has had time to settle:
  // re-list its tools, quarantine a server that keeps failing (the circuit breaker
  // — `onclose` only catches a NOISY death, not a wedged one), and quarantine one
  // whose tool surface no longer matches what the owner approved. Deliberately
  // detached and late: it is a background integrity check, never on the boot path.
  lifecycle.onDetached(
    'post-init',
    'mcp.audit',
    () => container.resolve<McpDiscoveryService>(KEYS.mcpDiscovery).auditInstalled(),
    20_000
  )
  // Warm the registry mirror in the background so the FIRST `discover_mcp_servers`
  // is instant and offline-capable. Failure is fine and expected (the registry
  // gives no uptime guarantee) — discovery serves whatever is cached.
  lifecycle.onDetached(
    'post-init',
    'mcp.registrySync',
    () => container.resolve<McpDiscoveryService>(KEYS.mcpDiscovery).sync().then(() => undefined),
    30_000
  )
  // Bring the local web-search engine up on boot (non-blocking).
  lifecycle.onDetached('post-init', 'search.start', () => searchEngine.start())
  // BrowserOS is NOT started at boot — the agent launches it on demand with
  // browser_engine_start (and closes it with browser_engine_stop), so a heavy
  // second browser never costs boot time or memory until it's actually needed.
  // Update detection point: shortly after boot, check the web feed for a newer
  // version (and arm the periodic re-check). Best-effort + inert until a feed URL
  // is configured; a slow/failing feed can never affect boot.
  lifecycle.onDetached('post-init', 'update.check', () => { updateService.start() }, 3_000)
  // Arm the offline wake word if the user enabled it (non-blocking).
  lifecycle.on('post-init', 'wakeword.start', () => { const v = config.get().voice; if (v.enabled && v.wakeWord) void wakeWord.start() })
  // Probe for the optional native tools the voice/desktop features rely on and
  // report which are missing so the renderer can warn the user (the event had
  // no producer before, so the dependency banner never fired).
  lifecycle.onDetached('post-init', 'dep.check', () => checkDependencies(bus))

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
  container.register(KEYS.windowMain, mainWindow)
  container.registerDisposable('window.main', () => {
    if (!mainWindow.isDestroyed()) mainWindow.destroy()
  })
  const islandWindow = createIslandWindow()
  container.register(KEYS.windowIsland, islandWindow)
  container.registerDisposable('window.island', () => {
    if (!islandWindow.isDestroyed()) islandWindow.destroy()
  })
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

  // Terminal output is POINT-TO-POINT, addressed by the terminal's owner.
  //
  // It used to be broadcast: every chunk of every live shell's output was
  // structured-cloned to every window, including the island pill and the
  // offscreen PDF window. That is both a confidentiality problem (a window that
  // does not own the shell reads its output, and these shells run with the user's
  // full environment) and the single largest fan-out cost in the app — a shell
  // producing at the 5 MB/s cap multiplied by ~24 possible terminals and N
  // windows dominated the bus.
  //
  // Resolving to null falls back to a broadcast by design, so we resolve to the
  // MAIN window rather than null when the owner cannot be found: an orphaned
  // chunk should go to the one window that hosts terminals, never to all of them.
  fanout.route(IPC.terminalData, (args) => {
    const payload = args[0] as { id?: unknown } | undefined
    const id = typeof payload?.id === 'string' ? payload.id : ''
    const owner = id ? container.resolveOptional<TerminalService>(KEYS.terminal)?.ownerOf(id) : undefined
    if (owner === undefined) return mainWindow
    for (const win of [mainWindow, islandWindow]) {
      if (!win.isDestroyed() && win.webContents.id === owner) return win
    }
    return mainWindow
  })

  // Terminals are hosted only in the main window. If its renderer crashes or the
  // window closes, the PTYs it owned would otherwise leak as orphaned shell
  // processes — kill them so a renderer crash doesn't accumulate zombies.
  // Kill only the PTYs that window OWNED, not every PTY in the process. `killAll`
  // was correct while terminals were unowned; now that each one belongs to a
  // window, tearing down the main window must not also kill a terminal another
  // window legitimately holds.
  const ownerId = mainWindow.webContents.id
  const killTerminals = (): void => {
    const svc = container.resolveOptional<TerminalService>(KEYS.terminal)
    svc?.killOwnedBy(ownerId)
  }
  mainWindow.webContents.on('render-process-gone', killTerminals)
  mainWindow.on('closed', killTerminals)

  // Drives the browser-split reveal + whiteboard reveal from the agent stream.
  const agentControl = new AgentControlCoordinator({ bus })
  container.register('agent.control', agentControl)
  container.registerDisposable('agent.control', () => agentControl.dispose())

  // Register this after every agent-visible dependency/window and immediately
  // before IPC. Container disposal is LIFO: registerIpc adds its handler cleanup
  // last, so ingress closes first; the swarm then aborts and fully drains before
  // provider/tool/MCP/memory/persistence services can be disposed.
  container.registerDisposable(KEYS.swarm, () => swarm.cancelAndDrain())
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
  // Message images are offloaded here (base64 → on-disk ref) so they no longer
  // blow past the 256 KiB `meta` cap and get dropped on write; refs are
  // rehydrated back to data URLs on read, so callers still see `images`.
  const attachments = new AttachmentStore(join(dataDir(), 'attachments'))
  // ATOMIC session delete. The two statements used to run unsynchronised, with the
  // transcript deleted FIRST — so a failure (or a quit) between them left a session
  // row whose messages were gone: it still appeared in the session list and opened
  // as an empty conversation the user could neither restore nor remove.
  // The session's live-context rows (watermark, ledger, last reading) go in the
  // same transaction: they describe rows that no longer exist.
  const contextRows = new ContextStateRepository(db)
  const deleteSessionTxn = db.raw.transaction((id: string) => {
    messages.deleteBySession(id)
    sessions.delete(id)
    contextRows.deleteBySession(id)
  })
  return {
    insertSession: (s) => sessions.insert(s),
    listRecent: (limit) => sessions.listRecent(limit),
    listChildren: (parentSessionId, limit) => sessions.listChildren(parentSessionId, limit),
    childIds: (parentSessionId) => sessions.childIds(parentSessionId),
    latestForWorkspace: (workspace) => sessions.latestForWorkspace(workspace),
    sessionForConversation: (key) => sessions.sessionForConversation(key),
    bindConversation: (key, sessionId, workspace) => sessions.bindConversation(key, sessionId, workspace),
    getSession: (id) => sessions.get(id),
    insertMessage: (m) => messages.insert({ ...m, meta: offloadMessageImages(m.meta, attachments) }),
    listMessages: (id) => messages.listBySession(id).map((msg) => rehydrateMessageImages(msg, attachments)),
    deleteSession: (id) => {
      deleteSessionTxn(id)
    },
    clearMessages: (id) => messages.deleteBySession(id),
    deleteMessagesFromEnd: (id, count) => messages.deleteFromEnd(id, count),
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
    // Scope-gated vector scan powering the vector-FIRST retrieval branch.
    allForScopes: (model, scopes, prefixes, limit, keyPrefix) => repo.allForScopes(model, scopes, prefixes, limit, keyPrefix),
    upsert: (entry) => repo.upsert(entry),
    upsertMany: (entries) => repo.upsertMany(entries),
    count: () => repo.count()
  }
}

function buildKnowledgeStore(db: DatabaseService | null): KnowledgePersistence | null {
  if (!db) return null
  const repo = new KnowledgeRepository(db)
  return {
    insertNode: (draft) => repo.insertNode(draft),
    reinforceNode: (id, opts) => repo.reinforceNode(id, opts),
    invalidateNode: (id, supersededBy) => repo.invalidateNode(id, supersededBy),
    findByProp: (type, field, value) => repo.findByProp(type, field, value),
    findByNormName: (type, norm, scope) => repo.findByNormName(type, norm, scope),
    getNode: (id) => repo.getNode(id),
    insertEdge: (draft) => repo.insertEdge(draft),
    reinforceEdge: (id, opts) => repo.reinforceEdge(id, opts),
    findEdge: (s, t, rel) => repo.findEdge(s, t, rel),
    addSource: (draft) => repo.addSource(draft),
    sources: (nodeId) => repo.sources(nodeId),
    edgesForNode: (nodeId) => repo.edgesForNode(nodeId),
    neighborNodes: (nodeId) => repo.neighborNodes(nodeId),
    graph: (filter) => repo.graph(filter),
    neighborhood: (id, hops, allowPrivate) => repo.neighborhood(id, hops, allowPrivate),
    search: (query, filter) => repo.search(query, filter),
    stats: () => repo.stats(),
    // `scopePrefixes` FORWARDED. The adapter took four parameters and the
    // repository takes five, so the 5th — the prefix list that widens recall to
    // `whatsapp#<jid>` sub-scopes — was silently dropped at the seam. Owner recall
    // therefore never saw per-contact knowledge even when `KnowledgeService`
    // explicitly asked for it, and the omission was invisible because dropping an
    // optional argument in JS is not an error.
    retrieve: (scopes, allowPrivate, limit, types, scopePrefixes) =>
      repo.retrieve(scopes, allowPrivate, limit, types, scopePrefixes),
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
/**
 * Persistence for the MCP registry mirror + per-install health. Null without a
 * database → discovery degrades to "nothing cached, nothing installable", which is
 * the correct fail-closed behaviour: an install that cannot be recorded must not
 * happen.
 */
function buildMcpDiscoveryStore(db: DatabaseService | null): McpDiscoveryPersistence | null {
  if (!db) return null
  const repo = new McpRegistryRepository(db)
  return {
    upsertMany: (servers, syncedAt) => repo.upsertMany(servers, syncedAt),
    get: (name) => repo.get(name),
    list: (limit) => repo.list(limit),
    names: () => repo.names(),
    count: () => repo.count(),
    syncState: () => repo.syncState(),
    recordSync: (opts) => repo.recordSync(opts),
    health: (id) => repo.health(id),
    setHealth: (id, patch) => repo.setHealth(id, patch),
    setApproval: (id, approval) => repo.setApproval(id, approval)
  }
}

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

/**
 * Builds the SQLite-backed swarm store (null → no db → the swarm runs fully in
 * memory and simply does not survive a restart). Delegates every seam method to
 * the prepared-statement repository so {@link SwarmService} stays decoupled from
 * the SQLite layer.
 */
function buildSwarmStore(db: DatabaseService | null): SwarmPersistence | null {
  if (!db) return null
  const repo = new SwarmRepository(db)
  return {
    saveRun: (run) => repo.saveRun(run),
    saveAgent: (agent) => repo.saveAgent(agent),
    appendEntry: (entry) => repo.appendEntry(entry),
    saveMessage: (message) => repo.saveMessage(message),
    latestRun: () => repo.latestRun(),
    agentsFor: (runId) => repo.agentsFor(runId),
    entriesFor: (runId, limit) => repo.entriesFor(runId, limit),
    messagesFor: (runId, limit) => repo.messagesFor(runId, limit),
    appendTrace: (runId, agentId, entry) => repo.appendTrace(runId, agentId, entry),
    traceFor: (agentId, limit) => repo.traceFor(agentId, limit),
    clearAll: () => repo.clearAll()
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

/** Builds the SQLite-backed live-context ledger adapter (null when no db). */
function buildContextStateStore(db: DatabaseService | null): ContextStatePersistence | null {
  if (!db) return null
  const repo = new ContextStateRepository(db)
  return {
    getWatermark: (scope) => repo.getWatermark(scope),
    setWatermark: (scope, ref) => repo.setWatermark(scope, ref),
    clearWatermark: (scope) => repo.clearWatermark(scope),
    getLedger: (scope) => repo.getLedger(scope),
    saveLedger: (scope, sessionId, ledger, snapshot) => repo.saveLedger(scope, sessionId, ledger, snapshot),
    snapshotForSession: (sessionId) => repo.snapshotForSession(sessionId),
    snapshotForScope: (scope) => repo.snapshotForScope(scope),
    deleteScope: (scope) => repo.deleteScope(scope),
    deleteBySession: (sessionId) => repo.deleteBySession(sessionId)
  }
}

/** Builds the SQLite-backed working-memory adapter (null when no db) — persists
 *  the agent's write_todos checklist AND its durable update_notes scratchpad per
 *  scope so both survive a restart and are re-pinned into the next turn. */
function buildWorkingMemoryStore(db: DatabaseService | null): WorkingMemoryPersistence | null {
  if (!db) return null
  const repo = new WorkingMemoryRepository(db)
  return {
    getPlan: (scope) => repo.getPlan(scope),
    setPlan: (scope, items) => repo.setPlan(scope, items),
    clear: (scope) => repo.clear(scope),
    getNotes: (scope) => repo.getNotes(scope),
    setNotes: (scope, notes) => repo.setNotes(scope, notes),
    clearNotes: (scope) => repo.clearNotes(scope)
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
/** Builds the SQLite-backed live-task persistence adapter (null when no db ⇒ the
 *  TaskStore keeps tasks in memory for this process only). */
function buildLiveTaskStore(db: DatabaseService | null): LiveTaskPersistence | null {
  if (!db) return null
  try {
    return new LiveTaskRepository(db)
  } catch (err) {
    log.warn('live task tables unavailable — background tasks will not survive a restart:', (err as Error).message)
    return null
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

/**
 * Probe for optional native tools and broadcast which are missing so the
 * renderer can warn the user. Best effort: a probe failure just marks that tool
 * missing.
 */
async function checkDependencies(bus: EventBus): Promise<void> {
  // `ffmpeg` is deliberately NOT probed: the renderer captures 16 kHz mono PCM
  // directly, so STT converts nothing. The old desktop-control binaries
  // (xdotool/wmctrl/import) are gone too — the in-process desktop engine was
  // removed, and native computer control is now the external Cua Driver MCP
  // server, which manages its own runtime deps (AT-SPI + XTEST/ydotool).
  // Left empty until that server's dep probe is wired; the dependency-banner
  // plumbing is kept for that use.
  const required: string[] = []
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

/**
 * One-time, best-effort move of the agent-data layout from the legacy app-data
 * location (`~/.config/codexa/workspaces`) to the current per-workspace root
 * (`~/.codexa/workspaces`). See the call site for why the base changed.
 *
 * Rules that keep it safe: never overwrite (a workspace already present at the
 * destination is kept as-is), never throw (a failed move leaves the legacy copy
 * exactly where it was — no worse than before), and no-op when the two bases are
 * equal or the legacy dir is absent. A cross-device rename (EXDEV) is logged and
 * skipped rather than papered over with a copy, so a partial state is never left.
 */
function migrateLegacyWorkspaceData(legacyBase: string, newBase: string): void {
  try {
    if (legacyBase === newBase || !existsSync(legacyBase)) return
    const moved = mergeMoveDir(legacyBase, newBase)
    if (moved > 0) log.info(`migrated ${moved} legacy workspace entr(ies) from ${legacyBase} to ${newBase}`)
  } catch (err) {
    // Migration is a convenience, not a correctness requirement — boot proceeds.
    log.warn('workspace-data migration skipped:', (err as Error).message)
  }
}

/**
 * Move the CONTENTS of `from` into `to`. A shallow-then-recursive MERGE, not a
 * blind move: the destination workspace dir (e.g. `~/.codexa/workspaces/assistant`)
 * usually already exists from the agent's ordinary file writes, but is MISSING
 * the `sessions/` subtree that only ever lived under the legacy base — so a
 * top-level "skip if the dir exists" check would skip exactly the data that
 * needs to move. Instead: move any entry absent at the destination wholesale
 * (atomic subtree rename), and where a directory exists on BOTH sides, descend
 * one level and merge there. Never overwrite an existing destination file (the
 * newer copy wins). Best-effort per entry; a failed move leaves the legacy copy
 * untouched. Returns how many entries were relocated.
 */
function mergeMoveDir(from: string, to: string): number {
  mkdirSync(to, { recursive: true })
  let moved = 0
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = join(from, entry.name)
    const dst = join(to, entry.name)
    try {
      if (!existsSync(dst)) {
        renameSync(src, dst)
        moved++
      } else if (entry.isDirectory() && statSync(dst).isDirectory()) {
        moved += mergeMoveDir(src, dst)
      }
      // A file already at `dst` is kept as-is (never clobbered).
    } catch (err) {
      log.warn('workspace-data migration: could not move', src, '→', dst, '—', (err as Error).message)
    }
  }
  return moved
}

/** PATH augmented with common user install dirs (GUI launch has a thin PATH). */
function pathAugmentedEnv(): NodeJS.ProcessEnv {
  const extra = ['/usr/local/bin', '/opt/homebrew/bin', join(homedir(), '.local', 'bin')]
  return { ...process.env, PATH: augmentedPath(extra) }
}

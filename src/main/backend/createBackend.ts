import { app, type BrowserWindow, desktopCapturer, screen as electronScreen, session as electronSession } from 'electron'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { dataDir, augmentedPath, dataSubdir } from '../core/paths'
import { mkdirSync, existsSync, statSync, readdirSync, renameSync, readFileSync } from 'node:fs'
import { execFile, spawn } from 'node:child_process'
import { createLogger, logEvent } from '@shared/logger'
import { IPC } from '@shared/ipc'
import { isHardIsolatedWorkspace, type ChatMessage, type IslandState, type VoiceState, type WorkspaceId } from '@shared/types'
import type { CallStatus } from '@shared/callModel'
import { MAX_CHAT_MEDIA_PER_MESSAGE } from '@shared/attachmentLimits'
import { Container } from '../di/Container'
import {
  KEYS,
  type SessionPersistence,
  type WhatsAppPersistence,
  type TelegramPersistence,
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
  type IMarketplaceService,
  type ISessionService,
  type IApprovalService,
  type IChatService,
  type IOrchestrator,
  type IMcpService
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
import { TelegramRepository } from '../db/repositories/TelegramRepository'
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
import { buildArtifactStore } from './artifactStore'
import { registerDatabaseOwnership } from './databaseOwnership'

import { PathValidator } from '../security/PathValidator'
import { SecurityGateway } from '../security/SecurityGateway'
import { scrubSecretEnv } from '../security/EnvScrubber'

import { ProviderService } from '../provider/ProviderService'
import { ToolRegistry, createBuiltinTools, createKnowledgeTools, createMemoryTools } from '../agent/tools'
import { GenerationSnapshotService } from '../agent/GenerationSnapshotService'
import { createToolLoaderTools } from '../agent/tools/toolGroups'
import { workspaceRootDirs, resolveWorkspaceRoot, workspacesRoot, perUserSubdir } from '../agent/tools/workspaceRoots'
import { currentSandbox, currentWorktreeRoot, pinnedProjectRoot } from '../core/correlation'
import { createAgentCommTools } from '../agent/tools/builtin/AgentCommTools'
import { createAskTools } from '../agent/tools/builtin/AskTools'
import { createControlRoomTools } from '../agent/tools/builtin/ControlRoomTools'
import { createTransferTools } from '../agent/tools/builtin/TransferTools'
import { createMediaTools } from '../agent/tools/builtin/MediaTools'
import { MediaStore } from '../media/MediaStore'
import { FileTransferService } from '../transfer/FileTransferService'
import { AgentCommService } from '../agent/AgentCommService'
import { createArtifactTools } from '../agent/tools/builtin/ArtifactTools'
import { createRenderDocumentTools } from '../agent/tools/builtin/RenderDocumentTools'
import { createWhiteboardTools } from '../agent/tools/builtin/WhiteboardTools'
import { createTodoTools } from '../agent/tools/builtin/TodoTools'
import { createSpeechTools } from '../agent/tools/builtin/SpeechTools'
import { createCallTools } from '../agent/tools/builtin/CallTools'
import { CallAgentTurn } from '../calls/CallAgentTurn'
import { createCallOrchestrator, createAgentDirectory, policyFromSettings } from '../calls/defaults'
import { GatewayDelivery } from '../calls/GatewayDelivery'
import { CallGatewayServer } from '../calls/CallGatewayServer'
import { CallRepository } from '../calls/CallRepository'
import { Orchestrator } from '../agent/Orchestrator'
import { McpService } from '../agent/mcp/McpService'
import { createMcpIndexTools, mcpToolEntriesFromDefs } from '../agent/mcp/mcpToolIndex'
import { AgentControlCoordinator } from '../agent/AgentControlCoordinator'
import { SearchEngineService } from '../search/SearchEngineService'
import { ExtractEngineService } from '../search/ExtractEngineService'
import { UpdateService } from '../services/UpdateService'
import { GitService } from '../services/GitService'
import { WorkspaceGitService } from '../services/WorkspaceGitService'
import { GitWatcher } from '../services/GitWatcher'
import { ChangeAttribution } from '../services/ChangeAttribution'
import { TeamService } from '../team/TeamService'
import { createTeamTools } from '../team/TeamTools'
import { normalizeSessionDirs } from '../agent/sessionDirMigration'
import { AgentWorkspaceManager } from '../services/AgentWorkspaceManager'
import { IntegrationPipeline, type ValidationCommand } from '../services/IntegrationPipeline'
import { ConflictLoopDetector } from '../services/ConflictLoopDetector'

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
import { McpConfigWatcher, MCP_CONFIG_FILE } from '../marketplace/McpConfigWatcher'
import { createRestartTools } from '../agent/tools/builtin/RestartTools'
import { loadAndClearRestartCheckpoint } from '../core/restartResumption'
import { IdentityService } from '../identity/IdentityService'
import { KnowledgeService } from '../knowledge/KnowledgeService'
import { KnowledgeGateway } from '../knowledge/KnowledgeGateway'
import { IngestionCoordinator } from '../knowledge/IngestionCoordinator'
import { MemoryBookService } from '../knowledge/MemoryBookService'
import { CompactionPromotionService } from '../knowledge/CompactionPromotionService'
import { MultimodalExtractor } from '../knowledge/MultimodalExtractor'

import { UnifiedSourceRepository } from '../db/repositories/UnifiedSourceRepository'
import {
  configureEmbeddingProviderRegistry,
} from '../memory/embedding/EmbeddingProviderRegistry'
import { ApprovalService } from '../chat/ApprovalService'
import { AskService } from '../chat/AskService'
import { SessionService } from '../chat/SessionService'
import { SessionJournal } from '../chat/SessionJournal'
import { ChatService } from '../chat/ChatService'
import { summarizeMigration } from '../chat/migrationSummarizer'

import { WorkspaceService } from '../workspace/WorkspaceService'
import { IslandController } from '../island/IslandController'
import { LiveVoiceEngine } from '../voice/LiveVoiceEngine'
import { WakeWordEngine } from '../voice/WakeWordEngine'
import { AppIndexer } from '../system/AppIndexer'
import { TaskStore, type LiveTaskPersistence } from '../live/TaskStore'
import { isTerminalStatus as isLiveTerminal } from '../live/events'
import { ResourceBroker } from '../live/ResourceBroker'
import { TaskSupervisor } from '../live/TaskSupervisor'
import { createLiveMainTools, createLiveWorkerTools } from '../live/LiveTools'
import { LiveTaskRepository } from '../db/repositories/LiveTaskRepository'
import { BrowserOsEngine } from '../browser/BrowserOsEngine'
import { ComputerUseEngine } from '../system/ComputerUseEngine'
import { installComputerUseSkill } from '../system/computerUseSkill'
import { RemotionEngine } from '../remotion/RemotionEngine'
import { createBrowserEngineTools } from '../agent/tools/builtin/BrowserEngineTools'
import { createComputerUseTools } from '../agent/tools/builtin/ComputerUseTools'
import { createRemotionTools } from '../agent/tools/builtin/RemotionTools'
import { createDocumentTools } from '../agent/tools/builtin/DocumentTools'
import { createScheduleTools } from '../agent/tools/builtin/ScheduleTools'
import { SchedulerService, createFileRunLedgerStore, createFileSchedulerStore } from '../schedule/SchedulerService'
import { DocumentService } from '../documents/DocumentService'
import { createPdfRenderer } from '../documents/pdfRender'
import { FileViewer } from '../documents/FileViewer'
import { WhiteboardWatcher } from '../documents/WhiteboardWatcher'
import { WhiteboardDrawBuffer } from '../documents/WhiteboardDrawBuffer'
import { QdrantBackend } from '../knowledge/fabric/QdrantBackend'
import { LightRagBackend } from '../knowledge/fabric/LightRagBackend'
import { KnowledgeFabric } from '../knowledge/fabric/KnowledgeFabric'
import { KnowledgeFabricBridge } from '../knowledge/fabric/KnowledgeFabricBridge'
import { KnowledgeFabricIngestor } from '../knowledge/fabric/KnowledgeFabricIngestor'
import { createSkillTools } from '../agent/tools/builtin/SkillTools'
import { createSkillDiscoveryTools } from '../agent/tools/builtin/SkillDiscoveryTools'
import { createSkillMarketplaceTools } from '../agent/tools/builtin/SkillMarketplaceTools'
import { createMessagingTools, resolveWaRecipient } from '../agent/tools/builtin/MessagingTools'
import { createWhatsAppMasterTools, createWhatsAppHistoryTools } from '../agent/tools/builtin/WhatsAppMasterTools'
import { WhatsAppMasterService } from '../services/whatsapp/master/WhatsAppMasterService'
import { WhatsAppMasterRepository } from '../db/repositories/WhatsAppMasterRepository'
import { WhatsAppRelayGateway, createWaRelayTransport } from '../services/whatsapp/master/relayGateway'
import { WhatsAppMasterFacade } from '../services/whatsapp/master/WhatsAppMasterFacade'
import { swallow } from '@shared/swallow'
import { createWebSearchTools } from '../agent/tools/builtin/WebSearchTools'
import { FileService } from '../services/FileService'
import { FileWatcher } from '../services/FileWatcher'
import { WorkspaceTreeSnapshotService } from '../services/WorkspaceTreeSnapshotService'
import { tokenService } from '../provider/TokenService'
import { BackgroundCommands } from '../services/BackgroundCommands'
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

  // Commands that pass their timeout are HANDED OVER, not killed: they keep
  // running in the background, and the registry is the one place that knows
  // which are alive — the agent's check_command / terminate_command and the
  // owner's strip above the composer read the same list.
  const backgroundCommands = container.register(KEYS.background, new BackgroundCommands(bus))
  // When Codexa exits, every command that is still running in the background is
  // stopped: they are real process trees, and leaving them behind would strand
  // them with no owner and no way to stop them.
  container.registerDisposable('background-commands', () => backgroundCommands.dispose())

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
  const security = container.register(KEYS.security, new SecurityGateway(pathValidator).seal())
  container.registerDisposable('security', () => security.dispose())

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

  // ── git + parallel-agent isolation ───────────────────────────────────────
  // ONE GitService for the whole app: the Code workspace's status/diff view and
  // the agent-worktree manager share it, so there is a single place where Git
  // commands are issued (and where they can be audited).
  const gitService = container.register(KEYS.git, new GitService(pathValidator))
  // The Git workspace's service (graph, working tree, the serialized op channel)
  // — ONE instance shared by the IPC handlers, the watcher and the team runtime.
  const workspaceGit = container.register(KEYS.workspaceGit, new WorkspaceGitService(pathValidator))
  // Keeps every open Git view in step with the repository without polling.
  const gitWatcher = container.register(KEYS.gitWatcher, new GitWatcher(bus, (root) => workspaceGit.gitDirs(root)))
  container.registerDisposable(KEYS.gitWatcher, () => gitWatcher.dispose())
  // Who wrote each working-tree change — agent file tools and the editor's own
  // save only; everything else stays unattributed (never guessed from timing).
  const changeAttribution = container.register(
    KEYS.changeAttribution,
    new ChangeAttribution(
      bus,
      (taskId, ws) =>
        container.resolveOptional<TeamService>(KEYS.teams)?.labelForRun(taskId) ??
        (ws === 'code' ? 'Code agent' : `${ws.charAt(0).toUpperCase()}${ws.slice(1)} agent`),
      () => container.resolveOptional<{ path: string }>(KEYS.projectRoot)?.path
    )
  )
  container.registerDisposable(KEYS.changeAttribution, () => changeAttribution.dispose())
  // The worktree manager allocates an isolated Git worktree + branch per coding
  // task, so concurrent coding agents write to separate directories and can never
  // overwrite each other's files. Optional at runtime: without a database the
  // manager still works in memory (it just cannot survive a restart).
  const agentWorkspaces = container.register(
    KEYS.agentWorkspaces,
    new AgentWorkspaceManager(gitService, db, (dir) => pathValidator.grantRoot(dir))
  )
  // Reconcile persisted worktree allocations against actual Git state on boot:
  // a worktree that vanished while the app was closed is reported (not silently
  // forgotten), and one that survived keeps its recoverable work.
  void agentWorkspaces.reconcileOnStartup().catch((err) => {
    log.warn('agent workspace reconcile on startup failed:', (err as Error).message)
  })

  // The INTEGRATION PIPELINE — the controlled path a completed task's changes
  // take into the owner's branch.
  //
  // Two rules are load-bearing here:
  //   1. The CANDIDATE is a separate branch + worktree. The owner's checkout
  //      is never merged into; the candidate absorbs the change and the
  //      owner's branch is only touched at the very last step.
  //   2. A failed promotion PRESERVES the candidate. Nothing is reset, and the
  //      agent's own branch still holds every commit.
  // The CONFLICT / EDIT-LOOP DETECTOR — attached to the orchestrator so a run
  // that is going nowhere is stopped rather than burning its step budget.
  const loopDetector = container.register(KEYS.loopDetector, new ConflictLoopDetector())

  container.register(
    KEYS.integration,
    new IntegrationPipeline({
      git: gitService,
      workspaces: agentWorkspaces,
      // The validation commands are resolved from the repository's OWN
      // package.json — the app never invents a command. A repository with no
      // test script has no checks, and the pipeline says so rather than
      // pretending it validated something.
      // The default target: the repository's CURRENT branch, resolved at
      // promotion time. Without this the panel's "target branch (default:
      // current)" was a lie — an empty field always failed with "No target
      // branch was given", AFTER a candidate branch and a full second copy of
      // the repository had already been created.
      defaultTarget: async () => {
        const root = container.resolveOptional<{ path: string }>(KEYS.projectRoot)?.path
        if (!root) return ''
        return (await gitService.currentBranch(root)) || ''
      },
      validationCommands: (repoRoot) => validationCommandsFor(repoRoot),
      runCommand: async (cmd) => runValidationCommand(cmd),
      createCandidate: async (task) => {
        // The candidate is a SEPARATE BRANCH at the task's HEAD, checked out in
        // its own worktree. It is:
        //   • where the validation checks run (so a check sees the task's
        //     code, not the owner's working tree);
        //   • what the owner inspects before promoting;
        //   • what SURVIVES if the task is cleaned up, so a promoted change is
        //     never lost to a later cleanup.
        const candidateBranch = `${task.branchName}-candidate`
        const candidatePath = `${task.worktreePath}-candidate`
        // COMMIT THE AGENT'S WORK FIRST.
        //
        // An agent writes files; it does not commit them, and nothing in the
        // runtime commits on its behalf. So the work lived in the worktree's
        // WORKING TREE while the candidate branch was created from the
        // worktree's HEAD — which was still the base commit. The candidate
        // therefore contained NONE of the agent's work, and the promotion
        // fast-forwarded the target to an empty branch and reported SUCCESS:
        // the owner was told a change landed, and the branch was unchanged.
        //
        // The commit is made on the AGENT'S OWN BRANCH, in the AGENT'S OWN
        // worktree. The owner's branch and working tree are not touched.
        const committed = await gitService.commitAll(
          task.worktreePath,
          `agent: ${task.taskId || task.branchName}`
        )
        // The LIVE head, now that the work is recorded.
        const liveHead = (committed ?? (await agentWorkspaces.refreshHead(task))) || task.baseCommit
        await gitService.createBranch(task.repositoryRoot, candidateBranch, liveHead)
        await gitService.addWorktree(task.repositoryRoot, candidatePath, candidateBranch)
        return { branch: candidateBranch, worktreePath: candidatePath }
      },
      promote: async (opts) => {
        // Fast-forward THE REQUESTED TARGET to the candidate.
        //
        // `git merge` acts on whatever branch is CHECKED OUT where it runs, so
        // a promotion that asked for `main` but ran in a checkout on `feature`
        // advanced `feature` — while reporting "promoted to main". The target
        // is now resolved explicitly: it is merged in the worktree that has it
        // checked out (so Git protects that tree's uncommitted work), or — if
        // it is checked out nowhere — the branch POINTER is advanced, which
        // touches no working tree at all.
        const ff = await gitService.fastForwardTo(opts.targetRoot, opts.target, opts.candidateBranch)
        if (!ff.ok) return { ok: false, reason: ff.reason }
        return { ok: true, commit: ff.commit }
      },
      // The candidate is cleaned up once the promotion lands, so a repeated
      // promotion of the same task does not fail on "branch already exists"
      // and so a full second copy of the repository does not sit on disk
      // forever.
      discardCandidate: async (task) => {
        const candidateBranch = `${task.branchName}-candidate`
        const candidatePath = `${task.worktreePath}-candidate`
        await gitService
          .removeWorktree(task.repositoryRoot, candidatePath, { force: true })
          .catch((err: unknown) => swallow(err, 'backend.discard_candidate_worktree', { taskId: task.taskId }, 'debug'))
        await gitService
          .deleteBranch(task.repositoryRoot, candidateBranch)
          .catch((err: unknown) => swallow(err, 'backend.discard_candidate_branch', { taskId: task.taskId }, 'debug'))
      }
    })
  )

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
  // System/temp dirs are never a useful "project": restoring /tmp (or /) makes
  // the file watcher recurse into systemd-private dirs (EACCES floods), git
  // probes fail, and the code workspace lists system files. Skip them.
  const isUnusableProjectRoot = (p: string): boolean => {
    const n = p.replace(/\/+$/, '')
    return n === '' || n === '/' || n === '/tmp' || n.startsWith('/tmp/systemd-private-')
  }
  try {
    const lastProjectDir = config.get().code.lastProjectDir
    if (
      lastProjectDir &&
      !isUnusableProjectRoot(lastProjectDir) &&
      lastProjectDir !== homedir() &&
      existsSync(lastProjectDir) &&
      statSync(lastProjectDir).isDirectory()
    ) {
      pathValidator.grantRoot(lastProjectDir)
      projectRoot.path = lastProjectDir
      log.info('restored last project root:', lastProjectDir)
    } else if (lastProjectDir && isUnusableProjectRoot(lastProjectDir)) {
      log.info('skipping unusable last project root (system dir):', lastProjectDir)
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
  const access = container.register<{ full: Partial<Record<WorkspaceId, boolean>> }>(KEYS.access, { full: {} })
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
  // Fold the old memory-scope-keyed session folders into their session-id
  // folders (one folder per session — see sessionDirMigration.ts).
  normalizeSessionDirs(workspacesRoot(homeDefault), ['assistant', 'code', 'telegram'])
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
    currentSandbox()?.root ??
    // A parallel coding agent's OWN Git worktree wins over the shared project
    // root: that is the whole point of the worktree — the agent's file and
    // shell tools land in an isolated directory, never in the user's repo.
    currentWorktreeRoot() ??
    resolveWorkspaceRoot(ws, pinnedProjectRoot() ?? projectRoot.path, homeDefault, wsRootDirs)
  // Expose the resolver so IPC handlers (the right-side Files dock) can list +
  // open a workspace's central file store without knowing the absolute root.
  container.register(KEYS.workspaceRootResolver, workspaceRoot)
  // The MEDIA STORE — where the media an agent posts into a chat lives.
  //
  // It writes into the per-workspace DATA dir (`~/.codexa/workspaces/<ws>`),
  // NEVER the opened project: a picture the agent fetched must not land in the
  // user's repository. The dir is already granted to the PathValidator above,
  // so the renderer can read the bytes back over `file:read-media`.
  const mediaStore = container.register(
    KEYS.media,
    new MediaStore({ dataDir: (ws) => wsRootDirs[ws], paths: pathValidator })
  )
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
  const workspaceTreeHolder: { current?: WorkspaceTreeSnapshotService } = {}
  tools.registerAll(
    createBuiltinTools(
      (ws) => workspaceRoot(ws),
      () => config.get().limits,
      pathValidator,
      isFullAccess,
      (info) => {
        Promise.resolve(generationSnapshots.onFileWrite(info)).catch((err: unknown) =>
          swallow(err, 'backend.generation_snapshot_write', { path: info.absPath }, 'debug')
        )
        const treePromise = workspaceTreeHolder.current?.onPathChanged(info.absPath)
        if (treePromise) {
          treePromise.catch((err: unknown) =>
            swallow(err, 'backend.workspace_tree_change', { path: info.absPath }, 'debug')
          )
        }
      },
      () => currentSandbox(),
      backgroundCommands,
      // The FILE OWNERSHIP scope of the calling run: a subagent team member may
      // write only the paths it owns (plus declared cross-file edits). Resolved
      // lazily — the team runtime is constructed after the tools. Absent scope
      // ⇒ unrestricted (every ordinary run).
      (input) =>
        container.resolveOptional<TeamService>(KEYS.teams)?.ownershipFor(input) ?? agentWorkspaces.ownershipFor(input)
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
  // Auto-managed local Crawl4AI extraction engine (Podman/Docker) — the
  // web_extract backend (rendered + boilerplate-pruned markdown). Same
  // lifecycle pattern as the search engine above; web_extract degrades to
  // direct fetch when it is down or unconfigured.
  const extractEngine = container.register(KEYS.extractEngine, new ExtractEngineService(config))
  container.registerDisposable('extract', () => extractEngine.stop())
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
  tools.registerAll(
    createWebSearchTools(
      () => config.get().search,
      () => container.resolveOptional<IngestionCoordinator>(KEYS.ingestion) ?? undefined
    )
  )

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
      openInViewer: (rel, ws, conv) => {
        fileViewer.open(rel, ws, conv).catch((err: unknown) =>
          swallow(err, 'backend.file_viewer_open', { workspace: ws }, 'debug')
        )
      },
      ingestion: () => container.resolveOptional<IngestionCoordinator>(KEYS.ingestion) ?? undefined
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
    createWhiteboardTools(
      documents,
      {
        enqueue: (ws, spec) => {
          if (!ws) return
          whiteboardDraws.push(ws, spec)
          bus.emit('whiteboard:draw', { workspace: ws })
        }
      },
      () => container.resolveOptional<IngestionCoordinator>(KEYS.ingestion) ?? undefined
    )
  )

  // Long-term identity: owner profile + per-conversation profiles + summaries,
  // stored in a dedicated directory so the agent remembers who it serves and
  // who it talks to across restarts.
  const identity = container.register(KEYS.identity, new IdentityService())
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
  // `transcribe_audio` + `synthesize_speech` (every workspace + sub-agents): the
  // built-in LOCAL STT (Whisper) + TTS (Kokoro), jailed to the workspace root, so
  // any agent can read an audio file or reply BY VOICE (synthesize → send media).
  tools.registerAll(
    createSpeechTools({
      getRoot: (ws) => workspaceRoot(ws),
      paths: pathValidator,
      voice: () => config.get().voice,
      ingestion: () => container.resolveOptional<IngestionCoordinator>(KEYS.ingestion) ?? undefined
    })
  )
  // TWO-WAY VOICE CALLS. The orchestrator owns call lifecycle — policy,
  // authorization, dedupe, the concurrency limit, the queue and restart recovery —
  // and is deliberately INDEPENDENT of any agent session: an agent turn that
  // crashes, a workspace that is switched, or a model request that aborts cannot
  // tear down a call, because none of them own it.
  //
  // `request_human_voice_call` is the agent's only door, and it holds no FCM
  // client, socket or media handle — just a request. Until push + WebRTC exist,
  // the delivery port fails truthfully (`device_unreachable`) rather than
  // pretending a device rang, so the whole call domain is live and exercisable
  // while nothing is able to claim a call connected.
  if (db) {
    // The delivery port comes first: it holds the gateway the orchestrator's
    // ring pushes flow through, and the gateway is assembled below.
    //
    // The holder is assigned once the gateway exists. Any ring pushed before
    // then (impossible in practice — the gateway starts before any call can be
    // placed) returns false, which the orchestrator treats as `unreachable`.
    const deliveryTarget: { gateway: CallGatewayServer | null } = { gateway: null }
    const delivery = new GatewayDelivery(
      (deviceId, payload) => deliveryTarget.gateway?.sendToDevice(deviceId, payload) ?? false,
      () => deliveryTarget.gateway?.connectedDeviceIds() ?? []
    )
    const calls = createCallOrchestrator(bus, db, delivery, () => ({
      // Live availability, resolved lazily: these services are registered
      // further down this function, and a call can only be placed long after
      // boot. Each probe is best-effort — a missing service reads as "no
      // signal", which correctly folds to `available`.
      hasActiveRun: (workspace) => {
        const session = container.resolveOptional<ISessionService>(KEYS.session)
        try {
          return (session?.listState() ?? []).some((s) => s.workspace === workspace && s.status === 'running')
        } catch (err) {
          swallow(err, 'backend.call_probe_active_run', { workspace }, 'debug')
          return false
        }
      },
      hasPendingApproval: (workspace) => {
        const approvalSvc = container.resolveOptional<IApprovalService>(KEYS.approval)
        try {
          return approvalSvc?.hasPending?.(workspace) ?? false
        } catch (err) {
          swallow(err, 'backend.call_probe_approval', { workspace }, 'debug')
          return false
        }
      },
      hasRunningBackgroundTask: (workspace) => {
        const store = container.resolveOptional<TaskStore>(KEYS.liveTasks)
        try {
          return (store?.list() ?? []).some((t) => t.workspace === workspace && !isLiveTerminal(t.status))
        } catch (err) {
          swallow(err, 'backend.call_probe_live_tasks', { workspace }, 'debug')
          return false
        }
      }
    }))
    container.register(KEYS.calls, calls)
    container.registerDisposable('calls', () => calls.dispose())
    tools.registerAll(createCallTools(bus, calls))

    // The owner's call policy lives in settings (`settings.calls`) and the
    // orchestrator enforces it. Apply it at boot and re-apply on every settings
    // change, so a policy edit in Settings takes effect on the NEXT request
    // without a restart. Never mutates a live call — `setPolicy` only affects
    // future requests by contract.
    const applyCallPolicy = (): void => {
      try {
        calls.setPolicy(policyFromSettings(config.get().calls))
      } catch (err) {
        log.warn('could not apply the call policy from settings:', (err as Error).message)
      }
    }
    applyCallPolicy()
    bus.on('settings:changed', () => applyCallPolicy())

    // Deliver a finished call's outcome to the task that placed it. This is
    // what fulfils the tool's promise that "their confirmed decision arrives
    // as a message": the completion carries the originating taskId plus ONLY
    // the owner's explicit decisions, and they land in that task's session as
    // a user message — never as a model paraphrase. An empty decision list is
    // delivered too ("no answer to act on"), so the agent learns the call
    // ended without guidance instead of waiting forever.
    bus.on('call:completed', (...args: unknown[]) => {
      const completion = args[0] as {
        callId: string
        correlationId: string
        workspace: WorkspaceId
        taskId: string | null
        status: CallStatus
        endReason: string | null
        decisions: string[]
      }
      try {
        const session = container.resolveOptional<ISessionService>(KEYS.session)
        const lines = completion.decisions.length > 0
          ? completion.decisions.map((d) => `• ${d}`)
          : ['(no explicit decision — the call ended without a confirmed answer)']
        const text =
          `Voice call ${completion.callId} ended (${completion.status}` +
          (completion.endReason ? `, ${completion.endReason}` : '') + ').\n' +
          'Owner decisions:\n' + lines.join('\n')
        if (completion.taskId && session?.sessionForTask(completion.taskId)) {
          session.appendForTask(completion.taskId, { role: 'user', content: text })
        } else if (completion.taskId && session) {
          // The originating task has no bound session (finished before the call
          // ended, or never bound one). Route by workspace session instead of
          // dropping it: the decision is still the owner's answer.
          const sid = session.latestForWorkspace(completion.workspace)
          if (sid) session.append(sid, { role: 'user', content: text })
        }

        // Archive call outcome into unified source storage (§8, E12)
        try {
          const ingestionSvc = container.resolveOptional<IngestionCoordinator>(KEYS.ingestion)
          ingestionSvc?.ingest({
            eventId: `call:${completion.callId}`,
            workspace: completion.workspace,
            sourceChannel: 'phone',
            sourceType: 'call_outcome',
            content: text,
            timestamp: Date.now()
          })
        } catch (err) {
          swallow(err, 'backend.call_outcome_ingest', { callId: completion.callId }, 'debug')
        }

        bus.emit('agent:event', {
          type: 'call',
          taskId: completion.taskId ?? '',
          workspace: completion.workspace,
          callId: completion.callId,
          correlationId: completion.correlationId,
          status: completion.status
        })
      } catch (err) {
        log.warn('delivering a call completion failed:', (err as Error).message)
      }
    })

    // The Voice GATEWAY — the authenticated control plane the paired phone talks
    // to. Separate from the orchestrator on purpose: the orchestrator owns call
    // STATE, the gateway owns the NETWORK door to it. The agent engine holds
    // neither, which is what lets a call survive an agent turn crashing.
    //
    // `port: 0` asks the OS for a free port (tests do this); in the app the port
    // is fixed and shown in Settings so a phone on the same LAN can reach it.
    // The conversation itself. Without this the gateway is a control plane that
    // rings a phone and then stays silent — a claim logs "no voice pipeline
    // attached" and drops the audio. `CallAgentTurn` runs the spoken request
    // through the SAME orchestrator a chat turn uses, so a call gets the real
    // model, tools and history rather than a second path into them.
    //
    // Built lazily and reused: it holds no per-call state (its listener is
    // subscribed per run and removed when that run ends), so one instance
    // serves every conversation. `chat` is assembled further down this
    // function, so it is read on the first turn rather than at construction —
    // a phone can only claim a call long after the app has booted.
    let agentTurn: CallAgentTurn | null = null
    const gatewayHost = (process.env.CODEXA_GATEWAY_HOST ?? '127.0.0.1').trim() || '127.0.0.1'
    const gateway = new CallGatewayServer({
      orchestrator: calls,
      repo: new CallRepository(db),
      directory: createAgentDirectory(),
      bus,
      host: gatewayHost,
      allowInsecureLan: process.env.CODEXA_GATEWAY_ALLOW_LAN === '1',
      port: Number(process.env.CODEXA_GATEWAY_PORT ?? 8787),
      voice: {
        config,
        turn: (text, signal, ctx) => {
          agentTurn ??= new CallAgentTurn({ chat, bus })
          return agentTurn.run(ctx.workspace, text, ctx.taskId, signal)
        }
      },
      // Lazy: the session service is registered further down. Read on the first
      // request rather than at construction, for the same reason as `chat`.
      sessions: {
        list: (limit) =>
          (container.resolveOptional<ISessionService>(KEYS.session)?.list(limit) ?? []).map((s) => ({
            id: s.id,
            title: s.title,
            workspace: s.workspace,
            createdAt: s.createdAt
          }))
      }
    })
    container.register(KEYS.callGateway, gateway)
    deliveryTarget.gateway = gateway
    container.registerDisposable('call-gateway', () => gateway.stop())
    gateway
      .start()
      .then(({ port }) => logEvent('calls', 'gateway_ready', { port }))
      .catch((err: unknown) =>
        log.warn(`voice gateway did not start: ${err instanceof Error ? err.message : String(err)}`)
      )
  }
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
  // Tier-2 long-term profile: auto-captures the owner's frequently-run command
  // stems (off the bus) + owner-recorded coding-style notes, injected as one
  // "how you work" block. Subscribes to the bus, so register a disposable.
  const profile = container.register(KEYS.profile, new LongTermProfileService(buildProfileStore(db), bus))
  container.registerDisposable('profile', () => profile.dispose())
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
  void knowledgeGateway

  // ── UNIFIED KNOWLEDGE: IngestionCoordinator + MemoryBookService ─────────────
  // These two services power the durable source archive, ingestion queue, asset
  // registry, per-scope memory-book index, and index-first session bootstrap.
  // They are registered AFTER knowledge/gateway so downstream services (WhatsApp,
  // Telegram, voice) can resolve them lazily via the container.
  //
  // KEYS.unifiedSources  — the raw repo (exposed for direct reads by tests/audit)
  // KEYS.ingestion       — IngestionCoordinator (the shared "archive first" door)
  // KEYS.memoryBook      — MemoryBookService (index, bootstrap, sync)
  if (db) {
    const unifiedSourceRepo = container.register(
      KEYS.unifiedSources,
      new UnifiedSourceRepository(db)
    )
    void unifiedSourceRepo

    const ingestionCoordinator = container.register(
      KEYS.ingestion,
      new IngestionCoordinator(db)
    )
    container.registerDisposable('knowledge.ingestion', () => ingestionCoordinator.dispose())

    const memoryBookSvc = container.register(
      KEYS.memoryBook,
      new MemoryBookService(db)
    )
    // Fold the legacy flat index (ukg_memory_index) into books/chapters/entries.
    // Idempotent and guarded per scope, so it is a one-off no-op afterwards.
    // Runs here rather than in the DDL because it is DATA migration, not schema:
    // the old rows are left untouched as a rollback path.
    try {
      memoryBookSvc.migrateFlatIndex(db)
    } catch (err) {
      log.warn('memory library migration failed — starting empty', err)
    }

    // Register Knowledge & Memory tools (§11 Unified Retrieval & Agent Tools):
    // search_knowledge, knowledge_neighbors, verify_knowledge, search_memory,
    // read_memory_book, get_source, update_notes.
    tools.registerAll(createKnowledgeTools(knowledge))
    tools.registerAll(
      createMemoryTools({
        gateway: knowledgeGateway,
        memoryBook: memoryBookSvc,
        unifiedSources: unifiedSourceRepo,
        workingMemory,
        identity
      })
    )

    // NO KG → memory-library mirror here, deliberately.
//
// The library is maintained ONLY by the agents that work with it (see the
// "YOU ARE THE LIBRARIAN" block in the system prompt). An automatic mirror of
// the knowledge graph used to re-file every graph node as a library fact on each
// `knowledge:changed` pass — which meant the library filled itself with rows
// nobody judged worth keeping, mirrored over a graph that ALREADY holds all of
// it for recall. The graph is the recall substrate; the library is the curated,
// human-meaningful layer above it, and only an agent can decide what belongs
// there.
  } else {
    // In-memory fallback (tests without a disk db)
    tools.registerAll(createKnowledgeTools(knowledge))
    tools.registerAll(
      createMemoryTools({
        gateway: knowledgeGateway,
        workingMemory,
        identity
      })
    )
  }

  // ── CLOUD EMBEDDING PROVIDER REGISTRY ────────────────────────────────────────
  // Reads the embedding provider settings and configures the shared registry.
  // NOTHING embeds through it yet: no retrieval/ingestion path calls the
  // registry (the local embedder does that work today), and no caller writes
  // ukg_embed_jobs. The only live consumers are the `embeddings:test` /
  // `embeddings:stats` IPC channels (Settings → Test connection). Kept wired
  // so a future integration is a one-line call-site change — not a config
  // flip; see the EmbeddingsSettings doc comment. Falls back to the local
  // embedder transparently.
  {
    // Typed read of the `embeddings` settings section (§10.1). 'local' (the
    // default) leaves the registry unconfigured — retrieval stays on the local
    // embedder + lexical fallback, exactly as before.
    const applyEmbedConfig = (): void => {
      const embedCfg = config.get().embeddings
      if (!embedCfg || embedCfg.provider === 'local') return
      configureEmbeddingProviderRegistry({
        primary: {
          type: embedCfg.provider,
          ...(embedCfg.apiKey ? { apiKey: embedCfg.apiKey } : {}),
          model: embedCfg.model,
          dim: embedCfg.dim,
          ...(embedCfg.baseUrl ? { baseUrl: embedCfg.baseUrl } : {}),
          ...(embedCfg.deploymentId ? { deploymentId: embedCfg.deploymentId } : {}),
          batchSize: embedCfg.batchSize,
          timeoutMs: embedCfg.timeoutMs,
          allowInsecure: embedCfg.allowInsecure,
        },
        localFallbackEnabled: embedCfg.localFallback,
      })
    }
    applyEmbedConfig()
    bus.on('settings:changed', applyEmbedConfig)
  }

  // ── KNOWLEDGE FABRIC (LightRAG + Qdrant) ───────────────────────────────────
  // Strictly the LightRAG + Qdrant + SQLite stack: LightRAG (a managed local
  // Python sidecar) supplies graph-RAG relationships, Qdrant (local, dense +
  // sparse) supplies hybrid vectors, and the existing SQLite graph stays the
  // durable/provenance store + offline fallback. OFF by default and self-
  // disabling (settings.knowledgeFabric.enabled + reachability), so a machine
  // without the two out-of-process services is completely unaffected — recall
  // stays on the built-in graph. What works today is `search_knowledge` (the
  // SQLite graph); the fabric path is ingest-only until a query door is wired
  // for it, so its ingest is opt-in per leg.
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
    const unsubFabricIngest = bus.on('knowledge:changed', () => {
      fabricIngestor.runPass().catch((err: unknown) => swallow(err, 'backend.fabric_ingest_pass', {}, 'debug'))
    })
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
  const persistTurn = (taskId: string, message: ChatMessage, source?: string): MessageRef | undefined =>
    container.resolveOptional<ISessionService>(KEYS.session)?.appendForTask(taskId, message, source) || undefined
  const orchestrator = container.register(
    KEYS.orchestrator,
    new Orchestrator(
      provider, tools, bus, approval, memory, identity, (ws) => workspaceRoot(ws), knowledge, episodes, persistTurn,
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
      contextStore,
      // Max media items one turn may carry (runaway guard — the shared
      // default; the constructor falls back to this same value when absent).
      MAX_CHAT_MEDIA_PER_MESSAGE,
      // Code Mode toggle (settings.code.codeMode), read live per run so
      // flipping it takes effect on the NEXT run without a restart.
      () => config.get().code.codeMode,
      // Pre-cap MCP offered counts for Code Mode's index (see
      // McpService.offeredToolCounts). Resolved lazily: McpService is
      // registered below this Orchestrator, so resolving here would fail —
      // the closure only runs per Code Mode render, long after boot.
      () => container.resolveOptional<IMcpService>(KEYS.mcp)?.offeredToolCounts?.() ?? {}
    )
  )
  // Crash-safe append-only history journal: every persisted message is written
  // here first, so a swallowed SQLite write is recoverable (SessionService
  // self-heals the store's missing tail from it) instead of being silent loss.
  const session = container.register(KEYS.session, new SessionService(db, bus, buildSessionStore(db), new SessionJournal()))
  // UNIFIED INGESTION WIRING (§4, entry points E2–E14): every turn that reaches
  // the durable session store is archived (complete, untruncated) into the
  // canonical source-event store via the ingestion coordinator. The hook fires
  // synchronously inside persistMessage — ingestion.archive() is a single
  // SQLite write + idempotent by eventId, so it cannot block the turn.
  //
  // Scope note: this path knows workspace + session but NOT the WhatsApp JID
  // (the conversation key lives in ChatService, not SessionService). The
  // WhatsApp bridge archives every WhatsApp message itself, with the exact
  // contact/group scope and author attribution, via
  // `WhatsAppBridge.archiveToUnifiedStore` — so this hook must NOT archive
  // whatsapp turns a second time. It used to: those rows landed as `msg:<…>`
  // with no contact/group id, unboundedly duplicating every WhatsApp turn in
  // the unified store. Owner workspaces (assistant/code/telegram) share
  // KG_OWNER; whatsapp stays per-contact via the bridge.
  // Set only when both session persistence and ingestion exist (db builds).
  if (db) {
    const ingestion = container.resolveOptional<IngestionCoordinator>(KEYS.ingestion)
    if (ingestion) {
      session.onPersistedTurn = (row) => {
        try {
          const ws = session.workspaceForSession?.(row.sessionId)
          // WhatsApp is archived by the bridge, with contact/group JID and
          // author attribution — skip it here so every turn lands in the
          // unified store exactly once, scoped.
          if (ws === 'whatsapp') return
          // Ephemeral/internal rows (voice-island cues are still real turns and
          // ARE archived; only skip when we cannot attribute a workspace).
          const workspace = ws ?? 'assistant'
          ingestion.ingest({
            // Stable idempotency key: one durable row ⇒ one source event.
            // Prefix namespaces the messages-table id space so a future
            // whatsapp_messages row with the same numeric id can never collide.
            eventId: `msg:${row.sessionId}:${row.messageId ?? 'noid'}`,
            workspace,
            sessionId: row.sessionId,
            // whatsapp was handled above (the bridge is its archiver); what
            // remains here is owner workspaces + unattributed rows.
            sourceChannel: workspace === 'telegram' ? 'telegram' : 'desktop',
            sourceType: row.role === 'user' ? 'user_message' : row.role === 'assistant' ? 'assistant_response' : 'system',
            speakerType: row.role === 'user' ? 'user' : row.role === 'assistant' ? 'agent' : 'system',
            timestamp: Date.now(),
            contentFormat: 'text',
            content: row.content,
          })
        } catch (err) {
          swallow(err, 'backend.session_turn_ingest', { sessionId: row.sessionId }, 'debug')
        }
      }
    }
  }
  // `knowledge` is registered above; pass its bounded reindex as the "map the
  // old transcript into the graph before wiping it" hook for Telegram `/new`
  // (so a fresh conversation never loses what the agent learned).
  //
  // The migrator is the LAST argument: the handover for a migrated session is
  // written by the MODEL (the provider lives here), with the deterministic
  // digest as the fallback when the model cannot write one.
  const chat = container.register(
    KEYS.chat,
    new ChatService(
      orchestrator,
      memory,
      session,
      bus,
      () => knowledge.reindex(),
      workingMemory,
      () => projectRoot.path,
      (input, signal) => summarizeMigration(provider, input, signal)
    )
  )
  // Multimodal asset pipeline (§9, E4/E8): register every validated turn
  // attachment as a durable asset under the turn's workspace scope.
  if (db) {
    const ingestionForMedia = container.resolveOptional<IngestionCoordinator>(KEYS.ingestion)
    if (ingestionForMedia) {
      const mm = new MultimodalExtractor(ingestionForMedia)
      chat.attachMultimodal((att, scope) => {
        mm.registerChatAttachment(att, { workspace: scope.workspace, ...(scope.conversationId ? { sourceId: scope.conversationId } : {}) })
      })
    }
  }
  // Self-wake scheduler (the agent's personal cron): lets the agent schedule its
  // FUTURE self to run a prompt it wrote — reminders, follow-ups, periodic
  // checks. Durable across restarts (a JSON file under the app data dir) and
  // re-armed on startup; a due wake fires by starting a normal turn in the target
  // workspace/conversation via chat.start. NOT a Dashboard/cron surface — an
  // agent capability exposed only through the schedule_wake tool.
  const scheduler = new SchedulerService({
    store: createFileSchedulerStore(join(dataDir(), 'scheduled-wakes.json')),
    runStore: createFileRunLedgerStore(join(dataDir(), 'scheduled-runs.json')),
    onChanged: () => bus.emit('schedule:changed'),
    fire: (wake) => {
      // Return the chat task id + session so the run ledger can link fire →
      // task → session. A failure still records (ledger catches the rejection).
      // chat.start resolves with { taskId, conversationKey, sessionId } — the
      // session is captured HERE because the task→session binding is deleted
      // when the turn settles, so a lazy lookup at settle/IPC time would miss.
      return chat
        .start(wake.workspace, wake.prompt, wake.conversationId ? { conversationId: wake.conversationId } : {})
        .then((r): { taskId?: string; sessionId?: string } => ({ taskId: r.taskId, sessionId: r.sessionId }))
        .catch((err): { taskId?: string; sessionId?: string } | undefined => {
          log.warn('scheduled wake chat.start failed', err)
          return undefined
        })
    }
  })
  container.register('schedule.service', scheduler)
  scheduler.start()
  container.registerDisposable('schedule.service', () => scheduler.dispose())
  // Settle the run ledger when a scheduled turn completes: match the terminal
  // agent event back to the run by task id so the Control Room shows done/error
  // plus the reply excerpt + duration — not a permanent "running".
  //
  // The `done` event carries NO text (only the stop reason), so the output is
  // read from the settled session: the last assistant message of the run's
  // session is the reply the owner actually saw. Resolved lazily from the
  // container to avoid a construction cycle (session is registered above, but
  // this closure runs long after boot — the lookup is per-event).
  bus.on('agent:event', (raw) => {
    try {
      const ev = raw as { type?: string; taskId?: string; message?: string; reason?: string; sessionId?: string }
      if (!ev || typeof ev.taskId !== 'string') return
      if (ev.type === 'done') {
        const reason = typeof ev.reason === 'string' ? ev.reason : undefined
        const ok = reason === 'end_turn' || reason === 'max_steps'
        // The `done` event carries NO text (only the stop reason), so the
        // output is the run's last assistant message. Prefer the session id
        // stamped ON the event (Orchestrator.emit stamps done before releasing
        // the binding); fall back to the live task→session lookup, which still
        // exists at this point because SessionService unbinds on ITS OWN done
        // handler — listener order is registration order, and this handler was
        // registered after SessionService was constructed.
        const stamped = typeof ev.sessionId === 'string' && ev.sessionId ? ev.sessionId : undefined
        scheduler.settleRun(
          { taskId: ev.taskId },
          {
            status: ok ? 'done' : 'error',
            output: lastAssistantText(ev.taskId, stamped),
            ...(reason ? { reason } : {}),
          },
        )
      } else if (ev.type === 'error') {
        scheduler.settleRun(
          { taskId: ev.taskId },
          { status: 'error', output: typeof ev.message === 'string' ? ev.message.slice(0, 2000) : undefined },
        )
      }
    } catch (err) {
      swallow(err, 'backend.schedule_settle_run', {}, 'debug')
    }
  })

  /** Last assistant message text for a task's session — the run's visible output. */
  function lastAssistantText(taskId: string, stampedSessionId?: string): string | undefined {
    try {
      const svc = container.resolveOptional<ISessionService>(KEYS.session)
      if (!svc) return undefined
      const sid = stampedSessionId ?? svc.sessionForTask(taskId)
      if (!sid) return undefined
      const msgs = svc.messages(sid)
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i]
        if (m && m.role === 'assistant' && m.content.trim()) return m.content.slice(0, 2000)
      }
      return undefined
    } catch (err) {
      swallow(err, 'backend.last_assistant_text', { taskId }, 'debug')
      return undefined
    }
  }
  tools.registerAll(createScheduleTools(scheduler))
  // Live MCP client: connects stdio/remote MCP servers and registers their
  // tools (`mcp__<id>__<tool>`) into the agent's registry.
  const mcp = container.register(KEYS.mcp, new McpService(tools, bus))
  container.registerDisposable('mcp', () => mcp.disconnectAll())
  // Domain-partitioned MCP loading: big servers (>25 tools) load by domain
  // (`mcp:<server>:<domain>`) instead of flooding the catalog on blanket `mcp`.
  // Attached AFTER the MCP service exists (it is constructed after the
  // Orchestrator); absent inventory ⇒ legacy blanket behavior.
  orchestrator.attachMcpInventory(
    () => new Set(mcp.partitionedServers()),
    () => mcp.domainInventory()
  )
  // Index-first memory-book bootstrap (§5.4): the ContextAssembler loads the
  // turn's exact-scope index on EVERY turn (even greetings) once this is
  // attached. Resolved lazily — the memory-book service is constructed after
  // the Orchestrator; absent (null-db builds) ⇒ no index block.
  orchestrator.attachMemoryBook(container.resolveOptional<MemoryBookService>(KEYS.memoryBook))
  // The shared conflict / edit-loop detector, attached to the orchestrator.
  orchestrator.attachLoopDetector(loopDetector)
  // Compaction promotion (§7.2): on every compaction cycle, archive the
  // scope's working notes, promote durable candidates into the KG, and seed
  // fresh continuation notes. All deps optional — absent (null-db builds) ⇒
  // compaction runs without promotion.
  if (db) {
    orchestrator.attachPromotion(
      new CompactionPromotionService({
        ingestion: container.resolveOptional<IngestionCoordinator>(KEYS.ingestion),
        workingMemory,
        memory,
      })
    )
  }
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
  const mcpConfigWatcher = new McpConfigWatcher(join(dataDir(), MCP_CONFIG_FILE), async () => {
    if (typeof marketplace.reloadMcpConfigFile === 'function') {
      const res = await marketplace.reloadMcpConfigFile()
      if (res.imported.length > 0 || res.updated.length > 0) {
        log.info(`mcp-servers.json re-import: ${res.imported.length} new, ${res.updated.length} updated, ${res.disabled.length} disconnected`)
      }
    }
  })
  mcpConfigWatcher.start()
  container.registerDisposable('mcp-config-watcher', () => mcpConfigWatcher.dispose())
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
  container.register(KEYS.computerUse, computerUse)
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
  // Code Mode's MCP search (Tier 1): `find_mcp_tools` searches the CONNECTED MCP
  // tools for the workspace and returns exact single-tool load selectors — never
  // schemas. A CORE tool, never gated behind a lazy group: it is the escape hatch
  // out of the index. Built from the live registry projection, so it can only
  // name tools the workspace can actually call (scope + allow/deny already
  // enforced at registration).
  tools.registerAll(
    createMcpIndexTools((w) => mcpToolEntriesFromDefs(tools.listFor(w, undefined, undefined, false)))
  )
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
  tools.registerAll(createMcpDiscoveryTools(mcpDiscovery, marketplace))
  tools.registerAll(createRestartTools({ chatService: chat }))
  // Register skills already present on disk, off the boot path. Best-effort: a
  // missing directory is normal and must never delay or fail startup.
  //
  // The app's OWN "Computer Use" playbook is written FIRST: the system prompt
  // and `computer_use_start` both tell the model to `load_skill "Computer Use"`,
  // so that name has to resolve to the real driver tool surface — otherwise the
  // model is told to follow a playbook that does not exist. It must be on disk
  // before the scan below, which is what indexes it.
  try {
    const installed = installComputerUseSkill(dataSubdir('skills'))
    if (installed.written) log.info('bundled Computer Use skill installed', { path: installed.path })
  } catch (err) {
    log.warn('bundled Computer Use skill install failed', err)
  }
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

  // ── subagent teams (spawn_subagents) ─────────────────────────────────────
  // A typed orchestrator run (code / assistant / telegram) plans a team; each
  // member is an ordinary Orchestrator run in its own CHILD session, with its
  // role prompt, tool gate, folders and board inbox supplied through the team
  // hooks, and its file writes ownership-enforced (see createBuiltinTools'
  // ownership resolver above, which consults this service first).
  const teams = container.register(
    KEYS.teams,
    new TeamService({
      bus,
      orchestrator,
      session,
      memory,
      getProjectRoot: () => projectRoot.path,
      homeDir: homeDefault,
      listModels: () => provider.listModels(),
      maxParallel: () => config.get().limits.subAgentMaxParallel,
      getSubagentModel: () => config.get().provider.subAgentModel,
      approveVerifyCommand: (command, cwd, { workspace, taskId, toolId, signal }) =>
        approval.request({
          workspace, taskId, toolId, toolName: 'run_command', destructive: true,
          toolInput: { command, cwd }, reason: 'Run the subagent acceptance check in its working directory.'
        }, signal),
      createWorktree: async (repoRoot, branch) => {
        const res = await workspaceGit.createWorktree(repoRoot, { branch })
        return { ok: res.ok, message: res.message, ...(res.path ? { path: res.path } : {}), ...(res.branch ? { branch: res.branch } : {}) }
      },
      review: (generationId, absPath) => {
        const r = generationSnapshots.getReviewFile(generationId, absPath)
        return r ? { before: r.before, after: r.after } : null
      },
      isParentActive: (sid) => chat.isSessionActive(sid),
      wakeLead: async (ws, sid, text, meta) => {
        const res = await chat.start(ws, text, {
          sessionId: sid,
          displayText: text,
          source: 'team-update',
          ...(ws === 'code' && meta?.mode === 'collaborative' ? { mode: 'collaborative' as const } : {})
        })
        return { ok: true, taskId: res.taskId }
      },
      rehydrateScope: (key, sid) => chat.rehydrateScope(key, sid)
    })
  )
  tools.registerAll(createTeamTools(teams))
  orchestrator.attachTeam(teams)
  container.registerDisposable(KEYS.teams, () => teams.dispose())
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
    onUtterance: (wav) => {
      voice.ingestWavFile(wav).catch((err: unknown) => swallow(err, 'backend.wakeword_ingest', {}, 'debug'))
    }
  })
  const syncWakeWord = (): void => {
    // Settings diagnostics (§2.24): record which voice key made this consumer
    // react, so the save→consume trace shows the wake-word sync firing for a
    // real voice change (vs. a voice control that drives nothing = unwired).
    const reacted = changedUnder(config.lastChange(), 'voice')
    if (reacted.length > 0) log.info('wakeword sync reacting to settings change:', reacted.join(', '))
    const v = config.get().voice
    if (v.enabled && v.wakeWord) {
      wakeWord.start().catch((err: unknown) => swallow(err, 'backend.wakeword_start', {}, 'warn'))
    } else {
      wakeWord.stop().catch((err: unknown) => swallow(err, 'backend.wakeword_stop', {}, 'debug'))
    }
  }
  container.registerDisposable('wakeword', () => wakeWord.dispose())
  container.register(KEYS.file, new FileService(pathValidator, () => config.get().limits))
  // Watches the open project root so the explorer sees changes made OUTSIDE the
  // app's own file tools (a shell command, another editor, `git checkout`).
  const fileWatcher = container.register(KEYS.fileWatcher, new FileWatcher(bus))
  container.registerDisposable('filewatcher', () => fileWatcher.dispose())
  const workspaceTree = new WorkspaceTreeSnapshotService(bus, tokenService, fileWatcher)
  workspaceTreeHolder.current = workspaceTree
  container.registerDisposable('workspacetree', () => workspaceTree.dispose())
  orchestrator.setWorkspaceTreeProvider((cwd, opts) => workspaceTree.snapshot(cwd, opts))
  const terminal = container.register(KEYS.terminal, new TerminalService(bus))
  container.registerDisposable('terminal', () => terminal.killAll())
  // `provider` powers the in-chat `/model` and `/context` commands: the model
  // registry to switch between, and the context-window authority the report is
  // measured against (so it agrees with what the agent actually budgets).
  const telegram = container.register(KEYS.telegram, new TelegramBotService(config, chat, bus, pathValidator, provider, buildTelegramStore(db)))
  // Telegram unified-ingestion dep (§9, E2): asset registration under KG_OWNER.
  // Message text itself flows through chat.start → SessionService hook (Task #1).
  {
    const ingestionForTg = container.resolveOptional<IngestionCoordinator>(KEYS.ingestion)
    if (ingestionForTg) telegram.ingestion = ingestionForTg
  }
  container.registerDisposable('telegram', () => telegram.stop())
  bus.on('settings:changed', syncWakeWord)
  // Restart the bot when telegram settings change (no-op if unchanged).
  bus.on('settings:changed', () => {
    telegram.reconfigure().catch((err: unknown) => swallow(err, 'backend.telegram_reconfigure', {}, 'warn'))
  })

  // ── WhatsApp master–worker system ────────────────────────────────────────
  // One master, one persistent worker per chat. The registry, the instruction
  // log and the relay envelopes are durable (schema v41). Absent without a
  // database: the bridge then runs exactly as before (no workers, no relays).
  const waMaster = db
    ? container.register(KEYS.whatsappMaster, new WhatsAppMasterService(new WhatsAppMasterRepository(db), { bus }))
    : null
  try {
    // Work a previous run left "running" can never finish: fail it honestly on boot.
    waMaster?.recoverInterrupted()
  } catch (err) {
    swallow(err, 'whatsapp.master_recover_failed', {}, 'warn')
  }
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
      chatDir: (jid) => join(wsRootDirs.whatsapp, perUserSubdir('whatsapp', jid)),
      // Unified-ingestion entry point (E1): lazily resolved so bridge
      // construction never depends on ingestion existing (null-db builds).
      ingestion: container.resolveOptional<IngestionCoordinator>(KEYS.ingestion) ?? undefined,
      memoryBook: container.resolveOptional<MemoryBookService>(KEYS.memoryBook) ?? undefined,
      master: waMaster ?? undefined,
      session
    })
  )
  container.registerDisposable('whatsapp', () => whatsapp.stop())
  // Every workspace request toward WhatsApp enters through this gateway: persisted
  // (idempotent), approval-checked, routed to a chat's worker or to the master console.
  const waRelayGateway = waMaster
    ? container.register(
        KEYS.whatsappRelayGateway,
        new WhatsAppRelayGateway(waMaster, createWaRelayTransport(whatsapp), {
          ownerName: () => whatsapp.ownerName(),
          approvalPolicy: () => config.get().whatsapp.masterApproval ?? 'sensitive'
        })
      )
    : null
  if (waMaster && waRelayGateway) {
    container.register(
      KEYS.whatsappMasterFacade,
      new WhatsAppMasterFacade({
        master: waMaster,
        bridge: whatsapp,
        gateway: waRelayGateway,
        ownerName: () => whatsapp.ownerName()
      })
    )
    // The master console's tools (wa_master_*) and each worker's chat-bound history
    // tools. Both refuse outside their conversation; the dispatch gate refuses them earlier.
    tools.registerAll(
      createWhatsAppMasterTools({
        master: waMaster,
        archive: whatsapp.archive(),
        control: whatsapp,
        resolveRecipient: (text) => resolveWaRecipient(text, whatsapp),
        chatName: (jid) => whatsapp.contacts().find((c) => c.jid === jid)?.name,
        ownerName: () => whatsapp.ownerName(),
        fetchMedia: (chatJid, id, opts) => whatsapp.fetchMedia(chatJid, id, opts)
      })
    )
    tools.registerAll(createWhatsAppHistoryTools({ archive: whatsapp.archive(), ownerName: () => whatsapp.ownerName() }))
  }
  // Connect/disconnect WhatsApp when its enabled flag changes.
  bus.on('settings:changed', () => {
    whatsapp.reconfigure().catch((err: unknown) => swallow(err, 'backend.whatsapp_reconfigure', {}, 'warn'))
  })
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
      (ws) => workspaceRoot(ws),
      // Registered-asset hash lookup (Item 3): the bridge resolves a local
      // file's absolute path to its `ukg_assets` full-file SHA-256 via
      // `storage_ref`, so `validateMediaForSend` refuses a send whose bytes no
      // longer match the stored file. Null (not a stored asset — an
      // agent-created file, a relay copy) skips the hash check; the other
      // pre-send checks still run.
      (absPath) => whatsapp.lookupAssetHash(absPath)
    )
  )

  // ── inter-agent communication (the agent network) ────────────────────────
  // Routes a task from one workspace agent to a neighbour agent (e.g. assistant
  // → whatsapp gateway → deliver to a contact) via ChatService, collects the
  // reply, records it, and emits `agent:comm` for the UI. `knowledge` is
  // registered above; passed lazily so a completed relay can be mapped into the
  // graph. The `message_agent` tool is the owner-facing edge (assistant/code/
  // telegram only — a whatsapp contact's agent is a target, never an initiator).
  // The hub resolver lets unaddressed WhatsApp relays adopt the ONE contact lane
  // whose per-user agent already serves that person (history + proper scope),
  // instead of running centrally on the shared relay lane with no context.
  const agentComm = container.register(
    KEYS.agentComm,
    new AgentCommService(chat, bus, () => knowledge, buildAgentCommStore(db), () =>
      (whatsapp?.contacts?.() ?? []).map((c) => ({ jid: c.jid, name: c.name, ...(c.phone ? { phone: c.phone } : {}) })),
      waRelayGateway ?? undefined,
      session
    )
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
      modelVision: () => provider.modelVision(),
      ingestion: () => container.resolveOptional<IngestionCoordinator>(KEYS.ingestion) ?? undefined
    })
  )
  // ── post_media (show media in the chat) ──────────────────────────────────
  // The agent could only answer in text: a picture found on the web came back
  // as a URL in prose and a screenshot it took was buried inside a tool card.
  // This tool posts media INTO the conversation — an image bubble, a playable
  // video, an audio clip, a file card — in the assistant/code workspaces, and
  // delivers it to the current chat on Telegram/WhatsApp.
  tools.registerAll(
    createMediaTools({
      transfer: fileTransfer,
      media: mediaStore,
      wa: whatsapp,
      tg: telegram,
      captureScreen,
      paths: pathValidator,
      // Registered-asset hash lookup (Item 3) — same `ukg_assets` lookup by
      // `storage_ref` as the messaging tools above, so `post_media` refuses a
      // stored file whose bytes no longer match. Null skips the hash check.
      lookupAssetHash: (absPath) => whatsapp.lookupAssetHash(absPath),
      // The newest picture a tool returned in this conversation — the model
      // cannot copy a data URL it was never shown, so this is the only handle it
      // has on a capture it just took.
      lastCapture: (scope) => container.resolveOptional<IOrchestrator>(KEYS.orchestrator)?.lastFrameImages?.(scope) ?? []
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
    audio.islandPinned = (s as IslandState).mode === 'persistent'
  })
  bus.on('voice:state', (v) => {
    const st = v as VoiceState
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

  // Automatically continue workspace agents that were working before an auto-restart.
  lifecycle.onDetached('post-init', 'agents.restart-resume', async () => {
    const resumptions = loadAndClearRestartCheckpoint()
    if (resumptions.length === 0) return
    log.info(`agents.restart-resume: resuming ${resumptions.length} agent(s) after restart`)
    await new Promise((r) => setTimeout(r, 600))
    for (const item of resumptions) {
      try {
        const conversationId = item.key.includes('#') ? item.key.split('#')[1] : undefined
        await chat.start(item.workspace, item.resumptionPrompt, {
          sessionId: item.sessionId,
          ...(conversationId ? { conversationId } : {}),
          source: 'restart-resume'
        })
        log.info('auto-resumed workspace agent after restart', { workspace: item.workspace, sessionId: item.sessionId })
      } catch (err) {
        log.warn(`auto-resume failed for ${item.workspace}:`, err)
      }
    }
  }, 1000)
  // Warm the persisted generation snapshots so the revert UI can list revertable
  // generations right after a restart. Capture also lazy-inits on first write, so
  // this is purely to make the list available immediately. Non-blocking disk read.
  lifecycle.onDetached('post-init', 'generation-snapshots.load', () => generationSnapshots.init())
  // ── Telegram HIGH-PRIORITY lane ──────────────────────────────────────────
  // Proven by log forensics (Oct 2026): Codexa shares its Telegram bot token
  // with the OpenClaw gateway (@CLAWD_SPECIAL_BOT), so both fight over the ONE
  // getUpdates long-poll and flap `connected → 409 → retrying` every ~40s.
  // Telegram enforces a single holder server-side — no client priority can hold
  // the poll while two apps share one token (separate tokens is the real fix).
  // Until then Codexa takes the priority lane: telegram.start fires FIRST and
  // uncontested, while the other network-heavy boots are deferred below so
  // nothing starves its getMe/webhook/conflict pre-probe. Both start() calls
  // connect over the NETWORK, so awaiting them would let a slow/stalled connect
  // block `lifecycle.boot()` — which in turn delays createBackend resolving and
  // the post-boot window/quit wiring. Detached keeps that property while making
  // a failed connect visible instead of relying on the generic global
  // unhandledRejection handler.
  lifecycle.onDetached('post-init', 'telegram.start', () => telegram.start())
  // `onDetached`, matching telegram directly above. The `on(... () => { void
  // whatsapp.start() })` form was a hook that returned INSTANTLY and discarded the
  // promise: a failed WhatsApp connect surfaced only as a global
  // `unhandledRejection`, never as `lifecycle.hook_failed`, so the channel-health
  // chip and the boot trace both showed a bridge that had started fine while it
  // was actually dead. `onDetached` keeps the non-blocking property AND routes the
  // rejection to the same failure sink every other hook uses.
  lifecycle.onDetached('post-init', 'whatsapp.start', () => whatsapp.start(), 8_000)
  // Bounded knowledge-graph catch-up over existing sessions/messages/contacts
  // (non-blocking; high-water marks in kg_extract_state keep it cheap).
  // DEFERRED to 12s so it never contends with telegram.start's
  // getMe/webhook/conflict pre-probe on the high-priority lane.
  lifecycle.onDetached('post-init', 'kg.backfill', () => knowledge.reindexIfBehind(), 12_000)
  // Unified memory-book migration (§13): index existing identity memories +
  // KG nodes into their scopes (owner / per-contact / per-group). Idempotent
  // upserts — safe to run on every boot; re-runs are near-free after the
  // first pass. Non-blocking, after the KG backfill.
  // DEFERRED to 15s: stays off the Telegram high-priority lane (its SQLite
  // The one-off legacy-import already ran via `memoryBookSvc.migrateFlatIndex(db)`
  // above (guarded per scope, so it is a no-op afterwards). The former
  // `MemoryBookMigration` boot step is intentionally NOT run: it re-filed identity
  // notes and graph nodes into the library on EVERY boot, which is exactly the
  // deterministic writing the library no longer accepts. Its job — importing
  // data that predates the library — is done, and one-off, by the flat-index
  // migration. The identity notes it used to import remain fully readable
  // through `IdentityService.getUserMemoryBook`, and the knowledge graph keeps
  // every node it would have copied.
  // Reconnect MCP servers the user enabled. Per-server failures are already
  // isolated (each shows 'error' status in the marketplace); a rejection here
  // means the reconnect pass ITSELF failed, which nothing used to report.
  // DEFERRED to 16s: MCP stdio spawns are CPU-heavy and must not starve the
  // Telegram pre-probe on the high-priority lane.
  lifecycle.onDetached(
    'post-init',
    'marketplace.init',
    () => container.resolve<IMarketplaceService>(KEYS.marketplace).initEnabled(),
    16_000
  )
  // Audit every enabled MCP server once the reconnect pass has had time to settle:
  // re-list its tools, quarantine a server that keeps failing (the circuit breaker
  // — `onclose` only catches a NOISY death, not a wedged one), and quarantine one
  // whose tool surface no longer matches what the owner approved. Deliberately
  // detached and late: it is a background integrity check, never on the boot path.
  // The audit itself treats a not-yet-connected server as `pending` (not a strike),
  // so this ordering no longer affects correctness — but we still defer it well past
  // the cold-spawn window (first `uvx`/`npx` on a fresh boot routinely exceeds 45s):
  // 95s, matching createBackend's other late-settling hooks.
  lifecycle.onDetached(
    'post-init',
    'mcp.audit',
    () => container.resolve<McpDiscoveryService>(KEYS.mcpDiscovery).auditInstalled(),
    95_000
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
  // DEFERRED to 18s: SearXNG/docker boot is the heaviest boot task and must not
  // contend with the Telegram high-priority lane.
  lifecycle.onDetached('post-init', 'search.start', () => searchEngine.start(), 18_000)
  // Bring the local extraction engine (Crawl4AI) up alongside search — same
  // deferred lane, since its image pull is equally heavy. web_extract works
  // without it (direct-fetch fallback), so this is purely an upgrade path.
  lifecycle.onDetached('post-init', 'extract.start', () => extractEngine.start(), 20_000)
  // BrowserOS is NOT started at boot — the agent launches it on demand with
  // browser_engine_start (and closes it with browser_engine_stop), so a heavy
  // second browser never costs boot time or memory until it's actually needed.
  // Update detection point: shortly after boot, check the web feed for a newer
  // version (and arm the periodic re-check). Best-effort + inert until a feed URL
  // is configured; a slow/failing feed can never affect boot.
  lifecycle.onDetached('post-init', 'update.check', () => { updateService.start() }, 3_000)
  // Arm the offline wake word if the user enabled it (non-blocking).
  lifecycle.onDetached('post-init', 'wakeword.start', async () => {
    const v = config.get().voice
    if (v.enabled && v.wakeWord) await wakeWord.start()
  })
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
  // last, so ingress closes first and every in-flight run drains before
  // provider/tool/MCP/memory/persistence services can be disposed.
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
/**
 * The validation commands for a repository, resolved from ITS OWN package.json.
 *
 * The app never invents a command: if the repository declares no `test` script,
 * there is no test command to run, and the pipeline reports "no checks" rather
 * than pretending it validated something. The argv is an ARRAY — the script
 * body is never shell-interpolated.
 */
function validationCommandsFor(repoRoot: string): ValidationCommand[] {
  try {
    const pkgPath = join(repoRoot, 'package.json')
    if (!existsSync(pkgPath)) return []
    const raw = readFileSync(pkgPath, 'utf8')
    const pkg = JSON.parse(raw) as { scripts?: Record<string, string> }
    const scripts = pkg.scripts ?? {}
    const out: ValidationCommand[] = []
    // The type check and the tests, in that order: a type error makes the
    // test result meaningless, so the cheap check runs first.
    if (typeof scripts['typecheck'] === 'string') {
      out.push({ argv: ['npm', 'run', '--silent', 'typecheck'], cwd: repoRoot, label: 'typecheck' })
    }
    if (typeof scripts['test'] === 'string') {
      out.push({ argv: ['npm', 'run', '--silent', 'test'], cwd: repoRoot, label: 'test' })
    }
    return out
  } catch (err) {
    log.warn('could not resolve the validation commands for a repository:', (err as Error).message)
    return []
  }
}

/**
 * Run one validation command.
 *
 * The command's argv is an array, so nothing is shell-interpolated. The
 * timeout is generous (a full test suite can be slow) but bounded — a hung
 * check must not hold the pipeline open forever.
 */
async function runValidationCommand(cmd: ValidationCommand): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    // The check runs the PROJECT's own scripts (tests the agent may just have
    // written), so it gets the same secret-scrubbed environment as run_command —
    // never the app's provider keys / bot tokens. It is also a process-group
    // leader on posix, so a timeout reaps the whole tree (npm → node → workers),
    // not just the direct child.
    const detached = process.platform !== 'win32'
    const [bin, ...restArgs] = cmd.argv
    if (!bin) {
      resolve({ ok: false, output: 'validation command argv is empty' })
      return
    }
    const child = spawn(bin, restArgs, {
      cwd: cmd.cwd,
      env: { ...scrubSecretEnv(process.env), CI: '1' },
      detached,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    const cap = 64 * 1024
    child.stdout.on('data', (d: Buffer) => {
      if (output.length < cap) output += d.toString('utf8')
    })
    child.stderr.on('data', (d: Buffer) => {
      if (output.length < cap) output += d.toString('utf8')
    })
    const timer = setTimeout(() => {
      // A hung check is a FAILED check, not a hang: the pipeline must not
      // wait forever for a command that will never finish.
      try {
        if (detached && child.pid) process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch (groupErr) {
        swallow(groupErr, 'backend.validation_kill_group', { label: cmd.label }, 'debug')
        // The group may already be gone; fall back to the direct child.
        try {
          child.kill('SIGKILL')
        } catch (childErr) {
          swallow(childErr, 'backend.validation_kill_child', { label: cmd.label }, 'debug')
        }
      }
      resolve({ ok: false, output: `${output}\n[the check timed out and was stopped]` })
    }, 15 * 60_000)
    timer.unref?.()
    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ ok: false, output: `could not start the check: ${err.message}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ok: code === 0, output })
    })
  })
}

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
    conversationForSession: (sessionId) => sessions.conversationForSession(sessionId),
    listConversationSessions: (workspace, keyPrefix) => sessions.listConversationSessions(workspace, keyPrefix),
    setTitle: (id, title) => sessions.setTitle(id, title),
    bindConversation: (key, sessionId, workspace) => sessions.bindConversation(key, sessionId, workspace),
    getSession: (id) => sessions.get(id),
    insertMessage: (m) => messages.insert({ ...m, meta: offloadMessageImages(m.meta, attachments) }),
    listMessages: (id) => messages.listBySession(id).map((msg) => rehydrateMessageImages(msg, attachments)),
    deleteSession: (id) => {
      deleteSessionTxn(id)
    },
    // Session metadata (schema v42): durable rename (display override only) +
    // pin / archive flags. The repository owns the SQL; this adapter only
    // forwards, like every other seam method above.
    renameSession: (id, customTitle) => sessions.rename(id, customTitle),
    setSessionPinned: (id, pinned) => sessions.setPinned(id, pinned),
    setSessionArchived: (id, archived) => sessions.setArchived(id, archived),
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
    // Forget-contact sweep.
    invalidateScope: (scope) => repo.invalidateScope(scope),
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
    listSourceContacts: () => repo.listSourceContacts(),
    whatsappMessagesAfter: (afterId, limit) => repo.whatsappMessagesAfter(afterId, limit),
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

/** Builds the SQLite-backed Telegram relay-outbox adapter (null when no db).
 *  Mirrors {@link buildWhatsAppStore}: queued replies survive a restart. */
function buildTelegramStore(db: DatabaseService | null): TelegramPersistence | null {
  if (!db) return null
  const repo = new TelegramRepository(db)
  return {
    listOutbound: () => repo.listOutbound(),
    replaceOutbound: (chatId, texts) => repo.replaceOutbound(chatId, texts)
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
    senderSightings: (limit) => repo.senderSightings(limit),
    getCaptureCursor: (jid) => repo.getCaptureCursor(jid),
    advanceCaptureCursor: (jid, lastWaId, lastTs) => repo.advanceCaptureCursor(jid, lastWaId, lastTs),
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

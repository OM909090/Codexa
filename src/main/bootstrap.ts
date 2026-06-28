import { app, BrowserWindow } from 'electron'
import { homedir } from 'node:os'
import { createMainWindow } from './windows/mainWindow'
import { createIslandWindow } from './windows/islandWindow'
import { createLogger } from '@shared/logger'
import { ConfigService } from './core/ConfigService'
import { DatabaseService } from './core/DatabaseService'
import { IslandController } from './island/IslandController'
import { ChatService } from './chat/ChatService'
import { ApprovalService } from './chat/ApprovalService'
import { PipelineService } from './chat/PipelineService'
import { SessionService } from './chat/SessionService'
import { AppIndexer } from './system/AppIndexer'
import { ToolRegistry } from './agent/tools/ToolRegistry'
import { createSystemTools } from './agent/tools/builtin/SystemTools'
import { createFileTools } from './agent/tools/builtin/FileTools'
import { createShellTools } from './agent/tools/builtin/ShellTools'
import { createGitTools } from './agent/tools/builtin/GitTools'
import { createDesktopTools } from './agent/tools/builtin/DesktopTools'
import { createBrowserTools } from './agent/tools/builtin/BrowserTools'
import { createSearchTools } from './agent/tools/builtin/SearchTools'
import { createWebInspectorTools } from './agent/tools/builtin/WebInspectorTools'
import { createPlanTool, createSetTodosTool } from './agent/tools/builtin/PlanTool'
import { MCPClient } from './agent/mcp/MCPClient'
import { MCPRegistry } from './agent/mcp/MCPRegistry'
import type { WorkspaceManager } from './workspace/WorkspaceManager'
import { WorkspaceService } from './workspace/WorkspaceService'
import { VoiceEngine } from './voice/VoiceEngine'
import { VoiceServerManager } from './voice/VoiceServerManager'
import { TerminalService } from './services/TerminalService'
import { TelegramBotService } from './services/TelegramBotService'
import { FileService } from './services/FileService'
import { FileWorkspaceService } from './services/FileWorkspaceService'
import { MemoryService } from './memory/MemoryService'
import { PathValidator } from './security/PathValidator'
import { SecurityGateway } from './security/SecurityGateway'
import { EventBus } from './core/EventBus'
import { RendererFanout } from './core/RendererFanout'
import { ProviderService } from './provider/ProviderService'
import { ToolService } from './agent/tools/ToolService'
import { Container } from './di/Container'
import { registerHandlers, type HandlerDeps } from './ipc/registerHandlers'
import { runDepCheck } from './services/DepCheck'
import { IPC } from '@shared/ipc'
import type { AgentEvent } from '@shared/types'

const log = createLogger('bootstrap')

export interface BackendContext {
  config: ConfigService
  db: DatabaseService | null
  security: SecurityGateway
  eventBus: EventBus
  fanout: RendererFanout
  chat: ChatService
  approvalService: ApprovalService
  pipelineService: PipelineService
  sessionService: SessionService
  workspaceManager: WorkspaceManager
  workspaceService: WorkspaceService
  island: IslandController
  toolRegistry: ToolRegistry
  toolService: ToolService
  providerService: ProviderService
  fileService: FileService
  fileWorkspaceService: FileWorkspaceService
  mcpRegistry: MCPRegistry
  mcpClient: MCPClient
  voiceEngine: VoiceEngine
  voiceServerManager: VoiceServerManager
  terminalService: TerminalService
  telegramBot: TelegramBotService
  appIndexer: AppIndexer
  container: Container
  mainWindow: BrowserWindow | null
  islandWindow: BrowserWindow | null
  getMainWindow: () => BrowserWindow | null
  getIslandWindow: () => BrowserWindow | null
  getAllWindows: () => BrowserWindow[]
}

export async function createBackend(): Promise<BackendContext> {
  // ── Composition Root ──────────────────────────────────────────────────────
  // Every service is registered in the typed Container immediately after
  // construction. New code can resolve via `container.resolve(...)` instead
  // of importing singletons directly — this is what makes the layered
  // architecture enforceable in tests (a test can spin up its own container
  // with mocked services).
  const container = new Container()

  const config = new ConfigService()
  container.register('core.config', config)

  const current = config.get()
  const pathValidator = new PathValidator()
  container.register('security.pathValidator', pathValidator)

  const security = new SecurityGateway(pathValidator)
  container.register('security.gateway', security)

  const fileService = new FileService(pathValidator)
  container.register('services.file', fileService)

  const fileWorkspaceService = new FileWorkspaceService(fileService, pathValidator)
  container.register('services.fileWorkspace', fileWorkspaceService)

  const eventBus = new EventBus()
  container.register('core.eventBus', eventBus)

  // ── Database ──────────────────────────────────────────────────────────────
  let db: DatabaseService | null = null
  try {
    db = new DatabaseService()
    log.info(`db ready at ${db.path}`)
  } catch (err) {
    log.error('SQLite init failed (run `npm run rebuild`):', err)
    queueMicrotask(() => {
      const main = BrowserWindow.getAllWindows()[0]
      if (main && !main.isDestroyed()) {
        main.webContents.send(IPC.depCheckResult, {
          missing: ['better-sqlite3 (run `npm run rebuild` to fix)'],
          present: []
        })
      }
    })
  }
  container.register('core.database', db)

  // ── Memory (single owner of LongTermMemory) ──────────────────────────────
  const memory = new MemoryService(db)
  container.register('memory.service', memory)

  // ── App Indexer ───────────────────────────────────────────────────────────
  const appIndexer = new AppIndexer(db)
  container.register('system.appIndexer', appIndexer)
  setTimeout(() => {
    try {
      const apps = appIndexer.refresh()
      log.info(`indexed ${apps.length} apps`)
    } catch (err) { log.error('app index failed:', err) }
  }, 100)

  // ── Tool Registry ─────────────────────────────────────────────────────────
  const projectRoot = homedir()
  const registry = new ToolRegistry()
  registry.registerAll(createSystemTools(appIndexer))
  registry.registerAll(createFileTools(projectRoot))
  registry.registerAll(createShellTools(projectRoot))
  registry.registerAll(createGitTools(projectRoot))
  registry.registerAll(createDesktopTools())
  registry.registerAll(createBrowserTools())
  registry.registerAll(createSearchTools())
  registry.registerAll(createWebInspectorTools())
  registry.registerAll([createPlanTool(), createSetTodosTool()])
  container.register('agent.toolRegistry', registry)

  // ── Services ──────────────────────────────────────────────────────────────
  const toolService = new ToolService(registry)
  container.register('agent.toolService', toolService)

  const providerService = new ProviderService()
  container.register('agent.provider', providerService)

  // ── MCP ───────────────────────────────────────────────────────────────────
  const mcpRegistry = new MCPRegistry()
  const mcpClient = new MCPClient()
  mcpClient.onDisconnect = (serverId: string) => {
    registry?.unregisterByPrefix(`mcp__${serverId}__`)
    log.info(`MCP server "${serverId}" disconnected — tools unregistered`)
  }
  for (const cfg of mcpRegistry.getEnabled()) {
    try {
      const state = await mcpClient.connect(cfg)
      if (state.status === 'connected') {
        registry?.registerAll(state.tools)
        log.info(`MCP server "${cfg.id}" connected (${state.tools.length} tools)`)
      }
    } catch (err) { log.error(`MCP server "${cfg.id}" failed:`, err) }
  }

  const client = mcpClient
  const reconnectTimer = setInterval(() => {
    if (!mcpRegistry || !client) return
    for (const cfg of mcpRegistry.getEnabled()) {
      const s = client.getServerState(cfg.id)
      if (s && (s.status === 'connected' || s.status === 'connecting')) continue
      client.reconnect(cfg.id).then((state) => {
        if (state?.status === 'connected') {
          registry?.registerAll(state.tools)
          log.info(`MCP server "${cfg.id}" auto-connected (${state.tools.length} tools)`)
          for (const w of BrowserWindow.getAllWindows()) {
            if (!w.isDestroyed()) {
              w.webContents.send(IPC.mcpStateChanged, {
                id: cfg.id, status: 'connected', toolCount: state.tools.length
              })
            }
          }
        }
      }).catch(() => { /* keep retrying */ })
    }
  }, 5_000)

  app.on('before-quit', () => { clearInterval(reconnectTimer) })

  // ── Island / Workspace ────────────────────────────────────────────────────
  const island = new IslandController(current.island.mode, current.appearance.accent)
  container.register('island.controller', island)

  const workspaceService = new WorkspaceService(island)
  container.register('workspace.service', workspaceService)
  const workspaceManager = workspaceService.manager
  container.register('workspace.manager', workspaceManager)

  // ── Fanout ────────────────────────────────────────────────────────────────
  const fanout = new RendererFanout(eventBus, () => BrowserWindow.getAllWindows(), workspaceService)
  fanout.start()
  container.register('core.fanout', fanout)

  const emit = (event: AgentEvent) => eventBus.emit('agent:event', event)

  // ── Chat / Approval / Pipeline ────────────────────────────────────────────
  const getAllWindows = () => BrowserWindow.getAllWindows()
  const approvalService = new ApprovalService(emit, getAllWindows, config)
  container.register('chat.approval', approvalService)

  const pipelineService = new PipelineService(config, registry, emit, memory, workspaceManager, approvalService)
  container.register('chat.pipeline', pipelineService)

  const sessionService = new SessionService(db, memory, eventBus)
  container.register('chat.session', sessionService)

  const chat = new ChatService(
    config, registry, emit, db ?? undefined,
    workspaceManager, getAllWindows, approvalService, pipelineService,
    providerService, toolService, sessionService
  )
  container.register('chat.service', chat)

  workspaceManager.onBeforeSwitch = (oldWs) => chat.clearSessionMemory(oldWs)

  // ── Telegram Bot ──────────────────────────────────────────────────────────
  const telegramBot = new TelegramBotService(config, chat)
  telegramBot.start()
  fanout.setTelegramHandler((event: AgentEvent) => telegramBot.handleEvent(event))
  container.register('services.telegram', telegramBot)

  // ── Voice ─────────────────────────────────────────────────────────────────
  const voiceServerManager = new VoiceServerManager()
  container.register('voice.serverManager', voiceServerManager)
  const voiceEngine = new VoiceEngine(island, chat, voiceServerManager)
  container.register('voice.engine', voiceEngine)

  // ── Terminal ──────────────────────────────────────────────────────────────
  const terminalService = new TerminalService()
  container.register('services.terminal', terminalService)

  // ── Windows ───────────────────────────────────────────────────────────────
  const mainWindow = createMainWindow()
  const islandWindow = createIslandWindow()
  workspaceService.initExistingWindows([mainWindow, islandWindow])

  let islandReady = false
  islandWindow.webContents.on('did-finish-load', () => { islandReady = true })

  mainWindow.on('minimize', () => {
    log.info('Main window minimized — showing voice assistant island')
    const showIsland = () => {
      if (islandWindow && !islandWindow.isDestroyed()) islandWindow.showInactive()
    }
    if (islandReady) showIsland()
    else islandWindow?.once('ready-to-show', showIsland)
  })

  mainWindow.on('restore', () => {
    log.info('Main window restored — hiding island')
    if (islandWindow && !islandWindow.isDestroyed()) islandWindow.hide()
    voiceEngine?.stop()
  })

  mainWindow.webContents.on('did-finish-load', () => {
    const main = mainWindow
    if (!main) return
    island.pushTo(main)
    runDepCheck().then((results) => {
      const missing = results.filter((r) => !r.present).map((r) => r.name)
      const present = results.filter((r) => r.present).map((r) => r.name)
      if (!main.isDestroyed()) main.webContents.send(IPC.depCheckResult, { missing, present })
    }).catch(() => { /* dep check is best-effort */ })
  })

  islandWindow.webContents.on('did-finish-load', () => {
    const islandWin = islandWindow
    if (islandWin) island.pushTo(islandWin)
  })

  // ── IPC ───────────────────────────────────────────────────────────────────
  terminalService.setMainWindow(mainWindow)

  const handlerDeps: HandlerDeps = {
    config,
    db,
    chat,
    island,
    appIndexer,
    workspaceManager,
    voiceEngine,
    voiceServerManager,
    terminalService,
    toolRegistry: registry,
    mcpRegistry,
    mcpClient,
    fileService,
    pathValidator,
    approvalService,
    pipelineService,
    getMainWindow: () => mainWindow,
    getIslandWindow: () => islandWindow,
    getAllWindows,
    broadcast: (channel: string, ...args: unknown[]) => {
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w.isDestroyed()) w.webContents.send(channel, ...args)
      }
    },
    eventBus,
    securityGateway: security,
    providerService,
    toolService,
    sessionService,
    workspaceService,
    fileWorkspaceService,
  }

  registerHandlers(handlerDeps)

  if (current.island.mode === 'persistent') {
    islandWindow.once('ready-to-show', () => islandWindow?.showInactive())
  }

  mainWindow.on('closed', () => { /* mainWindow = null */ })
  islandWindow.on('closed', () => { /* islandWindow = null */ })

  return {
    config,
    db,
    security,
    eventBus,
    fanout,
    chat,
    approvalService,
    pipelineService,
    sessionService,
    workspaceManager,
    workspaceService,
    island,
    toolRegistry: registry,
    toolService,
    providerService,
    fileService,
    fileWorkspaceService,
    mcpRegistry,
    mcpClient,
    voiceEngine,
    voiceServerManager,
    terminalService,
    telegramBot,
    appIndexer,
    container,
    mainWindow,
    islandWindow,
    getMainWindow: () => mainWindow,
    getIslandWindow: () => islandWindow,
    getAllWindows,
  }
}

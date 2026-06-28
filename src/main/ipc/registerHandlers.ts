import { app, ipcMain, type BrowserWindow } from 'electron'
import { IPC } from '@shared/ipc'
import type { ConfigService } from '../core/ConfigService'
import type { DatabaseService } from '../core/DatabaseService'
import type { ChatService } from '../chat/ChatService'
import type { IslandController } from '../island/IslandController'
import type { AppIndexer } from '../system/AppIndexer'
import type { WorkspaceManager } from '../workspace/WorkspaceManager'
import type { VoiceEngine } from '../voice/VoiceEngine'
import type { VoiceServerManager } from '../voice/VoiceServerManager'
import type { TerminalService } from '../services/TerminalService'
import type { ToolRegistry } from '../agent/tools/ToolRegistry'
import type { MCPClient } from '../agent/mcp/MCPClient'
import type { MCPRegistry } from '../agent/mcp/MCPRegistry'
import type { FileService } from '../services/FileService'
import type { PathValidator } from '../security/PathValidator'
import type { ApprovalService } from '../chat/ApprovalService'
import type { PipelineService } from '../chat/PipelineService'
import type { EventBus } from '../core/EventBus'
import type { SecurityGateway } from '../security/SecurityGateway'
import type { ProviderService } from '../provider/ProviderService'
import type { ToolService } from '../agent/tools/ToolService'
import type { SessionService } from '../chat/SessionService'
import type { WorkspaceService } from '../workspace/WorkspaceService'
import type { FileWorkspaceService } from '../services/FileWorkspaceService'
import { SettingsHandler } from './SettingsHandler'
import { WindowHandler } from './WindowHandler'
import { SessionHandler } from './SessionHandler'
import { ChatHandler } from './ChatHandler'
import { AppsHandler } from './AppsHandler'
import { WorkspaceHandler } from './WorkspaceHandler'
import { McpHandler } from './McpHandler'
import { PipelineHandler } from './PipelineHandler'
import { ModelsHandler } from './ModelsHandler'
import { VoiceHandler } from './VoiceHandler'
import { FileHandler } from './FileHandler'
import { TerminalHandler } from './TerminalHandler'

export interface HandlerDeps {
  config: ConfigService
  db: DatabaseService | null
  chat: ChatService
  island: IslandController
  appIndexer: AppIndexer
  workspaceManager: WorkspaceManager | null
  voiceEngine: VoiceEngine | null
  voiceServerManager: VoiceServerManager | null
  terminalService: TerminalService
  toolRegistry: ToolRegistry
  mcpRegistry: MCPRegistry | null
  mcpClient: MCPClient | null
  fileService: FileService
  pathValidator: PathValidator
  approvalService: ApprovalService
  pipelineService: PipelineService
  getMainWindow: () => BrowserWindow | null
  getIslandWindow: () => BrowserWindow | null
  getAllWindows: () => BrowserWindow[]
  broadcast: (channel: string, ...args: unknown[]) => void
  // New layered architecture services
  eventBus?: EventBus
  securityGateway?: SecurityGateway
  providerService?: ProviderService
  toolService?: ToolService
  sessionService?: SessionService
  /**
   * Single source of truth for window → workspace ownership. All IPC handlers
   * route their ownership checks through here (see SessionHandler /
   * WorkspaceHandler / ChatHandler).
   */
  workspaceService: WorkspaceService
  fileWorkspaceService: FileWorkspaceService
}

export function registerHandlers(deps: HandlerDeps): void {
  new SettingsHandler(deps).register()
  new WindowHandler(deps).register()
  new SessionHandler(deps).register()
  new ChatHandler(deps).register()
  new AppsHandler(deps).register()
  new WorkspaceHandler(deps).register()
  new McpHandler(deps).register()
  new PipelineHandler(deps).register()
  new ModelsHandler(deps).register()
  new VoiceHandler(deps).register()
  new FileHandler(deps).register()
  new TerminalHandler(deps).register()

  ipcMain.handle(IPC.appPing, () => {
    const stripPatch = (v?: string) => v ? v.split('.').slice(0, 2).join('.') : ''
    return {
      pong: true,
      versions: {
        app: app.getVersion(),
        electron: stripPatch(process.versions.electron),
        chrome: stripPatch(process.versions.chrome),
        node: stripPatch(process.versions.node),
        platform: `${process.platform} ${process.arch}`
      }
    }
  })
}
import type { BrowserWindow } from 'electron'
import type { ConfigService } from '../core/ConfigService'
import type { DatabaseService } from '../core/DatabaseService'
import type { LifecycleManager } from '../core/LifecycleManager'
import type { EventBus } from '../core/EventBus'
import type { RendererFanout } from '../core/RendererFanout'
import type { WorkspaceManager } from '../workspace/WorkspaceManager'
import type { IslandController } from '../island/IslandController'
import type { ChatService } from '../chat/ChatService'
import type { SessionService } from '../chat/SessionService'
import type { ApprovalService } from '../chat/ApprovalService'
import type { PipelineService } from '../chat/PipelineService'
import type { ToolRegistry } from '../agent/tools/ToolRegistry'
import type { MCPClient } from '../agent/mcp/MCPClient'
import type { MCPRegistry } from '../agent/mcp/MCPRegistry'
import type { VoiceEngine } from '../voice/VoiceEngine'
import type { VoiceServerManager } from '../voice/VoiceServerManager'
import type { TerminalService } from '../services/TerminalService'
import type { TelegramBotService } from '../services/TelegramBotService'
import type { FileService } from '../services/FileService'
import type { FileWorkspaceService } from '../services/FileWorkspaceService'
import type { AppIndexer } from '../system/AppIndexer'
import type { MemoryService } from '../memory/MemoryService'
import type { PathValidator } from '../security/PathValidator'
import type { RateLimiter } from '../security/RateLimiter'
import type { SecurityGateway } from '../security/SecurityGateway'
import type { ProviderService } from '../provider/ProviderService'
import type { ToolService } from '../agent/tools/ToolService'
import type { WorkspaceService } from '../workspace/WorkspaceService'

export interface ServiceKeys {
  'core.config': ConfigService
  'core.database': DatabaseService
  'core.lifecycle': LifecycleManager
  'core.eventBus': EventBus
  'core.fanout': RendererFanout
  'workspace.manager': WorkspaceManager
  'workspace.service': WorkspaceService
  'island.controller': IslandController
  'chat.service': ChatService
  'chat.session': SessionService
  'chat.approval': ApprovalService
  'chat.pipeline': PipelineService
  'agent.toolRegistry': ToolRegistry
  'agent.toolService': ToolService
  'agent.provider': ProviderService
  'agent.mcpClient': MCPClient
  'agent.mcpRegistry': MCPRegistry
  'voice.engine': VoiceEngine
  'voice.serverManager': VoiceServerManager
  'services.terminal': TerminalService
  'services.telegram': TelegramBotService
  'services.file': FileService
  'services.fileWorkspace': FileWorkspaceService
  'system.appIndexer': AppIndexer
  'memory.service': MemoryService
  'security.gateway': SecurityGateway
  'security.pathValidator': PathValidator
  'security.rateLimiter': RateLimiter
  'windows.main': BrowserWindow | null
  'windows.island': BrowserWindow | null
}

export class Container {
  private readonly singletons = new Map<string, unknown>()
  private readonly factories = new Map<string, (c: Container) => unknown>()
  private readonly resolved = new Set<string>()

  register<K extends keyof ServiceKeys>(key: K, instance: ServiceKeys[K]): void
  register<T>(key: string, instance: T): void
  register(key: string, instance: unknown): void {
    this.singletons.set(key, instance)
  }

  registerFactory<K extends keyof ServiceKeys>(key: K, factory: (c: Container) => ServiceKeys[K]): void
  registerFactory<T>(key: string, factory: (c: Container) => T): void
  registerFactory(key: string, factory: (c: Container) => unknown): void {
    this.factories.set(key, factory)
  }

  resolve<K extends keyof ServiceKeys>(key: K): ServiceKeys[K]
  resolve<T>(key: string): T
  resolve(key: string): unknown {
    if (this.singletons.has(key)) {
      return this.singletons.get(key)
    }
    if (this.factories.has(key) && !this.resolved.has(key)) {
      const factory = this.factories.get(key)!
      const instance = factory(this)
      this.singletons.set(key, instance)
      this.resolved.add(key)
      return instance
    }
    if (this.factories.has(key) && this.resolved.has(key)) {
      return this.singletons.get(key)
    }
    throw new Error(
      `Container: "${key}" not registered. Available: ${[...this.singletons.keys(), ...this.factories.keys()].join(', ')}`
    )
  }

  resolveOptional<K extends keyof ServiceKeys>(key: K): ServiceKeys[K] | undefined
  resolveOptional<T>(key: string): T | undefined
  resolveOptional(key: string): unknown {
    try {
      return this.resolve(key)
    } catch {
      return undefined
    }
  }

  has(key: string): boolean {
    return this.singletons.has(key) || this.factories.has(key)
  }

  clear(): void {
    this.singletons.clear()
    this.factories.clear()
    this.resolved.clear()
  }
}

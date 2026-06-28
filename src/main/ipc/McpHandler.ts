import { randomUUID } from 'node:crypto'
import { IPC, MCPIdSchema, MCPQuerySchema, MCPServerInputSchema, DiscoveredServerSchema, type MCPServerEntry } from '@shared/ipc'
import type { DiscoveredServer, MCPSetupResult } from '@shared/types'
import { hasForbiddenKeys } from '../security/InputSanitizer'
import { validateMcpArgs, validateMcpCommand } from '../security/McpCommandValidator'
import { MCPDiscovery } from '../agent/mcp/MCPDiscovery'
import { BaseHandler } from './BaseHandler'
import type { HandlerDeps } from './registerHandlers'

const connectingServers = new Set<string>()

export class McpHandler extends BaseHandler {
  private discovery: MCPDiscovery | null = null

  constructor(private readonly deps: HandlerDeps) {
    super()
  }

  private getDiscovery(): MCPDiscovery | null {
    if (!this.deps.mcpRegistry || !this.deps.mcpClient) return null
    if (!this.discovery) {
      this.discovery = new MCPDiscovery(this.deps.mcpRegistry, this.deps.mcpClient)
    }
    return this.discovery
  }

  register(): void {
    this.handle(IPC.mcpList, (): MCPServerEntry[] => {
      if (!this.deps.mcpRegistry) return []
      return this.deps.mcpRegistry.list().map((c) => {
        const state = this.deps.mcpClient?.getServerState(c.id)
        return {
          id: c.id,
          name: c.name,
          command: c.command,
          args: c.args,
          env: undefined,
          url: c.url,
          headers: undefined,
          transport: c.transport,
          enabled: c.enabled,
          status: state?.status ?? 'disconnected',
          toolCount: state?.tools.length ?? 0,
          error: state?.error
        }
      })
    })

    this.handle(IPC.mcpAdd, (_e, config: Omit<MCPServerEntry, 'status' | 'toolCount' | 'url' | 'headers'> & { url?: string; headers?: Record<string, string> }) => {
      if (!config || typeof config !== 'object') throw new TypeError('MCP config must be an object')
      if (hasForbiddenKeys(config)) {
        throw new TypeError('MCP config contains forbidden keys')
      }
      const parsed = MCPServerInputSchema.safeParse(config)
      if (!parsed.success) throw new TypeError(`Invalid MCP config: ${parsed.error.message}`)
      const validConfig = parsed.data

      const allowed = this.deps.config.get().mcp.allowedCommandPrefixes
      if (validConfig.transport === 'stdio') {
        validateMcpCommand(validConfig.command, allowed, 'MCP')
      }
      validateMcpArgs(validConfig.args, 'MCP')

      this.deps.mcpRegistry?.add({
        id: validConfig.id,
        name: validConfig.name,
        command: validConfig.command,
        args: validConfig.args,
        env: validConfig.env,
        url: validConfig.url,
        headers: validConfig.headers,
        transport: validConfig.transport,
        enabled: validConfig.enabled
      })
    }, { windowMs: 10000, maxCalls: 5 })

    this.handle(IPC.mcpRemove, async (_e, id: string) => {
      const parsed = MCPIdSchema.safeParse(id)
      if (!parsed.success) throw new TypeError(`Invalid MCP id: ${parsed.error.message}`)
      await this.deps.mcpClient?.disconnect(parsed.data)
      this.deps.toolRegistry.unregisterByPrefix(`mcp__${parsed.data}__`)
      this.deps.mcpRegistry?.remove(parsed.data)
      this.deps.broadcast(IPC.mcpStateChanged, { id: parsed.data, status: 'disconnected', toolCount: 0 })
    })

    this.handle(IPC.mcpToggle, (_e, id: string, enabled: boolean) => {
      const parsed = MCPIdSchema.safeParse(id)
      if (!parsed.success) throw new TypeError(`Invalid MCP id: ${parsed.error.message}`)
      if (typeof enabled !== 'boolean') throw new TypeError('enabled must be boolean')
      this.deps.mcpRegistry?.update(parsed.data, { enabled })
      if (!enabled) {
        this.deps.toolRegistry.unregisterByPrefix(`mcp__${parsed.data}__`)
        void this.deps.mcpClient?.disconnect(parsed.data)
        this.deps.broadcast(IPC.mcpStateChanged, { id: parsed.data, status: 'disconnected', toolCount: 0 })
      }
    })

    this.handle(IPC.mcpConnect, async (_e, id: string): Promise<MCPServerEntry> => {
      const parsed = MCPIdSchema.safeParse(id)
      if (!parsed.success) throw new TypeError(`Invalid MCP id: ${parsed.error.message}`)
      if (!this.deps.mcpRegistry || !this.deps.mcpClient) throw new Error('MCP not available')
      const cfg = this.deps.mcpRegistry.get(parsed.data)
      if (!cfg) throw new Error(`Server ${parsed.data} not found`)
      if (connectingServers.has(parsed.data)) {
        throw new Error(`Server ${parsed.data} is already connecting`)
      }
      connectingServers.add(parsed.data)
      try {
        const state = await this.deps.mcpClient.connect(cfg)
        if (state.status === 'connected') {
          this.deps.toolRegistry.unregisterByPrefix(`mcp__${cfg.id}__`)
          this.deps.toolRegistry.registerAll(state.tools)
        }
        const entry: MCPServerEntry = {
          id: cfg.id,
          name: cfg.name,
          command: cfg.command,
          args: cfg.args,
          env: cfg.env,
          url: cfg.url,
          headers: cfg.headers,
          transport: cfg.transport,
          enabled: cfg.enabled,
          status: state.status,
          toolCount: state.tools.length,
          error: state.error
        }
        this.deps.broadcast(IPC.mcpStateChanged, { id: cfg.id, status: state.status, toolCount: state.tools.length, error: state.error })
        return entry
      } finally {
        connectingServers.delete(parsed.data)
      }
    })

    this.handle(IPC.mcpDisconnect, async (_e, id: string) => {
      const parsed = MCPIdSchema.safeParse(id)
      if (!parsed.success) throw new TypeError(`Invalid MCP id: ${parsed.error.message}`)
      await this.deps.mcpClient?.disconnect(parsed.data)
      this.deps.toolRegistry.unregisterByPrefix(`mcp__${parsed.data}__`)
      this.deps.broadcast(IPC.mcpStateChanged, { id: parsed.data, status: 'disconnected', toolCount: 0 })
    })

    this.handle(IPC.mcpSearch, async (_e, query: string): Promise<DiscoveredServer[]> => {
      const parsed = MCPQuerySchema.safeParse(query)
      if (!parsed.success) throw new TypeError(`Invalid MCP search query: ${parsed.error.message}`)
      const disco = this.getDiscovery()
      if (!disco) return []
      return disco.searchServers(parsed.data)
    })

    this.handle(IPC.mcpAutoSetup, async (_e, server: DiscoveredServer): Promise<MCPSetupResult> => {
      if (!server || typeof server !== 'object') throw new TypeError('server must be an object')
      if (hasForbiddenKeys(server)) {
        throw new TypeError('server contains forbidden keys')
      }
      const parsed = DiscoveredServerSchema.safeParse(server)
      if (!parsed.success) throw new TypeError(`Invalid discovered MCP server: ${parsed.error.message}`)
      const validServer = parsed.data
      const allowed = this.deps.config.get().mcp.allowedCommandPrefixes
      if (validServer.transport === 'stdio') {
        validateMcpCommand(validServer.command, allowed, 'MCP autoSetup')
      }
      validateMcpArgs(validServer.args, 'MCP autoSetup')
      const disco = this.getDiscovery()
      if (!disco) return { serverId: validServer.id, status: 'error', error: 'MCP not available' }
      const parentTaskId = randomUUID()
      return disco.autoSetup(validServer, this.deps.broadcast.bind(null, IPC.agentEvent), parentTaskId)
    }, { windowMs: 10000, maxCalls: 5 })

    this.handle(IPC.mcpInstallApprove, async (_e, server: DiscoveredServer): Promise<MCPSetupResult> => {
      if (!server || typeof server !== 'object') throw new TypeError('server must be an object')
      if (hasForbiddenKeys(server)) {
        throw new TypeError('server contains forbidden keys')
      }
      const parsed = DiscoveredServerSchema.safeParse(server)
      if (!parsed.success) throw new TypeError(`Invalid discovered MCP server: ${parsed.error.message}`)
      const validServer = parsed.data
      const allowed = this.deps.config.get().mcp.allowedCommandPrefixes
      if (validServer.transport === 'stdio') {
        validateMcpCommand(validServer.command, allowed, 'MCP install')
      }
      validateMcpArgs(validServer.args, 'MCP install')
      const disco = this.getDiscovery()
      if (!disco) return { serverId: validServer.id, status: 'error', error: 'MCP not available' }
      const parentTaskId = randomUUID()
      return disco.confirmInstall(validServer, this.deps.broadcast.bind(null, IPC.agentEvent), parentTaskId)
    }, { windowMs: 10000, maxCalls: 5 })

    this.handle(IPC.mcpConfirmSetup, async (_e, id: string, approved: boolean) => {
      const parsed = MCPIdSchema.safeParse(id)
      if (!parsed.success) throw new TypeError(`Invalid MCP id: ${parsed.error.message}`)
      if (typeof approved !== 'boolean') throw new TypeError('approved must be boolean')
      const disco = this.getDiscovery()
      if (!disco) return
      await disco.confirmSetup(parsed.data, approved)
      if (approved) {
        const state = this.deps.mcpClient?.getServerState(parsed.data)
        if (state?.status === 'connected') {
          this.deps.toolRegistry.unregisterByPrefix(`mcp__${parsed.data}__`)
          this.deps.toolRegistry.registerAll(state.tools)
        }
        this.deps.broadcast(IPC.mcpStateChanged, { id: parsed.data, status: state?.status ?? 'disconnected', toolCount: state?.tools.length ?? 0, error: state?.error })
      } else {
        this.deps.toolRegistry.unregisterByPrefix(`mcp__${parsed.data}__`)
        this.deps.broadcast(IPC.mcpStateChanged, { id: parsed.data, status: 'disconnected', toolCount: 0 })
      }
    })
  }
}

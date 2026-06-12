// src/agent/mcp/MCPRegistry.ts
import { EventEmitter } from 'eventemitter3'
import { MCPServerConfig, MCPServerState, ToolDefinition, MCPServerConfigSchema } from '../types'
import { MCPClient } from './MCPClient'
import { ToolRegistry } from '../tools/ToolRegistry'
import Database from 'better-sqlite3'
import path from 'path'
import { AGENT_DATA_DIR, ensureDir } from '../../utils/constants'

export class MCPRegistry extends EventEmitter {
  private clients = new Map<string, MCPClient>()
  private db: Database.Database
  private connecting = new Set<string>()

  constructor(
    private toolRegistry: ToolRegistry,
    dataDir: string = AGENT_DATA_DIR,
  ) {
    super()
    ensureDir(dataDir)
    this.db = new Database(path.join(dataDir, 'mcp_registry.db'))
    this.db.pragma('journal_mode = WAL')
    this.initDB()
  }

  private initDB(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        config TEXT NOT NULL,
        auto_connect INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        last_connected INTEGER
      );
    `)
  }

  async connect(config: MCPServerConfig): Promise<ToolDefinition[]> {
    const parsed = MCPServerConfigSchema.safeParse(config)
    if (!parsed.success) {
      throw new Error(`Invalid MCP config: ${parsed.error.issues.map((i) => i.message).join(', ')}`)
    }
    const cfg = parsed.data
    if (this.connecting.has(cfg.id)) {
      throw new Error(`MCP server "${cfg.id}" is already being connected`)
    }
    if (this.clients.has(cfg.id)) {
      await this.disconnect(cfg.id)
    }
    this.connecting.add(cfg.id)

    const client = new MCPClient(cfg)
    client.on('status', (state: MCPServerState) => {
      this.emit('server_status', state)
    })
    client.on('stderr', (text: string) => {
      this.emit('server_log', { serverId: cfg.id, text })
    })

    let tools: ToolDefinition[]
    try {
      tools = await client.connect()
    } finally {
      this.connecting.delete(cfg.id)
    }

    for (const toolDef of tools) {
      const executor = async (input: Record<string, unknown>) =>
        await client.callTool(toolDef.name, input)
      this.toolRegistry.register(toolDef, executor)
    }

    this.clients.set(cfg.id, client)

    const existing = this.db.prepare('SELECT id FROM mcp_servers WHERE id = ?').get(cfg.id)
    if (existing) {
      this.db.prepare('UPDATE mcp_servers SET config = ?, last_connected = ? WHERE id = ?')
        .run(JSON.stringify(cfg), Date.now(), cfg.id)
    } else {
      this.db.prepare('INSERT INTO mcp_servers (id, config, auto_connect, created_at, last_connected) VALUES (?, ?, ?, ?, ?)')
        .run(cfg.id, JSON.stringify(cfg), 0, Date.now(), Date.now())
    }

    this.emit('connected', { serverId: cfg.id, tools })
    return tools
  }

  async disconnect(serverId: string): Promise<void> {
    const client = this.clients.get(serverId)
    if (!client) return
    const toolNames = Array.from(this.toolRegistry.getAllDefinitions())
      .filter((d) => d.source === 'mcp' && d.mcpServerId === serverId)
      .map((d) => d.name)
    for (const name of toolNames) this.toolRegistry.unregister(name)
    try { client.disconnect() } catch { /* ignore */ }
    this.clients.delete(serverId)
    this.emit('disconnected', serverId)
  }

  async autoConnect(): Promise<{ connected: string[]; errors: Array<{ serverId: string; error: string }> }> {
    const rows = this.db
      .prepare('SELECT config FROM mcp_servers WHERE auto_connect = 1')
      .all() as Array<{ config: string }>

    const connected: string[] = []
    const errors: Array<{ serverId: string; error: string }> = []

    for (const row of rows) {
      let config: MCPServerConfig
      try {
        config = JSON.parse(row.config) as MCPServerConfig
      } catch (err: any) {
        errors.push({ serverId: 'unknown', error: `bad JSON in db: ${err.message}` })
        continue
      }
      try {
        await this.connect(config)
        connected.push(config.id)
      } catch (err: any) {
        errors.push({ serverId: config.id, error: err.message ?? String(err) })
      }
    }

    if (errors.length > 0) {
      this.emit('auto_connect_errors', errors)
    }
    return { connected, errors }
  }

  setAutoConnect(serverId: string, enabled: boolean): void {
    this.db.prepare('UPDATE mcp_servers SET auto_connect = ? WHERE id = ?')
      .run(enabled ? 1 : 0, serverId)
  }

  getConnectedServers(): MCPServerState[] {
    return Array.from(this.clients.values()).map((c) => c.getState())
  }

  getServer(serverId: string): MCPClient | undefined {
    return this.clients.get(serverId)
  }

  isConnected(serverId: string): boolean {
    return this.clients.get(serverId)?.isConnected() ?? false
  }

  getSavedServers(): MCPServerConfig[] {
    const rows = this.db.prepare('SELECT config FROM mcp_servers').all() as Array<{ config: string }>
    const out: MCPServerConfig[] = []
    for (const r of rows) {
      try {
        out.push(JSON.parse(r.config) as MCPServerConfig)
      } catch { /* skip corrupt row */ }
    }
    return out
  }

  async deleteServer(serverId: string): Promise<void> {
    if (this.isConnected(serverId)) {
      await this.disconnect(serverId)
    }
    this.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(serverId)
    this.emit('deleted', serverId)
  }

  close(): void {
    for (const client of Array.from(this.clients.values())) {
      try { client.disconnect() } catch { /* ignore */ }
    }
    this.clients.clear()
    this.db.close()
  }
}

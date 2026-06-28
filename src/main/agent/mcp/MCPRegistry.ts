import { join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { app } from 'electron'
import { z } from 'zod'
import { MCPServerConfigSchema, type MCPServerConfig } from './MCPClient'
import { safeWriteFileSync } from '@shared/path-secure'

let homeDir = ''

function getHomeDir(): string {
  if (!homeDir) homeDir = app.getPath('home')
  return homeDir
}

function getDefaultServers(): MCPServerConfig[] {
  return [
  {
    id: 'filesystem',
    name: 'Filesystem',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', getHomeDir()],
    transport: 'stdio',
    enabled: false
  },
  {
    id: 'github',
    name: 'GitHub',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    env: { GITHUB_TOKEN: '' },
    transport: 'stdio',
    enabled: false
  }
  ]
}

/**
 * Manages MCP server configurations stored at {userData}/mcp-servers.json.
 * Provides CRUD for server configs that the UI can edit.
 */
export class MCPRegistry {
  private configs: MCPServerConfig[] = []
  private readonly path: string

  constructor() {
    this.path = join(app.getPath('userData'), 'mcp-servers.json')
    this.configs = this.load()
  }

  private load(): MCPServerConfig[] {
    const defaults = getDefaultServers()
    if (!existsSync(this.path)) return [...defaults]
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf-8'))
      if (!Array.isArray(raw)) return [...defaults]
      const parsed = z.array(MCPServerConfigSchema).safeParse(raw)
      if (!parsed.success) return [...defaults]
      const stored = parsed.data
      // Merge in any new presets added to DEFAULT_SERVERS after the user's
      // config was first written (by id), preserving their existing settings.
      const ids = new Set(stored.map((c) => c.id))
      const merged = [...stored]
      for (const d of defaults) {
        if (!ids.has(d.id)) merged.push(d)
      }
      return merged
    } catch {
      return [...defaults]
    }
  }

  // M-19: atomic write + chmod 0600 (same pattern as SettingsStore).
  private persist(): void {
    try {
      safeWriteFileSync(this.path, JSON.stringify(this.configs, null, 2))
    } catch { /* ignore */ }
  }

  list(): MCPServerConfig[] {
    return [...this.configs]
  }

  get(id: string): MCPServerConfig | undefined {
    return this.configs.find((c) => c.id === id)
  }

  add(config: MCPServerConfig): void {
    const existing = this.configs.findIndex((c) => c.id === config.id)
    if (existing >= 0) {
      this.configs[existing] = config
    } else {
      this.configs.push(config)
    }
    this.persist()
  }

  update(id: string, patch: Partial<MCPServerConfig>): void {
    const idx = this.configs.findIndex((c) => c.id === id)
    if (idx >= 0) {
      this.configs[idx] = { ...this.configs[idx], ...patch } as MCPServerConfig
      this.persist()
    }
  }

  remove(id: string): void {
    this.configs = this.configs.filter((c) => c.id !== id)
    this.persist()
  }

  getEnabled(): MCPServerConfig[] {
    return this.configs.filter((c) => c.enabled)
  }
}

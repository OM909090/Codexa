// src/agent/mcp/MCPMarketplace.ts
import { EventEmitter } from 'eventemitter3'
import { z } from 'zod'
import { MCPServerConfig, MCPServerConfigSchema } from '../types'
import { MCPRegistry } from './MCPRegistry'
import { getExeca } from '../../utils/execa'

export interface MarketplaceListing {
  id: string
  name: string
  description: string
  author: string
  version: string
  tags: string[]
  rating: number
  installCount: number
  homepage?: string
  license?: string
  transport: 'stdio' | 'sse' | 'websocket'
  command?: string
  args?: string[]
  packageName?: string
  url?: string
  requiresApiKey?: string
  isInstalled: boolean
  isConnected: boolean
}

const RegistryEntrySchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  author: z.string().optional(),
  version: z.string().optional(),
  tags: z.array(z.string()).optional(),
  rating: z.number().optional(),
  installCount: z.number().optional(),
  homepage: z.string().optional(),
  license: z.string().optional(),
  transport: z.enum(['stdio', 'sse', 'websocket']).optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  packageName: z.string().optional(),
  package: z.string().optional(),
  url: z.string().optional(),
  serverUrl: z.string().optional(),
  requiresApiKey: z.string().optional(),
})

const MCP_REGISTRY_URLS = [
  'https://raw.githubusercontent.com/modelcontextprotocol/servers/main/registry.json',
]

const CURATED_SERVERS: Omit<MarketplaceListing, 'isInstalled' | 'isConnected'>[] = [
  {
    id: 'filesystem',
    name: 'Filesystem',
    description: 'Read and write files with MCP. Official Anthropic server.',
    author: 'Anthropic', version: '0.6.0',
    tags: ['files', 'filesystem', 'official'],
    rating: 4.9, installCount: 50000,
    homepage: 'https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem',
    license: 'MIT', transport: 'stdio',
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'],
    packageName: '@modelcontextprotocol/server-filesystem',
  },
  {
    id: 'github',
    name: 'GitHub',
    description: 'Search repos, manage issues, create PRs, read code via GitHub API.',
    author: 'Anthropic', version: '0.6.0',
    tags: ['github', 'git', 'code', 'official'],
    rating: 4.8, installCount: 40000,
    homepage: 'https://github.com/modelcontextprotocol/servers/tree/main/src/github',
    license: 'MIT', transport: 'stdio',
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'],
    packageName: '@modelcontextprotocol/server-github',
    requiresApiKey: 'GITHUB_PERSONAL_ACCESS_TOKEN',
  },
  {
    id: 'brave-search',
    name: 'Brave Search',
    description: 'Web and local search using Brave Search API.',
    author: 'Anthropic', version: '0.6.0',
    tags: ['search', 'web', 'official'],
    rating: 4.7, installCount: 30000,
    homepage: 'https://github.com/modelcontextprotocol/servers/tree/main/src/brave-search',
    license: 'MIT', transport: 'stdio',
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-brave-search'],
    packageName: '@modelcontextprotocol/server-brave-search',
    requiresApiKey: 'BRAVE_API_KEY',
  },
  {
    id: 'postgres',
    name: 'PostgreSQL',
    description: 'Query and explore PostgreSQL databases.',
    author: 'Anthropic', version: '0.6.0',
    tags: ['database', 'sql', 'postgres', 'official'],
    rating: 4.6, installCount: 20000,
    homepage: 'https://github.com/modelcontextprotocol/servers/tree/main/src/postgres',
    license: 'MIT', transport: 'stdio',
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres'],
    packageName: '@modelcontextprotocol/server-postgres',
    requiresApiKey: 'POSTGRES_CONNECTION_STRING',
  },
  {
    id: 'sqlite',
    name: 'SQLite',
    description: 'Query and manage SQLite databases with business intelligence features.',
    author: 'Anthropic', version: '0.6.0',
    tags: ['database', 'sql', 'sqlite', 'official'],
    rating: 4.5, installCount: 18000, transport: 'stdio',
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-sqlite'],
    packageName: '@modelcontextprotocol/server-sqlite',
  },
  {
    id: 'puppeteer',
    name: 'Puppeteer',
    description: 'Browser automation — take screenshots, click, fill forms.',
    author: 'Anthropic', version: '0.6.0',
    tags: ['browser', 'automation', 'scraping', 'official'],
    rating: 4.4, installCount: 15000, transport: 'stdio',
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-puppeteer'],
    packageName: '@modelcontextprotocol/server-puppeteer',
  },
  {
    id: 'memory',
    name: 'Memory',
    description: 'Persistent key-value memory store. Let agents remember things across sessions.',
    author: 'Anthropic', version: '0.6.0',
    tags: ['memory', 'persistence', 'official'],
    rating: 4.3, installCount: 12000, transport: 'stdio',
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'],
    packageName: '@modelcontextprotocol/server-memory',
  },
  {
    id: 'slack',
    name: 'Slack',
    description: 'Read messages, post to channels, search Slack workspace.',
    author: 'Anthropic', version: '0.6.0',
    tags: ['slack', 'messaging', 'communication', 'official'],
    rating: 4.2, installCount: 10000, transport: 'stdio',
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-slack'],
    packageName: '@modelcontextprotocol/server-slack',
    requiresApiKey: 'SLACK_BOT_TOKEN',
  },
]

const KEYWORD_MAP: Record<string, string[]> = {
  'github': ['github', 'pull request', 'issue', 'repository', 'clone', 'commit'],
  'brave-search': ['search the web', 'look up', 'find information', 'google'],
  'postgres': ['postgresql', 'postgres', 'database query', 'sql query'],
  'sqlite': ['sqlite', 'local database'],
  'puppeteer': ['screenshot', 'browser', 'web automation', 'click', 'fill form'],
  'slack': ['slack', 'message channel', 'post to slack'],
  'memory': ['remember', 'recall', 'store for later', 'persistent'],
}

export class MCPMarketplace extends EventEmitter {
  private cachedListings: MarketplaceListing[] = []
  private lastFetchTime = 0
  private readonly CACHE_TTL_MS = 60 * 60 * 1000

  constructor(private mcpRegistry: MCPRegistry) {
    super()
  }

  async discover(forceRefresh = false): Promise<MarketplaceListing[]> {
    const now = Date.now()
    if (!forceRefresh && this.cachedListings.length > 0 && now - this.lastFetchTime < this.CACHE_TTL_MS) {
      return this.enrichWithStatus(this.cachedListings)
    }

    const all = new Map<string, Omit<MarketplaceListing, 'isInstalled' | 'isConnected'>>()
    for (const server of CURATED_SERVERS) {
      all.set(server.id, server)
    }

    for (const registryUrl of MCP_REGISTRY_URLS) {
      try {
        const response = await fetch(registryUrl, { signal: AbortSignal.timeout(5000) })
        if (response.ok) {
          const data = await response.json() as unknown
          const servers: unknown[] = Array.isArray(data)
            ? data
            : (data && typeof data === 'object' && Array.isArray((data as any).servers))
              ? (data as any).servers
              : []
          for (const s of servers) {
            const parsed = RegistryEntrySchema.safeParse(s)
            if (!parsed.success) continue
            const entry = this.normalizeRegistryEntry(parsed.data)
            if (entry.id && !all.has(entry.id)) {
              all.set(entry.id, entry)
            }
          }
        }
      } catch { /* network unavailable, continue with curated */ }
    }

    const listings = Array.from(all.values())
    this.cachedListings = listings.map((l) => ({ ...l, isInstalled: false, isConnected: false }))
    this.lastFetchTime = now
    return this.enrichWithStatus(this.cachedListings)
  }

  async search(query: string): Promise<MarketplaceListing[]> {
    const all = await this.discover()
    const q = query.toLowerCase().trim()
    if (!q) return all
    return all.filter((s) =>
      s.name.toLowerCase().includes(q) ||
      s.description.toLowerCase().includes(q) ||
      s.tags.some((t) => t.toLowerCase().includes(q)),
    )
  }

  async findServerForCapability(capability: string): Promise<MarketplaceListing[]> {
    return this.search(capability)
  }

  async install(listingId: string, envVars: Record<string, string> = {}): Promise<MCPServerConfig> {
    const listings = await this.discover()
    const listing = listings.find((l) => l.id === listingId)
    if (!listing) throw new Error(`MCP server "${listingId}" not found in marketplace`)

    this.emit('install_start', listingId)

    if (listing.packageName) {
      const execa = await getExeca()
      try {
        await execa('npm', ['install', '-g', listing.packageName], { timeout: 120_000, reject: false })
        this.emit('install_progress', { listingId, message: `Installed ${listing.packageName}` })
      } catch (err: any) {
        this.emit('install_progress', { listingId, message: `npm install failed, will use npx: ${err.message}` })
      }
    }

    const env: Record<string, string> = { ...(listing.requiresApiKey ? { [listing.requiresApiKey]: envVars[listing.requiresApiKey] ?? '' } : {}), ...envVars }

    const config: MCPServerConfig = MCPServerConfigSchema.parse({
      id: listing.id,
      name: listing.name,
      description: listing.description,
      transport: listing.transport,
      command: listing.command,
      args: listing.args,
      env,
      author: listing.author,
      version: listing.version,
      homepage: listing.homepage,
      tags: listing.tags,
      rating: listing.rating,
      installCount: listing.installCount,
      url: listing.url,
    })

    this.emit('install_complete', { listingId, config })
    return config
  }

  async installAndConnect(
    listingId: string,
    envVars: Record<string, string> = {},
  ): Promise<{ config: MCPServerConfig; toolCount: number }> {
    const config = await this.install(listingId, envVars)
    const tools = await this.mcpRegistry.connect(config)
    return { config, toolCount: tools.length }
  }

  async autoDiscoverForTask(taskDescription: string): Promise<MarketplaceListing[]> {
    const taskLower = taskDescription.toLowerCase()
    const listings = await this.discover()
    const relevant: MarketplaceListing[] = []
    for (const [serverId, keywords] of Object.entries(KEYWORD_MAP)) {
      if (keywords.some((kw) => taskLower.includes(kw))) {
        const listing = listings.find((l) => l.id === serverId)
        if (listing && !listing.isConnected) relevant.push(listing)
      }
    }
    return relevant
  }

  private enrichWithStatus(listings: MarketplaceListing[]): MarketplaceListing[] {
    const connected = new Set(this.mcpRegistry.getConnectedServers().map((s) => s.config.id))
    const saved = new Set(this.mcpRegistry.getSavedServers().map((s) => s.id))
    return listings.map((l) => ({
      ...l,
      isInstalled: saved.has(l.id),
      isConnected: connected.has(l.id),
    }))
  }

  private normalizeRegistryEntry(raw: z.infer<typeof RegistryEntrySchema>): Omit<MarketplaceListing, 'isInstalled' | 'isConnected'> {
    return {
      id: raw.id ?? raw.name?.toLowerCase().replace(/\s+/g, '-') ?? '',
      name: raw.name ?? raw.id ?? 'Unknown',
      description: raw.description ?? '',
      author: raw.author ?? 'Unknown',
      version: raw.version ?? '1.0.0',
      tags: raw.tags ?? [],
      rating: raw.rating ?? 0,
      installCount: raw.installCount ?? 0,
      homepage: raw.homepage ?? raw.url,
      license: raw.license,
      transport: raw.transport ?? 'stdio',
      command: raw.command,
      args: raw.args,
      packageName: raw.packageName ?? raw.package,
      url: raw.serverUrl ?? raw.url,
      requiresApiKey: raw.requiresApiKey,
    }
  }
}

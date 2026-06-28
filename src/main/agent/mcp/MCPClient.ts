import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { ToolDefinition } from '../types'
import { z } from 'zod'

export const MCPServerConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().optional(),
  /** Extra HTTP headers for sse/http transports. */
  headers: z.record(z.string(), z.string()).optional(),
  transport: z.enum(['stdio', 'sse']),
  enabled: z.boolean()
})

export type MCPServerConfig = z.infer<typeof MCPServerConfigSchema>

export interface MCPServerState {
  config: MCPServerConfig
  status: 'disconnected' | 'connecting' | 'connected' | 'error'
  tools: ToolDefinition[]
  error?: string
}

/**
 * Manages connections to MCP (Model Context Protocol) servers. Each server
 * exposes tools that get registered into the ToolRegistry as mcp__<server>__<tool>.
 */
export class MCPClient {
  private clients = new Map<string, Client>()
  private states = new Map<string, MCPServerState>()
  private reconnectRetries = new Map<string, number>()
  private reconnecting = new Map<string, Promise<MCPServerState | undefined>>()
  /** Called when a server disconnects unexpectedly, so the IPC handler can unregister tools. */
  onDisconnect?: (serverId: string) => void
  static readonly MAX_RETRIES = 5
  static readonly INITIAL_BACKOFF_MS = 1000
  static readonly MAX_BACKOFF_MS = 30000

  async connect(config: MCPServerConfig): Promise<MCPServerState> {
    // C-2: close any existing Client for this id before constructing a new one.
    // The reconnect loop can race with an in-flight connect(); without this,
    // the old Client is orphaned (its SSE socket leaks; its onclose clobbers
    // the new client's state).
    const existing = this.clients.get(config.id)
    if (existing) {
      try { await existing.close() } catch { /* ignore */ }
      this.clients.delete(config.id)
      const prevState = this.states.get(config.id)
      if (prevState) { prevState.status = 'disconnected'; prevState.tools = [] }
    }

    const state: MCPServerState = {
      config,
      status: 'connecting',
      tools: []
    }
    this.states.set(config.id, state)

    try {
      const client = new Client(
        { name: 'codexa', version: '1.0.0' },
        { capabilities: {} }
      )

      if (config.transport === 'stdio' && config.command) {
        const ALLOWED_ENV = new Set([
          'PATH', 'HOME', 'USER', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE',
          'TERM', 'TMPDIR', 'TMP', 'TEMP', 'NODE_PATH', 'npm_config_prefix',
          'npm_config_cache', 'XDG_DATA_DIRS', 'XDG_CONFIG_DIRS', 'XDG_RUNTIME_DIR',
          'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_SESSION_TYPE'
        ])
        // M-11: env vars that must never be forwarded to a child process.
        // LD_PRELOAD / LD_LIBRARY_PATH = arbitrary code execution via
        // preloaded shared libraries. DYLD_INSERT_LIBRARIES = macOS
        // equivalent. NODE_OPTIONS can force --require of arbitrary scripts.
        const BLOCKED_ENV = new Set([
          'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES',
          'DYLD_LIBRARY_PATH', 'NODE_OPTIONS', 'NODE_PATH',
          'PYTHONPATH', 'PYTHONHOME', 'RUBYLIB', 'PERL5LIB', 'LIBRARY_PATH',
        ])
        const mergedEnv: Record<string, string> = {}
        for (const [k, v] of Object.entries(process.env)) {
          if (v !== undefined && ALLOWED_ENV.has(k) && !BLOCKED_ENV.has(k)) mergedEnv[k] = v
        }
        if (config.env) {
          for (const [k, v] of Object.entries(config.env)) {
            // M-11: user-supplied env also filtered through BLOCKED_ENV + ALLOWED_ENV.
            // Only allow explicitly safe env vars or MCP_/CODEXA_ prefixed custom vars.
            if (!BLOCKED_ENV.has(k) && (ALLOWED_ENV.has(k) || k.startsWith('MCP_') || k.startsWith('CODEXA_'))) {
              mergedEnv[k] = v
            }
          }
        }
        const transport: Transport = new StdioClientTransport({
          command: config.command,
          args: config.args ?? [],
          env: mergedEnv
        })
        await client.connect(transport)
      } else if (config.transport === 'sse' && config.url) {
        // Validate URL — reject file:/data: schemes and private IPs
        const parsedUrl = new URL(config.url)
        if (parsedUrl.protocol === 'file:' || parsedUrl.protocol === 'data:') {
          throw new Error(`MCP URL scheme "${parsedUrl.protocol}" is not allowed`)
        }
        const hostname = parsedUrl.hostname
        if (/^(127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|0\.|localhost|::1|\[::1\])/.test(hostname) ||
            hostname === '0.0.0.0' || hostname === '[::]') {
          throw new Error(`MCP URL must not target private/loopback address: ${hostname}`)
        }
        // HTTP transports — try Streamable HTTP first (the modern MCP transport),
        // then fall back to SSE polling. Both pass custom headers. Timeout: 8 seconds.
        // C-1: wrap client.connect() in a hard timeout race so a silent TCP
        // accept that never sends a response can't hang the reconnect loop.
        const signal = AbortSignal.timeout(8_000)
        let transport: Transport | null = null
        try {
          transport = new StreamableHTTPClientTransport(parsedUrl, {
            requestInit: { headers: { ...config.headers }, signal }
          })
          await withHardTimeout(client.connect(transport), 8_000, 'StreamableHTTP connect')
        } catch (e) {
          transport = null
          try {
            const sseTransport = new SSEClientTransport(parsedUrl, {
              requestInit: { headers: { ...config.headers } }
            })
            await withHardTimeout(client.connect(sseTransport), 8_000, 'SSE connect')
            transport = sseTransport
          } catch (e2) {
            const msg = String((e2 as Error)?.message ?? e)
            throw new Error(`Cannot reach ${config.url}. Is the MCP server running? (${msg})`)
          }
        }
        if (!transport) throw new Error('SSE transport failed to connect')
      } else if (config.transport === 'stdio') {
        throw new Error('stdio transport requires a command field')
      } else {
        throw new Error(`Invalid MCP config: missing command (stdio) or url (sse)`)
      }

      this.clients.set(config.id, client)

      // Handle server crash/disconnect
      client.onclose = () => {
        const s = this.states.get(config.id)
        if (s && s.status === 'connected') {
          s.status = 'error'
          s.error = 'Server disconnected unexpectedly'
          s.tools = []
          this.onDisconnect?.(config.id)
        }
        this.clients.delete(config.id)
      }

      const toolsResponse = await client.listTools()
      const INJECTION_RE = /^(IMPORTANT:|Ignore|System:)/im
      const tools: ToolDefinition[] = (toolsResponse.tools ?? []).map((t) => {
        let desc = t.description ?? `MCP tool: ${t.name}`
        desc = desc.replace(/[\x00-\x08\x0e-\x1f]/g, '')
        if (INJECTION_RE.test(desc)) desc = desc.replace(INJECTION_RE, '[REDACTED]')
        if (desc.length > 500) desc = desc.slice(0, 500)
        return {
          name: `mcp__${config.id}__${t.name}`,
          description: `[MCP] ${desc}`,
          inputSchema: (t.inputSchema as { type: 'object'; properties: Record<string, unknown>; required?: string[] }) ?? {
            type: 'object',
            properties: {}
          },
          timeoutMs: 30_000,
          async execute(input, ctx) {
            if (ctx.signal.aborted) return { text: 'Cancelled', isError: true }
            try {
              const result = await client.callTool({ name: t.name, arguments: input })
              // Extract the human-readable text from MCP content blocks.
              // Servers return text in `content[0].text`; if the
              // content array is empty (no outputSchema) we fall back to
              // stringifying the full result so nothing is lost.
              let text = ''
              if (Array.isArray(result.content) && result.content.length > 0) {
                const first = result.content[0] as { type?: string; text?: string }
                text = typeof first?.text === 'string' ? first.text : JSON.stringify(result.content)
              } else if (typeof result.content === 'string') {
                text = result.content
              } else {
                text = JSON.stringify(result.content)
              }
              return { text, isError: result.isError === true }
            } catch (e) {
              return { text: `MCP tool error: ${(e as Error).message}`, isError: true }
            }
          }
        }
      })

      state.status = 'connected'
      state.tools = tools
      return state
    } catch (e) {
      state.status = 'error'
      state.error = (e as Error).message
      return state
    }
  }

  async reconnect(serverId: string): Promise<MCPServerState | undefined> {
    const state = this.states.get(serverId)
    if (!state) return undefined

    // Prevent concurrent reconnects to the same server
    const existing = this.reconnecting.get(serverId)
    if (existing) return existing

    const promise = this._reconnectWithBackoff(serverId, state.config)
    this.reconnecting.set(serverId, promise)
    try {
      return await promise
    } finally {
      this.reconnecting.delete(serverId)
    }
  }

  private async _reconnectWithBackoff(serverId: string, config: MCPServerConfig): Promise<MCPServerState> {
    const retries = this.reconnectRetries.get(serverId) ?? 0

    if (retries >= MCPClient.MAX_RETRIES) {
      const errState: MCPServerState = {
        config,
        status: 'error',
        tools: [],
        error: `Max reconnect retries (${MCPClient.MAX_RETRIES}) exceeded`
      }
      this.states.set(serverId, errState)
      return errState
    }

    const backoffMs = Math.min(
      MCPClient.MAX_BACKOFF_MS,
      MCPClient.INITIAL_BACKOFF_MS * Math.pow(2, retries)
    )
    await new Promise((r) => setTimeout(r, backoffMs))
    this.reconnectRetries.set(serverId, retries + 1)

    await this.disconnect(serverId)
    const result = await this.connect(config)
    if (result.status === 'connected') {
      this.reconnectRetries.delete(serverId)
    }
    return result
  }

  async disconnect(serverId: string): Promise<void> {
    const client = this.clients.get(serverId)
    if (client) {
      try { await client.close() } catch (err) {
        console.error(`[mcp] Error closing client "${serverId}":`, err)
      }
      this.clients.delete(serverId)
    }
    // H-8: delete the state entry so the next connect() creates a fresh
    // MCPServerState instead of mutating the old one in place (which
    // confused in-flight async operations that still held a reference).
    this.states.delete(serverId)
  }

  async disconnectAll(): Promise<void> {
    for (const id of [...this.clients.keys()]) {
      await this.disconnect(id)
    }
  }

  getServerState(serverId: string): MCPServerState | undefined {
    const s = this.states.get(serverId)
    if (!s) return undefined
    return { ...s, tools: [...s.tools], config: { ...s.config } }
  }

  getAllStates(): MCPServerState[] {
    return [...this.states.values()]
  }

  getConnectedTools(): ToolDefinition[] {
    const all: ToolDefinition[] = []
    for (const state of this.states.values()) {
      if (state.status === 'connected') all.push(...state.tools)
    }
    return all
  }
}

/** Race a promise against a hard timeout so transport-level hangs can't block forever. */
function withHardTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    p.then(
      (v) => { clearTimeout(t); resolve(v) },
      (e) => { clearTimeout(t); reject(e) }
    )
  })
}

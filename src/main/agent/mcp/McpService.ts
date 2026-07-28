import { createRequire } from 'node:module'
import { swallow } from '@shared/swallow'
import { createLogger } from '@shared/logger'
import type { McpServerInfo } from '@shared/ipc'
import type { WorkspaceId } from '@shared/types'
import type { IEventBus, IMcpService, McpConnectSpec, McpServerStatus, ToolResult } from '../../contracts'
import { reportError } from '../../core/ErrorReporter'
import type { Tool } from '../types'
import type { ToolRegistry } from '../tools/ToolRegistry'
import { McpCommandValidator } from '../../security/McpCommandValidator'
import { scrubSecretEnv } from '../../security/EnvScrubber'
import { assertPublicHost } from '../../security/SafeFetch'

const log = createLogger('mcp')

/**
 * The MCP SDK ships dual CJS/ESM. The main bundle is CJS, so load the SDK's CJS
 * build at runtime via require (the `./*` export maps `require` → dist/cjs/*),
 * exactly like the WhatsApp bridge loads Baileys. Typed loosely on purpose.
 */
const nodeRequire = createRequire(__filename)
/* eslint-disable @typescript-eslint/no-explicit-any */
function loadSdk(): { Client: any; Stdio: any; Http: any } {
  const client = nodeRequire('@modelcontextprotocol/sdk/client/index.js')
  const stdio = nodeRequire('@modelcontextprotocol/sdk/client/stdio.js')
  let http: any
  try {
    http = nodeRequire('@modelcontextprotocol/sdk/client/streamableHttp.js')
  } catch {
    http = null
  }
  return { Client: client.Client, Stdio: stdio.StdioClientTransport, Http: http?.StreamableHTTPClientTransport }
}

interface Live {
  client: any
  status: McpServerStatus['status']
  error?: string
  toolCount: number
  /** Provider-facing names of the tools this server registered (for `list()`). */
  toolNames: string[]
  name: string
  /** Timestamp of last tool call (for rate tracking). */
  lastCallAt: number
  /** Number of calls in the current rate window. */
  callCount: number
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/** Namespace an MCP tool so servers never collide: `mcp__<id>__<tool>`. */
function nsPrefix(id: string): string {
  // The provider requires tool names match ^[a-zA-Z0-9_-]{1,64}$ — a DOT is
  // illegal. Server ids like `mcp.github` would otherwise yield names such as
  // `mcp__mcp.github__create_issue`, which makes the entire tools array (and
  // thus EVERY request on that model) 400 with "Invalid tool use format". The
  // tool portion is sanitized separately at registration; this closes the
  // prefix half. register()/unregisterByPrefix() both call nsPrefix(id), so
  // the prefix stays consistent, and the real MCP call still uses def.name.
  return `mcp__${id.replace(/[^a-zA-Z0-9_-]/g, '_')}__`
}

/** Largest serialized inputSchema we accept from a server before falling back
 *  to an empty object schema (guards against a hostile/broken schema blob). */
const MAX_SCHEMA_BYTES = 64 * 1024

// ── Hardening constants ──────────────────────────────────────────────────────

/** Maximum number of concurrent MCP server connections. */
const MAX_SERVERS = 20

/** Maximum tools a single MCP server may register. */
const MAX_TOOLS_PER_SERVER = 100

/** Maximum text size in a tool result (bytes). Larger results are truncated. */
const MAX_RESULT_TEXT_BYTES = 1_048_576 // 1 MiB

/** Maximum image data size per image in a tool result. */
const MAX_RESULT_IMAGE_BYTES = 5_242_880 // 5 MiB

/** Maximum number of images in a single tool result. */
const MAX_RESULT_IMAGES = 10

/** Per-server call rate limit: max calls within the window. */
const SERVER_RATE_LIMIT = 120
const SERVER_RATE_WINDOW_MS = 60_000

/** Global call rate limit across ALL servers — a flood spread thinly over many
 *  servers can each stay under the per-server cap yet still overwhelm the app,
 *  so a second, aggregate cap is enforced. */
const GLOBAL_RATE_LIMIT = 600
const GLOBAL_RATE_WINDOW_MS = 60_000

// ── Schema sanitization limits ───────────────────────────────────────────────

/** Max recursion depth walked when sanitizing a server-supplied inputSchema
 *  (guards against a deeply-nested schema blowing the stack). */
const MAX_SCHEMA_DEPTH = 8
/** Max length kept for any free-text schema string (description/pattern/format)
 *  — bounds the prompt-injection / bloat surface a hostile server can inject. */
const MAX_SCHEMA_TEXT_LEN = 1024
/** Max length kept for an MCP TOOL's top-level description (the free text sent
 *  to the model as the tool's docs). Server-supplied + UNTRUSTED, so it is
 *  bounded to cap the pathological/hostile case (a server dumping paragraphs)
 *  and the free-text prompt-injection surface. Set to match MAX_SCHEMA_TEXT_LEN
 *  (1024) — generous enough that a legitimate tool's description is NEVER
 *  clipped (preserving tool-use accuracy), while still bounding an abusive one. */
const MAX_MCP_TOOL_DESC_LEN = 1024
/** Max enum/subschema-array entries kept. */
const MAX_SCHEMA_ARRAY_ITEMS = 100
/** Max object properties kept per schema node. */
const MAX_SCHEMA_PROPS = 200

/**
 * JSON-Schema keywords we forward to the provider. Everything else (title,
 * $comment, $ref, $schema, $id, examples, externalDocs, deprecated, vendor
 * `x-*` keys, …) is DROPPED so a hostile MCP server can't smuggle free-text
 * "instructions" into the model's tool list (prompt injection) or bloat the
 * provider request with arbitrary metadata.
 */
const ALLOWED_SCHEMA_KEYS = new Set([
  'type', 'properties', 'required', 'items', 'enum', 'const', 'description',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
  'minLength', 'maxLength', 'pattern', 'format', 'default',
  'additionalProperties', 'minItems', 'maxItems', 'uniqueItems',
  'anyOf', 'oneOf', 'allOf', 'not', 'nullable'
])

/** Connection timeout for MCP client connect. */
const CONNECT_TIMEOUT_MS = 30_000

/** Tool call timeout. */
const TOOL_CALL_TIMEOUT_MS = 60_000

/**
 * Coerce a server-supplied inputSchema into a safe JSON-Schema object. Rejects
 * non-objects, arrays, and oversized blobs (returning a permissive empty object
 * schema instead) and ensures `type: 'object'` + a plain `properties` map, so a
 * malformed schema can't break tool registration or the provider request.
 */
/**
 * Recursively coerce a server-supplied JSON-Schema node into a SAFE subset:
 *   • only {@link ALLOWED_SCHEMA_KEYS} are kept (drops title/$comment/$ref/
 *     $schema/examples/vendor `x-*` etc.) so a hostile server can't smuggle
 *     free-text "instructions" into the model's tool list or bloat the request;
 *   • recursion is bounded to {@link MAX_SCHEMA_DEPTH} (stack-safety);
 *   • free-text strings are truncated to {@link MAX_SCHEMA_TEXT_LEN};
 *   • enum / subschema arrays are capped to {@link MAX_SCHEMA_ARRAY_ITEMS};
 *   • object property maps are capped to {@link MAX_SCHEMA_PROPS}.
 */
function sanitizeSchemaNode(raw: unknown, depth: number): unknown {
  if (typeof raw === 'string') {
    return raw.length > MAX_SCHEMA_TEXT_LEN ? raw.slice(0, MAX_SCHEMA_TEXT_LEN) : raw
  }
  if (Array.isArray(raw)) {
    if (depth >= MAX_SCHEMA_DEPTH) return []
    return raw.slice(0, MAX_SCHEMA_ARRAY_ITEMS).map((v) => sanitizeSchemaNode(v, depth + 1))
  }
  if (!raw || typeof raw !== 'object') return raw
  if (depth >= MAX_SCHEMA_DEPTH) return {}
  const src = raw as Record<string, unknown>
  const out: Record<string, unknown> = {}
  let kept = 0
  for (const key of Object.keys(src)) {
    if (!ALLOWED_SCHEMA_KEYS.has(key)) continue
    if (kept >= MAX_SCHEMA_PROPS) break
    kept++
    const val = src[key]
    if (key === 'properties' && val && typeof val === 'object' && !Array.isArray(val)) {
      const srcProps = val as Record<string, unknown>
      const props: Record<string, unknown> = {}
      let n = 0
      for (const pk of Object.keys(srcProps)) {
        if (n >= MAX_SCHEMA_PROPS) break
        n++
        props[pk] = sanitizeSchemaNode(srcProps[pk], depth + 1)
      }
      out[key] = props
    } else {
      out[key] = sanitizeSchemaNode(val, depth + 1)
    }
  }
  return out
}

/**
 * Coerce a server-supplied inputSchema into a safe JSON-Schema object. Rejects
 * non-objects, arrays, and oversized blobs (returning a permissive empty object
 * schema instead), deep-sanitizes via {@link sanitizeSchemaNode}, and ensures
 * `type: 'object'` + a plain `properties` map, so a malformed OR hostile schema
 * can neither break tool registration/the provider request nor inject metadata.
 */
function sanitizeInputSchema(raw: unknown): Record<string, unknown> {
  const fallback = { type: 'object', properties: {} }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fallback
  try {
    if (JSON.stringify(raw).length > MAX_SCHEMA_BYTES) return fallback
  } catch {
    return fallback // circular / non-serializable
  }
  const sanitized = sanitizeSchemaNode(raw, 0)
  if (!sanitized || typeof sanitized !== 'object' || Array.isArray(sanitized)) return fallback
  const s = sanitized as Record<string, unknown>
  const props = s.properties && typeof s.properties === 'object' && !Array.isArray(s.properties) ? s.properties : {}
  return { ...s, type: 'object', properties: props }
}

/**
 * Build the provider-facing description for an MCP tool. The server-supplied
 * `description` is UNTRUSTED free text: a verbose or hostile server can bloat
 * every request or smuggle instruction-like text into the model's tool list.
 * So it is trimmed, truncated to {@link MAX_MCP_TOOL_DESC_LEN} (…-elided), and
 * falls back to the tool name when empty. Pure — exported for unit tests.
 */
export function boundMcpToolDescription(serverName: string, description: string | undefined, name: string): string {
  const raw = (typeof description === 'string' ? description : '').trim() || name
  const clipped = raw.length > MAX_MCP_TOOL_DESC_LEN ? `${raw.slice(0, MAX_MCP_TOOL_DESC_LEN - 1)}…` : raw
  return `[MCP: ${serverName}] ${clipped}`
}

/** The workspaces MCP tools may be offered to (the app's tool-bearing surfaces). */
const ALL_MCP_WORKSPACES: readonly WorkspaceId[] = ['assistant', 'code', 'telegram', 'whatsapp']

/**
 * Resolve which workspaces an MCP server's tools should register for. Defaults
 * to ALL four (backward-compatible) when nothing valid is configured; otherwise
 * narrows to the configured subset (filtered to real tool-bearing workspaces),
 * so a heavy server can be scoped to e.g. assistant+code and stop inflating the
 * per-turn tool catalog of every workspace. Pure — exported for tests.
 */
export function resolveMcpWorkspaces(configured?: WorkspaceId[]): WorkspaceId[] {
  if (!Array.isArray(configured) || configured.length === 0) return [...ALL_MCP_WORKSPACES]
  const valid = configured.filter((w) => ALL_MCP_WORKSPACES.includes(w))
  return valid.length > 0 ? valid : [...ALL_MCP_WORKSPACES]
}

/**
 * Live MCP client manager. Spawns/connects MCP servers (stdio or remote
 * Streamable-HTTP), lists their tools, and registers each into the agent's
 * ToolRegistry namespaced `mcp__<id>__<tool>` so the agent can call them like
 * any builtin. Connections are best-effort and fully isolated: a server that
 * fails to start is recorded with an `error` status and never crashes the app.
 *
 * Hardening:
 *   - Maximum server count enforcement.
 *   - Per-server tool count cap (prevents tool registry flooding).
 *   - Tool result size limits (prevents OOM from massive results).
 *   - Per-server call rate limiting.
 *   - Environment scrubbing for stdio child processes.
 *   - Image count and size caps in results.
 *   - Connection timeouts.
 */
export class McpService implements IMcpService {
  private readonly servers = new Map<string, Live>()
  private readonly validator = new McpCommandValidator()
  /** Aggregate call counter across ALL servers, for the global rate cap — a
   *  flood spread thinly across many servers can each stay under the per-server
   *  cap yet still overwhelm the app, so a second aggregate cap is enforced. */
  private globalCallCount = 0
  private globalWindowStart = 0

  constructor(
    private readonly tools: ToolRegistry,
    private readonly bus: IEventBus
  ) {}

  list(): McpServerInfo[] {
    return [...this.servers.entries()].map(([id, s]) => ({
      id,
      name: s.name,
      status: s.status,
      ...(s.error ? { error: s.error } : {}),
      tools: [...s.toolNames]
    }))
  }

  serverStatus(id: string): McpServerStatus | undefined {
    const s = this.servers.get(id)
    return s ? { status: s.status, error: s.error, toolCount: s.toolCount } : undefined
  }

  async connect(id: string, name: string, spec: McpConnectSpec): Promise<void> {
    // --- Hardening: server count cap ---
    if (!this.servers.has(id) && this.servers.size >= MAX_SERVERS) {
      throw new Error(`McpService: maximum server count (${MAX_SERVERS}) reached — disconnect one first`)
    }

    // Replace any prior connection for this id.
    await this.disconnect(id)
    const record: Live = { client: null, status: 'connecting', toolCount: 0, toolNames: [], name, lastCallAt: 0, callCount: 0 }
    this.servers.set(id, record)
    this.emitChanged()
    // Identity check for this specific connect() attempt: `disconnect()` (e.g.
    // marketplace "uninstall" firing while THIS connect is still awaiting the
    // handshake/listTools below) deletes `record` from `this.servers`. Without
    // re-checking identity after each await, the stale connect would still
    // register the server's tools and mark it 'connected' AFTER the user
    // uninstalled it — an orphaned, uninstall-proof server the UI shows as gone
    // but the tool registry still offers to the agent.
    const isCurrent = (): boolean => this.servers.get(id) === record

    try {
      const { Client, Stdio, Http } = loadSdk()
      let transport: unknown
      if (spec.url) {
        if (!Http) throw new Error('remote MCP transport unavailable in this build')
        if (!/^https:\/\//i.test(spec.url)) throw new Error('remote MCP url must be https')
        // Block private/internal URLs for remote MCP (SSRF prevention). Uses
        // the SAME DNS-resolving firewall as SafeFetch — a literal-string-only
        // check would miss a public hostname that resolves to a private/
        // loopback/metadata address (DNS rebinding), and the MCP SDK's own
        // transport never routes through SafeFetch.
        const mcpUrl = new URL(spec.url)
        try {
          await assertPublicHost(mcpUrl.hostname)
        } catch (err) {
          throw new Error(`remote MCP url rejected: ${err instanceof Error ? err.message : String(err)}`)
        }
        transport = new Http(mcpUrl)
      } else {
        const command = spec.command ?? ''
        const args = spec.args ?? []
        // Validate the caller-supplied env too: NODE_OPTIONS / PYTHONSTARTUP /
        // LD_PRELOAD (etc.) inject code at startup and would bypass the argv
        // eval-flag firewall entirely.
        const check = this.validator.validate(command, args, spec.env)
        if (!check.ok) throw new Error(`blocked: ${check.reason}`)
        // Scrub secrets from the base environment, then apply user-configured
        // env on top (the validator already rejected dangerous keys in spec.env).
        const baseEnv = scrubSecretEnv(process.env)
        const env = { ...baseEnv, ...(spec.env ?? {}) } as Record<string, string>
        // Optional working directory (e.g. point the tldraw MCP server at a
        // workspace folder so its whiteboard.tldr lands where the app watches).
        transport = new Stdio(spec.cwd ? { command, args, env, cwd: spec.cwd } : { command, args, env })
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client: any = new Client({ name: 'codexa', version: '1.0.0' }, { capabilities: {} })
      // Track the client on the live record immediately so any post-connect
      // failure below still closes it via the catch → disconnect path (avoids a
      // leaked, connected-but-unreferenced client + its child process).
      record.client = client

      // Connection with timeout.
      await Promise.race([
        client.connect(transport),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`connect timed out after ${CONNECT_TIMEOUT_MS}ms`)), CONNECT_TIMEOUT_MS)
        )
      ])
      // The server was uninstalled/disconnected WHILE the handshake above was
      // in flight — this attempt lost the race. Close what we just opened and
      // stop; don't resurrect a record the user already removed.
      if (!isCurrent()) {
        // A close that fails leaks the server's CHILD PROCESS, so it is counted
        // rather than ignored.
        try { await client.close() } catch (err) { swallow(err, 'mcp.close_failed', { id, phase: 'handshake_race' }, 'warn') }
        return
      }

      const listed = await Promise.race([
        client.listTools(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('listTools timed out after 30s')), 30_000))
      ])
      if (!isCurrent()) {
        try { await client.close() } catch (err) { swallow(err, 'mcp.close_failed', { id, phase: 'list_tools_race' }, 'warn') }
        return
      }
      const defs: Array<{ name: string; description?: string; inputSchema?: unknown; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }> =
        Array.isArray(listed?.tools) ? listed.tools : []

      // --- Hardening: cap tools per server ---
      if (defs.length > MAX_TOOLS_PER_SERVER) {
        log.warn(`MCP "${name}" (${id}) exposes ${defs.length} tools — capping at ${MAX_TOOLS_PER_SERVER}`)
      }
      const cappedDefs = defs.slice(0, MAX_TOOLS_PER_SERVER)

      const prefix = nsPrefix(id)
      // Scope this server's tools to its configured workspaces (default: all).
      const toolWorkspaces = resolveMcpWorkspaces(spec.workspaces)
      const registeredNames: string[] = []
      for (const def of cappedDefs) {
        if (!def?.name) continue
        // Provider function-call names must match ^[a-zA-Z0-9_-]{1,64}$ — dots
        // (allowed by the old regex) and long names make the whole tool-list
        // request 400, taking down EVERY tool for the turn. Sanitize to a safe
        // name (used only registry/provider-side; the real MCP call still uses
        // def.name) and skip anything that can't be made valid.
        const safeName = def.name.replace(/[^a-zA-Z0-9_-]/g, '_')
        if (!/^[a-zA-Z0-9_-]+$/.test(safeName)) {
          log.warn(`MCP "${name}" (${id}) skipping tool with unusable name: ${def.name}`)
          continue
        }
        this.tools.register(this.makeTool(id, prefix, name, client, def, safeName, toolWorkspaces))
        registeredNames.push(`${prefix}${safeName}`.slice(0, 64))
      }

      record.client = client
      record.status = 'connected'
      record.error = undefined
      record.toolCount = cappedDefs.length
      record.toolNames = registeredNames

      // Handle a server that dies AFTER connecting (process crash, transport
      // close): flip status to error and DROP its tools from the registry, so
      // the agent doesn't keep offering tools that now fail, and the UI reflects
      // the real state. Without this the server stayed 'connected' with stale,
      // dead tools registered.
      const onGone = (reason: string): void => {
        const s = this.servers.get(id)
        if (!s || s.client !== client) return // already replaced/disconnected
        this.tools.unregisterByPrefix(nsPrefix(id))
        s.client = null
        s.status = 'error'
        s.error = reason
        s.toolCount = 0
        s.toolNames = []
        log.warn(`MCP "${name}" (${id}) ${reason}`)
        this.bus.emit('mcp:tools-changed')
        this.emitChanged()
      }
      try {
        client.onclose = (): void => onGone('connection closed')
        client.onerror = (err: unknown): void => onGone(err instanceof Error ? err.message : 'transport error')
      } catch (err) {
        // Without these hooks a server that dies is never noticed, so its tools
        // stay advertised forever. Expected on an older SDK, but counted — a build
        // where this always fails has silently lost disconnect detection.
        swallow(err, 'mcp.lifecycle_hooks_unavailable', { id }, 'warn')
      }

      log.info(`connected MCP "${name}" (${id}) — ${cappedDefs.length} tools`)
      this.bus.emit('mcp:tools-changed')
      this.emitChanged()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      log.warn(`MCP "${name}" (${id}) failed:`, message)
      // Surface the connect failure so an unavailable MCP server (and the tools
      // the agent expected from it) isn't a silent gap.
      reportError(this.bus, {
        code: 'mcp.connect_failed',
        source: 'mcp',
        severity: 'warning',
        userMessage: `MCP server "${name}" failed to connect — its tools are unavailable.`,
        error: message,
        recoverable: true,
        suggestedAction: 'Check the server command/URL in the Marketplace.'
      })
      // Close any half-open client + kill its child process, and drop its tools,
      // rather than leaving a connected-but-unusable server leaking a subprocess.
      // Only touch the registry/servers map if THIS attempt's record is still
      // the live one — a disconnect (or a newer connect attempt) that raced in
      // while we were failing must not have its state clobbered by this stale
      // attempt reporting failure after the fact.
      if (record.client) {
        try { await record.client.close() } catch (err) { swallow(err, 'mcp.close_failed', { id, phase: 'connect_failed' }, 'warn') }
      }
      if (isCurrent()) {
        this.tools.unregisterByPrefix(nsPrefix(id))
        record.client = null
        record.status = 'error'
        record.error = message
        record.toolCount = 0
        record.toolNames = []
        this.bus.emit('mcp:tools-changed')
        this.emitChanged()
      }
    }
  }

  async disconnect(id: string): Promise<void> {
    const live = this.servers.get(id)
    this.tools.unregisterByPrefix(nsPrefix(id))
    if (live?.client) {
      try { await live.client.close() } catch (err) { swallow(err, 'mcp.close_failed', { id, phase: 'disconnect' }, 'warn') }
    }
    if (live) { this.servers.delete(id) }
    this.bus.emit('mcp:tools-changed')
  }

  async disconnectAll(): Promise<void> {
    for (const id of [...this.servers.keys()]) await this.disconnect(id)
  }

  /**
   * Check the GLOBAL (all-servers) rate limit. Returns true if the call is
   * allowed. A sliding fixed window: the counter resets once the window elapses.
   */
  private checkGlobalRate(): boolean {
    const now = Date.now()
    if (now - this.globalWindowStart > GLOBAL_RATE_WINDOW_MS) {
      this.globalWindowStart = now
      this.globalCallCount = 1
      return true
    }
    this.globalCallCount++
    return this.globalCallCount <= GLOBAL_RATE_LIMIT
  }

  /**
   * Check per-server rate limit. Returns true if the call is allowed.
   */
  private checkServerRate(id: string): boolean {
    const live = this.servers.get(id)
    if (!live) return false
    const now = Date.now()
    if (now - live.lastCallAt > SERVER_RATE_WINDOW_MS) {
      // Reset the window.
      live.callCount = 1
      live.lastCallAt = now
      return true
    }
    live.callCount++
    return live.callCount <= SERVER_RATE_LIMIT
  }

  private makeTool(
    serverId: string,
    prefix: string,
    serverName: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client: any,
    def: { name: string; description?: string; inputSchema?: unknown; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } },
    safeName: string,
    workspaces: WorkspaceId[]
  ): Tool {
    const schema = sanitizeInputSchema(def.inputSchema)
    // Fail closed: an MCP server's tools can do anything (file delete, shell,
    // git push, DB writes), so they are DESTRUCTIVE by default and therefore
    // approval-gated. A server may opt a tool out only via the standard MCP
    // `annotations.readOnlyHint` (or an explicit non-destructive hint).
    const ann = def.annotations ?? {}
    const destructive = ann.readOnlyHint === true ? false : ann.destructiveHint === false ? false : true
    return {
      // Provider-facing name is prefix + sanitized name, hard-capped to 64
      // chars. The `run` closure below still calls the server with the original
      // `def.name`, so functionality is unaffected.
      name: `${prefix}${safeName}`.slice(0, 64),
      description: boundMcpToolDescription(serverName, def.description, def.name),
      workspaces,
      destructive,
      // Align the registry's per-tool timeout with the MCP client's own call
      // timeout. Without this the registry's 30s default would abort the call
      // BEFORE the client's TOOL_CALL_TIMEOUT_MS could apply, so slower MCP
      // tools (30–60s) were killed prematurely and never reached their budget.
      timeoutMs: TOOL_CALL_TIMEOUT_MS,
      inputSchema: schema,
      // Arrow function so `this` resolves lexically to the McpService instance
      // (no `this`-aliasing), keeping the rate-limit check bound to the manager.
      run: async (input, signal): Promise<ToolResult> => {
        // --- Hardening: global (all-servers) cap first, then per-server ---
        if (!this.checkGlobalRate()) {
          return { text: `MCP: global rate limit exceeded (${GLOBAL_RATE_LIMIT} calls/min across all servers). Please slow down.`, isError: true }
        }
        if (!this.checkServerRate(serverId)) {
          return { text: `MCP ${serverName}: rate limit exceeded (${SERVER_RATE_LIMIT} calls/min). Please slow down.`, isError: true }
        }

        // Strip the orchestrator's injected scope fields — MCP servers only
        // want the model-supplied arguments.
        const args: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(input)) if (!k.startsWith('__')) args[k] = v
        try {
          const res = await client.callTool({ name: def.name, arguments: args }, undefined, {
            signal,
            timeout: TOOL_CALL_TIMEOUT_MS
          })
          return mapMcpResult(res)
        } catch (err) {
          return { text: `MCP ${serverName}/${def.name} failed: ${err instanceof Error ? err.message : String(err)}`, isError: true }
        }
      }
    }
  }

  private emitChanged(): void {
    this.bus.emit('marketplace:changed')
  }
}

/** Map an MCP CallTool result into our ToolResult (text + images) with size caps. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapMcpResult(res: any): ToolResult {
  const content = Array.isArray(res?.content) ? res.content : []
  const texts: string[] = []
  const images: string[] = []
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      // --- Hardening: cap individual text part size ---
      const t = part.text.length > MAX_RESULT_TEXT_BYTES
        ? part.text.slice(0, MAX_RESULT_TEXT_BYTES) + '\n… [truncated]'
        : part.text
      texts.push(t)
    } else if (part?.type === 'image' && typeof part.data === 'string') {
      // --- Hardening: cap image count and size ---
      if (images.length >= MAX_RESULT_IMAGES) continue
      if (part.data.length > MAX_RESULT_IMAGE_BYTES) continue // skip oversized
      const mime = typeof part.mimeType === 'string' ? part.mimeType : 'image/png'
      images.push(`data:${mime};base64,${part.data}`)
    } else if (part?.type === 'resource' && part.resource?.text) {
      const resourceText = String(part.resource.text)
      texts.push(resourceText.length > MAX_RESULT_TEXT_BYTES
        ? resourceText.slice(0, MAX_RESULT_TEXT_BYTES) + '\n… [truncated]'
        : resourceText)
    }
  }
  // --- Hardening: cap total combined text size ---
  let text = texts.join('\n').trim() || (images.length ? '(image result)' : '(no output)')
  if (text.length > MAX_RESULT_TEXT_BYTES) {
    text = text.slice(0, MAX_RESULT_TEXT_BYTES) + '\n… [truncated to 1 MiB]'
  }
  return { text, isError: Boolean(res?.isError), ...(images.length ? { images } : {}) }
}



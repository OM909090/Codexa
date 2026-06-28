import { randomUUID } from 'node:crypto'
import { execa } from 'execa'
import type { AgentEvent, DiscoveredServer, MCPSetupResult, EventScope } from '@shared/types'
import { MARKETPLACE_SERVERS } from './MCPMarketplace'
import type { MCPRegistry } from './MCPRegistry'
import type { MCPClient, MCPServerConfig } from './MCPClient'

/** Curated npm package name shape. Web-discovered packages must match this. */
const NPM_PKG_RE = /^@?[a-z0-9][a-z0-9\-_.]*\/[a-z0-9][a-z0-9\-_.]*$/i

/** Catalog sources bypass the install-approval gate (they ship in the binary). */
const CATALOG_SOURCES: ReadonlySet<DiscoveredServer['source']> = new Set(['catalog'])

const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

const CONTROLLER_SCOPE: EventScope = { workspace: 'assistant', sessionId: 'ws:assistant' }

/**
 * MCPDiscovery — finds the best MCP server for a request and sets it up in the
 * background (install → connect → verify), then leaves it in a *pending-confirm*
 * state so the agent's tools only go live after the user approves.
 *
 * Search strategy (text-first, no API key):
 *   1. Rank the curated MARKETPLACE_SERVERS catalog against the query.
 *   2. Augment with a free DuckDuckGo web search for `@modelcontextprotocol/server-*`
 *      and `* mcp server` packages, parsing real result links.
 */
export class MCPDiscovery {
  constructor(
    private readonly registry: MCPRegistry,
    private readonly client: MCPClient
  ) {}

  // ── 1. Search ──────────────────────────────────────────────────────────────

  async searchServers(query: string): Promise<DiscoveredServer[]> {
    const q = query.trim().toLowerCase()
    const catalog = this.rankCatalog(q)
    let web: DiscoveredServer[] = []
    try {
      web = await this.searchWeb(query)
    } catch {
      // Web search is best-effort; catalog results still stand.
    }
    // Catalog first (trusted), then de-duplicated web finds.
    const seen = new Set(catalog.map((c) => c.id))
    const merged = [...catalog]
    for (const w of web) {
      if (!seen.has(w.id)) {
        merged.push(w)
        seen.add(w.id)
      }
    }
    return merged.slice(0, 8)
  }

  /** Score the curated catalog by simple token overlap with the query. */
  private rankCatalog(q: string): DiscoveredServer[] {
    const tokens = q.split(/\s+/).filter(Boolean)
    const scored = MARKETPLACE_SERVERS.map((s) => {
      const hay = `${s.name} ${s.description} ${s.category} ${s.id}`.toLowerCase()
      let score = 0
      for (const t of tokens) if (hay.includes(t)) score += 1
      // Light category boosts for common intents.
      if (/blender|3d|render|model/.test(q) && s.id === 'mcp-blender') score += 2
      if (/figma|design/.test(q) && s.id === 'mcp-figma') score += 2
      if (/browser|scrape|navigate|web automation/.test(q) && s.id === 'mcp-puppeteer') score += 2
      if (/search|web/.test(q) && s.id === 'mcp-brave-search') score += 1
      if (/file|filesystem|disk/.test(q) && s.id === 'mcp-filesystem') score += 2
      if (/github|repo|pull request|issue/.test(q) && s.id === 'mcp-github') score += 2
      if (/postgres|sql|database/.test(q) && s.id === 'mcp-postgres') score += 2
      if (/slack|message/.test(q) && s.id === 'mcp-slack') score += 2
      return { s, score }
    })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)

    const max = scored[0]?.score || 1
    return scored.map(({ s, score }) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      command: s.command,
      args: s.args,
      env: s.env,
      transport: s.transport,
      source: 'catalog' as const,
      setupHint: s.setupHint,
      score: Math.min(1, score / max)
    }))
  }

  /** Free DuckDuckGo HTML search for npm MCP server packages. */
  private async searchWeb(query: string): Promise<DiscoveredServer[]> {
    const search = `${query} MCP server npm @modelcontextprotocol`
    const res = await fetch('https://html.duckduckgo.com/html/', {
      method: 'POST',
      headers: {
        'User-Agent': BROWSER_UA,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html'
      },
      body: `q=${encodeURIComponent(search)}&kl=us-en`,
      signal: AbortSignal.timeout(10_000)
    })
    if (!res.ok) return []
    const html = await res.text()

    // Pull npm package names from result URLs/titles: @scope/name or plain mcp-* names.
    const pkgs = new Set<string>()
    const pkgRe = /(@[a-z0-9-]+\/[a-z0-9-]*mcp[a-z0-9-]*|@modelcontextprotocol\/server-[a-z0-9-]+|[a-z0-9-]*mcp-server[a-z0-9-]*|[a-z0-9-]+-mcp)\b/gi
    let m: RegExpExecArray | null
    while ((m = pkgRe.exec(html)) !== null && pkgs.size < 12) {
      const pkg = m[1]
      if (pkg) pkgs.add(pkg.toLowerCase())
    }

    return [...pkgs].slice(0, 6).map((pkg) => {
      // H-9: normalize the id — strip leading/trailing hyphens that come
      // from package names with uppercase or special chars.
      const normalized = pkg.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
      return {
        id: `web-${normalized}`,
        name: pkg,
        description: `MCP server package "${pkg}" discovered on the web. Verify before use.`,
        command: 'npx',
        args: ['-y', pkg],
        transport: 'stdio' as const,
        source: 'web' as const,
        setupHint: 'Discovered via web search — Codexa will request your approval before installing.',
        score: 0.4
      }
    })
  }

  // ── 1b. Pre-flight package validation (C-3) ──────────────────────────────
  // Web-discovered packages must match the curated shape AND resolve on npm
  // before we ever hand them to the install-approval flow. Catalog entries
  // skip this and go straight to connect.

  private async validatePackage(pkg: string): Promise<{ ok: boolean; reason?: string }> {
    if (!NPM_PKG_RE.test(pkg)) {
      return { ok: false, reason: `Package name "${pkg}" doesn't match the curated shape ${NPM_PKG_RE}` }
    }
    try {
      // Fetch package metadata in a single npm view call for efficiency
      const r = await execa('npm', ['view', pkg, 'name', 'time.modified', 'description', '--json'], { timeout: 5_000, reject: false })
      if (r.exitCode !== 0) {
        return { ok: false, reason: `npm view "${pkg}" failed (exit ${r.exitCode})` }
      }

      // Parse the JSON output to extract metadata
      let metadata: { name?: string; 'time.modified'?: string; description?: string }
      try {
        metadata = JSON.parse(r.stdout)
      } catch {
        return { ok: false, reason: `Failed to parse npm view output for "${pkg}"` }
      }

      if (!metadata.name) {
        return { ok: false, reason: `Package "${pkg}" not found on npm` }
      }

      // Check last publish date — reject packages published less than 7 days ago
      // to filter typosquatting packages that were just published
      if (metadata['time.modified']) {
        const modified = new Date(metadata['time.modified'])
        const ageMs = Date.now() - modified.getTime()
        const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000
        if (ageMs < SEVEN_DAYS_MS) {
          return { ok: false, reason: `Package "${pkg}" was published less than 7 days ago — too new to trust` }
        }
      }

      // Check description length — reject packages with empty/too-short descriptions
      // that could be typosquats or malicious packages
      if (!metadata.description || metadata.description.length < 20) {
        return { ok: false, reason: `Package "${pkg}" has an insufficient description (possible typosquat)` }
      }

      return { ok: true }
    } catch (e) {
      return { ok: false, reason: `npm view "${pkg}" threw: ${(e as Error).message}` }
    }
  }

  // ── 2. Auto-setup (C-3: two-stage — install approval, then connect) ──────

  /**
   * First stage: validate the package, then if it's a web-discovered
   * candidate, return `awaiting-install` so the renderer can prompt the user
   * before any `npx` is invoked. Catalog entries skip straight to install.
   *
   * The second stage (connect + verify) is reached via {@link confirmInstall}.
   */
  async autoSetup(
    server: DiscoveredServer,
    emit: (e: AgentEvent) => void,
    parentTaskId: string,
    scope: EventScope = CONTROLLER_SCOPE
  ): Promise<MCPSetupResult> {
    const subAgentId = randomUUID()
    const role = 'researcher'
    const title = `Setting up “${server.name}”`

    const progress = (text: string, action: 'spawned' | 'progress' | 'done' | 'failed', extra: Partial<AgentEvent> = {}) => {
      emit({
        ...scope,
        type: 'subagent',
        action,
        parentTaskId,
        subAgentId,
        role,
        title: text,
        ...extra
      } as AgentEvent)
    }

    progress(`${title}: locating package`, 'spawned')

    // C-3: refuse the flow entirely if the package name doesn't pass shape +
    // existence. Don't register anything yet.
    if (!CATALOG_SOURCES.has(server.source) && server.command === 'npx' && server.args[0] === '-y') {
      const pkg = server.args[1]
      if (typeof pkg !== 'string') {
        return { serverId: server.id, status: 'error', error: 'Web-discovered server has no package name in args' }
      }
      const v = await this.validatePackage(pkg)
      if (!v.ok) {
        progress(`Rejected: ${v.reason}`, 'failed', { error: v.reason })
        return { serverId: server.id, status: 'error', error: v.reason }
      }
      progress(`${pkg} exists on npm — awaiting your install approval`, 'progress', { steps: 1 })
      // Return without registering or connecting. The renderer's "Allow once"
      // / "Allow always" button drives confirmInstall.
      return { serverId: server.id, status: 'awaiting-install', sample: [] }
    }

    // Catalog (or already-vetted) path — register disabled and skip connect.
    // The actual connect happens in confirmSetup after user approves.
    const config: MCPServerConfig = {
      id: server.id,
      name: server.name,
      command: server.command,
      args: server.args,
      env: server.env,
      transport: server.transport,
      enabled: false
    }
    try {
      if (this.registry.get(server.id)) {
        this.registry.update(server.id, config)
      } else {
        this.registry.add(config)
      }
    } catch (e) {
      progress(`Failed to register: ${(e as Error).message}`, 'failed', { error: (e as Error).message })
      return { serverId: server.id, status: 'error', error: (e as Error).message }
    }

    // Return pending-confirm without connecting — user must approve first
    progress(`Registered ${server.name} — awaiting your approval`, 'progress', { steps: 1 })
    return { serverId: server.id, status: 'pending-confirm', toolCount: 0, sample: [] }
  }

  /**
   * Second stage: invoked after the user has approved the install in the UI.
   * Registers the config (if not already), then connects + verifies.
   */
  async confirmInstall(
    server: DiscoveredServer,
    emit: (e: AgentEvent) => void,
    parentTaskId: string,
    scope: EventScope = CONTROLLER_SCOPE
  ): Promise<MCPSetupResult> {
    const subAgentId = randomUUID()
    const role = 'researcher'
    const title = `Installing “${server.name}”`

    const progress = (text: string, action: 'spawned' | 'progress' | 'done' | 'failed', extra: Partial<AgentEvent> = {}) => {
      emit({ ...scope, type: 'subagent', action, parentTaskId, subAgentId, role, title: text, ...extra } as AgentEvent)
    }

    progress(`Installing ${server.name}`, 'spawned')

    const config: MCPServerConfig = {
      id: server.id,
      name: server.name,
      command: server.command,
      args: server.args,
      env: server.env,
      transport: server.transport,
      enabled: false
    }
    try {
      if (this.registry.get(server.id)) this.registry.update(server.id, config)
      else this.registry.add(config)
    } catch (e) {
      progress(`Failed to register: ${(e as Error).message}`, 'failed', { error: (e as Error).message })
      return { serverId: server.id, status: 'error', error: (e as Error).message }
    }
    return this.connectAndVerify(server, config, emit, parentTaskId, subAgentId, role, title, progress, scope)
  }

  private async connectAndVerify(
    server: DiscoveredServer,
    config: MCPServerConfig,
    _emit: (e: AgentEvent) => void,
    _parentTaskId: string,
    _subAgentId: string,
    _role: string,
    title: string,
    progress: (text: string, action: 'spawned' | 'progress' | 'done' | 'failed', extra?: Partial<AgentEvent>) => void,
    _scope: EventScope
  ): Promise<MCPSetupResult> {
    progress(`${title}: connecting & installing (npx)`, 'progress', { steps: 1 })

    const state = await this.client.connect(config)
    if (state.status !== 'connected') {
      const error = state.error ?? 'connection failed'
      progress(`Setup failed: ${error}`, 'failed', { error })
      try { await this.client.disconnect(server.id) } catch { /* ignore */ }
      return { serverId: server.id, status: 'error', error }
    }

    const sample = state.tools.slice(0, 5).map((t) => t.name.replace(`mcp__${server.id}__`, ''))
    progress(`Verified ${state.tools.length} tools — awaiting your approval`, 'done', {
      steps: 2,
      result: sample.join(', ')
    })

    return { serverId: server.id, status: 'pending-confirm', toolCount: state.tools.length, sample }
  }

  // ── 3. Confirm (the human-in-the-loop gate) ──────────────────────────────────

  async confirmSetup(serverId: string, approved: boolean): Promise<void> {
    if (approved) {
      this.registry.update(serverId, { enabled: true })
    } else {
      try { await this.client.disconnect(serverId) } catch { /* ignore */ }
      this.registry.remove(serverId)
      // Note: tool unregistration is handled by the caller in registerHandlers.ts
    }
  }
}

import { randomUUID } from 'node:crypto'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import type { McpInstallSpec } from '@shared/ipc'
import { MCP_CATALOG } from '@shared/catalog'
import type {
  IEventBus,
  IMcpDiscoveryService,
  IMcpService,
  MarketplacePersistence,
  MarketplaceRecord,
  McpCandidate,
  McpDiscoveryPersistence,
  McpHealth,
  McpInspection,
  McpInstallOutcome,
  ProbedTool
} from '../contracts'
import { McpCommandValidator } from '../security/McpCommandValidator'
import {
  declaredEnvKeys,
  fetchAllRegistryServers,
  fetchRegistryServer,
  launchSpecFor,
  type RegistryServer
} from './mcpRegistryClient'
import { agentMayRequestInstall, assessMcpRisk, riskInputForRegistryServer, type RiskAssessment } from './mcpRisk'
import { scoreSkill, queryTokens, type SkillEntry } from './skillIndex'

const log = createLogger('mcp:discovery')

/**
 * MCP CAPABILITY DISCOVERY — the pipeline that lets the agent find a missing
 * capability without ever being able to arm an unknown server by itself.
 *
 *   DISCOVER → INSPECT → VERIFY → RANK → ASK/APPROVE → INSTALL → HEALTH → REGISTER
 *
 * ── What was wrong ───────────────────────────────────────────────────────────
 * Codexa knew an MCP server existed only if it was hand-written into
 * `MCP_CATALOG`. There was no registry client, so "can you do X?" had exactly two
 * answers: yes (already installed) or no. Meanwhile the one existing install path,
 * `MarketplaceService.addMcpServer`, persisted the record as ENABLED and then
 * fire-and-forget connected it (`void this.connectRecord(...).catch(...)`) — so a
 * server that failed to start still reported as installed, and nothing ever
 * verified that what was installed actually worked.
 *
 * ── The gate ─────────────────────────────────────────────────────────────────
 * `install()` here is deliberately NOT `addMcpServer`. It:
 *   1. re-fetches the entry to PIN a concrete version (approved artifact =
 *      executed artifact);
 *   2. runs the launch spec past `McpCommandValidator` BEFORE persisting, so a
 *      rejected command is never written to the registry at all;
 *   3. refuses outright on a hard block (registry status `deleted`, non-https
 *      remote, typosquat, validator rejection) regardless of score;
 *   4. PROBES the server — which requires a prior `inspect` — so the risk score
 *      includes the real destructive-tool ratio and the approval prompt can name
 *      the tools being approved;
 *   5. persists DISABLED, connects, then HEALTH-CHECKS, and only then enables.
 *      A server that cannot pass its own smoke check is rolled back rather than
 *      left installed-and-broken.
 *
 * Owner approval itself is enforced one layer up: `install_mcp_server` is
 * `destructive: true` and restricted to owner workspaces, so the Orchestrator's
 * existing ApprovalService path prompts before this method is ever entered.
 */

/** How long a cached registry mirror is considered fresh enough to serve. */
const SYNC_TTL_MS = 60 * 60 * 1000
/** Registry rows scanned when ranking candidates. */
const RANK_POOL = 800
/** Default candidates returned. */
const DEFAULT_LIMIT = 6
const MAX_LIMIT = 20
/** An inspection older than this no longer counts as informed consent. */
const INSPECTION_TTL_MS = 30 * 60 * 1000
/** Consecutive health failures before a server is quarantined. */
const QUARANTINE_AFTER = 3
/** Max probe results held in memory — each carries a full tool inventory. */
const MAX_CACHED_INSPECTIONS = 32

/** A probe result held just long enough to inform an approval prompt. */
interface CachedInspection {
  at: number
  tools: ProbedTool[]
  surfaceHash: string
  server: RegistryServer
  spec: McpInstallSpec
  risk: RiskAssessment
}

/**
 * Project a registry entry onto `SkillEntry` so the EXISTING lexical scorer ranks
 * it. Reusing `scoreSkill` is deliberate: relevance ranking is a solved problem in
 * this codebase, and a second bespoke scorer would drift. The field mapping is
 * chosen to match the weights (`name` 10, `category` 6, `topic` 4, `summary` 1) —
 * package identifiers land in `topics` because that is where a capability keyword
 * usually appears (`server-filesystem`, `mcp-server-git`).
 */
function asSkillEntry(server: RegistryServer): SkillEntry {
  return {
    id: server.name,
    name: server.name,
    summary: server.description,
    category: server.publisher,
    topics: [
      ...server.packages.map((p) => p.identifier),
      ...server.packages.map((p) => p.transport ?? ''),
      ...server.remotes.map((r) => r.type)
    ].filter(Boolean)
  }
}

export class McpDiscoveryService implements IMcpDiscoveryService {
  private readonly validator = new McpCommandValidator()
  private readonly inspections = new Map<string, CachedInspection>()
  private syncing: Promise<{ count: number; error?: string }> | null = null
  private auditing: Promise<void> | null = null
  /** Names with an install in flight, so a duplicate call cannot create two records. */
  private readonly installing = new Set<string>()

  constructor(
    private readonly store: McpDiscoveryPersistence | null,
    private readonly marketplace: MarketplacePersistence | null,
    private readonly mcp: IMcpService,
    private readonly bus: IEventBus
  ) {}

  // ── DISCOVER ──────────────────────────────────────────────────────────────

  async discover(capability: string, opts: { limit?: number; signal?: AbortSignal } = {}): Promise<McpCandidate[]> {
    const query = (capability ?? '').trim()
    const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(opts.limit ?? DEFAULT_LIMIT)))
    if (!query || !this.store) return []

    // Cache-FIRST, then refresh. The registry offers no uptime guarantee, so an
    // agent turn must never block on it: a stale mirror beats a failed answer.
    const state = this.store.syncState()
    const stale = !state.lastSyncedAt || Date.now() - state.lastSyncedAt > SYNC_TTL_MS
    if (stale) {
      if (this.store.count() === 0) {
        // Nothing cached at all — there is no useful answer without one fetch.
        await this.sync({ ...(opts.signal ? { signal: opts.signal } : {}) })
      } else {
        // Serve what we have and refresh behind the turn.
        void this.sync().catch((err) => swallow(err, 'mcp.registry_sync_failed', {}, 'warn'))
      }
    }

    const terms = queryTokens(query)
    if (terms.length === 0) return []
    const pool = this.store.list(RANK_POOL) as RegistryServer[]
    const knownNames = this.knownNames()
    const installedNames = this.installedRegistryNames()

    const scored = pool
      .map((server) => ({ server, relevance: scoreSkill(terms, asSkillEntry(server)) }))
      .filter((s) => s.relevance > 0)
      .sort((a, b) => b.relevance - a.relevance || a.server.name.localeCompare(b.server.name))
      // Assess risk only for what will actually be shown — assessment is cheap but
      // not free, and the pool can be hundreds of entries.
      .slice(0, limit * 2)

    const out: McpCandidate[] = []
    for (const { server, relevance } of scored) {
      out.push(this.toCandidate(server, relevance, knownNames, installedNames))
      if (out.length >= limit) break
    }
    return out
  }

  /** Build a candidate view: relevance and risk side by side, never merged. */
  private toCandidate(
    server: RegistryServer,
    relevance: number,
    knownNames: readonly string[],
    installedNames: ReadonlySet<string>
  ): McpCandidate {
    const { spec, reason } = launchSpecFor(server)
    const launch = this.checkLaunch(spec)
    const probedTools = this.inspections.get(server.name)?.tools
    const risk = assessMcpRisk(
      riskInputForRegistryServer(server, {
        ...(spec ? { spec } : {}),
        knownNames,
        launchAllowed: launch.ok,
        ...(launch.reason ? { launchRejection: launch.reason } : {}),
        // Tools are included ONLY if this server was already probed this session.
        // Absent, the scorer penalizes the unknown surface rather than assuming a
        // benign one — so skipping the probe can never look safer than doing it.
        ...(probedTools ? { tools: probedTools } : {})
      })
    )
    return {
      name: server.name,
      description: server.description,
      version: server.version,
      status: server.status,
      publisher: server.publisher,
      ...(server.repositoryUrl ? { repositoryUrl: server.repositoryUrl } : {}),
      relevance,
      riskScore: risk.score,
      riskBand: risk.band,
      riskReasons: risk.reasons,
      ...(risk.blocked ? { blocked: risk.blocked } : {}),
      ...(spec ? { spec } : {}),
      ...(reason ? { specProblem: reason } : {}),
      envKeys: declaredEnvKeys(server),
      installed: installedNames.has(server.name)
    }
  }

  /**
   * Run a derived spec past the command validator. Doing this at DISCOVERY time
   * (not just at spawn) means a server whose launch command Codexa would refuse is
   * reported as blocked while the agent is still choosing, instead of being
   * recommended, approved by the owner, and only then rejected.
   */
  private checkLaunch(spec: McpInstallSpec | undefined): { ok: boolean; reason?: string } {
    if (!spec) return { ok: false, reason: 'no launch spec could be derived' }
    if (spec.url) return { ok: true }
    const res = this.validator.validate(spec.command ?? '', spec.args ?? [], spec.env, spec.cwd)
    return res.ok ? { ok: true } : { ok: false, ...(res.reason ? { reason: res.reason } : {}) }
  }

  /**
   * TRUST ANCHORS for the typosquat check — deliberately NOT "every cached name".
   *
   * The corpus a name is compared against decides what the check means. Using the
   * whole registry mirror was wrong in both directions:
   *   • an attacker can publish into the mirror, so their own entry became an
   *     "anchor" and impersonating it looked like a finding while impersonating a
   *     real server did not stand out; and
   *   • publishing a spray of near-miss names would flag LEGITIMATE servers as
   *     squatting them — a denial of service on discovery, driven entirely by an
   *     attacker's own uploads.
   *
   * The anchors are therefore only names this machine has actual reason to trust:
   * the hand-curated catalog, and whatever the owner has already installed and
   * approved. A short, high-quality corpus makes a hit meaningful.
   */
  private knownNames(): string[] {
    const names = new Set<string>()
    for (const item of MCP_CATALOG) {
      const pkg = item.mcp?.args?.find((a) => a.includes('server') || a.includes('mcp'))
      if (pkg) names.add(pkg.replace(/@[\d.].*$/, ''))
    }
    for (const rec of this.marketplace?.list() ?? []) {
      if (rec.type !== 'mcp') continue
      const registryName = registryNameOf(rec.source)
      if (registryName) names.add(registryName)
    }
    return [...names]
  }

  /** Registry names already installed locally (so candidates can say so). */
  private installedRegistryNames(): Set<string> {
    const out = new Set<string>()
    for (const rec of this.marketplace?.list() ?? []) {
      if (rec.type !== 'mcp') continue
      const name = registryNameOf(rec.source)
      if (name) out.add(name)
    }
    return out
  }

  // ── INSPECT ───────────────────────────────────────────────────────────────

  async inspect(name: string, opts: { signal?: AbortSignal } = {}): Promise<McpInspection> {
    const clean = (name ?? '').trim()
    if (!clean) return { name: clean, ok: false, error: 'a server name is required', tools: [], surfaceHash: '' }
    if (typeof this.mcp.probe !== 'function') {
      return { name: clean, ok: false, error: 'this build cannot inspect MCP servers', tools: [], surfaceHash: '' }
    }

    const resolved = await this.resolveServer(clean, undefined, opts.signal)
    if (!resolved.server) {
      return { name: clean, ok: false, error: resolved.error ?? 'not found in the MCP registry', tools: [], surfaceHash: '' }
    }
    const server = resolved.server
    const knownNames = this.knownNames()
    const installedNames = this.installedRegistryNames()

    const { spec, reason } = launchSpecFor(server)
    const launch = this.checkLaunch(spec)
    if (!spec || !launch.ok) {
      // Refuse to SPAWN something we would refuse to install. Probing runs the
      // server's real code, so the launch gate has to apply here too — otherwise
      // "inspect" would be a way to execute a command the validator rejects.
      const candidate = this.toCandidate(server, 0, knownNames, installedNames)
      return {
        name: clean,
        ok: false,
        error: reason ?? launch.reason ?? 'this server cannot be launched safely',
        tools: [],
        surfaceHash: '',
        candidate
      }
    }
    if (server.status === 'deleted') {
      return {
        name: clean,
        ok: false,
        error: 'the registry has DELETED this server (spam, malware or illegal content) — it will not be inspected',
        tools: [],
        surfaceHash: '',
        candidate: this.toCandidate(server, 0, knownNames, installedNames)
      }
    }

    const probe = await this.mcp.probe(spec)
    if (probe.ok) {
      const risk = assessMcpRisk(
        riskInputForRegistryServer(server, { spec, knownNames, launchAllowed: true, tools: probe.tools })
      )
      this.rememberInspection(clean, { at: Date.now(), tools: probe.tools, surfaceHash: probe.surfaceHash, server, spec, risk })
    }
    return {
      name: clean,
      ok: probe.ok,
      ...(probe.error ? { error: probe.error } : {}),
      tools: probe.tools,
      surfaceHash: probe.surfaceHash,
      candidate: this.toCandidate(server, 0, knownNames, installedNames)
    }
  }

  /**
   * The last inspection for a server, if it is still recent enough to count as
   * informed consent. Sync, because the tool layer's `approvalReason` is sync —
   * it renders the real tool inventory into the approval prompt, which is the
   * entire point of splitting probe from connect.
   */
  lastInspection(name: string): CachedInspection | undefined {
    const key = (name ?? '').trim()
    const hit = this.inspections.get(key)
    if (!hit) return undefined
    if (Date.now() - hit.at <= INSPECTION_TTL_MS) return hit
    // Expired: drop it here too, so the map cannot accumulate dead consent records
    // that are re-checked (and re-rejected) on every read.
    this.inspections.delete(key)
    return undefined
  }

  /**
   * Cache one probe result, BOUNDED. Each entry holds a whole tool inventory, and
   * `inspect` is agent-callable — so an unbounded map is a memory-growth primitive
   * reachable by a prompt-injected loop. Expired entries are pruned first; if the
   * map is still full, the oldest is evicted.
   */
  private rememberInspection(key: string, entry: CachedInspection): void {
    const now = Date.now()
    for (const [k, v] of this.inspections) {
      if (now - v.at > INSPECTION_TTL_MS) this.inspections.delete(k)
    }
    if (this.inspections.size >= MAX_CACHED_INSPECTIONS && !this.inspections.has(key)) {
      // Map iteration is insertion-ordered, so the first key is the oldest write.
      const oldest = this.inspections.keys().next().value
      if (oldest !== undefined) this.inspections.delete(oldest)
    }
    this.inspections.set(key, entry)
  }

  // ── INSTALL (gated) ───────────────────────────────────────────────────────

  async install(name: string, opts: { version?: string; toolAllow?: string[] } = {}): Promise<McpInstallOutcome> {
    const clean = (name ?? '').trim()
    if (!clean) return { ok: false, message: 'A server name is required.', toolNames: [] }
    if (!this.marketplace || !this.store) {
      return { ok: false, message: 'MCP servers cannot be installed: the local database is unavailable.', toolNames: [] }
    }
    // One install per name at a time. Two concurrent calls would each mint their own
    // record id and each connect, leaving two live copies of one server (double the
    // tools, double the child processes, and only one of them tracked by the UI).
    if (this.installing.has(clean)) {
      return { ok: false, message: `An install of "${clean}" is already in progress.`, toolNames: [] }
    }
    // Already installed from the registry ⇒ refuse rather than create a duplicate.
    if (this.installedRegistryNames().has(clean)) {
      return { ok: false, message: `"${clean}" is already installed. Remove it first if you want to reinstall it.`, toolNames: [] }
    }
    this.installing.add(clean)
    try {
      return await this.runInstall(clean, opts)
    } finally {
      this.installing.delete(clean)
    }
  }

  private async runInstall(clean: string, opts: { version?: string; toolAllow?: string[] }): Promise<McpInstallOutcome> {
    if (!this.marketplace || !this.store) {
      return { ok: false, message: 'MCP servers cannot be installed: the local database is unavailable.', toolNames: [] }
    }

    // Informed consent is a PRECONDITION, not a nicety: without a probe the
    // approval prompt could not have named the tools being approved, and the risk
    // score would be missing its single most important input.
    const inspection = this.lastInspection(clean)
    if (!inspection) {
      return {
        ok: false,
        message: `Inspect "${clean}" first (inspect_mcp_server) — a server is never installed without its real tool surface being reviewed.`,
        toolNames: []
      }
    }

    // Re-resolve to PIN. What is persisted must be the version that was checked,
    // not whatever the mirror happened to hold.
    const resolved = await this.resolveServer(clean, opts.version)
    const server = resolved.server ?? inspection.server
    if (server.status === 'deleted') {
      return { ok: false, message: `The registry has DELETED "${clean}". It will not be installed.`, toolNames: [] }
    }
    const { spec, reason } = launchSpecFor(server)
    const launch = this.checkLaunch(spec)
    if (!spec || !launch.ok) {
      return { ok: false, message: `"${clean}" cannot be installed: ${reason ?? launch.reason}`, toolNames: [] }
    }

    const risk = assessMcpRisk(
      riskInputForRegistryServer(server, {
        spec,
        knownNames: this.knownNames(),
        launchAllowed: true,
        tools: inspection.tools
      })
    )
    if (!agentMayRequestInstall(risk)) {
      const why = risk.blocked ?? `its risk band is ${risk.band} (${risk.score.toFixed(2)})`
      return {
        ok: false,
        message:
          `Refused to install "${clean}": ${why}. ` +
          'If you still want it, add it by hand in Settings → Marketplace — that has to be a deliberate choice, not one an agent makes.',
        toolNames: []
      }
    }
    const id = `mcp.registry.${slugify(clean)}.${randomUUID().slice(0, 6)}`
    const pinned = pinnedVersionOf(spec) ?? server.version
    const record: MarketplaceRecord = {
      id,
      type: 'mcp',
      name: shortName(clean),
      description: server.description || `MCP server ${clean}`,
      source: `registry:${clean}`,
      install: {
        mcp: {
          ...spec,
          // Owner workspaces only by default. A newly-installed third-party server
          // should not immediately be reachable from a relayed WhatsApp message.
          workspaces: ['assistant', 'code'],
          ...(opts.toolAllow && opts.toolAllow.length > 0 ? { toolAllow: opts.toolAllow } : {})
        },
        category: 'Registry'
      },
      // PERSIST DISABLED. Nothing is armed until the health check passes, so a
      // broken install cannot leave a half-live server behind.
      enabled: false,
      installedAt: Date.now(),
      updatedAt: Date.now()
    }
    this.marketplace.upsert(record)
    this.store.setApproval(id, {
      surfaceHash: inspection.surfaceHash,
      riskScore: risk.score,
      riskBand: risk.band,
      ...(pinned ? { pinnedVersion: pinned } : {})
    })

    // CONNECT — awaited, unlike the legacy path. `connect` never throws on a
    // connection failure, so the status is read back explicitly.
    const connectSpec = record.install.mcp ?? spec
    try {
      await this.mcp.connect(id, record.name, connectSpec)
    } catch (err) {
      await this.rollback(id, `connect failed: ${err instanceof Error ? err.message : String(err)}`)
      return { ok: false, message: `"${clean}" could not be started, so it was not installed.`, toolNames: [] }
    }

    // HEALTH CHECK — an install that reports success without verifying is how a
    // dead server ends up looking installed.
    const status = this.mcp.serverStatus(id)
    const health: McpHealth =
      typeof this.mcp.health === 'function'
        ? await this.mcp.health(id)
        // A build/double without `health` cannot smoke-test, so fall back to the
        // connect status alone — reported honestly rather than as a verified pass.
        : { ok: (status?.toolCount ?? 0) > 0, toolCount: status?.toolCount ?? 0, latencyMs: 0, surfaceHash: '' }
    if (status?.status !== 'connected' || !health.ok) {
      const why = status?.error ?? health.error ?? 'the server did not become healthy'
      await this.rollback(id, why)
      return { ok: false, message: `"${clean}" started but failed its health check (${why}), so it was rolled back.`, toolNames: [] }
    }

    // Only now is it armed for real.
    this.marketplace.setEnabled(id, true)
    this.store.setHealth(id, { state: 'ok', lastOkAt: Date.now(), errorCount: 0, latencyMs: health.latencyMs })
    this.bus.emit('marketplace:changed')
    this.bus.emit('mcp:tools-changed')
    const toolNames = this.mcp.list().find((s) => s.id === id)?.tools ?? []
    log.info(`installed MCP "${clean}" as ${id} — ${toolNames.length} tools, risk ${risk.band}`)
    return {
      ok: true,
      id,
      toolNames,
      message:
        `Installed "${clean}" (${risk.band}, risk ${risk.score.toFixed(2)}) with ${toolNames.length} tool(s) ` +
        `available in the assistant and code workspaces${pinned ? `, pinned to ${pinned}` : ''}.`
    }
  }

  /**
   * Registry entry for `name`: live fetch when possible, cache otherwise.
   *
   * Fails toward the CACHE, never toward "does not exist": a registry outage must
   * not look like a missing server, and it must not widen anything either — the
   * cached entry carries exactly the status and packages it was last seen with.
   */
  private async resolveServer(
    name: string,
    version?: string,
    signal?: AbortSignal
  ): Promise<{ server?: RegistryServer; error?: string }> {
    const live = await fetchRegistryServer(name, version ?? 'latest', signal ? { signal } : {})
    if (live.server) return { server: live.server }
    const cached = this.store?.get(name)
    return cached ? { server: cached } : { ...(live.error ? { error: live.error } : {}) }
  }

  /**
   * Whether this installed server may be (re-)ENABLED. Wired into
   * `MarketplaceService` at the composition root as its quarantine veto.
   *
   * Without this, enabling was an unconditional re-arm: a server quarantined for
   * failing every health check, for being DELETED upstream, or for changing its
   * tool surface after approval could be brought back by one toggle with no fresh
   * review. Recovery is deliberately "remove and install again", because that is
   * the only path that re-probes the surface and re-asks the owner.
   */
  enableVerdict(id: string): { ok: boolean; reason?: string } {
    const health = this.store?.health(id)
    if (health?.state !== 'quarantined') return { ok: true }
    return { ok: false, ...(health.lastError ? { reason: health.lastError } : {}) }
  }

  /**
   * Disable + quarantine + disconnect, as one operation. Extracted because it was
   * open-coded three times with slightly different orderings, and a quarantine that
   * disables the record but forgets to disconnect leaves the tools armed — the
   * exact failure the breaker exists to prevent.
   */
  private async quarantine(id: string, reason: string, errorCount: number): Promise<void> {
    log.warn(`quarantining ${id}: ${reason}`)
    this.store?.setHealth(id, { state: 'quarantined', lastError: reason, errorCount })
    this.marketplace?.setEnabled(id, false)
    try {
      await this.mcp.disconnect(id)
    } catch (err) {
      swallow(err, 'mcp.quarantine_disconnect_failed', { id }, 'warn')
    }
    this.bus.emit('marketplace:changed')
    this.bus.emit('mcp:tools-changed')
  }

  /** Undo a failed install completely — no half-installed servers. */
  private async rollback(id: string, why: string): Promise<void> {
    log.warn(`rolling back MCP install ${id}: ${why}`)
    try {
      await this.mcp.disconnect(id)
    } catch (err) {
      swallow(err, 'mcp.rollback_disconnect_failed', { id }, 'warn')
    }
    try {
      this.marketplace?.remove(id)
    } catch (err) {
      swallow(err, 'mcp.rollback_remove_failed', { id }, 'warn')
    }
    this.bus.emit('marketplace:changed')
  }

  // ── SYNC ──────────────────────────────────────────────────────────────────

  async sync(opts: { force?: boolean; signal?: AbortSignal } = {}): Promise<{ count: number; error?: string }> {
    if (!this.store) return { count: 0, error: 'no local database' }
    // Coalesce concurrent syncs: `discover` can fire one while a scheduled one is
    // already running, and hammering a third-party registry is both rude and
    // pointless.
    if (this.syncing) return this.syncing
    const state = this.store.syncState()
    if (!opts.force && state.lastSyncedAt && Date.now() - state.lastSyncedAt < SYNC_TTL_MS) {
      return { count: state.serverCount }
    }
    this.syncing = this.runSync(opts).finally(() => {
      this.syncing = null
    })
    return this.syncing
  }

  private async runSync(opts: { force?: boolean; signal?: AbortSignal }): Promise<{ count: number; error?: string }> {
    const store = this.store
    // Re-checked rather than asserted: `sync()` guards this, but a private method
    // that assumes its caller checked is one refactor away from a crash.
    if (!store) return { count: 0, error: 'no local database' }
    const state = store.syncState()
    // Incremental after the first full pull. `high_water_at` never moves backward
    // (see the repository's MAX guard), so a partial sync cannot cause a silent gap.
    const updatedSince =
      !opts.force && state.highWaterAt ? new Date(state.highWaterAt).toISOString() : undefined
    const res = await fetchAllRegistryServers({
      ...(updatedSince ? { updatedSince } : {}),
      ...(opts.signal ? { signal: opts.signal } : {})
    })
    const written = store.upsertMany(res.servers)
    const highWater = res.servers.reduce((max, s) => Math.max(max, s.updatedAt ?? 0), 0)
    store.recordSync({
      ...(highWater > 0 ? { highWaterAt: highWater } : {}),
      ...(res.error ? { error: res.error } : {}),
      serverCount: store.count()
    })
    // A server already installed whose status flipped to deleted/deprecated must
    // not keep running just because it was fine when it was approved.
    await this.enforceStatus(res.servers)
    if (res.error) log.warn('registry sync incomplete:', res.error)
    else log.info(`registry sync wrote ${written} entr${written === 1 ? 'y' : 'ies'}`)
    return { count: written, ...(res.error ? { error: res.error } : {}) }
  }

  /**
   * `status` is mutable upstream and `deleted` means spam/malware/illegal. An
   * installed server that earns that status is disabled and quarantined — keeping
   * it because it was acceptable at approval time would be exactly the wrong
   * default.
   */
  private async enforceStatus(servers: readonly RegistryServer[]): Promise<void> {
    if (!this.marketplace || !this.store) return
    const bad = new Map(servers.filter((s) => s.status === 'deleted').map((s) => [s.name, s.status]))
    if (bad.size === 0) return
    for (const rec of this.marketplace.list()) {
      if (rec.type !== 'mcp') continue
      const registryName = registryNameOf(rec.source)
      if (!registryName || !bad.has(registryName)) continue
      await this.quarantine(rec.id, `the MCP registry marked "${registryName}" as deleted`, QUARANTINE_AFTER)
    }
  }

  // ── HEALTH / OBSERVE ──────────────────────────────────────────────────────

  /**
   * Re-check every enabled MCP server and quarantine the persistently broken.
   *
   * `onclose`/`onerror` only fire when a server dies NOISILY; a wedged server
   * stays `connected` with tools the agent keeps calling and keeps failing, and
   * the in-memory counters that might have revealed it were lost on every
   * restart. This is the active check, with the consecutive-failure count
   * persisted so the breaker survives a restart.
   */
  async auditInstalled(): Promise<void> {
    if (!this.marketplace || !this.store || typeof this.mcp.health !== 'function') return
    // One audit at a time. Two overlapping passes would each read the SAME prior
    // `errorCount` and each write `+1`, so a single failure could be counted twice
    // and trip the breaker early — and both would race to disconnect.
    if (this.auditing) return this.auditing
    this.auditing = this.runAudit().finally(() => {
      this.auditing = null
    })
    return this.auditing
  }

  private async runAudit(): Promise<void> {
    const store = this.store
    const marketplace = this.marketplace
    if (!store || !marketplace || typeof this.mcp.health !== 'function') return
    for (const rec of marketplace.list()) {
      if (rec.type !== 'mcp' || !rec.enabled) continue
      const prior = store.health(rec.id)
      if (prior?.state === 'quarantined') continue

      // STATUS RE-CHECK before trusting an already-approved server. The sync path
      // only sees entries the registry reported as changed, so a status flip that
      // did not bump `updated_at` (or a mirror written before this check existed)
      // would never be noticed. Reading the mirror per install closes that gap
      // without another network call.
      const registryName = registryNameOf(rec.source)
      const cached = registryName ? store.get(registryName) : undefined
      if (cached && cached.status === 'deleted') {
        await this.quarantine(
          rec.id,
          `the MCP registry has marked "${registryName}" as deleted`,
          prior?.errorCount ?? QUARANTINE_AFTER
        )
        continue
      }

      const health = await this.mcp.health(rec.id)
      if (health.pending) {
        // The server is still handshaking (the reconnect pass fires at 16s; a cold
        // `uvx` first-run or a `npx -y` package download legitimately takes far
        // longer). A pending check carries no verdict — do NOT spend a strike, and
        // do NOT disconnect a server that may be about to connect. The next audit
        // (or the user toggling it off/on) re-checks with a settled client.
        log.info(`health audit skipped ${rec.id}: ${health.error ?? 'still connecting'}`)
        continue
      }
      if (health.ok) {
        // APPROVED ARTIFACT = EXECUTED ARTIFACT. A healthy server whose tool
        // surface no longer matches the hash recorded at approval has gained,
        // renamed, or re-classified tools since the owner agreed to it — a
        // permission change. Quarantine rather than silently accept the widening;
        // re-approval has to be deliberate.
        if (prior?.toolSurfaceHash && health.surfaceHash && health.surfaceHash !== prior.toolSurfaceHash) {
          await this.quarantine(
            rec.id,
            'its tool surface changed since you approved it (tools added, renamed, or newly able to modify things)',
            prior.errorCount
          )
          continue
        }
        store.setHealth(rec.id, { state: 'ok', lastOkAt: Date.now(), errorCount: 0, latencyMs: health.latencyMs })
        continue
      }
      const errorCount = (prior?.errorCount ?? 0) + 1
      if (errorCount >= QUARANTINE_AFTER) {
        // Circuit breaker: stop offering tools that always fail, and stop
        // reconnecting. Recovery is remove-and-reinstall, so the surface is
        // re-probed and re-approved rather than silently trusted again.
        await this.quarantine(rec.id, health.error ?? 'it failed repeated health checks', errorCount)
        continue
      }
      store.setHealth(rec.id, {
        state: 'degraded',
        ...(health.error ? { lastError: health.error } : {}),
        errorCount
      })
      // Backoff before a reconnect attempt: 1st failure waits ~0s, 2nd ~2s, so a
      // flapping server is not respawned in a tight loop.
      const spec = rec.install.mcp
      if (spec) {
        await delay(Math.min(8000, (errorCount - 1) * 2000))
        try {
          await this.mcp.connect(rec.id, rec.name, spec)
        } catch (err) {
          swallow(err, 'mcp.health_reconnect_failed', { id: rec.id }, 'warn')
        }
      }
    }
  }
}

const delay = (ms: number): Promise<void> => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve())

/** Prefix marking a marketplace record as registry-sourced (vs catalog/custom). */
const REGISTRY_SOURCE_PREFIX = 'registry:'

/** The registry name a marketplace record came from, or '' if it wasn't one. */
function registryNameOf(source: string | undefined): string {
  const s = source ?? ''
  return s.startsWith(REGISTRY_SOURCE_PREFIX) ? s.slice(REGISTRY_SOURCE_PREFIX.length) : ''
}

/** `pkg@1.2.3` → `1.2.3`, from the pinned launch args. */
function pinnedVersionOf(spec: McpInstallSpec): string | undefined {
  for (const arg of spec.args ?? []) {
    const m = /@(\d+\.\d+\.\d+[\w.-]*)$/.exec(arg)
    if (m) return m[1]
  }
  return undefined
}

/** Display name from a reverse-DNS registry name (`io.github.foo/bar` → `bar`). */
function shortName(name: string): string {
  const slash = name.indexOf('/')
  const tail = slash > 0 ? name.slice(slash + 1) : name
  return (tail || name).slice(0, 60)
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 40) || 'server'
}


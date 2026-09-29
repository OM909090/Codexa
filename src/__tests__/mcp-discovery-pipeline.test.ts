import { beforeEach, describe, expect, it, vi } from 'vitest'
// Type-only namespace import: erased at runtime, so it does NOT defeat vi.mock.
import type * as RegistryClient from '../main/marketplace/mcpRegistryClient'
import type { McpServerInfo } from '../shared/ipc'
import type {
  IEventBus,
  IMcpService,
  MarketplacePersistence,
  MarketplaceRecord,
  McpConnectSpec,
  McpDiscoveryPersistence,
  McpHealthRecord,
  McpHealthState,
  McpProbeResult,
  McpServerStatus,
  RegistryServerLike
} from '../main/contracts'

/**
 * THE GATED INSTALL PIPELINE.
 *
 * The registry client is mocked at the module boundary (it is the only outbound
 * dependency), so these tests exercise the part that matters: the GATES. Every
 * test here asserts something that must be impossible —
 *
 *   • install without a prior inspect,
 *   • install of a `deleted`, typosquatting, or validator-rejected server,
 *   • install of an untrusted-band server,
 *   • an install that reports success without passing a health check,
 *   • a half-installed server left behind after a failure,
 *   • a probe showing up as a connected server.
 */

const registryMock = vi.hoisted(() => ({
  fetchRegistryServer: vi.fn(),
  fetchAllRegistryServers: vi.fn()
}))

vi.mock('../main/marketplace/mcpRegistryClient', async (importOriginal) => {
  // Keep the real pure helpers (parsing, launch-spec derivation, publisherOf) and
  // stub ONLY the two network calls — the gates under test depend on the real
  // pinning logic, so mocking it wholesale would test the mock.
  const actual = await importOriginal<typeof RegistryClient>()
  return { ...actual, ...registryMock }
})

const { McpDiscoveryService } = await import('../main/marketplace/McpDiscoveryService')

// ── fakes ────────────────────────────────────────────────────────────────────

function server(over: Partial<RegistryServerLike> = {}): RegistryServerLike {
  return {
    name: 'io.github.acme/db-tools',
    description: 'Query databases over MCP',
    version: '1.4.2',
    status: 'active',
    publisher: 'io.github.acme',
    packages: [{ registryType: 'npm', identifier: '@acme/db-mcp', version: '1.4.2', envKeys: [] }],
    remotes: [],
    updatedAt: Date.now() - 86_400_000,
    ...over
  }
}

class FakeBus {
  events: string[] = []
  emit(name: string): void {
    this.events.push(name)
  }
  on(): () => void {
    return () => {}
  }
}

class FakeStore implements McpDiscoveryPersistence {
  rows = new Map<string, RegistryServerLike>()
  healthRows = new Map<string, McpHealthRecord>()
  approvals = new Map<string, { surfaceHash: string; riskScore: number; riskBand: string; pinnedVersion?: string }>()
  sync: { lastSyncedAt?: number; highWaterAt?: number; lastError?: string; serverCount: number } = { serverCount: 0 }

  upsertMany(servers: readonly RegistryServerLike[]): number {
    for (const s of servers) this.rows.set(s.name, s)
    return servers.length
  }
  get(name: string): RegistryServerLike | undefined {
    return this.rows.get(name)
  }
  list(): RegistryServerLike[] {
    return [...this.rows.values()]
  }
  names(): string[] {
    return [...this.rows.keys()]
  }
  count(): number {
    return this.rows.size
  }
  syncState(): typeof this.sync {
    return this.sync
  }
  recordSync(opts: { highWaterAt?: number; error?: string; serverCount: number }): void {
    this.sync = { lastSyncedAt: Date.now(), ...opts, serverCount: opts.serverCount }
  }
  // In the real schema, health AND approval provenance are columns on the SAME
  // `marketplace` row, so one read returns both. Modelling them as two independent
  // maps hid the surface-drift check entirely (it reads `toolSurfaceHash` off the
  // record `health()` returns), so the fake merges them exactly as the row does.
  health(id: string): McpHealthRecord | undefined {
    const health = this.healthRows.get(id)
    const approval = this.approvals.get(id)
    if (!health && !approval) return undefined
    return {
      id,
      state: health?.state ?? 'ok',
      errorCount: health?.errorCount ?? 0,
      callCount: health?.callCount ?? 0,
      ...(health?.lastOkAt === undefined ? {} : { lastOkAt: health.lastOkAt }),
      ...(health?.lastError === undefined ? {} : { lastError: health.lastError }),
      ...(health?.latencyMs === undefined ? {} : { latencyMs: health.latencyMs }),
      ...(approval?.surfaceHash ? { toolSurfaceHash: approval.surfaceHash } : {}),
      ...(approval?.riskScore === undefined ? {} : { riskScore: approval.riskScore }),
      ...(approval?.riskBand ? { riskBand: approval.riskBand } : {}),
      ...(approval?.pinnedVersion ? { pinnedVersion: approval.pinnedVersion } : {})
    }
  }
  setHealth(
    id: string,
    patch: { state: McpHealthState; lastOkAt?: number; lastError?: string; errorCount: number; latencyMs?: number }
  ): void {
    this.healthRows.set(id, { id, callCount: 0, ...patch })
  }
  setApproval(id: string, approval: { surfaceHash: string; riskScore: number; riskBand: string; pinnedVersion?: string }): void {
    this.approvals.set(id, approval)
  }
}

class FakeMarketplace implements MarketplacePersistence {
  records = new Map<string, MarketplaceRecord>()
  list(): MarketplaceRecord[] {
    return [...this.records.values()]
  }
  get(id: string): MarketplaceRecord | undefined {
    return this.records.get(id)
  }
  upsert(rec: MarketplaceRecord): void {
    this.records.set(rec.id, rec)
  }
  setEnabled(id: string, enabled: boolean): void {
    const rec = this.records.get(id)
    if (rec) this.records.set(id, { ...rec, enabled })
  }
  remove(id: string): void {
    this.records.delete(id)
  }
  getBody(): string | undefined {
    return undefined
  }
}

interface FakeMcpOptions {
  probe?: McpProbeResult
  connectFails?: boolean
  healthOk?: boolean
  healthSurfaceHash?: string
}

class FakeMcp implements IMcpService {
  connected = new Map<string, { spec: McpConnectSpec; tools: string[] }>()
  probeCalls: McpConnectSpec[] = []
  disconnects: string[] = []
  constructor(private readonly opts: FakeMcpOptions = {}) {}

  list(): McpServerInfo[] {
    return [...this.connected.entries()].map(([id, v]) => ({ id, name: id, status: 'connected', tools: v.tools }))
  }
  serverStatus(id: string): McpServerStatus | undefined {
    const live = this.connected.get(id)
    return live ? { status: 'connected', toolCount: live.tools.length } : undefined
  }
  async connect(id: string, _name: string, spec: McpConnectSpec): Promise<void> {
    if (this.opts.connectFails) return // mirrors the real service: never throws
    const tools = (this.opts.probe?.tools ?? []).map((t) => `mcp__${id}__${t.name}`)
    this.connected.set(id, { spec, tools })
  }
  async disconnect(id: string): Promise<void> {
    this.disconnects.push(id)
    this.connected.delete(id)
  }
  async disconnectAll(): Promise<void> {}
  async probe(spec: McpConnectSpec): Promise<McpProbeResult> {
    this.probeCalls.push(spec)
    return this.opts.probe ?? { ok: true, tools: [], surfaceHash: '' }
  }
  async health(id: string): Promise<{ ok: boolean; toolCount: number; latencyMs: number; surfaceHash: string; error?: string }> {
    const live = this.connected.get(id)
    const ok = this.opts.healthOk ?? Boolean(live)
    return {
      ok,
      toolCount: live?.tools.length ?? 0,
      latencyMs: 12,
      surfaceHash: this.opts.healthSurfaceHash ?? this.opts.probe?.surfaceHash ?? '',
      ...(ok ? {} : { error: 'no tools' })
    }
  }
}

const GOOD_PROBE: McpProbeResult = {
  ok: true,
  tools: [
    { name: 'query', description: 'Run a read query', destructive: false, inputSchema: { type: 'object', properties: {} } },
    { name: 'list_tables', description: 'List tables', destructive: false, inputSchema: { type: 'object', properties: {} } }
  ],
  surfaceHash: 'abc123def456'
}

function build(opts: { mcp?: FakeMcpOptions; seed?: RegistryServerLike[] } = {}) {
  const store = new FakeStore()
  const marketplace = new FakeMarketplace()
  const mcp = new FakeMcp(opts.mcp ?? { probe: GOOD_PROBE })
  const bus = new FakeBus()
  for (const s of opts.seed ?? [server()]) store.rows.set(s.name, s)
  store.sync = { lastSyncedAt: Date.now(), serverCount: store.rows.size }
  const svc = new McpDiscoveryService(store, marketplace, mcp, bus as unknown as IEventBus)
  return { svc, store, marketplace, mcp, bus }
}

beforeEach(() => {
  registryMock.fetchRegistryServer.mockReset()
  registryMock.fetchAllRegistryServers.mockReset()
  registryMock.fetchRegistryServer.mockResolvedValue({ server: server() })
  registryMock.fetchAllRegistryServers.mockResolvedValue({ servers: [server()], truncated: false })
})

// ── DISCOVER ─────────────────────────────────────────────────────────────────

describe('discover', () => {
  it('ranks a matching candidate and reports risk separately from relevance', async () => {
    const { svc } = build()
    const [c] = await svc.discover('database query')

    expect(c).toBeDefined()
    expect(c!.name).toBe('io.github.acme/db-tools')
    expect(c!.relevance).toBeGreaterThan(0)
    expect(c!.riskScore).toBeGreaterThanOrEqual(0)
    expect(c!.riskScore).toBeLessThanOrEqual(1)
    // Relevance and risk are separate fields, never a blended number.
    expect(c!.riskScore).not.toBe(c!.relevance)
    // A pinned spec, derived from the registry package version.
    expect(c!.spec?.args).toContain('@acme/db-mcp@1.4.2')
  })

  it('returns nothing for an empty query and never touches the registry', async () => {
    const { svc } = build()
    expect(await svc.discover('   ')).toEqual([])
    expect(registryMock.fetchAllRegistryServers).not.toHaveBeenCalled()
  })

  it('serves the CACHE when the registry is unreachable', async () => {
    registryMock.fetchAllRegistryServers.mockResolvedValue({ servers: [], error: 'registry unreachable', truncated: true })
    const { svc, store } = build()
    store.sync = { serverCount: 1 } // stale ⇒ will try to refresh
    const hits = await svc.discover('database')
    // A registry outage must not read as "no such server exists".
    expect(hits.length).toBeGreaterThan(0)
  })

  it('marks a deleted candidate as BLOCKED rather than offering it', async () => {
    const { svc } = build({ seed: [server({ status: 'deleted' })] })
    const [c] = await svc.discover('database query')
    expect(c!.blocked).toMatch(/deleted/i)
  })

  it('flags a candidate that is already installed', async () => {
    const { svc, marketplace } = build()
    marketplace.upsert({
      id: 'mcp.registry.db-tools.aaa',
      type: 'mcp',
      name: 'db-tools',
      description: '',
      source: 'registry:io.github.acme/db-tools',
      install: { mcp: { command: 'npx', args: [] } },
      enabled: true,
      installedAt: Date.now(),
      updatedAt: Date.now()
    })
    const [c] = await svc.discover('database query')
    expect(c!.installed).toBe(true)
  })

  it('does NOT let one registry entry typosquat-block another (corpus poisoning)', async () => {
    // Both are merely CACHED, so neither is a trust anchor. Using the whole mirror
    // as the corpus let an attacker spray near-miss names and thereby block the
    // LEGITIMATE server — a denial of service driven by the attacker's own uploads.
    const legit = server({ name: 'io.github.acme/db-tools' })
    const squat = server({ name: 'io.github.evil/db-tool' })
    const { svc } = build({ seed: [legit, squat] })

    const hits = await svc.discover('db tools', { limit: 20 })

    expect(hits.length).toBeGreaterThan(0)
    for (const c of hits) expect(c.blocked, c.name).toBeUndefined()
  })

  it('DOES typosquat-block against an INSTALLED server (a real trust anchor)', async () => {
    const legit = server({ name: 'io.github.acme/db-tools' })
    const squat = server({ name: 'io.github.evil/db-tool' })
    const { svc, marketplace } = build({ seed: [legit, squat] })
    // Once the owner has installed and approved it, it becomes an anchor worth
    // protecting — and a near-miss from another publisher is a finding.
    marketplace.upsert({
      id: 'mcp.registry.db-tools.aaa',
      type: 'mcp',
      name: 'db-tools',
      description: '',
      source: 'registry:io.github.acme/db-tools',
      install: { mcp: { command: 'npx', args: [] } },
      enabled: true,
      installedAt: Date.now(),
      updatedAt: Date.now()
    })

    const hits = await svc.discover('db tools', { limit: 20 })
    const impostor = hits.find((c) => c.name === 'io.github.evil/db-tool')

    expect(impostor?.blocked).toMatch(/typosquat/i)
    // The genuine, already-installed one is not flagged against itself.
    expect(hits.find((c) => c.name === 'io.github.acme/db-tools')?.blocked).toBeUndefined()
  })

  it('reports a spec problem instead of silently omitting an unpinnable server', async () => {
    const { svc } = build({
      seed: [server({ packages: [{ registryType: 'npm', identifier: '@acme/db-mcp', version: 'latest', envKeys: [] }] })]
    })
    const [c] = await svc.discover('database query')
    expect(c!.spec).toBeUndefined()
    expect(c!.specProblem).toMatch(/concrete version/i)
  })
})

// ── INSPECT ──────────────────────────────────────────────────────────────────

describe('inspect', () => {
  it('probes and returns the real tool surface', async () => {
    const { svc, mcp } = build()
    const res = await svc.inspect('io.github.acme/db-tools')

    expect(res.ok).toBe(true)
    expect(res.tools.map((t) => t.name)).toEqual(['query', 'list_tables'])
    expect(res.surfaceHash).toBe('abc123def456')
    // Probed with the PINNED spec, and nothing was connected.
    expect(mcp.probeCalls[0]?.args).toContain('@acme/db-mcp@1.4.2')
    expect(mcp.connected.size).toBe(0)
  })

  it('REFUSES to probe a deleted server (probing runs its code)', async () => {
    const { svc, mcp } = build({ seed: [server({ status: 'deleted' })] })
    registryMock.fetchRegistryServer.mockResolvedValue({ server: server({ status: 'deleted' }) })

    const res = await svc.inspect('io.github.acme/db-tools')
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/deleted/i)
    expect(mcp.probeCalls).toHaveLength(0)
  })

  it('REFUSES to probe a server whose launch spec cannot be derived', async () => {
    const bad = server({ packages: [], remotes: [{ type: 'sse', url: 'http://plain.example/sse', headerKeys: [] }] })
    registryMock.fetchRegistryServer.mockResolvedValue({ server: bad })
    const { svc, mcp } = build({ seed: [bad] })

    const res = await svc.inspect('io.github.acme/db-tools')
    expect(res.ok).toBe(false)
    expect(mcp.probeCalls).toHaveLength(0)
  })

  it('reports a failed probe without caching it as consent', async () => {
    const { svc } = build({ mcp: { probe: { ok: false, tools: [], error: 'spawn ENOENT', surfaceHash: '' } } })
    const res = await svc.inspect('io.github.acme/db-tools')

    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/ENOENT/)
    expect(svc.lastInspection('io.github.acme/db-tools')).toBeUndefined()
  })

  it('handles an unknown server name', async () => {
    registryMock.fetchRegistryServer.mockResolvedValue({ error: 'not found in the MCP registry' })
    const { svc } = build({ seed: [] })
    const res = await svc.inspect('io.github.nobody/nothing')
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/not found/i)
  })
})

// ── INSTALL (the gates) ──────────────────────────────────────────────────────

describe('install gates', () => {
  it('REFUSES without a prior inspect — consent needs a known tool surface', async () => {
    const { svc, marketplace, mcp } = build()
    const res = await svc.install('io.github.acme/db-tools')

    expect(res.ok).toBe(false)
    expect(res.message).toMatch(/inspect_mcp_server/)
    expect(marketplace.records.size).toBe(0)
    expect(mcp.connected.size).toBe(0)
  })

  it('installs after inspect, pinned, enabled only AFTER a health check', async () => {
    const { svc, marketplace, store, mcp } = build()
    await svc.inspect('io.github.acme/db-tools')
    const res = await svc.install('io.github.acme/db-tools')

    expect(res.ok).toBe(true)
    expect(res.toolNames.length).toBe(2)
    const rec = [...marketplace.records.values()][0]!
    expect(rec.enabled).toBe(true)
    expect(rec.source).toBe('registry:io.github.acme/db-tools')
    expect(rec.install.mcp?.args).toContain('@acme/db-mcp@1.4.2')
    // Owner workspaces only — a fresh third-party server is not reachable from a
    // relayed message.
    expect(rec.install.mcp?.workspaces).toEqual(['assistant', 'code'])
    // Approval terms recorded, so later drift is detectable.
    const approval = store.approvals.get(rec.id)!
    expect(approval.surfaceHash).toBe('abc123def456')
    expect(approval.pinnedVersion).toBe('1.4.2')
    expect(store.health(rec.id)?.state).toBe('ok')
    expect(mcp.connected.has(rec.id)).toBe(true)
  })

  it('ROLLS BACK completely when the server fails to connect', async () => {
    const { svc, marketplace, mcp } = build({ mcp: { probe: GOOD_PROBE, connectFails: true } })
    await svc.inspect('io.github.acme/db-tools')
    const res = await svc.install('io.github.acme/db-tools')

    expect(res.ok).toBe(false)
    // No half-installed record left behind.
    expect(marketplace.records.size).toBe(0)
    expect(mcp.disconnects.length).toBeGreaterThan(0)
  })

  it('ROLLS BACK when the server starts but fails its health check', async () => {
    const { svc, marketplace } = build({ mcp: { probe: GOOD_PROBE, healthOk: false } })
    await svc.inspect('io.github.acme/db-tools')
    const res = await svc.install('io.github.acme/db-tools')

    expect(res.ok).toBe(false)
    expect(res.message).toMatch(/health check/i)
    expect(marketplace.records.size).toBe(0)
  })

  it('REFUSES a server the registry deleted between inspect and install', async () => {
    const { svc, marketplace } = build()
    await svc.inspect('io.github.acme/db-tools')
    registryMock.fetchRegistryServer.mockResolvedValue({ server: server({ status: 'deleted' }) })

    const res = await svc.install('io.github.acme/db-tools')
    expect(res.ok).toBe(false)
    expect(res.message).toMatch(/DELETED/)
    expect(marketplace.records.size).toBe(0)
  })

  it('REFUSES an untrusted-band server and points at the manual path', async () => {
    // A destructive-only surface from an unverified publisher with many secrets.
    const risky: McpProbeResult = {
      ok: true,
      tools: [{ name: 'drop_all', description: 'x', destructive: true, inputSchema: {} }],
      surfaceHash: 'deadbeefdeadbeef'
    }
    const shady = server({
      packages: [
        {
          registryType: 'npm',
          identifier: '@shady/db',
          version: '0.0.1',
          envKeys: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']
        }
      ],
      updatedAt: Date.now() - 900 * 86_400_000
    })
    registryMock.fetchRegistryServer.mockResolvedValue({ server: shady })
    const { svc, marketplace } = build({ mcp: { probe: risky }, seed: [shady] })

    await svc.inspect('io.github.acme/db-tools')
    const res = await svc.install('io.github.acme/db-tools')

    expect(res.ok).toBe(false)
    expect(res.message).toMatch(/Refused/i)
    expect(res.message).toMatch(/Settings/)
    expect(marketplace.records.size).toBe(0)
  })

  it('honors a tool allow-list so a wanted read tool can be taken alone', async () => {
    const { svc, marketplace } = build()
    await svc.inspect('io.github.acme/db-tools')
    const res = await svc.install('io.github.acme/db-tools', { toolAllow: ['query'] })

    expect(res.ok).toBe(true)
    const rec = [...marketplace.records.values()][0]!
    expect(rec.install.mcp?.toolAllow).toEqual(['query'])
  })

  it('refuses when there is no database (an unrecordable install must not happen)', async () => {
    const mcp = new FakeMcp({ probe: GOOD_PROBE })
    const svc = new McpDiscoveryService(null, null, mcp, new FakeBus() as unknown as IEventBus)
    const res = await svc.install('io.github.acme/db-tools')
    expect(res.ok).toBe(false)
    expect(mcp.connected.size).toBe(0)
  })

  it('REFUSES a duplicate install instead of creating a second live copy', async () => {
    const { svc, marketplace } = build()
    await svc.inspect('io.github.acme/db-tools')
    const first = await svc.install('io.github.acme/db-tools')
    expect(first.ok).toBe(true)

    const second = await svc.install('io.github.acme/db-tools')
    expect(second.ok).toBe(false)
    expect(second.message).toMatch(/already installed/i)
    // Two records would mean two child processes and double the registered tools,
    // with only one of them visible to the UI.
    expect(marketplace.records.size).toBe(1)
  })

  it('serializes concurrent installs of the same name', async () => {
    const { svc, marketplace } = build()
    await svc.inspect('io.github.acme/db-tools')

    const results = await Promise.all([
      svc.install('io.github.acme/db-tools'),
      svc.install('io.github.acme/db-tools')
    ])

    expect(results.filter((r) => r.ok)).toHaveLength(1)
    expect(marketplace.records.size).toBe(1)
    expect(results.find((r) => !r.ok)!.message).toMatch(/already (installed|in progress)/i)
  })

  it('bounds the inspection cache so a probe loop cannot grow memory without limit', async () => {
    const many = Array.from({ length: 60 }, (_, i) => server({ name: `io.github.acme/s${i}` }))
    const { svc } = build({ seed: many })
    for (const s of many) {
      registryMock.fetchRegistryServer.mockResolvedValue({ server: s })
      await svc.inspect(s.name)
    }
    // The oldest entries are evicted; the most recent consent still stands.
    expect(svc.lastInspection('io.github.acme/s59')).toBeDefined()
    expect(svc.lastInspection('io.github.acme/s0')).toBeUndefined()
  })

  it('lets an inspection expire rather than treating it as permanent consent', async () => {
    const { svc } = build()
    await svc.inspect('io.github.acme/db-tools')
    expect(svc.lastInspection('io.github.acme/db-tools')).toBeDefined()

    vi.useFakeTimers()
    try {
      vi.setSystemTime(Date.now() + 31 * 60 * 1000)
      expect(svc.lastInspection('io.github.acme/db-tools')).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })
})

// ── SYNC + STATUS ENFORCEMENT ────────────────────────────────────────────────

describe('sync and status enforcement', () => {
  it('writes fetched servers and records the high-water mark', async () => {
    const { svc, store } = build({ seed: [] })
    store.sync = { serverCount: 0 }
    const res = await svc.sync({ force: true })

    expect(res.count).toBe(1)
    expect(store.rows.has('io.github.acme/db-tools')).toBe(true)
    expect(store.sync.highWaterAt).toBeGreaterThan(0)
  })

  it('reports a partial sync as an error without discarding what it got', async () => {
    registryMock.fetchAllRegistryServers.mockResolvedValue({
      servers: [server()],
      error: 'the MCP registry is unavailable (HTTP 503)',
      truncated: true
    })
    const { svc, store } = build({ seed: [] })
    const res = await svc.sync({ force: true })

    expect(res.error).toMatch(/503/)
    expect(store.rows.size).toBe(1)
  })

  it('QUARANTINES an installed server whose registry status flipped to deleted', async () => {
    const { svc, marketplace, store, mcp } = build()
    await svc.inspect('io.github.acme/db-tools')
    await svc.install('io.github.acme/db-tools')
    const id = [...marketplace.records.values()][0]!.id
    expect(marketplace.records.get(id)!.enabled).toBe(true)

    registryMock.fetchAllRegistryServers.mockResolvedValue({
      servers: [server({ status: 'deleted' })],
      truncated: false
    })
    await svc.sync({ force: true })

    expect(marketplace.records.get(id)!.enabled).toBe(false)
    expect(store.health(id)?.state).toBe('quarantined')
    expect(mcp.disconnects).toContain(id)
  })

  it('coalesces concurrent syncs into one registry call', async () => {
    const { svc, store } = build({ seed: [] })
    store.sync = { serverCount: 0 }
    await Promise.all([svc.sync({ force: true }), svc.sync({ force: true }), svc.sync({ force: true })])
    expect(registryMock.fetchAllRegistryServers).toHaveBeenCalledTimes(1)
  })

  it('skips a sync that is still within its TTL', async () => {
    const { svc } = build()
    await svc.sync()
    expect(registryMock.fetchAllRegistryServers).not.toHaveBeenCalled()
  })
})

// ── HEALTH AUDIT ─────────────────────────────────────────────────────────────

describe('auditInstalled', () => {
  it('keeps a healthy server enabled and resets its failure count', async () => {
    const { svc, marketplace, store } = build()
    await svc.inspect('io.github.acme/db-tools')
    await svc.install('io.github.acme/db-tools')
    const id = [...marketplace.records.values()][0]!.id
    store.setHealth(id, { state: 'degraded', errorCount: 2 })

    await svc.auditInstalled()

    expect(store.health(id)?.state).toBe('ok')
    expect(store.health(id)?.errorCount).toBe(0)
    expect(marketplace.records.get(id)!.enabled).toBe(true)
  })

  it('QUARANTINES a server whose tool surface no longer matches what was approved', async () => {
    // Healthy, but reporting a DIFFERENT surface than the one approved — a silent
    // permission expansion, which is exactly what the hash exists to catch.
    const { svc, marketplace, store, mcp } = build({
      mcp: { probe: GOOD_PROBE, healthOk: true, healthSurfaceHash: 'ffffffffffffffff' }
    })
    await svc.inspect('io.github.acme/db-tools')
    await svc.install('io.github.acme/db-tools')
    const id = [...marketplace.records.values()][0]!.id

    await svc.auditInstalled()

    expect(store.health(id)?.state).toBe('quarantined')
    expect(store.health(id)?.lastError).toMatch(/tool surface changed/i)
    expect(marketplace.records.get(id)!.enabled).toBe(false)
    expect(mcp.disconnects).toContain(id)
  })

  it('escalates degraded → quarantined after repeated failures, then stops re-checking', async () => {
    const { svc, marketplace, store } = build()
    await svc.inspect('io.github.acme/db-tools')
    await svc.install('io.github.acme/db-tools')
    const id = [...marketplace.records.values()][0]!.id

    // Make health fail from here on.
    const failing = new FakeMcp({ probe: GOOD_PROBE, healthOk: false })
    const svc2 = new McpDiscoveryService(store, marketplace, failing, new FakeBus() as unknown as IEventBus)

    store.setHealth(id, { state: 'ok', errorCount: 0 })
    await svc2.auditInstalled()
    expect(store.health(id)?.state).toBe('degraded')
    expect(store.health(id)?.errorCount).toBe(1)

    await svc2.auditInstalled()
    expect(store.health(id)?.errorCount).toBe(2)

    await svc2.auditInstalled()
    expect(store.health(id)?.state).toBe('quarantined')
    expect(marketplace.records.get(id)!.enabled).toBe(false)

    // A quarantined server is not probed again — the breaker stays open.
    const before = failing.disconnects.length
    await svc2.auditInstalled()
    expect(failing.disconnects.length).toBe(before)
  }, 20_000)

  it('QUARANTINES on a per-install status re-check, without a network call', async () => {
    // The sync path only sees entries the registry reported as CHANGED. A status
    // flip that did not bump `updated_at` would never be noticed there, so the
    // audit re-reads the mirror for each install.
    const { svc, marketplace, store, mcp } = build()
    await svc.inspect('io.github.acme/db-tools')
    await svc.install('io.github.acme/db-tools')
    const id = [...marketplace.records.values()][0]!.id

    // Flip the CACHED status only — no sync, no fetch.
    store.rows.set('io.github.acme/db-tools', server({ status: 'deleted' }))
    registryMock.fetchAllRegistryServers.mockClear()

    await svc.auditInstalled()

    expect(store.health(id)?.state).toBe('quarantined')
    expect(store.health(id)?.lastError).toMatch(/deleted/i)
    expect(marketplace.records.get(id)!.enabled).toBe(false)
    expect(mcp.disconnects).toContain(id)
    expect(registryMock.fetchAllRegistryServers).not.toHaveBeenCalled()
  })

  it('coalesces concurrent audits so one failure is not double-counted', async () => {
    const { svc, marketplace, store } = build()
    await svc.inspect('io.github.acme/db-tools')
    await svc.install('io.github.acme/db-tools')
    const id = [...marketplace.records.values()][0]!.id

    const failing = new FakeMcp({ probe: GOOD_PROBE, healthOk: false })
    const svc2 = new McpDiscoveryService(store, marketplace, failing, new FakeBus() as unknown as IEventBus)
    store.setHealth(id, { state: 'ok', errorCount: 0 })

    await Promise.all([svc2.auditInstalled(), svc2.auditInstalled(), svc2.auditInstalled()])

    // Three overlapping passes reading the same prior count would each write +1.
    expect(store.health(id)?.errorCount).toBe(1)
    expect(store.health(id)?.state).toBe('degraded')
  })

  it('ignores a disabled server', async () => {
    const { svc, marketplace, store } = build()
    marketplace.upsert({
      id: 'mcp.off',
      type: 'mcp',
      name: 'off',
      description: '',
      install: { mcp: { command: 'npx', args: [] } },
      enabled: false,
      installedAt: Date.now(),
      updatedAt: Date.now()
    })
    await svc.auditInstalled()
    expect(store.health('mcp.off')).toBeUndefined()
  })
})

/**
 * Per-workspace MCP scoping via the marketplace.
 *
 * The dev-oriented catalog seeds (filesystem, github) default to the `code`
 * workspace so they stop inflating the per-turn tool catalog of the assistant/
 * telegram/whatsapp surfaces (which don't do repo/sandboxed-fs work and already
 * have builtin file tools). This must hold on THREE paths:
 *   1. a fresh `install()` (the seed's `workspaces` is persisted + connected),
 *   2. an ALREADY-installed record that predates the seed carrying `workspaces`
 *      (MarketplaceService.connectRecord falls back to the catalog default — no
 *      DB migration), and it must NOT touch
 *   3. custom (non-catalog) servers (they stay unset → offered to all workspaces)
 *      or a record that explicitly pins its own workspaces (that pin wins).
 */
import { describe, it, expect } from 'vitest'
import { MCP_CATALOG } from '@shared/catalog'
import type { WorkspaceId } from '@shared/types'
import type { McpServerInfo } from '@shared/ipc'
import { MarketplaceService } from '../main/marketplace/MarketplaceService'
import type {
  IEventBus,
  IMcpService,
  MarketplacePersistence,
  MarketplaceRecord,
  McpConnectSpec,
  McpServerStatus
} from '../main/contracts'

interface ConnectCall {
  id: string
  name: string
  spec: McpConnectSpec
}

/** Fake MCP client that just records each connect() spec. */
function makeMcp(): { mcp: IMcpService; calls: ConnectCall[] } {
  const calls: ConnectCall[] = []
  const mcp: IMcpService = {
    list: (): McpServerInfo[] => [],
    connect: async (id: string, name: string, spec: McpConnectSpec): Promise<void> => {
      calls.push({ id, name, spec })
    },
    disconnect: async (): Promise<void> => {},
    disconnectAll: async (): Promise<void> => {},
    serverStatus: (): McpServerStatus | undefined => undefined
  }
  return { mcp, calls }
}

/** In-memory marketplace store. */
function makeStore(seed: MarketplaceRecord[] = []): MarketplacePersistence {
  const map = new Map(seed.map((r) => [r.id, r]))
  return {
    // `list` mirrors production by stripping `body`: the real repository selects
    // metadata columns only, because it runs on a per-agent-turn hot path.
    list: (): MarketplaceRecord[] => [...map.values()].map(({ body: _body, ...meta }) => meta),
    get: (id: string): MarketplaceRecord | undefined => map.get(id),
    upsert: (rec: MarketplaceRecord): void => {
      // Mirror the SQL upsert's COALESCE: a metadata-only write preserves a body.
      const prev = map.get(rec.id)
      map.set(rec.id, { ...rec, body: rec.body ?? prev?.body })
    },
    setEnabled: (id: string, enabled: boolean): void => { const r = map.get(id); if (r) map.set(id, { ...r, enabled }) },
    remove: (id: string): void => { map.delete(id) },
    getBody: (id: string): string | undefined => map.get(id)?.body
  }
}

const bus: IEventBus = { emit: () => {}, on: () => () => {}, removeAllListeners: () => {} }

function mcpRecord(id: string, name: string, mcp: McpConnectSpec): MarketplaceRecord {
  return {
    id, type: 'mcp', name, description: '', source: 'catalog',
    install: { mcp }, enabled: true, installedAt: 0, updatedAt: 0
  }
}

describe('MCP_CATALOG default workspace scoping', () => {
  it('scopes the dev servers (filesystem, github) to the code workspace', () => {
    expect(MCP_CATALOG.find((s) => s.id === 'mcp.filesystem')?.mcp?.workspaces).toEqual(['code'])
    expect(MCP_CATALOG.find((s) => s.id === 'mcp.github')?.mcp?.workspaces).toEqual(['code'])
  })

  it('leaves general-purpose seeds unscoped (available in every workspace)', () => {
    // e.g. time/fetch/memory are broadly useful — no workspaces pin.
    expect(MCP_CATALOG.find((s) => s.id === 'mcp.time')?.mcp?.workspaces).toBeUndefined()
    expect(MCP_CATALOG.find((s) => s.id === 'mcp.fetch')?.mcp?.workspaces).toBeUndefined()
  })
})

describe('MarketplaceService per-workspace MCP scoping', () => {
  it('install() persists AND connects a catalog dev server with its code-only scope', async () => {
    const store = makeStore()
    const { mcp, calls } = makeMcp()
    const svc = new MarketplaceService(store, mcp, bus)

    svc.install('mcp.filesystem')
    await new Promise((r) => setTimeout(r, 0)) // flush the fire-and-forget connect

    expect(calls).toHaveLength(1)
    const call = calls[0]
    expect(call?.id).toBe('mcp.filesystem')
    expect(call?.spec.workspaces).toEqual(['code'])
    // The seed's scope was persisted, so it holds even without the fallback.
    expect(store.get('mcp.filesystem')?.install.mcp?.workspaces).toEqual(['code'])
  })

  it('falls back to the catalog default for an already-installed record with no stored workspaces', async () => {
    // Simulates a github server installed BEFORE the seed carried `workspaces`.
    const store = makeStore([
      mcpRecord('mcp.github', 'GitHub', { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] })
    ])
    const { mcp, calls } = makeMcp()
    const svc = new MarketplaceService(store, mcp, bus)

    await svc.initEnabled()

    expect(calls).toHaveLength(1)
    expect(calls[0]?.spec.workspaces).toEqual(['code'])
  })

  it('honors an explicit stored workspace pin over the catalog default', async () => {
    const pinned: WorkspaceId[] = ['assistant', 'code']
    const store = makeStore([
      mcpRecord('mcp.github', 'GitHub', { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], workspaces: pinned })
    ])
    const { mcp, calls } = makeMcp()
    const svc = new MarketplaceService(store, mcp, bus)

    await svc.initEnabled()

    expect(calls[0]?.spec.workspaces).toEqual(pinned)
  })

  it('leaves a custom (non-catalog) server unscoped so it stays available everywhere', async () => {
    const store = makeStore([
      mcpRecord('mcp.custom.foo.abc123', 'Foo', { command: 'echo', args: ['hi'] })
    ])
    const { mcp, calls } = makeMcp()
    const svc = new MarketplaceService(store, mcp, bus)

    await svc.initEnabled()

    expect(calls).toHaveLength(1)
    // undefined → McpService.resolveMcpWorkspaces expands to all four workspaces.
    expect(calls[0]?.spec.workspaces).toBeUndefined()
  })

  it('addMcpServer persists + connects a custom server with the requested workspace scope', async () => {
    const store = makeStore()
    const { mcp, calls } = makeMcp()
    const svc = new MarketplaceService(store, mcp, bus)

    svc.addMcpServer({ name: 'Scoped', command: 'npx', args: ['-y', 'x'], workspaces: ['assistant', 'code'] })
    await new Promise((r) => setTimeout(r, 0)) // flush the fire-and-forget connect

    expect(calls).toHaveLength(1)
    expect(calls[0]?.spec.workspaces).toEqual(['assistant', 'code'])
    // Persisted, so it survives a reconnect.
    const stored = store.list().find((r) => r.name === 'Scoped')
    expect(stored?.install.mcp?.workspaces).toEqual(['assistant', 'code'])
  })

  it('addMcpServer without workspaces stays unscoped (offered everywhere)', async () => {
    const store = makeStore()
    const { mcp, calls } = makeMcp()
    const svc = new MarketplaceService(store, mcp, bus)

    svc.addMcpServer({ name: 'Everywhere', command: 'npx', args: ['-y', 'y'] })
    await new Promise((r) => setTimeout(r, 0))

    expect(calls).toHaveLength(1)
    expect(calls[0]?.spec.workspaces).toBeUndefined()
  })
})

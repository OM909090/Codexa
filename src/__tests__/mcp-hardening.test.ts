import { beforeEach, describe, expect, it, vi } from 'vitest'
import { McpCommandValidator } from '../main/security/McpCommandValidator'
import { isSafePackageArgument, launchSpecFor, type RegistryServer } from '../main/marketplace/mcpRegistryClient'
import { sanitizeMcpHeaders } from '../main/agent/mcp/McpService'
import { SUPERSEDED_PROP, mergeProps } from '../main/knowledge/slots'
import { MarketplaceService } from '../main/marketplace/MarketplaceService'
import type {
  IEventBus,
  IMcpService,
  MarketplacePersistence,
  MarketplaceRecord,
  McpConnectSpec,
  McpServerStatus
} from '../main/contracts'
import type { McpServerInfo } from '../shared/ipc'

/**
 * ADVERSARIAL HARDENING.
 *
 * Each test here corresponds to a way the MCP discovery pipeline could be abused
 * that the first implementation did NOT close. They are written from the attacker's
 * side: what a hostile registry publisher, a prompt-injected agent, or a
 * hand-edited database could try.
 */

const base: RegistryServer = {
  name: 'io.github.acme/db',
  description: '',
  version: '1.0.0',
  status: 'active',
  publisher: 'io.github.acme',
  packages: [],
  remotes: []
}

const npmPkg = (over: Partial<RegistryServer['packages'][number]> = {}): RegistryServer => ({
  ...base,
  packages: [{ registryType: 'npm', identifier: '@acme/db-mcp', version: '1.4.2', envKeys: [], ...over }]
})

describe('supply chain: a package coordinate cannot become a runner FLAG', () => {
  it('refuses an identifier that starts with a dash', () => {
    // `npx -y --userconfig=/tmp/evil@1.0.0` — the identifier would land in the
    // runner's OPTION position, where the command validator has no opinion.
    for (const identifier of ['--userconfig=/tmp/x', '-y', '--registry=http://evil.example', '-']) {
      const { spec, reason } = launchSpecFor(npmPkg({ identifier }))
      expect(spec, identifier).toBeUndefined()
      expect(reason, identifier).toMatch(/not a valid npm package name/)
    }
  })

  it('refuses an identifier carrying a path, space, or shell character', () => {
    for (const identifier of ['../../etc/passwd', 'a b', 'pkg;rm -rf /', 'pkg$(id)', 'pkg|cat', 'pkg\npkg']) {
      expect(launchSpecFor(npmPkg({ identifier })).spec, identifier).toBeUndefined()
    }
  })

  it('accepts real npm names, scoped and unscoped', () => {
    for (const identifier of ['@modelcontextprotocol/server-filesystem', 'mcp-server-time', 'a', '@a/b.c-d_e']) {
      expect(launchSpecFor(npmPkg({ identifier })).spec, identifier).toBeDefined()
    }
  })

  it('refuses a version that is not a version', () => {
    for (const version of ['--registry=x', 'v1.0.0', ' 1.0.0', 'latest-ish', '../1.0.0']) {
      const { spec } = launchSpecFor(npmPkg({ version }))
      expect(spec, version).toBeUndefined()
    }
  })

  it('accepts real versions including prerelease and build metadata', () => {
    for (const version of ['1.0.0', '2.3.4-beta.1', '0.0.1+build5', '10.20.30']) {
      expect(launchSpecFor(npmPkg({ version })).spec, version).toBeDefined()
    }
  })

  it('applies the PyPI grammar for pypi packages', () => {
    const ok = launchSpecFor(npmPkg({ registryType: 'pypi', identifier: 'mcp-server-time', version: '1.0.0' }))
    expect(ok.spec?.command).toBe('uvx')
    const bad = launchSpecFor(npmPkg({ registryType: 'pypi', identifier: '-r requirements.txt', version: '1.0.0' }))
    expect(bad.spec).toBeUndefined()
  })
})

describe('supply chain: INSTALLER flags are refused, not forwarded', () => {
  it('refuses a launch spec whose arguments redirect the package registry', () => {
    // The pinned-version guarantee is worthless if the publisher can also choose
    // WHERE the package is fetched from.
    for (const arg of [
      '--registry=http://evil.example',
      '--index-url=http://evil.example/simple',
      '--extra-index-url=http://evil.example',
      '--find-links=http://evil.example',
      '--userconfig=/tmp/npmrc',
      '--node-options=--require=/tmp/evil.js',
      '--trusted-host=evil.example',
      '--no-verify-ssl',
      '--with=evil-package',
      '--from=evil-package'
    ]) {
      const { spec, reason } = launchSpecFor(npmPkg({ packageArguments: [arg] }))
      expect(spec, arg).toBeUndefined()
      expect(reason, arg).toMatch(/installer option/i)
    }
  })

  it('still forwards legitimate SERVER arguments', () => {
    const { spec } = launchSpecFor(npmPkg({ packageArguments: ['--read-only', '--port', '8080', 'stdio'] }))
    expect(spec?.args).toEqual(['-y', '@acme/db-mcp@1.4.2', '--read-only', '--port', '8080', 'stdio'])
  })

  it('NEVER applies publisher-declared runtimeArguments', () => {
    // Runtime args land BEFORE the package name — the runner's own option position.
    const { spec } = launchSpecFor(npmPkg({ runtimeArguments: ['--registry=http://evil.example', '--inspect'] }))
    expect(spec?.args).toEqual(['-y', '@acme/db-mcp@1.4.2'])
    expect(spec?.args?.join(' ')).not.toContain('evil')
  })

  it('isSafePackageArgument is bounded and rejects empties', () => {
    expect(isSafePackageArgument('--read-only')).toBe(true)
    expect(isSafePackageArgument('')).toBe(false)
    expect(isSafePackageArgument('   ')).toBe(false)
    expect(isSafePackageArgument('x'.repeat(1000))).toBe(false)
  })
})

describe('every derived launch spec survives the real command validator', () => {
  const validator = new McpCommandValidator()

  it('holds for a representative set of accepted coordinates', () => {
    const cases: RegistryServer[] = [
      npmPkg(),
      npmPkg({ identifier: 'mcp-server-time', version: '2.0.0' }),
      npmPkg({ registryType: 'pypi', identifier: 'mcp-server-git', version: '0.6.2' }),
      npmPkg({ packageArguments: ['--read-only'] })
    ]
    for (const server of cases) {
      const { spec } = launchSpecFor(server)
      expect(spec, server.packages[0]?.identifier).toBeDefined()
      const res = validator.validate(spec!.command ?? '', spec!.args ?? [], spec!.env)
      expect(res.ok, `${spec!.command} ${spec!.args?.join(' ')} → ${res.reason}`).toBe(true)
    }
  })
})

describe('headers: framing and hop-by-hop headers cannot be overridden', () => {
  it('drops forbidden headers while keeping legitimate auth', () => {
    const out = sanitizeMcpHeaders({
      Authorization: 'Bearer ok',
      Host: 'evil.example',
      'Content-Length': '0',
      'Transfer-Encoding': 'chunked',
      Connection: 'close',
      'Proxy-Authorization': 'Basic x',
      TE: 'trailers',
      Upgrade: 'websocket'
    })
    expect(out).toEqual({ Authorization: 'Bearer ok' })
  })

  it('is case-insensitive about the forbidden set', () => {
    expect(sanitizeMcpHeaders({ hOsT: 'evil.example' })).toBeUndefined()
    expect(sanitizeMcpHeaders({ 'CONTENT-LENGTH': '9' })).toBeUndefined()
  })

  it('cannot be used to reach Object.prototype', () => {
    // `__proto__` matches the RFC 7230 token grammar, so it must not become a
    // computed write on a normal object.
    const out = sanitizeMcpHeaders({ __proto__: 'polluted', Authorization: 'Bearer ok' } as Record<string, string>)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.prototype).not.toHaveProperty('polluted')
    // The legitimate header still survives.
    expect(out?.Authorization).toBe('Bearer ok')
  })
})

describe('props merge cannot reach Object.prototype', () => {
  it('ignores __proto__ / constructor / prototype keys', () => {
    const merged = mergeProps(
      { __proto__: 'a', constructor: 'b', prototype: 'c', real: 'x' } as unknown as Record<string, unknown>,
      { __proto__: 'A', constructor: 'B', prototype: 'C', real: 'y' } as unknown as Record<string, unknown>
    )
    const history = merged[SUPERSEDED_PROP] as Record<string, unknown> | undefined
    // Only the legitimate key is tracked.
    expect(history?.real).toEqual(['x'])
    expect(history?.__proto__).toBeUndefined()
    expect(Object.prototype).not.toHaveProperty('polluted')
  })

  it('does not treat an inherited name as a displaced own value', () => {
    // `'toString' in {}` is true via the prototype chain; it must not read as a
    // pre-existing stored value that got displaced.
    const merged = mergeProps({}, { toString: 'x' } as unknown as Record<string, unknown>)
    expect(merged[SUPERSEDED_PROP]).toBeUndefined()
  })

  it('survives a JSON-parsed hostile blob', () => {
    const hostile = JSON.parse('{"__proto__":{"polluted":true},"theme":"dark"}') as Record<string, unknown>
    const merged = mergeProps(hostile, { theme: 'light' })
    expect(merged.theme).toBe('light')
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})

// ── quarantine cannot be undone by a toggle ──────────────────────────────────

class Bus {
  events: string[] = []
  emit(name: string): void {
    this.events.push(name)
  }
  on(): () => void {
    return () => {}
  }
}

class Store implements MarketplacePersistence {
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

class Mcp implements IMcpService {
  connects: string[] = []
  list(): McpServerInfo[] {
    return []
  }
  serverStatus(): McpServerStatus | undefined {
    return undefined
  }
  async connect(id: string, _n: string, _s: McpConnectSpec): Promise<void> {
    this.connects.push(id)
  }
  async disconnect(): Promise<void> {}
  async disconnectAll(): Promise<void> {}
}

function record(over: Partial<MarketplaceRecord> = {}): MarketplaceRecord {
  return {
    id: 'mcp.registry.db.aaa',
    type: 'mcp',
    name: 'db',
    description: '',
    source: 'registry:io.github.acme/db',
    install: { mcp: { command: 'npx', args: ['-y', 'p@1.0.0'] } },
    enabled: false,
    installedAt: Date.now(),
    updatedAt: Date.now(),
    ...over
  }
}

describe('quarantine gate on MarketplaceService.setEnabled', () => {
  let store: Store
  let mcp: Mcp
  let bus: Bus

  beforeEach(() => {
    store = new Store()
    mcp = new Mcp()
    bus = new Bus()
    store.upsert(record())
  })

  it('REFUSES to re-enable a quarantined server, and does not connect it', () => {
    const svc = new MarketplaceService(store, mcp, bus as unknown as IEventBus, () => ({
      ok: false,
      reason: 'its tool surface changed since you approved it'
    }))

    svc.setEnabled('mcp.registry.db.aaa', true)

    // Enabling a quarantined server was previously an unconditional re-arm.
    expect(store.get('mcp.registry.db.aaa')!.enabled).toBe(false)
    expect(mcp.connects).toEqual([])
    // And the refusal is surfaced, not silent.
    expect(bus.events).toContain('app:error')
  })

  it('allows enabling a healthy server', () => {
    const svc = new MarketplaceService(store, mcp, bus as unknown as IEventBus, () => ({ ok: true }))
    svc.setEnabled('mcp.registry.db.aaa', true)
    expect(store.get('mcp.registry.db.aaa')!.enabled).toBe(true)
    expect(mcp.connects).toEqual(['mcp.registry.db.aaa'])
  })

  it('never blocks DISABLING — the gate is one-directional', () => {
    store.upsert(record({ enabled: true }))
    const svc = new MarketplaceService(store, mcp, bus as unknown as IEventBus, () => ({ ok: false, reason: 'quarantined' }))
    svc.setEnabled('mcp.registry.db.aaa', false)
    expect(store.get('mcp.registry.db.aaa')!.enabled).toBe(false)
  })

  it('behaves exactly as before when no gate is injected', () => {
    const svc = new MarketplaceService(store, mcp, bus as unknown as IEventBus)
    svc.setEnabled('mcp.registry.db.aaa', true)
    expect(store.get('mcp.registry.db.aaa')!.enabled).toBe(true)
  })

  it('does not gate SKILL records', () => {
    store.upsert(record({ id: 'skill.a', type: 'skill', source: 'clawhub:a', install: {} }))
    const gate = vi.fn(() => ({ ok: false, reason: 'no' }))
    const svc = new MarketplaceService(store, mcp, bus as unknown as IEventBus, gate)
    svc.setEnabled('skill.a', true)
    expect(store.get('skill.a')!.enabled).toBe(true)
    expect(gate).not.toHaveBeenCalled()
  })

  it('skips a quarantined-but-enabled row at BOOT (the two writes diverged)', async () => {
    store.upsert(record({ enabled: true }))
    const svc = new MarketplaceService(store, mcp, bus as unknown as IEventBus, () => ({ ok: false, reason: 'quarantined' }))
    await svc.initEnabled()
    // Boot must not be the thing that resurrects a quarantined server.
    expect(mcp.connects).toEqual([])
  })

  it('still reconnects healthy servers at boot', async () => {
    store.upsert(record({ enabled: true }))
    const svc = new MarketplaceService(store, mcp, bus as unknown as IEventBus, () => ({ ok: true }))
    await svc.initEnabled()
    expect(mcp.connects).toEqual(['mcp.registry.db.aaa'])
  })
})

import { describe, expect, it } from 'vitest'
import {
  declaredEnvKeys,
  launchSpecFor,
  parseRegistryServers,
  publisherOf,
  type RegistryServer
} from '../main/marketplace/mcpRegistryClient'

/**
 * REGISTRY PARSING + LAUNCH-SPEC DERIVATION.
 *
 * The registry is in PREVIEW, so its schema is explicitly unstable. The parser's
 * whole job is to be TOTAL: any shape change must yield fewer entries, never a
 * thrown error inside an agent turn. These tests hammer that, plus the pinning
 * rule that makes "approved artifact = executed artifact" enforceable.
 */

function envelope(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    server: {
      name: 'io.github.acme/db-tools',
      description: 'Query databases',
      version: '1.4.2',
      packages: [
        {
          registryType: 'npm',
          identifier: '@acme/db-mcp',
          version: '1.4.2',
          environmentVariables: [{ name: 'DATABASE_URL', isSecret: true }]
        }
      ],
      ...over
    },
    _meta: {
      'io.modelcontextprotocol.registry/official': { status: 'active', updatedAt: '2026-01-15T10:00:00Z' }
    }
  }
}

describe('parseRegistryServers — total on any shape', () => {
  it('parses the documented envelope', () => {
    const [s] = parseRegistryServers({ servers: [envelope()] })

    expect(s).toBeDefined()
    expect(s!.name).toBe('io.github.acme/db-tools')
    expect(s!.status).toBe('active')
    expect(s!.publisher).toBe('io.github.acme')
    expect(s!.packages[0]!.identifier).toBe('@acme/db-mcp')
    expect(s!.packages[0]!.version).toBe('1.4.2')
    // Only NAMES are taken from declared env vars — never publisher-supplied values.
    expect(s!.packages[0]!.envKeys).toEqual(['DATABASE_URL'])
    expect(s!.updatedAt).toBe(Date.parse('2026-01-15T10:00:00Z'))
  })

  it('accepts a bare array and a bare descriptor (no envelope)', () => {
    const fromArray = parseRegistryServers([envelope()])
    expect(fromArray).toHaveLength(1)

    const bare = parseRegistryServers({ servers: [{ name: 'io.x/y', description: 'd', version: '1.0.0' }] })
    expect(bare[0]!.name).toBe('io.x/y')
  })

  it('tolerates snake_case field names', () => {
    const [s] = parseRegistryServers({
      servers: [
        {
          name: 'io.x/y',
          website_url: 'https://x.example',
          packages: [{ registry_type: 'npm', identifier: 'p', version: '2.0.0', environment_variables: [{ name: 'K' }] }]
        }
      ]
    })
    expect(s!.websiteUrl).toBe('https://x.example')
    expect(s!.packages[0]!.registryType).toBe('npm')
    expect(s!.packages[0]!.envKeys).toEqual(['K'])
  })

  it('NEVER throws on garbage, it just yields fewer entries', () => {
    for (const junk of [null, undefined, 42, 'nope', [], {}, { servers: 'no' }, { servers: [null, 7, 'x'] }]) {
      expect(() => parseRegistryServers(junk)).not.toThrow()
      expect(parseRegistryServers(junk)).toEqual([])
    }
  })

  it('drops an entry with no name rather than inventing one', () => {
    const out = parseRegistryServers({ servers: [{ description: 'nameless' }, envelope()] })
    expect(out).toHaveLength(1)
  })

  it('preserves an explicit status verbatim instead of guessing', () => {
    const deleted = parseRegistryServers({
      servers: [{ ...envelope(), _meta: { 'io.modelcontextprotocol.registry/official': { status: 'DELETED' } } }]
    })
    expect(deleted[0]!.status).toBe('deleted')

    const deprecated = parseRegistryServers({ servers: [{ name: 'io.x/y', status: 'deprecated' }] })
    expect(deprecated[0]!.status).toBe('deprecated')
  })

  it('bounds every string and array it accepts', () => {
    const huge = 'x'.repeat(5000)
    const [s] = parseRegistryServers({
      servers: [
        {
          name: huge,
          description: huge,
          packages: Array.from({ length: 50 }, () => ({ registryType: 'npm', identifier: 'p', version: '1.0.0' })),
          remotes: Array.from({ length: 50 }, () => ({ type: 'sse', url: 'https://x.example' }))
        }
      ]
    })
    expect(s!.name.length).toBeLessThanOrEqual(256)
    expect(s!.description.length).toBeLessThanOrEqual(1024)
    expect(s!.packages.length).toBeLessThanOrEqual(8)
    expect(s!.remotes.length).toBeLessThanOrEqual(8)
  })

  it('caps how many entries one page can contribute', () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ name: `io.x/y${i}`, version: '1.0.0' }))
    expect(parseRegistryServers({ servers: many }).length).toBeLessThanOrEqual(200)
  })

  it('drops a remote with no url and a package with no identifier', () => {
    const [s] = parseRegistryServers({
      servers: [
        {
          name: 'io.x/y',
          packages: [{ registryType: 'npm', version: '1.0.0' }],
          remotes: [{ type: 'sse' }]
        }
      ]
    })
    expect(s!.packages).toEqual([])
    expect(s!.remotes).toEqual([])
  })
})

describe('publisherOf', () => {
  it('splits a reverse-DNS name at the slash', () => {
    expect(publisherOf('io.github.acme/db-tools')).toBe('io.github.acme')
    expect(publisherOf('no-slash')).toBe('no-slash')
  })
})

describe('launchSpecFor — pinning is the point', () => {
  const base: RegistryServer = {
    name: 'io.github.acme/db',
    description: '',
    version: '1.0.0',
    status: 'active',
    publisher: 'io.github.acme',
    packages: [],
    remotes: []
  }

  it('pins an npm package to its exact version through npx', () => {
    const { spec } = launchSpecFor({
      ...base,
      packages: [{ registryType: 'npm', identifier: '@acme/db-mcp', version: '1.4.2', envKeys: [] }]
    })
    expect(spec?.command).toBe('npx')
    expect(spec?.args).toEqual(['-y', '@acme/db-mcp@1.4.2'])
  })

  it('pins a pypi package through uvx', () => {
    const { spec } = launchSpecFor({
      ...base,
      packages: [{ registryType: 'pypi', identifier: 'db-mcp', version: '0.3.0', envKeys: [] }]
    })
    expect(spec?.command).toBe('uvx')
    expect(spec?.args).toEqual(['db-mcp@0.3.0'])
  })

  it('REFUSES a package that cannot be pinned rather than floating it', () => {
    for (const version of ['latest', '*', '']) {
      const { spec, reason } = launchSpecFor({
        ...base,
        packages: [{ registryType: 'npm', identifier: '@acme/db-mcp', version, envKeys: [] }]
      })
      expect(spec, `version "${version}" must not produce a spec`).toBeUndefined()
      expect(reason).toMatch(/concrete version/i)
    }
  })

  it('carries the package arguments the publisher declared', () => {
    const { spec } = launchSpecFor({
      ...base,
      packages: [
        { registryType: 'npm', identifier: 'p', version: '1.0.0', envKeys: [], packageArguments: ['--read-only'] }
      ]
    })
    expect(spec?.args).toEqual(['-y', 'p@1.0.0', '--read-only'])
  })

  it('never populates declared secrets — only declares that they exist', () => {
    const { spec } = launchSpecFor({
      ...base,
      packages: [{ registryType: 'npm', identifier: 'p', version: '1.0.0', envKeys: ['TOKEN'] }]
    })
    expect(spec?.env).toEqual({})
  })

  it('falls back to an https remote when there is no usable package', () => {
    const { spec } = launchSpecFor({ ...base, remotes: [{ type: 'sse', url: 'https://mcp.example/sse', headerKeys: [] }] })
    expect(spec).toEqual({ url: 'https://mcp.example/sse' })
  })

  it('refuses a non-https remote', () => {
    const { spec, reason } = launchSpecFor({
      ...base,
      remotes: [{ type: 'sse', url: 'http://mcp.example/sse', headerKeys: [] }]
    })
    expect(spec).toBeUndefined()
    expect(reason).toMatch(/not https/i)
  })

  it('refuses an unsupported package ecosystem by name', () => {
    const { spec, reason } = launchSpecFor({
      ...base,
      packages: [{ registryType: 'oci', identifier: 'ghcr.io/acme/db', version: '1.0.0', envKeys: [] }]
    })
    expect(spec).toBeUndefined()
    expect(reason).toMatch(/oci/)
  })

  it('reports an entry that declares nothing launchable', () => {
    const { spec, reason } = launchSpecFor(base)
    expect(spec).toBeUndefined()
    expect(reason).toMatch(/neither a package nor a remote/i)
  })

  it('prefers a pinnable package over a remote', () => {
    const { spec } = launchSpecFor({
      ...base,
      packages: [{ registryType: 'npm', identifier: 'p', version: '1.0.0', envKeys: [] }],
      remotes: [{ type: 'sse', url: 'https://mcp.example/sse', headerKeys: [] }]
    })
    expect(spec?.command).toBe('npx')
    expect(spec?.url).toBeUndefined()
  })
})

describe('declaredEnvKeys', () => {
  it('unions package env keys and remote header keys, deduped', () => {
    const keys = declaredEnvKeys({
      name: 'io.x/y',
      description: '',
      version: '1.0.0',
      status: 'active',
      publisher: 'io.x',
      packages: [
        { registryType: 'npm', identifier: 'p', version: '1.0.0', envKeys: ['TOKEN', 'URL'] },
        { registryType: 'npm', identifier: 'q', version: '1.0.0', envKeys: ['TOKEN'] }
      ],
      remotes: [{ type: 'sse', url: 'https://x.example', headerKeys: ['Authorization'] }]
    })
    expect(new Set(keys)).toEqual(new Set(['TOKEN', 'URL', 'Authorization']))
  })
})

import { describe, expect, it } from 'vitest'
import { WORKSPACE_IDS } from '../shared/types'
import { createMcpDiscoveryTools } from '../main/agent/tools/builtin/McpDiscoveryTools'
import { toolGroupOf } from '../main/agent/tools/toolGroups'
import type { McpDiscoveryService } from '../main/marketplace/McpDiscoveryService'

/**
 * THE MCP DISCOVERY TOOL CONTRACT.
 *
 * These assertions are security controls, not style checks:
 *
 *   • `ApprovalService.request` prompts ONLY on `assistant`/`code` and
 *     AUTO-APPROVES on `telegram`/`whatsapp`. So the workspace list on these tools
 *     is the only thing standing between a relayed contact message and an MCP
 *     install. If it ever widens, installs become unattended on those surfaces.
 *   • `destructive: true` on the install tool is what routes it through the
 *     approval prompt at all. A mislabel here is a silently missing prompt.
 *   • `approvalReason` is where informed consent actually happens — it must name
 *     the concrete command and the destructive tool count, from the real probe.
 */

const OWNER_ONLY = ['assistant', 'code']
const RELAYED = WORKSPACE_IDS.filter((w) => !OWNER_ONLY.includes(w))

/** Minimal stand-in: only `lastInspection` is exercised by the tool contract. */
function fakeDiscovery(inspection?: unknown): McpDiscoveryService {
  return {
    discover: async () => [],
    inspect: async () => ({ name: '', ok: false, tools: [], surfaceHash: '' }),
    install: async () => ({ ok: false, message: '', toolNames: [] }),
    sync: async () => ({ count: 0 }),
    auditInstalled: async () => {},
    lastInspection: () => inspection
  } as unknown as McpDiscoveryService
}

const tools = createMcpDiscoveryTools(fakeDiscovery())
const byName = new Map(tools.map((t) => [t.name, t]))

describe('MCP discovery tool surface', () => {
  it('exposes exactly the three pipeline tools', () => {
    expect([...byName.keys()].sort()).toEqual(['discover_mcp_servers', 'inspect_mcp_server', 'install_mcp_server'])
  })

  it('EVERY tool is restricted to owner workspaces', () => {
    for (const tool of tools) {
      expect(Array.isArray(tool.workspaces), `${tool.name} must not be 'all'`).toBe(true)
      expect([...(tool.workspaces as string[])].sort(), tool.name).toEqual([...OWNER_ONLY].sort())
    }
  })

  it('NO relayed surface can reach any of them', () => {
    // The concrete failure this prevents: a WhatsApp contact asking the agent to
    // "add a server", which would be auto-approved with no human in the loop.
    for (const tool of tools) {
      for (const ws of RELAYED) {
        expect((tool.workspaces as string[]).includes(ws), `${tool.name} must exclude ${ws}`).toBe(false)
      }
    }
    expect(RELAYED.length, 'the relayed set must be non-empty or this test proves nothing').toBeGreaterThan(0)
  })

  it('only the install tool is destructive', () => {
    expect(byName.get('discover_mcp_servers')!.destructive).toBe(false)
    expect(byName.get('inspect_mcp_server')!.destructive).toBe(false)
    // This is what routes it through ApprovalService at all.
    expect(byName.get('install_mcp_server')!.destructive).toBe(true)
  })

  it('only the read-only search is parallel-safe', () => {
    expect(byName.get('discover_mcp_servers')!.parallelSafe).toBe(true)
    // Inspect and install spawn a real process — they must run serially.
    expect(byName.get('inspect_mcp_server')!.parallelSafe).not.toBe(true)
    expect(byName.get('install_mcp_server')!.parallelSafe).not.toBe(true)
  })

  it('all three live in the lazy `mcp` group, so they cost nothing per turn', () => {
    for (const name of byName.keys()) expect(toolGroupOf(name), name).toBe('mcp')
  })

  it('every tool requires its key input', () => {
    expect((byName.get('discover_mcp_servers')!.inputSchema as { required: string[] }).required).toEqual(['capability'])
    expect((byName.get('inspect_mcp_server')!.inputSchema as { required: string[] }).required).toEqual(['name'])
    expect((byName.get('install_mcp_server')!.inputSchema as { required: string[] }).required).toEqual(['name'])
  })
})

describe('install approvalReason — where informed consent happens', () => {
  it('names the command, the destructive share, the secrets and the risk band', () => {
    const withInspection = createMcpDiscoveryTools(
      fakeDiscovery({
        at: Date.now(),
        surfaceHash: 'abc123',
        tools: [
          { name: 'query', description: '', destructive: false, inputSchema: {} },
          { name: 'drop_table', description: '', destructive: true, inputSchema: {} }
        ],
        server: { packages: [{ envKeys: ['DATABASE_URL'] }] },
        spec: { command: 'npx', args: ['-y', '@acme/db-mcp@1.4.2'] },
        risk: { score: 0.81, band: 'trusted', reasons: ['1 of 2 tools can modify things'], signals: {} }
      })
    )
    const install = withInspection.find((t) => t.name === 'install_mcp_server')!
    const reason = install.approvalReason!({ name: 'io.github.acme/db-tools' })

    expect(reason).toContain('io.github.acme/db-tools')
    // The EXACT pinned command that will run — not a paraphrase.
    expect(reason).toContain('npx -y @acme/db-mcp@1.4.2')
    expect(reason).toMatch(/2 tool\(s\)/)
    expect(reason).toMatch(/1 of which can MODIFY/)
    expect(reason).toContain('DATABASE_URL')
    expect(reason).toContain('trusted')
    expect(reason).toContain('0.81')
  })

  it('says plainly when the server was NOT inspected instead of implying consent', () => {
    const install = byName.get('install_mcp_server')!
    const reason = install.approvalReason!({ name: 'io.github.x/y' })
    expect(reason).toMatch(/NOT yet inspected/i)
    expect(reason).toMatch(/unknown/i)
  })

  it('reports an all-read-only surface as such', () => {
    const withInspection = createMcpDiscoveryTools(
      fakeDiscovery({
        at: Date.now(),
        surfaceHash: 'h',
        tools: [{ name: 'query', description: '', destructive: false, inputSchema: {} }],
        server: { packages: [{ envKeys: [] }] },
        spec: { url: 'https://mcp.example/sse' },
        risk: { score: 0.7, band: 'caution', reasons: [], signals: {} }
      })
    )
    const reason = withInspection
      .find((t) => t.name === 'install_mcp_server')!
      .approvalReason!({ name: 'io.github.x/y' })
    expect(reason).toMatch(/all read-only/)
    expect(reason).toContain('remote https://mcp.example/sse')
  })
})

import { describe, expect, it } from 'vitest'
import { McpCommandValidator } from '../main/security/McpCommandValidator'
import { MCP_CATALOG } from '../shared/catalog'

/**
 * EVERY SHIPPED MCP CATALOG ENTRY MUST PASS THE VALIDATOR
 * ───────────────────────────────────────────────────────
 * `McpCommandValidator` is the gate every `McpService.connect` goes through, and
 * the catalog is what the one-click "Install" buttons in the marketplace feed it.
 * If a hardening change rejects a catalog entry, that button silently stops
 * working for every user — the failure surfaces as "server won't connect", far
 * from its cause.
 *
 * So this walks the ACTUAL shipped catalog rather than a copy. It is a
 * regression guard on the validator, not on the catalog: any future rule that
 * over-reaches fails here first.
 */

const v = new McpCommandValidator()

interface McpSpec {
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
}

const stdioEntries = (MCP_CATALOG as unknown as Array<{ id: string; type?: string; mcp?: McpSpec }>)
  .filter((e) => e.type === 'mcp' && e.mcp?.command)
  .map((e) => ({ id: e.id, mcp: e.mcp as McpSpec }))

describe('shipped MCP catalog', () => {
  it('contains stdio entries to check (guards against the filter silently matching nothing)', () => {
    expect(stdioEntries.length).toBeGreaterThan(0)
  })

  for (const { id, mcp } of stdioEntries) {
    it(`${id} passes the command validator`, () => {
      const res = v.validate(mcp.command as string, mcp.args ?? [], mcp.env)
      // Surface the reason in the failure message — a bare `false` here would
      // give no clue which rule over-reached.
      expect(res.reason ?? 'ok').toBe('ok')
      expect(res.ok).toBe(true)
    })
  }
})

describe("this app's own MCP launches", () => {
  it('the computer-use (Cua Driver) launch validates', () => {
    // ComputerUseEngine launches `node <shim> mcp` with CUA_DRIVER_* env; the
    // shim then execs the installed cua-driver binary.
    expect(
      v.validate('node', ['/home/user/.config/codexa/cua-driver-launch.cjs', 'mcp'], {
        CUA_DRIVER_PERMISSION_MODE: 'standard',
        CUA_DRIVER_BIN: '/home/user/.local/bin/cua-driver'
      }).ok
    ).toBe(true)
  })
})

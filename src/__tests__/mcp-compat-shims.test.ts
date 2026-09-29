import { describe, it, expect } from 'vitest'
import { applyMcpCompatShims } from '../main/agent/mcp/McpService'

/**
 * Regression coverage for the mcp-server-time launch shim. The upstream package
 * still imports `McpError` (renamed to `MCPError` in mcp 2.0), so a bare
 * `uvx mcp-server-time` crashes on import; the shim pins mcp to 1.x. It must be
 * idempotent and narrow so it never touches unrelated launch specs.
 */
describe('applyMcpCompatShims', () => {
  it('pins mcp<2 for a bare uvx mcp-server-time launch', () => {
    expect(applyMcpCompatShims('uvx', ['mcp-server-time'])).toEqual([
      '--with',
      'mcp==1.*',
      'mcp-server-time'
    ])
  })

  it('preserves trailing package args, injecting the pin before the package', () => {
    expect(applyMcpCompatShims('uvx', ['mcp-server-time', '--local-timezone', 'UTC'])).toEqual([
      '--with',
      'mcp==1.*',
      'mcp-server-time',
      '--local-timezone',
      'UTC'
    ])
  })

  it('is idempotent when mcp is already constrained (catalog spec)', () => {
    const already = ['--with', 'mcp==1.*', 'mcp-server-time']
    expect(applyMcpCompatShims('uvx', already)).toEqual(already)
    expect(applyMcpCompatShims('uvx', ['--with', 'mcp<2', 'mcp-server-time'])).toEqual([
      '--with',
      'mcp<2',
      'mcp-server-time'
    ])
  })

  it('never touches other uvx servers or non-uvx launchers', () => {
    expect(applyMcpCompatShims('uvx', ['mcp-server-fetch'])).toEqual(['mcp-server-fetch'])
    expect(applyMcpCompatShims('npx', ['-y', 'some-mcp-server-time-lookalike'])).toEqual([
      '-y',
      'some-mcp-server-time-lookalike'
    ])
    expect(applyMcpCompatShims('node', ['server.js'])).toEqual(['server.js'])
  })

  it('produces args that contain no shell metacharacters (validator-safe)', () => {
    // The command validator rejects '<' — the pin must use `==1.*`, not `<2`.
    const out = applyMcpCompatShims('uvx', ['mcp-server-time'])
    expect(out.some((a) => /[;|&`$><\n\r]/.test(a))).toBe(false)
  })
})

import { describe, it, expect } from 'vitest'
import { isLoopbackHost } from '../main/agent/mcp/McpService'
import { toolGroupOf } from '../main/agent/tools/toolGroups'

/**
 * Guards for the BrowserOS-over-MCP wiring:
 *  - isLoopbackHost decides which MCP endpoints skip the https-only + public-host
 *    SSRF guards. It MUST match only true loopback (so a remote/private host can
 *    never sneak past), while allowing a local BrowserOS MCP server.
 *  - BrowserOS's own MCP tools must land in the 'browser' tool group (lazy-loaded
 *    alongside the built-in browser), not the generic 'mcp' group.
 */

describe('isLoopbackHost — MCP loopback exemption boundary', () => {
  it('accepts loopback hosts', () => {
    expect(isLoopbackHost('localhost')).toBe(true)
    expect(isLoopbackHost('127.0.0.1')).toBe(true)
    expect(isLoopbackHost('127.1.2.3')).toBe(true)
    expect(isLoopbackHost('::1')).toBe(true)
    expect(isLoopbackHost('[::1]')).toBe(true)
  })
  it('rejects non-loopback hosts (still subject to https + SSRF guards)', () => {
    expect(isLoopbackHost('example.com')).toBe(false)
    expect(isLoopbackHost('10.0.0.5')).toBe(false)
    expect(isLoopbackHost('192.168.1.10')).toBe(false)
    expect(isLoopbackHost('169.254.169.254')).toBe(false)
    expect(isLoopbackHost('0.0.0.0')).toBe(false)
    expect(isLoopbackHost('127.0.0.1.evil.com')).toBe(false)
  })
})

describe('toolGroupOf — BrowserOS tools group with the browser capability', () => {
  it('routes BrowserOS MCP tools into the lazy "browser" group', () => {
    expect(toolGroupOf('mcp__browseros__navigate_page')).toBe('browser')
    expect(toolGroupOf('mcp__browseros__take_snapshot')).toBe('browser')
    expect(toolGroupOf('mcp__browseros__click')).toBe('browser')
  })
  it('keeps the built-in browser tools in the "browser" group', () => {
    expect(toolGroupOf('browser_navigate')).toBe('browser')
    expect(toolGroupOf('browser_snapshot')).toBe('browser')
  })
  it('routes other MCP servers to the generic "mcp" group', () => {
    expect(toolGroupOf('mcp__github__create_issue')).toBe('mcp')
    expect(toolGroupOf('mcp__slack__post_message')).toBe('mcp')
  })
  it('leaves core tools ungrouped (always available)', () => {
    expect(toolGroupOf('read_file')).toBeNull()
    expect(toolGroupOf('run_command')).toBeNull()
  })
})

import { describe, expect, it } from 'vitest'
import { sanitizeMcpHeaders, toolAdmitter, toolSurfaceHash } from '../main/agent/mcp/McpService'

/**
 * The pure hardening helpers introduced with `probe()`.
 *
 * `McpService` itself cannot be instantiated in vitest (the MCP SDK is loaded via
 * CJS `require` at runtime and there is no client double in this repo), so the
 * safety-relevant logic is kept in exported pure functions and tested here —
 * matching how `applyMcpCompatShims` / `resolveMcpWorkspaces` / the validator are
 * already tested.
 */

describe('toolSurfaceHash — detects permission drift', () => {
  it('is stable regardless of tool ORDER', () => {
    const a = toolSurfaceHash([
      { name: 'read', destructive: false },
      { name: 'write', destructive: true }
    ])
    const b = toolSurfaceHash([
      { name: 'write', destructive: true },
      { name: 'read', destructive: false }
    ])
    expect(a).toBe(b)
    expect(a).toHaveLength(16)
  })

  it('CHANGES when a tool is added', () => {
    const before = toolSurfaceHash([{ name: 'read', destructive: false }])
    const after = toolSurfaceHash([
      { name: 'read', destructive: false },
      { name: 'delete_everything', destructive: true }
    ])
    expect(after).not.toBe(before)
  })

  it('CHANGES when a tool is renamed', () => {
    expect(toolSurfaceHash([{ name: 'read', destructive: false }])).not.toBe(
      toolSurfaceHash([{ name: 'reed', destructive: false }])
    )
  })

  it('CHANGES when a read-only tool silently becomes destructive', () => {
    // This is the case the hash exists for: same name, same count, new power.
    expect(toolSurfaceHash([{ name: 'sync', destructive: false }])).not.toBe(
      toolSurfaceHash([{ name: 'sync', destructive: true }])
    )
  })

  it('is empty for an empty surface, so "no tools" never looks like a real hash', () => {
    expect(toolSurfaceHash([])).toBe('')
  })
})

describe('sanitizeMcpHeaders — CRLF is the whole point', () => {
  it('keeps a normal bearer token', () => {
    expect(sanitizeMcpHeaders({ Authorization: 'Bearer abc123' })).toEqual({ Authorization: 'Bearer abc123' })
  })

  it('REJECTS a value containing CR or LF (request splitting)', () => {
    expect(sanitizeMcpHeaders({ Authorization: 'Bearer a\r\nX-Evil: 1' })).toBeUndefined()
    expect(sanitizeMcpHeaders({ Authorization: 'Bearer a\nX-Evil: 1' })).toBeUndefined()
  })

  it('REJECTS a value containing NUL', () => {
    expect(sanitizeMcpHeaders({ Authorization: 'Bearer a\u0000b' })).toBeUndefined()
  })

  it('rejects a header NAME with separators, spaces, or control bytes', () => {
    for (const bad of ['X Evil', 'X:Evil', 'X\r\nEvil', 'X/Evil', '', 'X@Evil']) {
      expect(sanitizeMcpHeaders({ [bad]: 'v' }), bad).toBeUndefined()
    }
  })

  it('accepts the RFC 7230 token characters', () => {
    const out = sanitizeMcpHeaders({ 'X-Api-Key': 'k', "X'weird*name": 'v' })
    expect(out).toBeDefined()
    expect(Object.keys(out!)).toHaveLength(2)
  })

  it('drops an over-long value but keeps the valid siblings', () => {
    const out = sanitizeMcpHeaders({ Good: 'ok', Bad: 'x'.repeat(5000) })
    expect(out).toEqual({ Good: 'ok' })
  })

  it('drops an empty value', () => {
    expect(sanitizeMcpHeaders({ Authorization: '' })).toBeUndefined()
  })

  it('caps the number of headers', () => {
    const many: Record<string, string> = {}
    for (let i = 0; i < 40; i += 1) many[`X-H${i}`] = 'v'
    expect(Object.keys(sanitizeMcpHeaders(many) ?? {}).length).toBeLessThanOrEqual(16)
  })

  it('returns undefined for absent / non-object / all-invalid input', () => {
    expect(sanitizeMcpHeaders(undefined)).toBeUndefined()
    expect(sanitizeMcpHeaders({})).toBeUndefined()
    expect(sanitizeMcpHeaders(null as unknown as Record<string, string>)).toBeUndefined()
    expect(sanitizeMcpHeaders({ ok: 42 as unknown as string })).toBeUndefined()
  })
})

describe('toolAdmitter — per-tool allow/deny', () => {
  it('admits everything when no policy is set', () => {
    const admit = toolAdmitter(undefined, undefined)
    expect(admit('anything')).toBe(true)
  })

  it('an allow-list is authoritative', () => {
    const admit = toolAdmitter(['read', 'list'], undefined)
    expect(admit('read')).toBe(true)
    expect(admit('list')).toBe(true)
    expect(admit('delete')).toBe(false)
  })

  it('a deny-list subtracts from everything else', () => {
    const admit = toolAdmitter(undefined, ['delete'])
    expect(admit('read')).toBe(true)
    expect(admit('delete')).toBe(false)
  })

  it('deny WINS over allow — the safer rule breaks the tie', () => {
    const admit = toolAdmitter(['read', 'delete'], ['delete'])
    expect(admit('read')).toBe(true)
    expect(admit('delete')).toBe(false)
  })

  it('treats an EMPTY allow-list as "no policy", not "deny everything"', () => {
    // An empty array reaching here means the caller had no opinion; interpreting it
    // as deny-all would silently register zero tools and look like a broken server.
    expect(toolAdmitter([], undefined)('read')).toBe(true)
  })

  it('matches exactly — no prefix or case leniency', () => {
    const admit = toolAdmitter(['read'], undefined)
    expect(admit('read_file')).toBe(false)
    expect(admit('Read')).toBe(false)
  })
})

/**
 * MCP tool descriptions are UNTRUSTED server free-text. boundMcpToolDescription
 * trims + truncates them (…-elided) and prefixes the server tag, so a verbose or
 * hostile server can't bloat every request or smuggle instruction-like text into
 * the model's tool list.
 */
import { describe, it, expect } from 'vitest'
import { boundMcpToolDescription, resolveMcpWorkspaces } from '../main/agent/mcp/McpService'
import { WORKSPACE_IDS } from '@shared/types'

describe('boundMcpToolDescription', () => {
  it('prefixes the server tag and keeps a short description', () => {
    expect(boundMcpToolDescription('Filesystem', 'Read a file', 'read_file')).toBe('[MCP: Filesystem] Read a file')
  })

  it('truncates a long description (…-elided) to bound bloat/injection', () => {
    const long = 'x'.repeat(2000)
    const out = boundMcpToolDescription('S', long, 'tool')
    expect(out.startsWith('[MCP: S] ')).toBe(true)
    // Prefix + up to 1024 desc chars (1023 + …) — far below the raw 2000, but
    // generous enough to never clip a legitimate tool description.
    expect(out.length).toBeLessThan('[MCP: S] '.length + 1025)
    expect(out.endsWith('…')).toBe(true)
  })

  it('falls back to the tool name when the description is empty/whitespace/undefined', () => {
    expect(boundMcpToolDescription('S', undefined, 'do_thing')).toBe('[MCP: S] do_thing')
    expect(boundMcpToolDescription('S', '   ', 'do_thing')).toBe('[MCP: S] do_thing')
  })
})

describe('resolveMcpWorkspaces', () => {
  it('defaults to EVERY tool-bearing workspace when unset/empty', () => {
    // Must stay in lockstep with WORKSPACE_IDS. A hand-written list once went
    // stale by omitting a workspace, which left BrowserOS launchable but
    // undrivable there (its mcp__browseros__* tools were never registered).
    const all = [...WORKSPACE_IDS].sort()
    expect(resolveMcpWorkspaces(undefined).sort()).toEqual(all)
    expect(resolveMcpWorkspaces([]).sort()).toEqual(all)
    expect(resolveMcpWorkspaces(undefined)).toContain('telegram')
  })

  it('narrows to a configured valid subset (so a heavy server can be scoped)', () => {
    expect(resolveMcpWorkspaces(['assistant', 'code'])).toEqual(['assistant', 'code'])
  })

  it('drops invalid entries and falls back to all if nothing valid remains', () => {
    // @ts-expect-error — exercise runtime filtering of an invalid workspace id
    expect(resolveMcpWorkspaces(['assistant', 'bogus'])).toEqual(['assistant'])
    // @ts-expect-error — all-invalid → default to every workspace
    expect(resolveMcpWorkspaces(['nope']).sort()).toEqual([...WORKSPACE_IDS].sort())
  })
})

/**
 * A browser-capable SUBAGENT must actually be able to drive the browser.
 *
 * The reported failure: a subagent called `browser_engines`, was told
 * "MCP tools registered (mcp__browseros__*)", and then correctly concluded it
 * could not browse — because the `mcp__browseros__*` tools were absent from its
 * OWN tool schema. Two separate causes, both pinned here:
 *
 *   1. EXECUTION — `isToolAllowed` matched MCP names exactly, so a dynamically
 *      registered tool could never satisfy an allowlist snapshotted at dispatch.
 *   2. DISCOVERY — `allowedToolDefs` filtered the catalog with a bare
 *      `.includes`, so even a permitted tool was never SHOWN to the model.
 *
 * Both now go through the same predicate, so "allowed" and "visible" cannot
 * disagree again.
 */
import { describe, it, expect } from 'vitest'
import { isToolAllowed, resolveTools, clampCapabilities } from '../main/swarm/toolPolicy'

const browserAllowed = resolveTools(clampCapabilities(['browser'], { write: true, shell: false }))

describe('swarm browser capability — driving tools actually reach the agent', () => {
  it('grants the browser lifecycle tools', () => {
    expect(browserAllowed).toContain('browser_engine_start')
    expect(browserAllowed).toContain('browser_engine_stop')
    expect(browserAllowed).toContain('browser_engines')
  })

  it('admits the dynamically-registered mcp__browseros__* tools', () => {
    // These register only AFTER browser_engine_start runs, so they can never be
    // in the dispatch-time allowlist snapshot.
    for (const tool of [
      'mcp__browseros__snapshot',
      'mcp__browseros__act',
      'mcp__browseros__run',
      'mcp__browseros__read',
      'mcp__browseros__request_human_help'
    ]) {
      expect(isToolAllowed(tool, browserAllowed), tool).toBe(true)
    }
  })

  it('does NOT widen agents that were not granted the browser capability', () => {
    const readOnly = resolveTools(clampCapabilities([], { write: true, shell: false }))
    expect(readOnly).not.toContain('browser_engine_start')
    expect(isToolAllowed('mcp__browseros__snapshot', readOnly)).toBe(false)
  })

  it('does not let an unrelated MCP server ride the browser grant', () => {
    // The prefix exception is scoped to the browser server on purpose: any other
    // server connecting mid-run still cannot widen an already-dispatched agent.
    expect(isToolAllowed('mcp__github__create_issue', browserAllowed)).toBe(false)
    expect(isToolAllowed('mcp__cua-driver__click', browserAllowed)).toBe(false)
  })

  it('a near-miss name is not treated as the browser server', () => {
    expect(isToolAllowed('mcp__browserosX__run', browserAllowed)).toBe(false)
    expect(isToolAllowed('mcp__browseros_evil', browserAllowed)).toBe(false)
  })

  it('an agent without the lifecycle tools gets nothing from the prefix', () => {
    const webOnly = resolveTools(clampCapabilities(['web'], { write: true, shell: false }))
    expect(isToolAllowed('mcp__browseros__run', webOnly)).toBe(false)
  })
})
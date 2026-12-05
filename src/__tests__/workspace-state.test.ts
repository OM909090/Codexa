import { describe, it, expect } from 'vitest'
import {
  emptyWorkspaceState,
  layoutForPreset,
  parseWorkspaceState,
  stringifyWorkspaceState,
  WORKSPACE_STATE_VERSION,
  WORKSPACE_STATE_MAX_OPEN_FILES,
  WORKSPACE_STATE_MAX_CURSORS
} from '../shared/workspaceState'
describe('workspace state v1 — pure schema', () => {
  it('an empty document round-trips through serialize/parse', () => {
    const doc = emptyWorkspaceState('/tmp/project')
    const parsed = parseWorkspaceState(JSON.parse(stringifyWorkspaceState(doc)), '/tmp/project')
    expect(parsed.version).toBe(WORKSPACE_STATE_VERSION)
    expect(parsed.projectRoot).toBe('/tmp/project')
    expect(parsed.editor.openFiles).toEqual([])
    expect(parsed.layout.agentWidth).toBe(340)
    expect(parsed.layout.sidebarWidth).toBe(236)
    // The 68px activity rail is intentionally deprecated (DEFAULT_PANELS.rail = false).
    expect(parsed.layout.panels.rail).toBe(false)
    expect(parsed.layout.panels.sidebarView).toBe('explorer')
  })
  it('an unrecognised document falls back to a clean slate with the same root', () => {
    const parsed = parseWorkspaceState('nonsense', '/tmp/x')
    expect(parsed.projectRoot).toBe('/tmp/x')
    expect(parsed.editor.openFiles).toEqual([])
    expect(parsed.layout.agentWidth).toBe(340)
  })
  it('a corrupt JSON blob yields a clean slate rather than a throw', () => {
    const parsed = parseWorkspaceState(JSON.parse('{"version": 99}'), '/tmp/y')
    expect(parsed.projectRoot).toBe('/tmp/y')
    expect(parsed.version).toBe(WORKSPACE_STATE_VERSION)
  })
  it('v0 documents (no version) migrate and keep the paths + widths', () => {
    const parsed = parseWorkspaceState(
      {
        editor: { openFiles: ['/a.ts', '/b.ts'], activePath: '/a.ts', activeTab: 'git' },
        layout: { agentWidth: 420, sidebarWidth: 300 }
      },
      '/proj'
    )
    expect(parsed.version).toBe(WORKSPACE_STATE_VERSION)
    expect(parsed.editor.openFiles).toEqual(['/a.ts', '/b.ts'])
    expect(parsed.editor.activeTab).toBe('git')
    expect(parsed.layout.agentWidth).toBe(420)
    expect(parsed.layout.sidebarWidth).toBe(300)
  })
  it('clamps widths/terminal height to their budgets', () => {
    const parsed = parseWorkspaceState(
      { layout: { agentWidth: 99999, sidebarWidth: -5, terminalHeight: 100000 } },
      '/p'
    )
    expect(parsed.layout.agentWidth).toBe(620)
    expect(parsed.layout.sidebarWidth).toBe(160)
    expect(parsed.layout.terminalHeight).toBe(720)
  })
  it('caps openFiles and dedupes, preserving order', () => {
    const files = ['/x', '/x', '/y']
    for (let i = 0; i < 200; i++) files.push(`/f${i}`)
    const parsed = parseWorkspaceState({ editor: { openFiles: files } }, '/p')
    expect(parsed.editor.openFiles.length).toBeLessThanOrEqual(WORKSPACE_STATE_MAX_OPEN_FILES)
    expect(parsed.editor.openFiles[0]).toBe('/x')
    expect(parsed.editor.openFiles[1]).toBe('/y')
  })
  it('caps cursor records', () => {
    const cursors: Record<string, { line: number; column: number }> = {}
    for (let i = 0; i < 500; i++) cursors[`/f${i}`] = { line: 1, column: 1 }
    const parsed = parseWorkspaceState({ editor: { cursors } }, '/p')
    expect(Object.keys(parsed.editor.cursors)).toHaveLength(WORKSPACE_STATE_MAX_CURSORS)
  })
  it('rejects invalid tab kinds and sidebar views', () => {
    const parsed = parseWorkspaceState(
      { editor: { activeTab: 'nonsense' }, layout: { panels: { sidebarView: 'bogus' } } },
      '/p'
    )
    expect(parsed.editor.activeTab).toBe('file')
    expect(parsed.layout.panels.sidebarView).toBe('explorer')
  })
  it('layoutForPreset(developer) hides the agent panel', () => {
    const dev = layoutForPreset('developer')
    expect(dev.panels.agent).toBe(false)
    expect(dev.panels.terminal).toBe(true)
    expect(dev.panels.sidebarView).toBe('explorer')
  })
  it('layoutForPreset(agent) hides sidebar and terminal', () => {
    const agent = layoutForPreset('agent')
    expect(agent.panels.sidebar).toBe(false)
    expect(agent.panels.terminal).toBe(false)
    expect(agent.agentWidth).toBe(460)
  })
  it('layoutForPreset(default) keeps sidebar, agent and terminal visible (rail deprecated)', () => {
    const def = layoutForPreset('default')
    expect(def.panels.rail).toBe(false)
    expect(def.panels.sidebar).toBe(true)
    expect(def.panels.agent).toBe(true)
    expect(def.panels.terminal).toBe(true)
    expect(def.preset).toBe('default')
  })
  it('a state document with panels toggled round-trips through parse/stringify', () => {
    const doc = emptyWorkspaceState('/tmp/x')
    doc.layout.panels.rail = false
    doc.layout.panels.sidebar = false
    doc.layout.panels.agent = false
    doc.layout.panels.terminal = false
    doc.layout.preset = 'agent'
    const re = parseWorkspaceState(JSON.parse(stringifyWorkspaceState(doc)), '/tmp/x')
    expect(re.layout.panels.rail).toBe(false)
    expect(re.layout.panels.sidebar).toBe(false)
    expect(re.layout.panels.agent).toBe(false)
    expect(re.layout.panels.terminal).toBe(false)
    expect(re.layout.preset).toBe('agent')
  })
})

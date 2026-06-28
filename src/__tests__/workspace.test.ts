import { describe, it, expect } from 'vitest'
import { IntentRouter, WorkspaceManager } from '../main/workspace/WorkspaceManager'

describe('IntentRouter', () => {
  const router = new IntentRouter()

  it('routes code-related text to code workspace', () => {
    expect(router.route('fix the bug in auth.ts')).toBe('code')
    expect(router.route('write a function to parse JSON')).toBe('code')
    expect(router.route('/code')).toBe('code')
    expect(router.route('switch to code')).toBe('code')
    expect(router.route('run the tests')).toBe('code')
    expect(router.route('refactor the python module')).toBe('code')
  })

  it('routes common dev verbs to code', () => {
    expect(router.route('build me a SaaS')).toBe('code')
    expect(router.route('add an API endpoint')).toBe('code')
    expect(router.route('deploy the app')).toBe('code')
  })

  it('returns null for general text (stays in assistant)', () => {
    expect(router.route('hello')).toBeNull()
    expect(router.route('what is the weather')).toBeNull()
    expect(router.route('open Chrome')).toBeNull()
  })
})

describe('WorkspaceManager', () => {
  const mockIsland: import('../main/island/IslandController').IslandController = {
    state: { status: 'idle', mode: 'docked', caption: '', accent: '', workspace: 'assistant' },
    update: () => {},
    setStatus: () => {},
    setMode: () => {},
    setAccent: () => {},
    setWorkspace: () => {},
    pushTo: () => {}
  } as unknown as import('../main/island/IslandController').IslandController

  it('starts in assistant', () => {
    const wm = new WorkspaceManager(mockIsland)
    expect(wm.getActive()).toBe('assistant')
  })

  it('exposes only assistant + code workspaces', () => {
    const wm = new WorkspaceManager(mockIsland)
    const all = wm.getAllConfigs()
    expect(all).toHaveLength(2)
    expect(all.map((c) => c.id).sort()).toEqual(['assistant', 'code'])
  })

  it('returns code config with full agentic IDE toolset', () => {
    const wm = new WorkspaceManager(mockIsland)
    const code = wm.getConfigFor('code')
    expect(code.role).toBe('coder')
    expect(code.allowedTools).toContain('read_file')
    expect(code.allowedTools).toContain('write_file')
    expect(code.allowedTools).toContain('apply_patch')
    expect(code.allowedTools).toContain('edit_file')
    expect(code.allowedTools).toContain('get_diagnostics')
    expect(code.allowedTools).toContain('run_tests')
    expect(code.allowedTools).toContain('git_status')
  })

  it('assistant workspace has system/browser/desktop tools', () => {
    const wm = new WorkspaceManager(mockIsland)
    const assistant = wm.getConfigFor('assistant')
    expect(assistant.allowedTools).toContain('launch_app')
    expect(assistant.allowedTools).toContain('desktop_screenshot')
    expect(assistant.allowedTools).toContain('browser_navigate')
    expect(assistant.allowedTools).toContain('browser_key')
    expect(assistant.allowedTools).toContain('browser_scroll')
    expect(assistant.allowedTools).toContain('web_search')
  })
})

import { describe, it, expect } from 'vitest'
import { createDesktopTools } from '../main/agent/tools/builtin/DesktopTools'
import {
  BUILTIN_APP_ADAPTERS,
  matchAdapter,
  resolveIntent,
  formatAdapterGuide,
  type AppAdapter
} from '../main/system/adapters/appAdapters'
import type { IDesktopController, ToolResult } from '../main/contracts'

/**
 * P4 per-app adapters (the "smarter per app" layer): a declarative profile per
 * app (shortcuts / controls / quirks) the agent consults FIRST.
 *   • matchAdapter / resolveIntent / formatAdapterGuide are PURE — tested directly.
 *   • desktop_app_guide is exercised through a fake controller (active window vs
 *     explicit `app`, single-intent resolution, graceful no-match, and the
 *     injectable adapters seam for future learned adapters).
 */
const SIGNAL = new AbortController().signal

function controller(activeTitle = '(unknown)'): IDesktopController {
  return {
    screenshot: async () => ({ dataUrl: 'data:image/png;base64,AAAA', width: 1920, height: 1080 }),
    click: async () => undefined,
    move: async () => undefined,
    drag: async () => undefined,
    mouseDown: async () => undefined,
    mouseUp: async () => undefined,
    cursorPosition: async () => ({ x: 0, y: 0 }),
    type: async () => undefined,
    key: async () => undefined,
    scroll: async () => undefined,
    wait: async () => undefined,
    listWindows: async () => '(none)',
    focusWindow: async () => false,
    activeWindow: async () => activeTitle,
    elementSourceAvailable: () => false,
    elementTree: async () => ({ available: false, elements: [] })
  } as unknown as IDesktopController
}

const tool = (tools: ReturnType<typeof createDesktopTools>, name: string) => {
  const t = tools.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return (input: Record<string, unknown>): Promise<ToolResult> => t.run(input, SIGNAL)
}

const vscode = BUILTIN_APP_ADAPTERS.find((a) => a.id === 'vscode') as AppAdapter

describe('matchAdapter', () => {
  it('matches a known app by title substring', () => {
    expect(matchAdapter('Mozilla Firefox')?.id).toBe('firefox')
    expect(matchAdapter('myfile.ts - Visual Studio Code')?.id).toBe('vscode')
    expect(matchAdapter('user@host: ~ — gnome-terminal')?.id).toBe('terminal')
  })

  it('returns null when nothing matches (caller falls back to universal shortcuts)', () => {
    expect(matchAdapter('Some Unknown Application')).toBeNull()
    expect(matchAdapter('')).toBeNull()
  })

  it('prefers the MOST SPECIFIC match (longest matched substring wins)', () => {
    const adapters: AppAdapter[] = [
      { id: 'generic', name: 'Generic', match: ['code'] },
      { id: 'specific', name: 'Specific', match: ['visual studio code'] }
    ]
    expect(matchAdapter('Visual Studio Code', adapters)?.id).toBe('specific')
    // Only the generic needle is present → generic wins.
    expect(matchAdapter('my code editor', adapters)?.id).toBe('generic')
  })
})

describe('resolveIntent', () => {
  it('resolves a shortcut (exact key wins over a contains match)', () => {
    expect(resolveIntent(vscode, 'save')).toEqual({ kind: 'shortcut', value: 'ctrl+s' })
    expect(resolveIntent(vscode, 'command palette')).toEqual({ kind: 'shortcut', value: 'ctrl+shift+p' })
  })

  it('resolves a control when no shortcut matches', () => {
    expect(resolveIntent(vscode, 'source control')).toEqual({ kind: 'control', value: 'Source Control' })
  })

  it('returns null for an unknown intent', () => {
    expect(resolveIntent(vscode, 'teleport')).toBeNull()
    expect(resolveIntent(vscode, '')).toBeNull()
  })
})

describe('formatAdapterGuide', () => {
  it('renders the app name, shortcuts, controls, and quirks', () => {
    const g = formatAdapterGuide(vscode)
    expect(g).toContain('App: Visual Studio Code')
    expect(g).toContain('command palette')
    expect(g).toContain('ctrl+shift+p')
    expect(g).toContain('Source Control')
    expect(g).toContain('Quirks:')
  })
})

describe('desktop_app_guide', () => {
  it('guides the FOCUSED app when called with no args', async () => {
    const tools = createDesktopTools(controller('Mozilla Firefox'))
    const res = await tool(tools, 'desktop_app_guide')({})
    expect(res.isError).toBeUndefined()
    expect(res.text).toContain('Firefox')
    expect(res.text).toContain('ctrl+l') // address bar
  })

  it('guides an explicitly named app', async () => {
    const tools = createDesktopTools(controller('(unknown)'))
    const res = await tool(tools, 'desktop_app_guide')({ app: 'gnome-terminal' })
    expect(res.text).toContain('Terminal')
    expect(res.text).toContain('ctrl+shift+c') // copy
  })

  it('resolves a single intent to its exact shortcut', async () => {
    const tools = createDesktopTools(controller('(unknown)'))
    const res = await tool(tools, 'desktop_app_guide')({ app: 'vscode', intent: 'command palette' })
    expect(res.text).toContain('desktop_key("ctrl+shift+p")')
  })

  it('falls back to universal shortcuts (not an error) when the app has no adapter', async () => {
    const tools = createDesktopTools(controller('Some Bespoke Kiosk App'))
    const res = await tool(tools, 'desktop_app_guide')({})
    expect(res.isError).toBeUndefined()
    expect(res.text.toLowerCase()).toContain('universal shortcuts')
    expect(res.text).toContain('alt+Tab')
  })

  it('uses INJECTED adapters (the learned-adapters seam) instead of the built-ins', async () => {
    const custom: AppAdapter[] = [
      { id: 'myapp', name: 'MyApp', match: ['myapp'], shortcuts: { frobnicate: 'ctrl+alt+f' } }
    ]
    const tools = createDesktopTools(controller('MyApp — main window'), { appAdapters: () => custom })
    const guide = await tool(tools, 'desktop_app_guide')({})
    expect(guide.text).toContain('MyApp')
    expect(guide.text).toContain('frobnicate')
    const hit = await tool(tools, 'desktop_app_guide')({ intent: 'frobnicate' })
    expect(hit.text).toContain('desktop_key("ctrl+alt+f")')
  })
})

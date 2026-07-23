/**
 * The cua-era desktop tools: `desktop_control_mode` (flip background↔foreground)
 * and the `window` param on `desktop_screenshot` (targeted per-window capture).
 * Driven through createDesktopTools with a fake controller + fake mode control.
 */
import { describe, it, expect } from 'vitest'
import { createDesktopTools } from '../main/agent/tools/builtin/DesktopTools'
import type { IDesktopController, ToolResult } from '../main/contracts'

function fakeController(over: Partial<IDesktopController> = {}): IDesktopController {
  const noop = async (): Promise<void> => undefined
  return {
    screenshot: async () => ({ dataUrl: 'data:image/png;base64,FULL', width: 1920, height: 1080 }),
    click: noop,
    move: noop,
    drag: noop,
    mouseDown: noop,
    mouseUp: noop,
    cursorPosition: async () => ({ x: 0, y: 0 }),
    type: noop,
    key: noop,
    scroll: noop,
    wait: noop,
    listWindows: async () => '',
    focusWindow: async () => true,
    activeWindow: async () => '',
    elementSourceAvailable: () => true,
    elementTree: async () => ({ available: false, elements: [] }),
    ...over
  }
}

const SIG = new AbortController().signal
const run = (
  tools: ReturnType<typeof createDesktopTools>,
  name: string,
  input: Record<string, unknown>
): Promise<ToolResult> => tools.find((t) => t.name === name)!.run(input, SIG)

describe('desktop_control_mode tool', () => {
  it('reports the current mode + background availability when called with no args', async () => {
    let mode: 'background' | 'foreground' = 'background'
    const tools = createDesktopTools(fakeController(), {
      modeControl: { get: () => mode, set: (m) => (mode = m), backgroundAvailable: () => true }
    })
    const res = await run(tools, 'desktop_control_mode', {})
    expect(res.text.toLowerCase()).toContain('background')
    expect(res.text.toUpperCase()).toContain('AVAILABLE')
  })

  it('switches the mode when given one', async () => {
    let mode: 'background' | 'foreground' = 'background'
    const tools = createDesktopTools(fakeController(), {
      modeControl: { get: () => mode, set: (m) => (mode = m), backgroundAvailable: () => true }
    })
    const res = await run(tools, 'desktop_control_mode', { mode: 'foreground' })
    expect(mode).toBe('foreground')
    expect(res.text).toMatch(/set to foreground/i)
  })

  it('warns when switching to background but the engine is unavailable', async () => {
    let mode: 'background' | 'foreground' = 'foreground'
    const tools = createDesktopTools(fakeController(), {
      modeControl: { get: () => mode, set: (m) => (mode = m), backgroundAvailable: () => false }
    })
    const res = await run(tools, 'desktop_control_mode', { mode: 'background' })
    expect(mode).toBe('background')
    expect(res.text.toLowerCase()).toMatch(/not available|foreground/)
  })

  it('reports single-engine when no mode control is wired', async () => {
    const tools = createDesktopTools(fakeController(), {})
    const res = await run(tools, 'desktop_control_mode', {})
    expect(res.text.toLowerCase()).toContain('single desktop-control engine')
  })
})

describe('desktop_screenshot window targeting', () => {
  it('captures a specific window when `window` matches', async () => {
    const calls: string[] = []
    const tools = createDesktopTools(
      fakeController({
        screenshotTarget: async (q) => {
          calls.push(q)
          return { dataUrl: 'data:image/png;base64,WIN', width: 800, height: 600 }
        }
      })
    )
    const res = await run(tools, 'desktop_screenshot', { window: 'chrome' })
    expect(calls).toEqual(['chrome'])
    expect(res.images).toEqual(['data:image/png;base64,WIN'])
    expect(res.text).toMatch(/chrome/i)
  })

  it('falls back to the full screen when no window matches', async () => {
    const tools = createDesktopTools(fakeController({ screenshotTarget: async () => null }))
    const res = await run(tools, 'desktop_screenshot', { window: 'ghost' })
    expect(res.images).toEqual(['data:image/png;base64,FULL'])
    expect(res.text.toLowerCase()).toContain('full screen')
  })

  it('captures the whole screen when no window is given', async () => {
    const tools = createDesktopTools(fakeController())
    const res = await run(tools, 'desktop_screenshot', {})
    expect(res.images).toEqual(['data:image/png;base64,FULL'])
  })
})

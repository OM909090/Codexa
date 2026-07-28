import { describe, it, expect } from 'vitest'
import { createDesktopTools } from '../main/agent/tools/builtin/DesktopTools'
import type { DesktopElement, DesktopElementTree, IDesktopController, ToolResult } from '../main/contracts'

/**
 * desktop_click_ref — Layer 1 (accessibility-tree) click. The model picks an
 * element #ref from the most recent desktop_snapshot; the tool clicks the
 * CENTER that the tree reported for it — never a pixel the model eyeballed — so
 * the click can't drift with DPI/scaling. This is the reliable, no-guessing
 * click path, usable even by a no-vision model (the snapshot IS the coordinate
 * source, so it is deliberately NOT gated behind requires_vision).
 */
const SIGNAL = new AbortController().signal

const ELEMENTS: DesktopElement[] = [
  { ref: 0, role: 'button', label: 'Save', center: { x: 0.5, y: 0.1 } },
  { ref: 1, role: 'text', label: 'Search', center: { x: 0.2, y: 0.3 } }
]

type Click = { x: number; y: number; button?: string; double?: boolean }

function recordingDesktop(tree: DesktopElementTree): { desktop: IDesktopController; clicks: Click[] } {
  const clicks: Click[] = []
  const desktop = {
    screenshot: async () => ({ dataUrl: 'data:image/png;base64,AAAA', width: 1920, height: 1080 }),
    click: async (x: number, y: number, opts?: { button?: 'left' | 'right' | 'middle'; double?: boolean }) => {
      clicks.push({ x, y, button: opts?.button, double: opts?.double })
    },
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
    activeWindow: async () => '(unknown)',
    elementSourceAvailable: () => tree.available,
    elementTree: async () => tree
  } as unknown as IDesktopController
  return { desktop, clicks }
}

const tool = (tools: ReturnType<typeof createDesktopTools>, name: string) => {
  const t = tools.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return (input: Record<string, unknown>): Promise<ToolResult> => t.run(input, SIGNAL)
}

describe('desktop_click_ref — accessibility-tree click (Layer 1)', () => {
  it('clicks the CENTER of the element referenced from the last desktop_snapshot', async () => {
    const { desktop, clicks } = recordingDesktop({ available: true, elements: ELEMENTS })
    const tools = createDesktopTools(desktop)
    await tool(tools, 'desktop_snapshot')({}) // populate the ref cache
    const res = await tool(tools, 'desktop_click_ref')({ ref: 1 })
    expect(res.isError).toBeUndefined()
    expect(clicks).toEqual([{ x: 0.2, y: 0.3, button: 'left', double: false }])
  })

  it('errors clearly when no snapshot has been taken yet (no click fired)', async () => {
    const { desktop, clicks } = recordingDesktop({ available: true, elements: ELEMENTS })
    const tools = createDesktopTools(desktop)
    const res = await tool(tools, 'desktop_click_ref')({ ref: 0 })
    expect(res.isError).toBe(true)
    expect(clicks).toHaveLength(0)
  })

  it('errors when the #ref is not in the last snapshot (no click fired)', async () => {
    const { desktop, clicks } = recordingDesktop({ available: true, elements: ELEMENTS })
    const tools = createDesktopTools(desktop)
    await tool(tools, 'desktop_snapshot')({})
    const res = await tool(tools, 'desktop_click_ref')({ ref: 99 })
    expect(res.isError).toBe(true)
    expect(clicks).toHaveLength(0)
  })

  it('is NOT gated by a no-vision model (the snapshot is the element-coordinate source)', async () => {
    const { desktop, clicks } = recordingDesktop({ available: true, elements: ELEMENTS })
    const tools = createDesktopTools(desktop, { modelVision: () => 'no' })
    await tool(tools, 'desktop_snapshot')({})
    const res = await tool(tools, 'desktop_click_ref')({ ref: 0 })
    expect(res.isError).toBeUndefined()
    expect(clicks).toEqual([{ x: 0.5, y: 0.1, button: 'left', double: false }])
  })
})

import { describe, it, expect } from 'vitest'
import { createDesktopTools } from '../main/agent/tools/builtin/DesktopTools'
import { diffThumbs, type GrayThumb } from '../main/provider/image'
import type { DesktopElement, DesktopElementTree, IDesktopController, ToolResult } from '../main/contracts'

/**
 * P1 verification tools that make the ACT -> OBSERVE -> VERIFY loop concrete:
 *   • desktop_wait_for — poll the accessibility tree for an element (appear or
 *     disappear) instead of a blind sleep; returns its #ref for desktop_click_ref.
 *   • desktop_screen_diff — grayscale before/after diff to catch silent failures.
 * The diff MATH (diffThumbs) is pure and unit-tested directly; the tools are
 * exercised through a fake controller (Electron nativeImage is absent under
 * vitest, so desktop_screen_diff degrades gracefully — verified below).
 */
const SIGNAL = new AbortController().signal

function controller(opts: { tree?: () => DesktopElementTree }): IDesktopController {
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
    activeWindow: async () => '(unknown)',
    elementSourceAvailable: () => true,
    elementTree: async () => opts.tree?.() ?? { available: false, elements: [] }
  } as unknown as IDesktopController
}

const tool = (tools: ReturnType<typeof createDesktopTools>, name: string) => {
  const t = tools.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return (input: Record<string, unknown>): Promise<ToolResult> => t.run(input, SIGNAL)
}

const EL = (ref: number, role: string, label: string): DesktopElement => ({ ref, role, label, center: { x: 0.5, y: 0.5 } })

describe('diffThumbs — screen-change math', () => {
  const solid = (w: number, h: number, v: number): GrayThumb => ({ data: new Uint8Array(w * h).fill(v), width: w, height: h })

  it('reports no change for identical thumbnails', () => {
    const r = diffThumbs(solid(4, 4, 100), solid(4, 4, 100))
    expect(r.changedFraction).toBe(0)
    expect(r.bbox).toBeNull()
  })

  it('reports a change and a bounding box around the differing pixels', () => {
    const a = solid(4, 4, 0)
    const b = solid(4, 4, 0)
    b.data[5] = 255 // pixel (x=1, y=1)
    const r = diffThumbs(a, b)
    expect(r.changedFraction).toBeCloseTo(1 / 16, 5)
    expect(r.bbox).toEqual({ x: 1 / 4, y: 1 / 4, width: 1 / 4, height: 1 / 4 })
  })

  it('treats a resolution change as a full-frame change', () => {
    const r = diffThumbs(solid(4, 4, 0), solid(8, 8, 0))
    expect(r.changedFraction).toBe(1)
    expect(r.bbox).toEqual({ x: 0, y: 0, width: 1, height: 1 })
  })
})

describe('desktop_wait_for', () => {
  it('returns the element (with #ref) once it appears, and the ref becomes clickable', async () => {
    let calls = 0
    const tools = createDesktopTools(
      controller({
        tree: () => {
          calls++
          return calls >= 2
            ? { available: true, elements: [EL(3, 'button', 'Export')] }
            : { available: true, elements: [] }
        }
      })
    )
    const res = await tool(tools, 'desktop_wait_for')({ query: 'export', timeout_ms: 3000 })
    expect(res.isError).toBeUndefined()
    expect(res.text).toContain('desktop_click_ref(3)')
    const click = await tool(tools, 'desktop_click_ref')({ ref: 3 })
    expect(click.isError).toBeUndefined()
  })

  it('fails fast when no accessibility source is available', async () => {
    const tools = createDesktopTools(controller({ tree: () => ({ available: false, elements: [] }) }))
    const res = await tool(tools, 'desktop_wait_for')({ query: 'anything', timeout_ms: 2000 })
    expect(res.isError).toBe(true)
    expect(res.text.toLowerCase()).toContain('no desktop accessibility source')
  })

  it('times out (not an error) when the element never appears', async () => {
    const tools = createDesktopTools(controller({ tree: () => ({ available: true, elements: [EL(0, 'text', 'nope')] }) }))
    const res = await tool(tools, 'desktop_wait_for')({ query: 'missing', timeout_ms: 150 })
    expect(res.isError).toBeUndefined()
    expect(res.text.toLowerCase()).toContain('timed out')
  })

  it('waits for DISAPPEARANCE with absent:true', async () => {
    let calls = 0
    const tools = createDesktopTools(
      controller({
        tree: () => {
          calls++
          return calls >= 2
            ? { available: true, elements: [] }
            : { available: true, elements: [EL(1, 'dialog', 'Saving')] }
        }
      })
    )
    const res = await tool(tools, 'desktop_wait_for')({ query: 'saving', absent: true, timeout_ms: 3000 })
    expect(res.isError).toBeUndefined()
    expect(res.text.toLowerCase()).toContain('is gone')
  })
})

describe('desktop_screen_diff', () => {
  it('degrades gracefully when image decoding is unavailable (no Electron nativeImage under vitest)', async () => {
    const tools = createDesktopTools(controller({}))
    const res = await tool(tools, 'desktop_screen_diff')({})
    expect(res.isError).toBeUndefined()
    expect(res.text.toLowerCase()).toContain('unavailable')
  })
})

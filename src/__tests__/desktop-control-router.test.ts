/**
 * DesktopControlRouter realizes the two-mode design: BACKGROUND (cua) is the
 * default; FOREGROUND (xdotool) is the explicit second option. A background
 * request while cua is unavailable transparently falls back to foreground so
 * desktop control never dead-ends. The agent switches modes via setMode.
 */
import { describe, it, expect } from 'vitest'
import { DesktopControlRouter } from '../main/system/DesktopControlRouter'
import type { IDesktopController } from '../main/contracts'

function fake(name: string, calls: string[]): IDesktopController {
  const rec =
    (m: string) =>
    async (): Promise<void> => {
      calls.push(`${name}.${m}`)
    }
  return {
    screenshot: async () => {
      calls.push(`${name}.screenshot`)
      return { dataUrl: '', width: 0, height: 0 }
    },
    screenshotTarget: async () => {
      calls.push(`${name}.screenshotTarget`)
      return { dataUrl: '', width: 0, height: 0 }
    },
    click: rec('click'),
    move: rec('move'),
    drag: rec('drag'),
    mouseDown: rec('mouseDown'),
    mouseUp: rec('mouseUp'),
    cursorPosition: async () => {
      calls.push(`${name}.cursorPosition`)
      return { x: 0, y: 0 }
    },
    type: rec('type'),
    key: rec('key'),
    scroll: rec('scroll'),
    wait: rec('wait'),
    listWindows: async () => {
      calls.push(`${name}.listWindows`)
      return ''
    },
    focusWindow: async () => {
      calls.push(`${name}.focusWindow`)
      return true
    },
    activeWindow: async () => {
      calls.push(`${name}.activeWindow`)
      return ''
    },
    elementSourceAvailable: () => {
      calls.push(`${name}.elementSourceAvailable`)
      return true
    },
    elementTree: async () => {
      calls.push(`${name}.elementTree`)
      return { available: true, elements: [] }
    }
  }
}

function make(opts: { defaultMode?: 'background' | 'foreground'; available: boolean }) {
  const calls: string[] = []
  const router = new DesktopControlRouter({
    background: fake('bg', calls),
    foreground: fake('fg', calls),
    defaultMode: opts.defaultMode,
    backgroundAvailable: () => opts.available
  })
  return { router, calls }
}

describe('DesktopControlRouter', () => {
  it('defaults to background and routes there when cua is available', async () => {
    const { router, calls } = make({ available: true })
    expect(router.getMode()).toBe('background')
    await router.click(0.5, 0.5)
    expect(calls).toContain('bg.click')
    expect(calls).not.toContain('fg.click')
  })

  it('falls back to foreground when a background request but cua is unavailable', async () => {
    const { router, calls } = make({ available: false })
    await router.click(0.5, 0.5)
    expect(calls).toContain('fg.click')
    expect(calls).not.toContain('bg.click')
  })

  it('routes to foreground in foreground mode even when cua is available', async () => {
    const { router, calls } = make({ defaultMode: 'foreground', available: true })
    expect(router.getMode()).toBe('foreground')
    await router.type('hi')
    expect(calls).toContain('fg.type')
    expect(calls).not.toContain('bg.type')
  })

  it('switches engines via setMode', async () => {
    const { router, calls } = make({ available: true })
    router.setMode('foreground')
    await router.screenshot()
    expect(calls).toContain('fg.screenshot')
    router.setMode('background')
    await router.screenshot()
    expect(calls).toContain('bg.screenshot')
  })

  it('reports the EFFECTIVE mode (what actually drives), not just the requested one', () => {
    // background requested + cua available → background really drives.
    expect(make({ available: true }).router.effectiveMode()).toBe('background')
    // background requested + cua DOWN → foreground really drives (the fallback),
    // so the overlay must be told 'foreground' and paint its glide cursor.
    expect(make({ available: false }).router.effectiveMode()).toBe('foreground')
    // foreground requested → always foreground regardless of cua availability.
    expect(make({ defaultMode: 'foreground', available: true }).router.effectiveMode()).toBe('foreground')
    // getMode() still reflects the REQUESTED mode (unchanged contract).
    const bgDown = make({ available: false })
    expect(bgDown.router.getMode()).toBe('background')
    expect(bgDown.router.effectiveMode()).toBe('foreground')
  })

  it('delegates the sync element-source probe to the active engine', () => {
    const { router, calls } = make({ available: true })
    expect(router.elementSourceAvailable()).toBe(true)
    expect(calls).toContain('bg.elementSourceAvailable')
  })

  it('delegates targeted screenshots to the active engine', async () => {
    const { router, calls } = make({ available: true })
    await router.screenshotTarget('chrome')
    expect(calls).toContain('bg.screenshotTarget')
    router.setMode('foreground')
    await router.screenshotTarget('chrome')
    expect(calls).toContain('fg.screenshotTarget')
  })

  it('delegates every IDesktopController method to the active engine', async () => {
    const { router, calls } = make({ available: true })
    await router.move(0, 0)
    await router.drag(0, 0, 1, 1)
    await router.scroll(0, 0, 1)
    await router.key('ctrl+s')
    await router.cursorPosition()
    await router.listWindows()
    await router.focusWindow('x')
    await router.activeWindow()
    await router.elementTree()
    for (const m of ['move', 'drag', 'scroll', 'key', 'cursorPosition', 'listWindows', 'focusWindow', 'activeWindow', 'elementTree']) {
      expect(calls).toContain(`bg.${m}`)
    }
  })
})

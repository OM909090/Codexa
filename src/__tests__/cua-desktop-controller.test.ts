/**
 * CuaDesktopController maps the normalized IDesktopController surface onto
 * cua-driver tool calls. A fake runner records every (tool, args) so we can
 * assert the exact background/desktop-scope calls without a live daemon.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { CuaDesktopController, type CuaRunner } from '../main/system/cua/CuaDesktopController'

interface Recorded {
  tool: string
  args: Record<string, unknown>
}

function makeController() {
  const calls: Recorded[] = []
  const runner: CuaRunner = async (tool, args) => {
    calls.push({ tool, args })
    switch (tool) {
      case 'get_screen_size':
        return { width: 1920, height: 1080, scale_factor: 1 }
      case 'get_cursor_position':
        return { source: 'x11', x: 960, y: 540 }
      case 'list_windows':
        return {
          windows: [
            { window_id: 1, pid: 100, title: 'Foo', app_name: 'App', is_on_screen: true, z_index: 2, bounds: { x: 0, y: 0, width: 960, height: 540 } },
            { window_id: 2, pid: 200, title: 'Bar', app_name: 'App2', is_on_screen: true, z_index: 5, bounds: { x: 960, y: 0, width: 960, height: 1080 } }
          ]
        }
      default:
        return {}
    }
  }
  const controller = new CuaDesktopController({
    runner,
    session: 'test-session',
    readShot: async () => Buffer.from('PNGDATA')
  })
  return { controller, calls }
}

const find = (calls: Recorded[], tool: string) => calls.find((c) => c.tool === tool)

describe('CuaDesktopController → cua-driver calls', () => {
  let ctx: ReturnType<typeof makeController>
  beforeEach(() => {
    ctx = makeController()
  })

  it('opens a desktop-scoped session lazily on the first action', async () => {
    await ctx.controller.click(0.5, 0.5)
    expect(find(ctx.calls, 'start_session')?.args).toMatchObject({ session: 'test-session', capture_scope: 'desktop' })
    // Session opened once, not per action.
    await ctx.controller.click(0.1, 0.1)
    expect(ctx.calls.filter((c) => c.tool === 'start_session')).toHaveLength(1)
  })

  it('clicks at true screen pixels in background desktop scope', async () => {
    await ctx.controller.click(0.5, 0.5)
    expect(find(ctx.calls, 'click')?.args).toMatchObject({
      x: 960,
      y: 540,
      button: 'left',
      scope: 'desktop',
      delivery_mode: 'background',
      session: 'test-session'
    })
  })

  it('expresses a double-click via count:2', async () => {
    await ctx.controller.click(0, 0, { double: true, button: 'left' })
    expect(find(ctx.calls, 'click')?.args).toMatchObject({ count: 2 })
  })

  it('drags between two pixel points, interpolated smoothly (duration_ms + steps)', async () => {
    await ctx.controller.drag(0, 0, 1, 1)
    const args = find(ctx.calls, 'drag')?.args as Record<string, unknown>
    expect(args).toMatchObject({ from_x: 0, from_y: 0, to_x: 1920, to_y: 1080, button: 'left' })
    // A full-screen slide takes the clamped max duration + step count so the
    // driver emits continuous motion (not a single teleport press→release).
    expect(args.duration_ms).toBe(1200)
    expect(args.steps).toBe(40)
  })

  it('scales drag smoothness with distance (short nudge stays snappy)', async () => {
    // A tiny slide (~22px) sits near the minimum duration + the minimum step count.
    await ctx.controller.drag(0.5, 0.5, 0.51, 0.51)
    const args = find(ctx.calls, 'drag')?.args as Record<string, number>
    expect(args.duration_ms).toBeGreaterThanOrEqual(280)
    expect(args.duration_ms).toBeLessThan(400)
    expect(args.steps).toBe(12)
  })

  it('scrolls by direction (no coordinates)', async () => {
    await ctx.controller.scroll(0.5, 0.5, 4)
    const s = find(ctx.calls, 'scroll')?.args as Record<string, unknown>
    expect(s).toMatchObject({ direction: 'down', amount: 4, scope: 'desktop' })
    expect(s.x).toBeUndefined()
  })

  it('types text and routes key combos to hotkey / single keys to press_key', async () => {
    await ctx.controller.type('hello')
    expect(find(ctx.calls, 'type_text')?.args).toMatchObject({ text: 'hello' })

    await ctx.controller.key('ctrl+s')
    expect(find(ctx.calls, 'hotkey')?.args).toMatchObject({ keys: ['ctrl', 's'] })

    const fresh = makeController()
    await fresh.controller.key('Return')
    expect(find(fresh.calls, 'press_key')?.args).toMatchObject({ key: 'Return' })
  })

  it('returns the cursor position normalized to [0,1]', async () => {
    expect(await ctx.controller.cursorPosition()).toEqual({ x: 0.5, y: 0.5 })
  })

  it('captures a screenshot via a temp file and returns a data URL with real dims', async () => {
    const shot = await ctx.controller.screenshot()
    expect(find(ctx.calls, 'get_desktop_state')?.args).toHaveProperty('screenshot_out_file')
    expect(shot.width).toBe(1920)
    expect(shot.height).toBe(1080)
    expect(shot.dataUrl.startsWith('data:image/png;base64,')).toBe(true)
  })

  it('focuses a window by title via bring_to_front, or returns false when none match', async () => {
    expect(await ctx.controller.focusWindow('bar')).toBe(true)
    expect(find(ctx.calls, 'bring_to_front')?.args).toMatchObject({ pid: 200, window_id: 2 })

    const fresh = makeController()
    expect(await fresh.controller.focusWindow('does-not-exist')).toBe(false)
    expect(find(fresh.calls, 'bring_to_front')).toBeUndefined()
  })

  it('reports the top-most on-screen window as active', async () => {
    expect(await ctx.controller.activeWindow()).toBe('App2: Bar')
  })

  it('exposes AT-SPI as an element source and maps windows to normalized elements', async () => {
    expect(ctx.controller.elementSourceAvailable()).toBe(true)
    const tree = await ctx.controller.elementTree()
    expect(tree.available).toBe(true)
    expect(tree.elements).toHaveLength(2)
    expect(tree.elements[1]).toMatchObject({ role: 'window', label: 'App2: Bar' })
    // Second window centered at (960+960/2, 1080/2) = (1440,540) → (0.75, 0.5).
    expect(tree.elements[1]!.center.x).toBeCloseTo(0.75, 5)
    expect(tree.elements[1]!.center.y).toBeCloseTo(0.5, 5)
  })

  it('refuses raw mouseDown/mouseUp (use drag for press-drag-release)', async () => {
    await expect(ctx.controller.mouseDown()).rejects.toThrow(/drag/i)
    await expect(ctx.controller.mouseUp()).rejects.toThrow(/drag/i)
  })

  it('captures a specific window via get_window_state when a title matches', async () => {
    const shot = await ctx.controller.screenshotTarget('bar')
    const call = find(ctx.calls, 'get_window_state')
    expect(call?.args).toMatchObject({ pid: 200, window_id: 2 })
    expect(call?.args).toHaveProperty('screenshot_out_file')
    expect(shot).not.toBeNull()
    // 'PNGDATA' is not a real PNG → falls back to the matched window's bounds.
    expect(shot).toMatchObject({ width: 960, height: 1080 })
  })

  it('returns null (caller falls back to full screen) when no window matches', async () => {
    expect(await ctx.controller.screenshotTarget('no-such-window')).toBeNull()
    expect(find(ctx.calls, 'get_window_state')).toBeUndefined()
  })
})

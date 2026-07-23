/**
 * Pure mapping between our normalized [0,1] IDesktopController operations and
 * cua-driver's verified tool contract (schemas confirmed live against
 * cua-driver 0.9.0): scope:"desktop" = true screen pixels, delivery_mode
 * background|foreground, and the per-tool arg shapes. Keeping this pure makes
 * the CuaDesktopController's command construction unit-testable without a live
 * daemon.
 */
import { describe, it, expect } from 'vitest'
import {
  normToPixels,
  callArgv,
  screenshotCall,
  clickCall,
  moveCall,
  dragCall,
  scrollCall,
  typeCall,
  keyCall,
  parseScreenSize,
  pngSize,
  type CuaScreenSize
} from '../main/system/cua/cuaProtocol'

const SIZE: CuaScreenSize = { width: 1920, height: 1080, scaleFactor: 1 }

describe('normToPixels', () => {
  it('maps normalized center to screen center', () => {
    expect(normToPixels(0.5, 0.5, SIZE)).toEqual({ x: 960, y: 540 })
  })
  it('maps corners exactly', () => {
    expect(normToPixels(0, 0, SIZE)).toEqual({ x: 0, y: 0 })
    expect(normToPixels(1, 1, SIZE)).toEqual({ x: 1920, y: 1080 })
  })
  it('clamps out-of-range and non-finite input', () => {
    expect(normToPixels(2, -1, SIZE)).toEqual({ x: 1920, y: 0 })
    expect(normToPixels(Number.NaN, 0.5, SIZE)).toEqual({ x: 0, y: 540 })
  })
})

describe('callArgv', () => {
  it('builds the `call <tool> <json>` argv for execFile', () => {
    expect(callArgv({ tool: 'click', args: { x: 1, y: 2 } })).toEqual(['call', 'click', '{"x":1,"y":2}'])
  })
})

describe('screenshotCall', () => {
  it('targets get_desktop_state and writes to a file when given', () => {
    expect(screenshotCall('/tmp/x.png')).toEqual({ tool: 'get_desktop_state', args: { screenshot_out_file: '/tmp/x.png' } })
  })
  it('omits the file arg when none given', () => {
    expect(screenshotCall()).toEqual({ tool: 'get_desktop_state', args: {} })
  })
})

describe('clickCall', () => {
  it('defaults to a background desktop-scope left click at pixel coords', () => {
    expect(clickCall(960, 540)).toEqual({
      tool: 'click',
      args: { scope: 'desktop', delivery_mode: 'background', x: 960, y: 540, button: 'left' }
    })
  })
  it('expresses a double-click via count:2 (avoids double_click scope ambiguity)', () => {
    expect(clickCall(10, 20, { double: true }).args).toMatchObject({ x: 10, y: 20, count: 2 })
  })
  it('honors button, foreground delivery, and a session id', () => {
    const c = clickCall(1, 2, { button: 'right', delivery: 'foreground', session: 's1' })
    expect(c.args).toMatchObject({ button: 'right', delivery_mode: 'foreground', session: 's1', scope: 'desktop' })
  })
})

describe('moveCall', () => {
  it('moves the real pointer in desktop scope by default', () => {
    expect(moveCall(100, 200)).toEqual({ tool: 'move_cursor', args: { scope: 'desktop', x: 100, y: 200 } })
  })
  it('moves the agent-cursor overlay in window scope', () => {
    expect(moveCall(1, 2, { scope: 'window', session: 's1' }).args).toMatchObject({ scope: 'window', session: 's1' })
  })
})

describe('dragCall', () => {
  it('builds from/to pixel coords with smooth defaults left to the driver', () => {
    expect(dragCall({ x: 10, y: 20 }, { x: 30, y: 40 })).toEqual({
      tool: 'drag',
      args: { scope: 'desktop', delivery_mode: 'background', from_x: 10, from_y: 20, to_x: 30, to_y: 40, button: 'left' }
    })
  })
  it('passes through duration/steps when provided', () => {
    expect(dragCall({ x: 0, y: 0 }, { x: 1, y: 1 }, { durationMs: 800, steps: 40 }).args).toMatchObject({
      duration_ms: 800,
      steps: 40
    })
  })
})

describe('scrollCall', () => {
  it('maps a positive amount to a bounded downward line scroll', () => {
    expect(scrollCall(3).args).toMatchObject({ direction: 'down', amount: 3, by: 'line', scope: 'desktop' })
  })
  it('maps a negative amount to an upward scroll and clamps magnitude to 50', () => {
    expect(scrollCall(-999).args).toMatchObject({ direction: 'up', amount: 50 })
  })
})

describe('typeCall', () => {
  it('types text in background desktop scope', () => {
    expect(typeCall('hi').args).toMatchObject({ text: 'hi', scope: 'desktop', delivery_mode: 'background' })
  })
})

describe('keyCall', () => {
  it('routes a chord to hotkey with normalized modifiers', () => {
    expect(keyCall('ctrl+s')).toMatchObject({ tool: 'hotkey', args: { keys: ['ctrl', 's'] } })
    expect(keyCall('Ctrl+Shift+k').args).toMatchObject({ keys: ['ctrl', 'shift', 'k'] })
  })
  it('routes a single key to press_key preserving named keysyms', () => {
    expect(keyCall('Return')).toMatchObject({ tool: 'press_key', args: { key: 'Return' } })
  })
})

describe('parseScreenSize', () => {
  it('reads cua get_screen_size JSON', () => {
    expect(parseScreenSize({ width: 1920, height: 1080, scale_factor: 1 })).toEqual({
      width: 1920,
      height: 1080,
      scaleFactor: 1
    })
  })
  it('degrades safely on garbage', () => {
    expect(parseScreenSize(null)).toEqual({ width: 0, height: 0, scaleFactor: 1 })
  })
})

describe('pngSize', () => {
  const makePng = (w: number, h: number): Buffer => {
    const b = Buffer.alloc(24)
    b[0] = 0x89
    b[1] = 0x50
    b[2] = 0x4e
    b[3] = 0x47
    b[4] = 0x0d
    b[5] = 0x0a
    b[6] = 0x1a
    b[7] = 0x0a
    b.writeUInt32BE(w, 16)
    b.writeUInt32BE(h, 20)
    return b
  }
  it('reads width/height from the IHDR chunk', () => {
    expect(pngSize(makePng(1280, 720))).toEqual({ width: 1280, height: 720 })
  })
  it('returns null for a non-PNG or too-short buffer', () => {
    expect(pngSize(Buffer.from('not a png'))).toBeNull()
    expect(pngSize(Buffer.alloc(4))).toBeNull()
  })
})

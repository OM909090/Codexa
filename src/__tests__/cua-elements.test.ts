import { describe, it, expect } from 'vitest'
import { parseCuaElements } from '../main/system/cua/cuaElements'
import { CuaDesktopController, type CuaRunner } from '../main/system/cua/CuaDesktopController'
import type { CuaScreenSize } from '../main/system/cua/cuaProtocol'

/**
 * P2 — fine-grained AT-SPI element source via the cua driver. parseCuaElements
 * is a TOLERANT parser (accepts the common AX field/coordinate variants and
 * flattens a nested tree); on any schema it doesn't recognize it returns an
 * EMPTY list so CuaDesktopController.elementTree() falls back to windows — a
 * mismatch degrades to today's behavior, never garbage.
 */
const SIZE: CuaScreenSize = { width: 1000, height: 1000, scaleFactor: 1 }

describe('parseCuaElements — tolerant AT-SPI element mapping', () => {
  it('maps flat elements (bbox array + bounds object) to normalized DesktopElements', () => {
    const { elements } = parseCuaElements(
      {
        elements: [
          { role: 'push button', name: 'Save', bbox: [100, 200, 80, 40] },
          { role: 'text', label: 'Search', bounds: { x: 10, y: 20, width: 200, height: 24 } },
          { role: 'filler', name: '' } // no bounds, no name → dropped
        ]
      },
      SIZE
    )
    expect(elements).toHaveLength(2)
    expect(elements[0]!.label).toBe('Save')
    expect(elements[0]!.role).toBe('push button')
    expect(elements[0]!.center.x).toBeCloseTo(0.14, 5) // (100 + 80/2) / 1000
    expect(elements[0]!.center.y).toBeCloseTo(0.22, 5) // (200 + 40/2) / 1000
    expect(elements[1]!.label).toBe('Search')
    expect(elements[1]!.ref).toBe(1)
  })

  it('flattens a nested tree and drops full-screen containers', () => {
    const { elements } = parseCuaElements(
      {
        ax_tree: [
          {
            role: 'frame',
            name: 'App',
            bounds: { x: 0, y: 0, width: 1000, height: 1000 }, // full screen → dropped
            children: [{ role: 'button', name: 'OK', bounds: { x: 400, y: 500, width: 100, height: 40 } }]
          }
        ]
      },
      SIZE
    )
    expect(elements).toHaveLength(1)
    expect(elements[0]!.label).toBe('OK')
    expect(elements[0]!.center.x).toBeCloseTo(0.45, 5)
    expect(elements[0]!.center.y).toBeCloseTo(0.52, 5)
  })

  it('handles {left,top,right,bottom} bounds', () => {
    const { elements } = parseCuaElements(
      { elements: [{ role: 'link', name: 'Home', rect: { left: 100, top: 100, right: 200, bottom: 140 } }] },
      SIZE
    )
    expect(elements).toHaveLength(1)
    expect(elements[0]!.center.x).toBeCloseTo(0.15, 5) // (100 + 100/2) / 1000
    expect(elements[0]!.center.y).toBeCloseTo(0.12, 5) // (100 + 40/2) / 1000
  })

  it('returns empty (no garbage) and exposes sampleKeys when the schema is unrecognized', () => {
    const { elements, sampleKeys } = parseCuaElements({ elements: [{ foo: 1, bar: 'x' }] }, SIZE)
    expect(elements).toHaveLength(0)
    expect(sampleKeys).toEqual(['foo', 'bar'])
  })
})

describe('CuaDesktopController.elementTree — fine elements with windows fallback', () => {
  function make(desktopState: unknown): CuaDesktopController {
    const runner: CuaRunner = async (tool) => {
      switch (tool) {
        case 'get_screen_size':
          return { width: 1000, height: 1000, scale_factor: 1 }
        case 'get_desktop_state':
          return desktopState
        case 'list_windows':
          return {
            windows: [
              { window_id: 1, pid: 100, title: 'Foo', app_name: 'App', is_on_screen: true, bounds: { x: 0, y: 0, width: 500, height: 500 } }
            ]
          }
        default:
          return {}
      }
    }
    return new CuaDesktopController({ runner, session: 's', readShot: async () => Buffer.from('x') })
  }

  it('returns fine-grained AT-SPI elements when the driver provides them', async () => {
    const c = make({ elements: [{ role: 'button', name: 'Export', bounds: { x: 200, y: 300, width: 100, height: 40 } }] })
    const tree = await c.elementTree()
    expect(tree.available).toBe(true)
    expect(tree.elements).toHaveLength(1)
    expect(tree.elements[0]!.role).toBe('button')
    expect(tree.elements[0]!.label).toBe('Export')
  })

  it('falls back to on-screen windows when get_desktop_state has no usable elements', async () => {
    const c = make({}) // empty desktop state → parser finds nothing
    const tree = await c.elementTree()
    expect(tree.available).toBe(true)
    expect(tree.elements).toHaveLength(1)
    expect(tree.elements[0]!.role).toBe('window')
    expect(tree.elements[0]!.label).toBe('App: Foo')
  })
})

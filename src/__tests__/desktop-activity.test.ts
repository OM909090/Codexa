/**
 * The background live-tracks panel humanizes each desktop_* tool call via
 * desktopActionLabel; non-desktop tools are filtered out (null).
 */
import { describe, it, expect } from 'vitest'
import { desktopActionLabel } from '../renderer/main/lib/desktopActivity'

describe('desktopActionLabel', () => {
  it('labels clicks (and double-clicks) with coordinates', () => {
    expect(desktopActionLabel('desktop_click', { x: 0.5, y: 0.25 })).toBe('Click (0.50, 0.25)')
    expect(desktopActionLabel('desktop_click', { x: 0.5, y: 0.25, double: true })).toBe('Double-click (0.50, 0.25)')
  })

  it('labels a drag by its destination', () => {
    expect(desktopActionLabel('desktop_drag', { fromX: 0.1, fromY: 0.1, toX: 0.8, toY: 0.9 })).toBe('Drag → (0.80, 0.90)')
  })

  it('clips long typed text', () => {
    const label = desktopActionLabel('desktop_type', { text: 'x'.repeat(80) })
    expect(label?.startsWith('Type "')).toBe(true)
    expect(label!.length).toBeLessThan(50)
  })

  it('names the window for a targeted screenshot, else plain Screenshot', () => {
    expect(desktopActionLabel('desktop_screenshot', { window: 'Google Chrome' })).toBe('Screenshot "Google Chrome"')
    expect(desktopActionLabel('desktop_screenshot', {})).toBe('Screenshot')
  })

  it('labels a mode switch', () => {
    expect(desktopActionLabel('desktop_control_mode', { mode: 'foreground' })).toBe('Mode → foreground')
  })

  it('returns null for non-desktop tools', () => {
    expect(desktopActionLabel('browser_click', { x: 0.5, y: 0.5 })).toBeNull()
    expect(desktopActionLabel('web_search', { query: 'x' })).toBeNull()
    expect(desktopActionLabel('', {})).toBeNull()
  })
})

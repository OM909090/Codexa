import { describe, it, expect } from 'vitest'
import type { BrowserWindow } from 'electron'
import { EventBus } from '../main/core/EventBus'
import { AgentControlCoordinator } from '../main/agent/AgentControlCoordinator'
import type { AgentControl, AgentEvent } from '@shared/types'
import type { IBrowserController, IIslandController, IVoiceEngine } from '../main/contracts'

/**
 * Desktop-control MODE ISOLATION (regression for the "both engines activate"
 * bug). Selecting BACKGROUND mode must drive via cua-driver ONLY: it must NOT
 * trigger the FOREGROUND takeover — hiding the main window down to the Island
 * pill / stealing focus. Only FOREGROUND control may minimize the main window.
 * The coordinator gates `enterDesktopMode()` on the effective desktop mode
 * (stamped on the emitted `agent:control` signal), so the two modes are
 * mutually exclusive. The co-work live-tracks signal is still emitted in BOTH
 * modes (the background indicator), just without the window takeover.
 */
interface FakeWindow {
  hidden: number
  shown: number
  focused: number
  shownInactive: number
  isDestroyed(): boolean
  hide(): void
  show(): void
  focus(): void
  showInactive(): void
}
function fakeWindow(): FakeWindow {
  return {
    hidden: 0,
    shown: 0,
    focused: 0,
    shownInactive: 0,
    isDestroyed: () => false,
    hide() {
      this.hidden++
    },
    show() {
      this.shown++
    },
    focus() {
      this.focused++
    },
    showInactive() {
      this.shownInactive++
    }
  }
}

function make(mode: 'background' | 'foreground') {
  const bus = new EventBus()
  const controls: AgentControl[] = []
  bus.on('agent:control', (c) => controls.push(c as AgentControl))
  const main = fakeWindow()
  const island = fakeWindow()
  const browser = { show: () => undefined } as unknown as IBrowserController
  const islandCtl = {
    state: () => ({ mode: 'compact' as const }),
    setMode: () => undefined
  } as unknown as IIslandController
  const voice = { stop: () => undefined } as unknown as IVoiceEngine
  new AgentControlCoordinator({
    bus,
    browser,
    island: islandCtl,
    getMainWindow: () => main as unknown as BrowserWindow,
    getIslandWindow: () => island as unknown as BrowserWindow,
    getVoice: () => voice,
    getDesktopMode: () => mode
  })
  return { bus, controls, main, island }
}

const started = (taskId: string): AgentEvent =>
  ({ type: 'started', taskId, workspace: 'assistant', title: 'control the desktop' }) as AgentEvent
const toolCall = (taskId: string, name: string): AgentEvent =>
  ({ type: 'tool_call', taskId, workspace: 'assistant', toolId: `${name}-1`, name, input: {} }) as AgentEvent
const done = (taskId: string): AgentEvent =>
  ({ type: 'done', taskId, workspace: 'assistant', reason: 'end_turn' }) as AgentEvent

describe('AgentControlCoordinator — desktop mode isolation', () => {
  it('BACKGROUND control does NOT minimize the main window (no foreground takeover)', () => {
    const { bus, controls, main, island } = make('background')
    bus.emit('agent:event', started('t1'))
    bus.emit('agent:event', toolCall('t1', 'desktop_screenshot'))
    bus.emit('agent:event', toolCall('t1', 'desktop_click'))
    expect(main.hidden).toBe(0) // main window stays up — no focus steal
    expect(island.shownInactive).toBe(0) // island pill not force-shown
    // The co-work signal is still emitted once (drives the background live-tracks panel).
    const active = controls.filter((c) => c.surface === 'desktop' && c.active)
    expect(active).toHaveLength(1)
    expect(active[0]?.mode).toBe('background')
  })

  it('FOREGROUND control minimizes the main window to the Island (takeover preserved)', () => {
    const { bus, controls, main, island } = make('foreground')
    bus.emit('agent:event', started('t2'))
    bus.emit('agent:event', toolCall('t2', 'desktop_click'))
    expect(main.hidden).toBe(1)
    expect(island.shownInactive).toBe(1)
    expect(controls.find((c) => c.surface === 'desktop' && c.active)?.mode).toBe('foreground')
  })

  it('BACKGROUND control leaves the window untouched on task end (nothing to restore)', () => {
    const { bus, main } = make('background')
    bus.emit('agent:event', started('t3'))
    bus.emit('agent:event', toolCall('t3', 'desktop_click'))
    bus.emit('agent:event', done('t3'))
    expect(main.hidden).toBe(0)
    expect(main.shown).toBe(0) // exitDesktopMode is a no-op when we never entered
  })

  it('FOREGROUND control restores the main window on task end', () => {
    const { bus, main } = make('foreground')
    bus.emit('agent:event', started('t4'))
    bus.emit('agent:event', toolCall('t4', 'desktop_click'))
    bus.emit('agent:event', done('t4'))
    expect(main.hidden).toBe(1)
    expect(main.shown).toBe(1) // restored
  })
})

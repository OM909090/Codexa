import type { DesktopElementTree, DesktopShot, IDesktopController } from '../contracts'
import { swallow } from '@shared/swallow'

export type DesktopMode = 'background' | 'foreground'

export interface DesktopControlRouterDeps {
  /** The background engine (cua-driver): no focus steal, element-aware, live tracks. */
  background: IDesktopController
  /** The foreground engine (xdotool): the visible takeover. */
  foreground: IDesktopController
  /** Initial mode. Default: 'background'. */
  defaultMode?: DesktopMode
  /** Whether the background engine is usable right now. When false, a
   *  background request transparently falls back to the foreground engine. */
  backgroundAvailable: () => boolean
}

/**
 * Routes the {@link IDesktopController} surface to one of two coexisting
 * engines and realizes the product's two-mode desktop control:
 *
 *   • BACKGROUND (cua-driver) — the default. The agent drives apps without
 *     moving the user's real pointer or stealing focus.
 *   • FOREGROUND (xdotool) — the visible takeover, selected when the user asks
 *     for foreground control.
 *
 * A background request while cua is unavailable transparently falls back to the
 * foreground engine, so desktop control never dead-ends. The agent flips modes
 * via {@link setMode} (wired to a tool separately); everything else is a thin
 * delegation to the active engine, so tool definitions, gating, workspace
 * scoping, and approval are all unchanged.
 */
export class DesktopControlRouter implements IDesktopController {
  private mode: DesktopMode

  constructor(private readonly deps: DesktopControlRouterDeps) {
    this.mode = deps.defaultMode ?? 'background'
  }

  getMode(): DesktopMode {
    return this.mode
  }

  setMode(mode: DesktopMode): void {
    this.mode = mode
  }

  /** Whether the effective engine right now is the cua background one. */
  isBackgroundActive(): boolean {
    return this.mode === 'background' && this.deps.backgroundAvailable()
  }

  /**
   * The engine that will ACTUALLY drive right now — 'background' only when
   * background mode is requested AND cua is available, otherwise 'foreground'
   * (the transparent fallback). This is what the overlay + badge must reflect:
   * `getMode()` returns the REQUESTED mode, so a 'background' request while cua
   * is down would tell the overlay "background" (paint nothing) while xdotool is
   * really moving the pointer — the user would see the pointer move with no cue.
   * Consumers that visualize control should read THIS, not `getMode()`.
   */
  effectiveMode(): DesktopMode {
    return this.isBackgroundActive() ? 'background' : 'foreground'
  }

  /** The engine that will actually handle calls at this instant. */
  private active(): IDesktopController {
    return this.isBackgroundActive() ? this.deps.background : this.deps.foreground
  }

  screenshot(): Promise<DesktopShot> {
    return this.active().screenshot()
  }

  screenshotTarget(query: string): Promise<DesktopShot | null> {
    const engine = this.active()
    return engine.screenshotTarget ? engine.screenshotTarget(query) : Promise.resolve(null)
  }

  click(nx: number, ny: number, opts?: { button?: 'left' | 'right' | 'middle'; double?: boolean }): Promise<void> {
    return this.active().click(nx, ny, opts)
  }

  move(nx: number, ny: number): Promise<void> {
    return this.active().move(nx, ny)
  }

  drag(
    fromNx: number,
    fromNy: number,
    toNx: number,
    toNy: number,
    opts?: { button?: 'left' | 'right' | 'middle' }
  ): Promise<void> {
    return this.active().drag(fromNx, fromNy, toNx, toNy, opts)
  }

  mouseDown(button?: 'left' | 'right' | 'middle'): Promise<void> {
    return this.active().mouseDown(button)
  }

  mouseUp(button?: 'left' | 'right' | 'middle'): Promise<void> {
    return this.active().mouseUp(button)
  }

  cursorPosition(): Promise<{ x: number; y: number }> {
    return this.active().cursorPosition()
  }

  type(text: string): Promise<void> {
    return this.active().type(text)
  }

  key(combo: string): Promise<void> {
    return this.active().key(combo)
  }

  scroll(nx: number, ny: number, amount: number): Promise<void> {
    return this.active().scroll(nx, ny, amount)
  }

  wait(ms: number): Promise<void> {
    return this.active().wait(ms)
  }

  listWindows(): Promise<string> {
    return this.active().listWindows()
  }

  async focusWindow(query: string): Promise<boolean> {
    const primary = this.active()
    try {
      if (await primary.focusWindow(query)) return true
    } catch (err) {
      // The catch IS the cross-engine fallback trigger, so absorbing it is correct
      // — but a primary engine that ALWAYS throws meant every focus silently paid
      // for two attempts, with nothing recording why.
      swallow(err, 'desktop.focus_engine_failed', { engine: 'primary' })
    }
    // Cross-engine fallback: the two engines focus by DIFFERENT mechanisms
    // (cua `bring_to_front` by pid/window_id vs xdotool `windowactivate` by X11
    // window), so when the active engine can't raise the window (unsupported
    // driver command, or the match missing from its window list) the other
    // engine often can. Desktop focus should never dead-end on one engine.
    // NEVER cross to the foreground engine while background is the active mode:
    // xdotool `windowactivate` would RAISE the window and steal focus, breaking
    // the whole point of background mode (no focus-steal). The fallback only
    // runs when foreground is already active (falling back to cua's focus-less
    // raise is harmless there).
    const other = primary === this.deps.background ? this.deps.foreground : this.deps.background
    if (other !== primary && !this.isBackgroundActive()) {
      try {
        if (await other.focusWindow(query)) return true
      } catch (err) {
        swallow(err, 'desktop.focus_engine_failed', { engine: 'fallback' })
      }
    }
    return false
  }

  activeWindow(): Promise<string> {
    return this.active().activeWindow()
  }

  elementSourceAvailable(): boolean {
    return this.active().elementSourceAvailable()
  }

  elementTree(): Promise<DesktopElementTree> {
    return this.active().elementTree()
  }
}

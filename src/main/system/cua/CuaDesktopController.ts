import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLogger } from '@shared/logger'
import type { DesktopElement, DesktopElementTree, DesktopShot, IDesktopController } from '../../contracts'
import { scrubSecretEnv } from '../../security/EnvScrubber'
import {
  callArgv,
  clickCall,
  dragCall,
  keyCall,
  moveCall,
  normToPixels,
  parseScreenSize,
  pngSize,
  screenshotCall,
  scrollCall,
  typeCall,
  type CuaCall,
  type CuaDelivery,
  type CuaScreenSize
} from './cuaProtocol'

const log = createLogger('cua-desktop')

/** Injectable transport: run a cua tool and resolve its parsed JSON result.
 *  Real impl shells out to `cua-driver call <tool> <json>`; tests inject a fake. */
export type CuaRunner = (tool: string, args: Record<string, unknown>) => Promise<unknown>

export interface CuaDesktopDeps {
  /** Path to the cua-driver binary (default: $CUA_DRIVER_BIN or 'cua-driver'). */
  binPath?: string
  /** Stable session id for the painted agent cursor + trajectory recording. */
  session?: string
  /** Input delivery mode. Background (default) never steals focus. */
  delivery?: CuaDelivery
  /** Injected transport (tests); omitted in production → execFile. */
  runner?: CuaRunner
  /** Injected file reader for screenshots (tests). */
  readShot?: (path: string) => Promise<Buffer>
}

/** Augment PATH so `cua-driver` resolves under a thin GUI-launch PATH, and
 *  scrub secret-shaped env from the agent-invoked child (parity with the
 *  xdotool controller's desktopEnv). */
function cuaEnv(): NodeJS.ProcessEnv {
  const extra = ['/usr/local/bin', `${process.env.HOME ?? ''}/.local/bin`]
  const merged = [process.env.PATH ?? '', ...extra].filter(Boolean).join(':')
  return { ...scrubSecretEnv(process.env), PATH: merged }
}

interface CuaWindow {
  window_id?: number
  pid?: number
  title?: string
  app_name?: string
  is_on_screen?: boolean
  z_index?: number
  bounds?: { x?: number; y?: number; width?: number; height?: number }
}

/**
 * Background desktop-control engine backed by cua-driver (the primary mode).
 *
 * Implements the same normalized [0,1] {@link IDesktopController} surface the
 * xdotool controller does, but routes every action through cua-driver's
 * daemon: element-aware AT-SPI targeting, a painted agent cursor that leaves
 * the user's real pointer alone, and honest structured refusals. Coordinates
 * are converted to true screen pixels (`scope:"desktop"`), and a desktop-scoped
 * session is opened lazily to unlock screen-absolute actions + the agent cursor
 * + trajectory recording (the "live tracks").
 *
 * Foreground/visible control remains the separate xdotool controller; this one
 * is always background + desktop scope.
 */
export class CuaDesktopController implements IDesktopController {
  private readonly bin: string
  private readonly session: string
  private readonly delivery: CuaDelivery
  private readonly runner: CuaRunner
  private readonly readShot: (path: string) => Promise<Buffer>
  private size: CuaScreenSize | null = null
  private sessionReady = false

  constructor(deps: CuaDesktopDeps = {}) {
    this.bin = deps.binPath ?? process.env.CUA_DRIVER_BIN ?? 'cua-driver'
    this.session = deps.session ?? `antigravity-${randomUUID().slice(0, 8)}`
    this.delivery = deps.delivery ?? 'background'
    this.runner = deps.runner ?? ((tool, args) => this.execCua(tool, args))
    this.readShot = deps.readShot ?? ((path) => readFile(path))
  }

  /** The session id backing the agent cursor + recording, for the live-tracks UI. */
  sessionId(): string {
    return this.session
  }

  private execCua(tool: string, args: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      execFile(
        this.bin,
        callArgv({ tool, args }),
        { timeout: 30_000, maxBuffer: 64 * 1024 * 1024, env: cuaEnv() },
        (err, stdout, stderr) => {
          if (err) {
            const detail = (stderr && stderr.toString().trim()) || err.message
            reject(new Error(`cua-driver ${tool} failed: ${detail}`))
            return
          }
          const text = (stdout ?? '').toString().trim()
          if (!text) {
            resolve({})
            return
          }
          try {
            resolve(JSON.parse(text))
          } catch {
            // Some tools may emit a plain string; wrap it so callers still get a value.
            resolve({ text })
          }
        }
      )
    })
  }

  private async call(call: CuaCall): Promise<unknown> {
    return this.runner(call.tool, call.args)
  }

  /** Open the desktop-scoped session once (idempotent). Unlocks screen-absolute
   *  actions and the painted agent cursor; failure degrades to session-less
   *  desktop scope (verified to still work) rather than blocking control. */
  private async ensureSession(): Promise<void> {
    if (this.sessionReady) return
    try {
      await this.runner('start_session', { session: this.session, capture_scope: 'desktop' })
    } catch (err) {
      log.warn('cua start_session failed; continuing session-less', err)
    }
    this.sessionReady = true
  }

  private async screenSize(): Promise<CuaScreenSize> {
    if (this.size && this.size.width > 0) return this.size
    this.size = parseScreenSize(await this.runner('get_screen_size', {}))
    if (this.size.width <= 0 || this.size.height <= 0) {
      throw new Error('cua-driver: could not determine screen size (is the daemon running / DISPLAY set?)')
    }
    return this.size
  }

  private actionOpts(): { delivery: CuaDelivery; session: string } {
    return { delivery: this.delivery, session: this.session }
  }

  async screenshot(): Promise<DesktopShot> {
    await this.ensureSession()
    const size = await this.screenSize()
    const dir = await mkdtemp(join(tmpdir(), 'cua-shot-'))
    const file = join(dir, 'shot.png')
    try {
      await this.call(screenshotCall(file, this.session))
      const buf = await this.readShot(file)
      return { dataUrl: `data:image/png;base64,${buf.toString('base64')}`, width: size.width, height: size.height }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  /** Capture ONE window (matched by title/app substring) via get_window_state's
   *  window-scoped screenshot, rather than the whole desktop. */
  async screenshotTarget(query: string): Promise<DesktopShot | null> {
    const q = String(query ?? '').toLowerCase().trim()
    if (!q) return null
    await this.ensureSession()
    const match = (await this.windows()).find((w) =>
      [w.title, w.app_name].some((s) => typeof s === 'string' && s.toLowerCase().includes(q))
    )
    if (!match || match.pid === undefined) return null
    const dir = await mkdtemp(join(tmpdir(), 'cua-win-'))
    const file = join(dir, 'win.png')
    try {
      const args: Record<string, unknown> = { pid: match.pid, screenshot_out_file: file, max_elements: 1, session: this.session }
      if (match.window_id !== undefined) args.window_id = match.window_id
      await this.runner('get_window_state', args)
      let buf: Buffer
      try {
        buf = await this.readShot(file)
      } catch (readErr) {
        // The window matched, but the CUA driver did NOT emit a window-scoped
        // screenshot file (common when the window is minimized/occluded, or the
        // driver build ignores `screenshot_out_file` for get_window_state). This
        // is an EXPECTED, graceful degradation — the caller falls back to a
        // full-screen capture — so emit ONE precise diagnostic line instead of a
        // raw ENOENT stack, and don't treat it as a hard failure.
        const code = (readErr as NodeJS.ErrnoException)?.code
        const win = match.window_id !== undefined ? `, window_id=${match.window_id}` : ''
        log.warn(
          `cua window screenshot unavailable for "${query}" (pid=${match.pid}${win}) — ` +
            `driver emitted no image${code ? ` (${code})` : ''}; falling back to full screen`
        )
        return null
      }
      const dims = pngSize(buf) ?? { width: match.bounds?.width ?? 0, height: match.bounds?.height ?? 0 }
      return { dataUrl: `data:image/png;base64,${buf.toString('base64')}`, width: dims.width, height: dims.height }
    } catch (err) {
      log.warn('cua screenshotTarget failed', err)
      return null
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  async click(nx: number, ny: number, opts?: { button?: 'left' | 'right' | 'middle'; double?: boolean }): Promise<void> {
    await this.ensureSession()
    const { x, y } = normToPixels(nx, ny, await this.screenSize())
    await this.call(clickCall(x, y, { ...this.actionOpts(), button: opts?.button, double: opts?.double }))
  }

  async move(nx: number, ny: number): Promise<void> {
    await this.ensureSession()
    const { x, y } = normToPixels(nx, ny, await this.screenSize())
    await this.call(moveCall(x, y, { scope: 'desktop', session: this.session }))
  }

  async drag(
    fromNx: number,
    fromNy: number,
    toNx: number,
    toNy: number,
    opts?: { button?: 'left' | 'right' | 'middle' }
  ): Promise<void> {
    await this.ensureSession()
    const size = await this.screenSize()
    const from = normToPixels(fromNx, fromNy, size)
    const to = normToPixels(toNx, toNy, size)
    // Ask the driver to INTERPOLATE the motion so the drag is smooth (and the
    // app crosses its drag threshold + tracks it continuously) instead of a
    // single teleport press→release that many apps read as a click. Duration +
    // step count scale with distance, clamped to a sane band.
    const { durationMs, steps } = dragMotion(from, to)
    await this.call(dragCall(from, to, { ...this.actionOpts(), button: opts?.button, durationMs, steps }))
  }

  /** Held-button sequences aren't background-safe without a window target in
   *  cua; the atomic {@link drag} is the supported press-drag-release path. */
  async mouseDown(): Promise<void> {
    throw new Error('cua background mode: use drag() for a press-drag-release; raw mouseDown is not supported.')
  }

  async mouseUp(): Promise<void> {
    throw new Error('cua background mode: use drag() for a press-drag-release; raw mouseUp is not supported.')
  }

  async cursorPosition(): Promise<{ x: number; y: number }> {
    const size = await this.screenSize()
    try {
      const pos = (await this.runner('get_cursor_position', {})) as { x?: number; y?: number }
      const px = typeof pos.x === 'number' ? pos.x : 0
      const py = typeof pos.y === 'number' ? pos.y : 0
      return { x: clamp01(px / (size.width || 1)), y: clamp01(py / (size.height || 1)) }
    } catch (err) {
      log.warn('cua get_cursor_position failed', err)
      return { x: 0, y: 0 }
    }
  }

  async type(text: string): Promise<void> {
    await this.ensureSession()
    await this.call(typeCall(text, this.actionOpts()))
  }

  async key(combo: string): Promise<void> {
    await this.ensureSession()
    await this.call(keyCall(combo, this.actionOpts()))
  }

  async scroll(_nx: number, _ny: number, amount: number): Promise<void> {
    // cua's `scroll` is direction-based on the focused region (no x,y accepted),
    // so the point is advisory; the agent focuses the target first.
    await this.ensureSession()
    await this.call(scrollCall(amount, this.actionOpts()))
  }

  async wait(ms: number): Promise<void> {
    const bounded = Math.max(0, Math.min(Math.round(Number.isFinite(ms) ? ms : 0), 10_000))
    await new Promise((resolve) => setTimeout(resolve, bounded))
  }

  private async windows(): Promise<CuaWindow[]> {
    const res = (await this.runner('list_windows', {})) as { windows?: CuaWindow[] }
    return Array.isArray(res.windows) ? res.windows : []
  }

  async listWindows(): Promise<string> {
    try {
      const lines = (await this.windows())
        .filter((w) => w.is_on_screen !== false)
        .map((w) => {
          const label = [w.app_name, w.title].filter(Boolean).join(': ')
          return label ? `• ${label}` : ''
        })
        .filter(Boolean)
      return lines.length ? lines.join('\n') : '(no windows)'
    } catch (err) {
      log.warn('cua list_windows failed', err)
      return '(window list unavailable — is the cua-driver daemon running?)'
    }
  }

  async focusWindow(query: string): Promise<boolean> {
    const q = String(query ?? '').toLowerCase().trim()
    if (!q) return false
    try {
      const match = (await this.windows()).find((w) =>
        [w.title, w.app_name].some((s) => typeof s === 'string' && s.toLowerCase().includes(q))
      )
      if (!match || match.pid === undefined) return false
      const args: Record<string, unknown> = { pid: match.pid }
      if (match.window_id !== undefined) args.window_id = match.window_id
      await this.runner('bring_to_front', args)
      return true
    } catch (err) {
      log.warn('cua focusWindow failed', err)
      return false
    }
  }

  async activeWindow(): Promise<string> {
    try {
      const wins = (await this.windows()).filter((w) => w.is_on_screen !== false)
      if (wins.length === 0) return '(unknown)'
      // Best-effort: the top-most on-screen window (highest z-index).
      const top = wins.reduce((a, b) => ((b.z_index ?? 0) > (a.z_index ?? 0) ? b : a))
      return [top.app_name, top.title].filter(Boolean).join(': ') || '(unknown)'
    } catch {
      return '(unknown)'
    }
  }

  /** cua exposes a real AT-SPI element source, so pointer tools are never gated. */
  elementSourceAvailable(): boolean {
    return true
  }

  /** Desktop orientation without a screenshot: on-screen windows as targetable
   *  elements with normalized centers (a coordinate source for no-vision models). */
  async elementTree(): Promise<DesktopElementTree> {
    try {
      const size = await this.screenSize()
      const wins = (await this.windows()).filter((w) => w.is_on_screen !== false && w.bounds)
      const elements: DesktopElement[] = wins.map((w, i) => {
        const b = w.bounds ?? {}
        const bx = b.x ?? 0
        const by = b.y ?? 0
        const bw = b.width ?? 0
        const bh = b.height ?? 0
        return {
          ref: i,
          role: 'window',
          label: [w.app_name, w.title].filter(Boolean).join(': ') || '(untitled)',
          center: {
            x: clamp01((bx + bw / 2) / (size.width || 1)),
            y: clamp01((by + bh / 2) / (size.height || 1))
          },
          bounds: {
            x: clamp01(bx / (size.width || 1)),
            y: clamp01(by / (size.height || 1)),
            width: clamp01(bw / (size.width || 1)),
            height: clamp01(bh / (size.height || 1))
          }
        }
      })
      if (elements.length === 0) {
        return { available: false, elements: [], detail: 'cua-driver reported no on-screen windows' }
      }
      return { available: true, elements }
    } catch (err) {
      log.warn('cua elementTree failed', err)
      return { available: false, elements: [], detail: 'cua-driver element read failed' }
    }
  }
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0))
}

/**
 * Derive a smooth drag's duration + interpolation step count from the pixel
 * distance travelled. A longer slide takes proportionally longer and uses more
 * intermediate MotionNotify events (so the app tracks it continuously), both
 * clamped to a sane band: short nudges stay snappy, long slides stay smooth
 * without dragging on. Pure so it is trivially unit-testable.
 */
export function dragMotion(
  from: { x: number; y: number },
  to: { x: number; y: number }
): { durationMs: number; steps: number } {
  const dist = Math.hypot(to.x - from.x, to.y - from.y)
  const durationMs = Math.round(Math.max(280, Math.min(1200, 260 + dist * 1.1)))
  const steps = Math.max(12, Math.min(40, Math.round(dist / 25)))
  return { durationMs, steps }
}

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import type { DesktopElement, DesktopElementTree, DesktopShot, IDesktopController } from '../../contracts'
import { parseCuaElements } from './cuaElements'
import { report } from '../../core/ErrorReporter'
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
  /** One-time guard for the "no elements parsed" field-mapping debug hint. */
  private loggedElementShape = false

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
      // Mark ready ONLY on a confirmed open. Previously this was set even when
      // start_session threw, so a failed (or later-expired) session was never
      // re-opened and every subsequent input action hit "session has ended"
      // forever. Leaving it false on failure lets the next action retry the open.
      this.sessionReady = true
    } catch (err) {
      log.warn('cua start_session failed; will retry on the next action', err)
    }
  }

  /**
   * True when the driver rejected a call because the desktop SESSION it needs
   * has ended. cua-driver garbage-collects idle sessions, so a controller whose
   * session was opened a while ago (while the agent was thinking, scripting a
   * voiceover, rendering…) finds it dead on the next click/type. The driver's
   * own message is "session '…' has ended … Call start_session with this id to
   * revive it". Window/query calls need no session, which is exactly why they
   * keep working while input silently dies — the precise symptom this detects.
   */
  private isSessionEnded(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err)
    return /\bsession\b/i.test(msg) && /(has ended|was rejected|not found|expired|revive)/i.test(msg)
  }

  /**
   * Run a session-scoped action, transparently REVIVING the desktop session and
   * retrying ONCE when the driver reports it has ended. Without this, every input
   * action (click/type/key/scroll/drag/screenshot) fails permanently after the
   * daemon GCs an idle session — even though window/query calls keep working —
   * and re-selecting "background" mode does NOT help (that never reopens the
   * session). Query-only calls deliberately do NOT go through here (they need no
   * session, so a spurious revive would only add latency).
   */
  private async runAction<T>(run: () => Promise<T>): Promise<T> {
    await this.ensureSession()
    try {
      return await run()
    } catch (err) {
      if (!this.isSessionEnded(err)) throw err
      log.warn('cua desktop session had ended — reviving it (same id) and retrying once')
      this.sessionReady = false
      await this.ensureSession()
      return await run()
    }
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
    const size = await this.screenSize()
    const dir = await mkdtemp(join(tmpdir(), 'cua-shot-'))
    const file = join(dir, 'shot.png')
    try {
      await this.runAction(() => this.call(screenshotCall(file, this.session)))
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
    const match = (await this.windows()).find((w) =>
      [w.title, w.app_name].some((s) => typeof s === 'string' && s.toLowerCase().includes(q))
    )
    if (!match || match.pid === undefined) return null
    const dir = await mkdtemp(join(tmpdir(), 'cua-win-'))
    const file = join(dir, 'win.png')
    try {
      const args: Record<string, unknown> = { pid: match.pid, screenshot_out_file: file, max_elements: 1, session: this.session }
      if (match.window_id !== undefined) args.window_id = match.window_id
      await this.runAction(() => this.runner('get_window_state', args))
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
      // As in the foreground controller: `null` already means "no window
      // matched", so using it for a real driver failure made a broken capture
      // path indistinguishable from a miss — the agent silently received the full
      // desktop instead. Note this is the HARD-failure branch; the expected
      // "driver emitted no image" case is handled above and returns null without
      // reporting.
      report({
        code: 'desktop.window_screenshot_failed',
        source: 'desktop',
        severity: 'warning',
        userMessage: 'A window-specific screenshot failed; the full screen was captured instead.',
        error: err,
        recoverable: true,
        notify: false
      })
      return null
    } finally {
      await rm(dir, { recursive: true, force: true }).catch((err) =>
        swallow(err, 'desktop.screenshot_tempdir_cleanup_failed', { dir })
      )
    }
  }

  async click(nx: number, ny: number, opts?: { button?: 'left' | 'right' | 'middle'; double?: boolean }): Promise<void> {
    const size = await this.screenSize()
    const { x, y } = normToPixels(nx, ny, size)
    // Diagnostic: normalized→pixel mapping + the screen size cua scaled against,
    // so a capture-vs-click mismatch (e.g. get_screen_size disagreeing with the
    // captured frame) is visible in the log rather than only as a wrong click.
    log.info('cua desktop click', { nx, ny, screenW: size.width, screenH: size.height, x, y })
    await this.runAction(() => this.call(clickCall(x, y, { ...this.actionOpts(), button: opts?.button, double: opts?.double })))
  }

  async move(nx: number, ny: number): Promise<void> {
    const { x, y } = normToPixels(nx, ny, await this.screenSize())
    await this.runAction(() => this.call(moveCall(x, y, { scope: 'desktop', session: this.session })))
  }

  async drag(
    fromNx: number,
    fromNy: number,
    toNx: number,
    toNy: number,
    opts?: { button?: 'left' | 'right' | 'middle' }
  ): Promise<void> {
    const size = await this.screenSize()
    const from = normToPixels(fromNx, fromNy, size)
    const to = normToPixels(toNx, toNy, size)
    // Ask the driver to INTERPOLATE the motion so the drag is smooth (and the
    // app crosses its drag threshold + tracks it continuously) instead of a
    // single teleport press→release that many apps read as a click. Duration +
    // step count scale with distance, clamped to a sane band.
    const { durationMs, steps } = dragMotion(from, to)
    await this.runAction(() => this.call(dragCall(from, to, { ...this.actionOpts(), button: opts?.button, durationMs, steps })))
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
    await this.runAction(() => this.call(typeCall(text, this.actionOpts())))
  }

  async key(combo: string): Promise<void> {
    await this.runAction(() => this.call(keyCall(combo, this.actionOpts())))
  }

  async scroll(_nx: number, _ny: number, amount: number): Promise<void> {
    // cua's `scroll` is direction-based on the focused region (no x,y accepted),
    // so the point is advisory; the agent focuses the target first.
    await this.runAction(() => this.call(scrollCall(amount, this.actionOpts())))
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

  /** Desktop orientation without a screenshot. PREFERS the fine-grained AT-SPI
   *  element tree (buttons, fields, menu items…) from get_desktop_state so a
   *  model can target real controls by #ref; FALLS BACK to on-screen windows
   *  when the driver returns nothing parseable, so behavior never regresses. */
  async elementTree(): Promise<DesktopElementTree> {
    try {
      const size = await this.screenSize()
      const fine = await this.fineElements(size)
      if (fine.length > 0) return { available: true, elements: fine }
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

  /**
   * Fine-grained AT-SPI elements from get_desktop_state, normalized to [0,1].
   * Returns [] on ANY problem (no tree, unrecognized schema, driver error) so
   * elementTree() falls back to windows — a schema mismatch degrades, never breaks.
   */
  private async fineElements(size: CuaScreenSize): Promise<DesktopElement[]> {
    try {
      const state = await this.runAction(() => this.runner('get_desktop_state', { max_elements: 120, session: this.session }))
      const { elements, sampleKeys } = parseCuaElements(state, size, { max: 100 })
      if (elements.length === 0 && sampleKeys.length > 0 && !this.loggedElementShape) {
        this.loggedElementShape = true
        // One-time hint so the driver's real AX field names can be mapped if
        // they differ from the tolerated set.
        log.debug('cua get_desktop_state: no elements parsed; first node keys =', sampleKeys)
      }
      return elements
    } catch (err) {
      log.warn('cua fineElements failed; falling back to windows', err)
      return []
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

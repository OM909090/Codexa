import { execFile } from 'node:child_process'
import { createLogger } from '@shared/logger'
import type { DesktopElement, DesktopElementTree, DesktopShot, IDesktopController } from '../contracts'
import { report } from '../core/ErrorReporter'
import { scrubSecretEnv } from '../security/EnvScrubber'

const log = createLogger('desktop')

/**
 * The low-level element/accessibility source the controller reads for the
 * non-vision orientation path (§2.32). Injectable so the seam is testable with
 * a fake tree and CI-safe without a live display. BOTH methods MUST be
 * non-throwing — a failed/absent read degrades to "unavailable", never an
 * exception (the controller additionally guards them defensively).
 */
export interface DesktopA11yBridge {
  /** Cheap, synchronous availability probe (never throws). */
  available(): boolean
  /** Enumerate on-screen elements (never throws; `[]` when unavailable). */
  enumerate(): Promise<DesktopElement[]>
}

/**
 * Default platform bridge. It reports UNAVAILABLE by design: the live AT-SPI /
 * window-tree enumeration on a real X session is deferred to Task 11
 * (Requirement 3.17). Until that read is implemented AND verified live, the
 * real source honestly reports unavailable so a no-vision model's coordinate
 * pointer tools stay safely gated behind the `requires_vision` error (§2.31)
 * rather than trusting an unverified element read. The full seam — the
 * `desktop_snapshot` tool and the `hasElementCoordinateSource` wiring — is in
 * place around it; Task 11 flips this on after the live read is confirmed. It
 * never throws and never assumes a live X session (headless/CI-safe).
 */
function defaultA11yBridge(): DesktopA11yBridge {
  return {
    available: () => false,
    enumerate: async () => []
  }
}

const BUTTON_CODE: Record<string, string> = { left: '1', middle: '2', right: '3' }

/** Drag timing (real pauses): dwell after press / before release so the app
 *  registers a drag rather than a click, and a per-step gap so intermediate
 *  motion is tracked continuously. */
const DRAG_DWELL_MS = 60
const DRAG_STEP_MS = 16

/** Upper bound on an explicit wait so the model can't stall the loop. */
const MAX_WAIT_MS = 10_000

/** Upper bound on a key-combo string — real chords are short; anything longer
 *  is malformed/abusive and rejected before it reaches xdotool. */
const MAX_KEY_LEN = 64

/** Strip C0/C1 control chars EXCEPT tab (\x09) and newline (\x0a) so an embedded
 *  ESC/etc. is typed literally-or-dropped rather than emitted as a raw keypress
 *  that fires a shortcut. */
const TYPE_STRIP = /[\x00-\x08\x0b-\x1f\x7f]/g

/** Allowed xdotool key modifiers (case-insensitive). */
const KEY_MODIFIERS = new Set(['ctrl', 'control', 'alt', 'altgr', 'shift', 'super', 'meta', 'win', 'hyper', 'mod1', 'mod4'])

/** A named keysym token (letters/digits/underscore): "Return", "Page_Up", "F12", "a", "space". */
const KEY_TOKEN = /^[A-Za-z0-9_]+$/

/** Single printable-ASCII punctuation keysyms that may appear as the final key. */
const KEY_PUNCT = new Set([...'`-=[]\\;\',./~!@#$%^&*()_+{}|:"<>?'])

/**
 * Linux/X11 desktop automation (the UI-TARS "computer" surface).
 *
 * Input is driven by `xdotool`; screenshots use ImageMagick `import -window root`
 * (scrot/maim/grim are not required). All pointer coordinates are normalized
 * [0,1] and scaled to the live display geometry, so the model can reason in
 * resolution-independent space exactly like UI-TARS' `click(start_box:[x,y])`.
 *
 * Pointer moves use xdotool `--sync` so a click/type never races ahead of the
 * cursor actually arriving, and command failures surface the tool's stderr so
 * a missing binary (xdotool/wmctrl/import) is diagnosable instead of silent.
 */
export class DesktopController implements IDesktopController {
  private geometry: { width: number; height: number } | null = null

  /**
   * @param a11y Injectable accessibility/element bridge — the non-vision
   *   element-coordinate source (§2.32). Defaults to the guarded platform
   *   bridge (currently "unavailable" — the live read lands in Task 11); tests
   *   inject a fake so the seam is exercised without a live X session.
   */
  constructor(private readonly a11y: DesktopA11yBridge = defaultA11yBridge()) {}

  async screenshot(): Promise<DesktopShot> {
    const png = await this.runBuffer('import', ['-window', 'root', 'png:-'])
    // Re-query geometry on each capture so a resolution change or monitor
    // hotplug doesn't leave click scaling stuck on stale dimensions.
    this.geometry = null
    // Prefer the ACTUAL captured image dimensions (parsed from the PNG header)
    // so normalized coordinates map to exactly what the model sees. Only fall
    // back to querying display geometry when the PNG size is unreadable — and
    // if THAT also fails, surface the clear "unavailable" error (§2.11) rather
    // than assuming a resolution.
    const png_dims = readPngSize(png)
    const geo = png_dims ?? (await this.displayGeometry())
    const width = geo.width
    const height = geo.height
    // Keep the pointer-scaling geometry aligned with the captured image.
    this.geometry = { width, height }
    return {
      dataUrl: `data:image/png;base64,${png.toString('base64')}`,
      width,
      height
    }
  }

  /** Capture ONE window matched by title (xdotool search) via `import -window`.
   *  Returns null when no window matches, so the caller falls back to full-screen. */
  async screenshotTarget(query: string): Promise<DesktopShot | null> {
    const q = String(query ?? '').trim()
    if (!q) return null
    try {
      const out = await this.run('xdotool', ['search', '--name', q])
      const id = out.trim().split(/\s+/).filter(Boolean)[0]
      if (!id) return null
      const png = await this.runBuffer('import', ['-window', id, 'png:-'])
      if (png.length === 0) return null
      const dims = readPngSize(png) ?? (await this.displayGeometry())
      return { dataUrl: `data:image/png;base64,${png.toString('base64')}`, width: dims.width, height: dims.height }
    } catch (err) {
      // `null` is a MEANINGFUL result here ("no window matched" → the caller
      // falls back to full screen), so returning it for a genuine tooling failure
      // erased the difference between the two: a broken xdotool/import silently
      // handed the agent the whole desktop every time, and it went on to reason
      // about the wrong image. The contract is kept (Wave 4.10 owns turning this
      // into a verified ActionResult) but the fault is now recorded and counted.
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
    }
  }

  async click(nx: number, ny: number, opts?: { button?: 'left' | 'right' | 'middle'; double?: boolean }): Promise<void> {
    const { x, y } = await this.toPixels(nx, ny)
    const button = BUTTON_CODE[opts?.button ?? 'left'] ?? '1'
    // --sync ensures the pointer has actually arrived before we click;
    // --clearmodifiers drops any stuck modifier so this can't misfire as a
    // ctrl/shift-click (a common foreground-reliability failure).
    const args = ['mousemove', '--sync', String(x), String(y), 'click', '--clearmodifiers']
    if (opts?.double) args.push('--repeat', '2', '--delay', '120')
    args.push(button)
    await this.run('xdotool', args)
  }

  async move(nx: number, ny: number): Promise<void> {
    const { x, y } = await this.toPixels(nx, ny)
    await this.run('xdotool', ['mousemove', '--sync', String(x), String(y)])
  }

  async drag(
    fromNx: number,
    fromNy: number,
    toNx: number,
    toNy: number,
    opts?: { button?: 'left' | 'right' | 'middle' }
  ): Promise<void> {
    const from = await this.toPixels(fromNx, fromNy)
    const to = await this.toPixels(toNx, toNy)
    const button = BUTTON_CODE[opts?.button ?? 'left'] ?? '1'
    await this.run('xdotool', ['mousemove', '--sync', String(from.x), String(from.y)])
    await this.run('xdotool', ['mousedown', '--clearmodifiers', button])
    try {
      // Dwell after pressing so the app registers a drag-START (crosses its
      // drag threshold) instead of collapsing press+release into a click — the
      // single biggest foreground-drag reliability failure.
      await this.pause(DRAG_DWELL_MS)
      const steps = 10
      for (let i = 1; i <= steps; i++) {
        const x = Math.round(from.x + ((to.x - from.x) * i) / steps)
        const y = Math.round(from.y + ((to.y - from.y) * i) / steps)
        await this.run('xdotool', ['mousemove', '--sync', String(x), String(y)])
        // Space the motion events so the app can track the drag continuously.
        await this.pause(DRAG_STEP_MS)
      }
      // Settle at the destination so the drop registers before release.
      await this.pause(DRAG_DWELL_MS)
    } finally {
      await this.run('xdotool', ['mouseup', '--clearmodifiers', button]).catch(() => undefined)
    }
  }

  async mouseDown(button?: 'left' | 'right' | 'middle'): Promise<void> {
    await this.run('xdotool', ['mousedown', '--clearmodifiers', BUTTON_CODE[button ?? 'left'] ?? '1'])
  }

  async mouseUp(button?: 'left' | 'right' | 'middle'): Promise<void> {
    await this.run('xdotool', ['mouseup', '--clearmodifiers', BUTTON_CODE[button ?? 'left'] ?? '1'])
  }

  async cursorPosition(): Promise<{ x: number; y: number }> {
    const { width, height } = await this.displayGeometry()
    try {
      const out = await this.run('xdotool', ['getmouselocation', '--shell'])
      const px = /X=(\d+)/.exec(out)
      const py = /Y=(\d+)/.exec(out)
      const x = px ? Number(px[1]) : 0
      const y = py ? Number(py[1]) : 0
      return { x: clamp01(x / (width || 1)), y: clamp01(y / (height || 1)) }
    } catch (err) {
      log.warn('cursorPosition failed', err)
      return { x: 0, y: 0 }
    }
  }

  async type(text: string): Promise<void> {
    // Strip control chars (keeping tab/newline) so an embedded ESC/etc. is not
    // emitted as a raw keypress that fires a shortcut instead of being typed
    // literally. `--` already prevents a leading-"-" from being parsed as an
    // xdotool option (arg injection).
    const safe = String(text ?? '').replace(TYPE_STRIP, '')
    if (!safe) return
    // A small inter-key delay makes fast typing reliable in apps that debounce
    // input (search boxes, address bars) instead of dropping characters.
    await this.run('xdotool', ['type', '--clearmodifiers', '--delay', '12', '--', safe])
  }

  async key(combo: string): Promise<void> {
    // xdotool key syntax: e.g. "ctrl+s", "Return", "alt+Tab". Validate against a
    // structural allowlist and reject session-seizing combos BEFORE anything
    // reaches xdotool; `--` additionally stops a leading-"-" token from being
    // parsed as an option (arg injection).
    const safe = validateKeyCombo(combo)
    await this.run('xdotool', ['key', '--clearmodifiers', '--', safe])
  }

  async scroll(nx: number, ny: number, amount: number): Promise<void> {
    const { x, y } = await this.toPixels(nx, ny)
    await this.run('xdotool', ['mousemove', '--sync', String(x), String(y)])
    const button = amount >= 0 ? '5' : '4' // 5 = down, 4 = up
    const ticks = Math.min(Math.abs(Math.round(amount)) || 1, 50)
    // --delay spaces the wheel ticks so apps that debounce the scroll wheel
    // don't coalesce/drop them; --clearmodifiers stops a stuck ctrl from turning
    // the wheel into a zoom gesture.
    await this.run('xdotool', ['click', '--clearmodifiers', '--repeat', String(ticks), '--delay', '25', button])
  }

  async wait(ms: number): Promise<void> {
    const bounded = Math.max(0, Math.min(Math.round(Number.isFinite(ms) ? ms : 0), MAX_WAIT_MS))
    await new Promise((resolve) => setTimeout(resolve, bounded))
  }

  /** List open windows (id + title) so the agent can orient without vision. */
  async listWindows(): Promise<string> {
    try {
      const out = await this.run('wmctrl', ['-l'])
      const lines = out
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
          // wmctrl -l: "<id> <desktop> <host> <title>"
          const parts = l.split(/\s+/)
          const title = parts.slice(3).join(' ')
          return title ? `• ${title}` : ''
        })
        .filter(Boolean)
      return lines.length ? lines.join('\n') : '(no windows)'
    } catch (err) {
      log.warn('listWindows failed', err)
      return '(window list unavailable — is wmctrl installed?)'
    }
  }

  /** Raise/focus the first window whose title contains `query`. */
  async focusWindow(query: string): Promise<boolean> {
    try {
      await this.run('wmctrl', ['-a', query])
      return true
    } catch (err) {
      log.warn('focusWindow failed', err)
      return false
    }
  }

  /** Title of the currently focused window. */
  async activeWindow(): Promise<string> {
    try {
      const out = await this.run('xdotool', ['getactivewindow', 'getwindowname'])
      return out.trim() || '(unknown)'
    } catch {
      return '(unknown)'
    }
  }

  /**
   * Whether the non-vision element source is usable right now. Delegates to the
   * injected bridge and swallows any probe error → `false`, so a caller (the
   * `hasElementCoordinateSource` guard) can consult it synchronously on every
   * pointer call without risk of a throw.
   */
  elementSourceAvailable(): boolean {
    try {
      return this.a11y.available() === true
    } catch (err) {
      log.warn('elementSourceAvailable probe failed', err)
      return false
    }
  }

  /**
   * Coordinate-bearing element read for the non-vision orientation path
   * (`desktop_snapshot`, §2.32). Fully GUARDED so it is safe to call in a
   * headless/CI process with no display: if the bridge reports unavailable, or
   * its enumeration throws, this resolves to `{ available: false, elements: [] }`
   * WITHOUT throwing — it never assumes a live X session.
   */
  async elementTree(): Promise<DesktopElementTree> {
    let available = false
    try {
      available = this.a11y.available() === true
    } catch (err) {
      log.warn('elementTree availability probe failed', err)
      available = false
    }
    if (!available) {
      return {
        available: false,
        elements: [],
        detail: 'no desktop accessibility bridge (AT-SPI unavailable or no display)'
      }
    }
    try {
      const elements = await this.a11y.enumerate()
      return { available: true, elements: Array.isArray(elements) ? elements : [] }
    } catch (err) {
      // Never assume a live X session — a failed read degrades to "unavailable"
      // rather than throwing, so a headless/CI call is safe (§2.32 / 3.17).
      log.warn('elementTree enumeration failed', err)
      return { available: false, elements: [], detail: 'desktop element enumeration failed' }
    }
  }

  /** Real wall-clock pause (mousemove has no `--delay`), used to give drags the
   *  dwell + inter-step spacing X11 apps need to track them as drags. */
  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  private async toPixels(nx: number, ny: number): Promise<{ x: number; y: number }> {
    const { width, height } = await this.displayGeometry()
    const cx = Math.round(clamp01(nx) * width)
    const cy = Math.round(clamp01(ny) * height)
    // Diagnostic: the exact normalized→pixel mapping + the display geometry it
    // scaled against. If clicks land wrong, this line reveals whether the fault
    // is the incoming coordinate or a stale/mismatched screen geometry (HiDPI,
    // multi-monitor).
    log.info('desktop toPixels', { nx, ny, width, height, x: cx, y: cy })
    return { x: cx, y: cy }
  }

  private async displayGeometry(): Promise<{ width: number; height: number }> {
    if (this.geometry) return this.geometry
    // Do NOT silently assume 1920x1080 (bugfix.md §2.11): on any other
    // resolution every normalized click/drag/scroll would scale to the wrong
    // pixel and land in the wrong place. If geometry can't be determined,
    // desktop pointer control is genuinely unavailable — surface that clearly.
    let out: string
    try {
      out = await this.run('xdotool', ['getdisplaygeometry'])
    } catch (err) {
      log.warn('getdisplaygeometry failed', err)
      throw new Error(
        'desktop control unavailable: could not determine display geometry (is xdotool installed / DISPLAY set?)'
      )
    }
    const [w, h] = out.trim().split(/\s+/).map(Number)
    if (w && h) {
      this.geometry = { width: w, height: h }
      return this.geometry
    }
    throw new Error(
      'desktop control unavailable: could not parse display geometry from xdotool getdisplaygeometry'
    )
  }

  private run(cmd: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(cmd, args, { timeout: 10_000, env: desktopEnv() }, (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr && stderr.toString().trim()) || err.message
          reject(new Error(`${cmd} failed: ${detail}`))
        } else resolve(stdout)
      })
    })
  }

  private runBuffer(cmd: string, args: string[]): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      execFile(cmd, args, { timeout: 15_000, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, env: desktopEnv() }, (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr && stderr.toString().trim()) || err.message
          reject(new Error(`${cmd} failed: ${detail}`))
        } else resolve(stdout as Buffer)
      })
    })
  }
}

/** Augment PATH so xdotool/wmctrl/import resolve under a thin GUI-launch PATH.
 *  Scrubs secret-shaped env vars first — these binaries are agent-invoked
 *  (desktop_* tools) and have no legitimate need for API keys/tokens that may
 *  be exported in the parent process env. */
function desktopEnv(): NodeJS.ProcessEnv {
  const extra = ['/usr/local/bin', '/opt/homebrew/bin', `${process.env.HOME ?? ''}/.local/bin`]
  const merged = [process.env.PATH ?? '', ...extra].filter(Boolean).join(':')
  return { ...scrubSecretEnv(process.env), PATH: merged }
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0))
}

/** Normalize a modifier alias to a canonical name for destructive-combo checks. */
function canonicalMod(mod: string): string {
  switch (mod) {
    case 'control':
      return 'ctrl'
    case 'meta':
    case 'win':
    case 'mod4':
      return 'super'
    case 'mod1':
      return 'alt'
    default:
      return mod
  }
}

/**
 * Validate a model-supplied `xdotool key` combo against a STRUCTURAL allowlist
 * (known modifiers + a single named/punctuation keysym per chord) and reject
 * session-seizing chords, BEFORE anything reaches xdotool. This prevents both
 * arg injection (only `[A-Za-z0-9_]`/known-punct tokens survive) and the model
 * grabbing the session (screen lock / VT switch / X-server kill). Returns the
 * sanitized combo string; throws a clear Error the tool surfaces as a failure.
 */
function validateKeyCombo(combo: string): string {
  const raw = String(combo ?? '').replace(TYPE_STRIP, '').trim()
  if (!raw) throw new Error('key rejected: empty combo')
  if (raw.length > MAX_KEY_LEN) throw new Error(`key rejected: combo too long (max ${MAX_KEY_LEN} chars)`)
  // A space-separated SEQUENCE of chords is allowed (xdotool presses each in
  // turn), but capped so a single call can't emit an unbounded key storm.
  const chords = raw.split(/\s+/).filter(Boolean)
  if (chords.length > 8) throw new Error('key rejected: too many chords in one call (max 8)')
  for (const chord of chords) validateChord(chord)
  return chords.join(' ')
}

function validateChord(chord: string): void {
  const parts = chord.split('+')
  // An empty part means a leading/trailing/double "+" — malformed.
  if (parts.some((p) => p === '')) throw new Error(`key rejected: malformed combo "${chord}"`)
  const key = parts[parts.length - 1]
  // `parts` always has ≥1 element and none is empty (checked above), so `key` is
  // a non-empty string — narrow it explicitly for the compiler (noUncheckedIndexedAccess).
  if (key === undefined) throw new Error(`key rejected: malformed combo "${chord}"`)
  const mods = parts.slice(0, -1)
  const modSet = new Set<string>()
  for (const m of mods) {
    const lm = m.toLowerCase()
    if (!KEY_MODIFIERS.has(lm)) throw new Error(`key rejected: unknown modifier "${m}"`)
    modSet.add(canonicalMod(lm))
  }
  // The final key must be a named keysym token OR a single punctuation keysym.
  const isNamed = KEY_TOKEN.test(key)
  const isPunct = key.length === 1 && KEY_PUNCT.has(key)
  if (!isNamed && !isPunct) throw new Error(`key rejected: invalid key "${key}"`)

  // Refuse session-seizing chords a model has no legitimate reason to send.
  const keyLower = key.toLowerCase()
  const has = (m: string): boolean => modSet.has(m)
  if (has('super') && keyLower === 'l') throw new Error('key rejected: super+l would lock the screen')
  if (has('ctrl') && has('alt')) {
    if (/^f\d+$/.test(keyLower)) throw new Error('key rejected: ctrl+alt+Fn would switch virtual terminal')
    if (keyLower === 'delete' || keyLower === 'backspace') {
      throw new Error(`key rejected: ctrl+alt+${key} could terminate the session`)
    }
  }
}

/**
 * Read a PNG's pixel dimensions from its IHDR chunk (width/height are the two
 * big-endian uint32s at byte offsets 16 and 20). Returns null if the buffer
 * isn't a PNG so callers fall back to the queried display geometry.
 */
function readPngSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  if (!width || !height) return null
  return { width, height }
}

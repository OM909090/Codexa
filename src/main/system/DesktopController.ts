import { execFile } from 'node:child_process'
import { createLogger } from '@shared/logger'
import type { DesktopShot, IDesktopController } from '../contracts'
import { scrubSecretEnv } from '../security/EnvScrubber'

const log = createLogger('desktop')

const BUTTON_CODE: Record<string, string> = { left: '1', middle: '2', right: '3' }

/** Upper bound on an explicit wait so the model can't stall the loop. */
const MAX_WAIT_MS = 10_000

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

  async click(nx: number, ny: number, opts?: { button?: 'left' | 'right' | 'middle'; double?: boolean }): Promise<void> {
    const { x, y } = await this.toPixels(nx, ny)
    const button = BUTTON_CODE[opts?.button ?? 'left'] ?? '1'
    // --sync ensures the pointer has actually arrived before we click.
    const args = ['mousemove', '--sync', String(x), String(y), 'click']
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
    await this.run('xdotool', ['mousedown', button])
    try {
      const steps = 8
      for (let i = 1; i <= steps; i++) {
        const x = Math.round(from.x + ((to.x - from.x) * i) / steps)
        const y = Math.round(from.y + ((to.y - from.y) * i) / steps)
        await this.run('xdotool', ['mousemove', '--sync', String(x), String(y)])
      }
    } finally {
      await this.run('xdotool', ['mouseup', button]).catch(() => undefined)
    }
  }

  async mouseDown(button?: 'left' | 'right' | 'middle'): Promise<void> {
    await this.run('xdotool', ['mousedown', BUTTON_CODE[button ?? 'left'] ?? '1'])
  }

  async mouseUp(button?: 'left' | 'right' | 'middle'): Promise<void> {
    await this.run('xdotool', ['mouseup', BUTTON_CODE[button ?? 'left'] ?? '1'])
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
    // A small inter-key delay makes fast typing reliable in apps that debounce
    // input (search boxes, address bars) instead of dropping characters.
    await this.run('xdotool', ['type', '--clearmodifiers', '--delay', '12', '--', text])
  }

  async key(combo: string): Promise<void> {
    // xdotool key syntax: e.g. "ctrl+s", "Return", "alt+Tab".
    await this.run('xdotool', ['key', '--clearmodifiers', combo])
  }

  async scroll(nx: number, ny: number, amount: number): Promise<void> {
    const { x, y } = await this.toPixels(nx, ny)
    await this.run('xdotool', ['mousemove', '--sync', String(x), String(y)])
    const button = amount >= 0 ? '5' : '4' // 5 = down, 4 = up
    const ticks = Math.min(Math.abs(Math.round(amount)) || 1, 50)
    await this.run('xdotool', ['click', '--repeat', String(ticks), button])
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

  private async toPixels(nx: number, ny: number): Promise<{ x: number; y: number }> {
    const { width, height } = await this.displayGeometry()
    const cx = Math.round(clamp01(nx) * width)
    const cy = Math.round(clamp01(ny) * height)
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

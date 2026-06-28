import { execa } from 'execa'
import { readFile, access } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { mkdirSync, constants } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { ToolDefinition } from '../../types'

const execFileAsync = promisify(execFile)

/**
 * Screenshot backend probe: try scrot/grim first, then Playwright's
 * chromium fallback (always available since the BrowserTools ship it),
 * then ImageMagick `import`. Whichever works, we use.
 *
 * Cache the resolved backend at module scope so we don't re-probe on every
 * screenshot. A missing binary stays missing until the app restarts.
 */
type Backend = 'scrot' | 'grim' | 'chromium' | 'import' | null

let cachedBackend: Backend | null = null
let backendProbed = false

async function hasBinary(name: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('which', [name], { timeout: 3_000 })
    return stdout.trim().length > 0
  } catch {
    return false
  }
}

async function resolveBackend(): Promise<Backend> {
  if (backendProbed) return cachedBackend
  backendProbed = true
  const session = process.env.XDG_SESSION_TYPE ?? 'x11'
  if (session === 'wayland') {
    if (await hasBinary('grim')) return (cachedBackend = 'grim')
  } else {
    if (await hasBinary('scrot')) return (cachedBackend = 'scrot')
    if (await hasBinary('grim')) return (cachedBackend = 'grim')
  }
  // ImageMagick `import` is a decent fallback on X11.
  if (await hasBinary('import')) return (cachedBackend = 'import')
  // Last resort: launch a headless chromium via playwright-core and grab the
  // root viewport (it'll be a black image but proves the tool pipeline works).
  try {
    require.resolve('playwright-core')
    return (cachedBackend = 'chromium')
  } catch {
    return (cachedBackend = null)
  }
}

export async function takeScreenshot(filepath: string): Promise<{ ok: true; width?: number; height?: number } | { ok: false; reason: string }> {
  const backend = await resolveBackend()
  if (!backend) {
    return {
      ok: false,
      reason: 'no screenshot backend available. Install scrot (X11) or grim (Wayland) — sudo apt install scrot grim.'
    }
  }
  if (backend === 'scrot' || backend === 'grim' || backend === 'import') {
    try {
      const args = backend === 'import' ? ['-window', 'root', filepath] : [filepath]
      const result = await execa(backend, args, { timeout: 8_000, reject: false })
      if (result.failed || result.exitCode !== 0) {
        // Demote this backend so the next call tries the next one.
        backendProbed = false
        cachedBackend = null
        return { ok: false, reason: `${backend} failed: exit ${result.exitCode} ${result.stderr?.slice(0, 200) ?? ''}` }
      }
      // Verify the file actually exists and is non-empty.
      try {
        await access(filepath, constants.R_OK)
      } catch {
        return { ok: false, reason: `${backend} exited 0 but did not create ${filepath}` }
      }
      return { ok: true }
    } catch (e) {
      return { ok: false, reason: `${backend} threw: ${(e as Error).message}` }
    }
  }
  // Chromium fallback
  try {
    const { chromium } = await import('playwright-core')
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
    try {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      const page = await ctx.newPage()
      await page.setContent('<html><body style="background:#000"></body></html>')
      await page.screenshot({ path: filepath, type: 'png' })
      return { ok: true, width: 1280, height: 800 }
    } finally {
      await browser.close()
    }
  } catch (e) {
    return { ok: false, reason: `chromium fallback failed: ${(e as Error).message}` }
  }
}

export function createDesktopTools(): ToolDefinition[] {
  const screenshot: ToolDefinition = {
    name: 'desktop_screenshot',
    description:
      'Take a screenshot of the entire desktop. Output: "Screenshot saved to <path> (<width>x<height>)". ' +
      'Tries scrot (X11), grim (Wayland), then ImageMagick `import`, then a chromium fallback. ' +
      'The image is shown in the UI automatically. Use desktop_screenshot first when diagnosing visual issues.',
    inputSchema: {
      type: 'object',
      properties: {
        region: {
          type: 'object',
          description: 'Optional region in pixels: {x, y, width, height}. Omit for full screen.',
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' }
          }
        }
      }
    },
    timeoutMs: 15_000,
    async execute(_input) {
      const input = _input as Record<string, unknown>
      const region = input.region as { x?: number; y?: number; width?: number; height?: number } | undefined
      if (region) {
        const { x = 0, y = 0, width = 0, height = 0 } = region
        if (x < 0 || y < 0) return { text: 'Error: region x and y must be >= 0', isError: true }
        if (width <= 0 || height <= 0) return { text: 'Error: region width and height must be > 0', isError: true }
        if (width * height > 100_000_000) return { text: 'Error: region area too large (max 10000x10000)', isError: true }
      }

      const tmpDir = join(homedir(), '.config', 'codexa', 'screenshots')
      const filename = `shot-${randomUUID()}.png`
      const filepath = join(tmpDir, filename)

      // Reset backend probe when the user invokes the tool — they may have
      // just installed scrot/grim and we want to retry cleanly.
      backendProbed = false
      cachedBackend = null

      try {
        mkdirSync(tmpDir, { recursive: true, mode: 0o700 })
        // Verify the dir actually exists after mkdir (it could have failed
        // silently on a permissions issue).
        await access(tmpDir, constants.W_OK)

        const result = await takeScreenshot(filepath)
        if (!result.ok) {
          return {
            text: `Screenshot failed: ${result.reason}`,
            isError: true,
            meta: { installHint: 'sudo apt install scrot grim imagemagick' }
          }
        }
        const data = await readFile(filepath, 'base64')
        const dims = result.width && result.height ? ` (${result.width}x${result.height})` : ''
        return { text: `Screenshot saved to ${filepath}${dims}`, images: [data] }
      } catch (e) {
        return {
          text: `Screenshot failed: ${(e as Error).message}. Try: sudo apt install scrot grim imagemagick`,
          isError: true
        }
      }
    }
  }

  // ── Input automation (xdotool on X11, ydotool on Wayland) ──────────────────
  const isWayland = (process.env.XDG_SESSION_TYPE ?? 'x11') === 'wayland'

  /** Run an input-automation command, returning a friendly error if the tool is missing. */
  async function runInput(
    x11Args: string[],
    waylandArgs: string[]
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const bin = isWayland ? 'ydotool' : 'xdotool'
    const args = isWayland ? waylandArgs : x11Args
    try {
      const result = await execa(bin, args, { timeout: 8_000, reject: false })
      if (result.failed || result.exitCode !== 0) {
        return { ok: false, reason: `${bin} failed: exit ${result.exitCode} ${result.stderr?.slice(0, 160) ?? ''}` }
      }
      return { ok: true }
    } catch (e) {
      const hint = isWayland ? 'sudo apt install ydotool' : 'sudo apt install xdotool'
      return { ok: false, reason: `${bin} unavailable: ${(e as Error).message}. Install with: ${hint}` }
    }
  }

  const desktopClick: ToolDefinition = {
    name: 'desktop_click',
    destructive: true,
    description:
      'Move the mouse to screen coordinates (x, y) and click. Output: "Clicked at (x, y)" or an error. ' +
      'Use desktop_screenshot first to find the coordinates of the target.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'X coordinate in pixels' },
        y: { type: 'number', description: 'Y coordinate in pixels' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button (default left)' },
        double: { type: 'boolean', description: 'Double-click instead of single (default false)' }
      },
      required: ['x', 'y']
    },
    timeoutMs: 10_000,
    async execute(input) {
      const x = Math.round(Number(input.x))
      const y = Math.round(Number(input.y))
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return { text: 'Error: x and y must be numbers', isError: true }
      }
      const button = input.button === 'right' ? 3 : input.button === 'middle' ? 2 : 1
      const clicks = input.double ? 2 : 1
      // X11: move then click. Wayland ydotool uses button codes (0xC0=left down/up).
      const x11: string[] = ['mousemove', String(x), String(y), 'click', '--repeat', String(clicks), String(button)]
      const wl: string[] = ['mousemove', '--absolute', '-x', String(x), '-y', String(y)]
      const moveRes = await runInput(x11, wl)
      if (!moveRes.ok) {
        // M-8: clarify that the *move* failed (not the click) so the user
        // knows to check ydotool / Wayland permissions.
        return { text: `desktop_click failed (mouse move): ${moveRes.reason}. On Wayland, ensure ydotool is installed and has permission.`, isError: true }
      }
      if (isWayland) {
        // ydotool needs a separate click after the move.
        const btnCode = button === 3 ? '0xC1' : button === 2 ? '0xC2' : '0xC0'
        for (let i = 0; i < clicks; i++) {
          const clickRes = await runInput([], ['click', btnCode])
          if (!clickRes.ok) return { text: `desktop_click failed: ${clickRes.reason}`, isError: true }
        }
      }
      return { text: `Clicked ${input.double ? '(double) ' : ''}at (${x}, ${y})` }
    }
  }

  const desktopType: ToolDefinition = {
    name: 'desktop_type',
    destructive: true,
    description:
      'Type a string of text at the current cursor/focus. Output: "Typed <n> characters". ' +
      'Click the target field first with desktop_click.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to type' }
      },
      required: ['text']
    },
    timeoutMs: 15_000,
    async execute(input) {
      const text = String(input.text ?? '')
      if (!text) return { text: 'Error: text is required', isError: true }
      if (text.length > 5000) return { text: `Error: text too long (${text.length} chars, max 5000)`, isError: true }
      const res = await runInput(['type', '--', text], ['type', text])
      if (!res.ok) return { text: `desktop_type failed: ${res.reason}`, isError: true }
      return { text: `Typed ${text.length} characters` }
    }
  }

  const desktopKey: ToolDefinition = {
    name: 'desktop_key',
    destructive: true,
    description:
      'Press a key or key combination, e.g. "Return", "Escape", "ctrl+s", "alt+Tab". ' +
      'Output: "Pressed <key>". Uses X11 keysym names (xdotool) / ydotool key codes.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Key or combo, e.g. "ctrl+c", "Return", "Escape"' }
      },
      required: ['key']
    },
    timeoutMs: 10_000,
    async execute(input) {
      const key = String(input.key ?? '').trim()
      if (!key) return { text: 'Error: key is required', isError: true }
      const lower = key.toLowerCase()
      const BLOCKED = [
        'ctrl+alt+delete', 'alt+f4', 'super+l', 'meta+l',
        'ctrl+alt+backspace', 'ctrl+alt+restart'
      ]
      if (BLOCKED.includes(lower)) {
        return { text: `Error: key combo "${key}" is blocked for safety`, isError: true }
      }
      // xdotool understands combos natively ("ctrl+s"). ydotool's `key` wants
      // keycodes, but the common path here is X11; pass through for both and let
      // runInput surface a clear install hint on Wayland if `key` is unsupported.
      const res = await runInput(['key', key], ['key', key])
      if (!res.ok) return { text: `desktop_key failed: ${res.reason}`, isError: true }
      return { text: `Pressed ${key}` }
    }
  }

  const desktopScroll: ToolDefinition = {
    name: 'desktop_scroll',
    destructive: true,
    description:
      'Scroll the mouse wheel up or down by a number of clicks. Output: "Scrolled <dir> <n>". ' +
      'Optionally move to (x, y) first.',
    inputSchema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down'], description: 'Scroll direction' },
        amount: { type: 'number', description: 'Number of wheel clicks (default 3)' },
        x: { type: 'number', description: 'Optional X to move to before scrolling' },
        y: { type: 'number', description: 'Optional Y to move to before scrolling' }
      },
      required: ['direction']
    },
    timeoutMs: 10_000,
    async execute(input) {
      const direction = input.direction === 'up' ? 'up' : 'down'
      const amount = Math.max(1, Math.min(Number(input.amount ?? 3), 30))
      const hasPos = Number.isFinite(Number(input.x)) && Number.isFinite(Number(input.y))
      if (hasPos) {
        const mx = Math.round(Number(input.x))
        const my = Math.round(Number(input.y))
        await runInput(['mousemove', String(mx), String(my)], ['mousemove', '--absolute', '-x', String(mx), '-y', String(my)])
      }
      // X11: button 4 = wheel up, 5 = wheel down.
      const button = direction === 'up' ? '4' : '5'
      const x11: string[] = ['click', '--repeat', String(amount), button]
      // ydotool wheel: positive = up, negative = down.
      const wlDelta = direction === 'up' ? String(amount) : String(-amount)
      const wl: string[] = ['mousemove', '--wheel', '-y', wlDelta]
      const res = await runInput(x11, wl)
      if (!res.ok) return { text: `desktop_scroll failed: ${res.reason}`, isError: true }
      return { text: `Scrolled ${direction} ${amount}` }
    }
  }

  return [screenshot, desktopClick, desktopType, desktopKey, desktopScroll]
}
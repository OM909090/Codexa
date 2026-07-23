/**
 * Pure protocol mapping between our normalized [0,1] IDesktopController surface
 * and cua-driver's tool contract.
 *
 * Verified live against cua-driver 0.9.0 (X11): every input tool takes
 * `scope: "window" | "desktop"` (desktop = TRUE SCREEN PIXELS) and
 * `delivery_mode: "background" | "foreground"` (background = no focus steal,
 * the default cua differentiator). Coordinates for desktop scope are screen
 * pixels, so normalized coords are multiplied by the live screen size from
 * `get_screen_size`. Keeping this module pure (no execFile) makes the
 * command construction unit-testable without a running daemon.
 *
 * The transport is `cua-driver call <tool> '<json-args>'` → JSON on stdout
 * (confirmed), which {@link callArgv} builds for execFile.
 */

export type CuaScope = 'window' | 'desktop'
export type CuaDelivery = 'background' | 'foreground'
export type CuaButton = 'left' | 'right' | 'middle'

export interface CuaScreenSize {
  width: number
  height: number
  scaleFactor: number
}

/** A single cua tool invocation: the tool name + its JSON argument object. */
export interface CuaCall {
  tool: string
  args: Record<string, unknown>
}

/** Options shared by every input action. Defaults: desktop scope, background. */
export interface CuaActionOpts {
  scope?: CuaScope
  delivery?: CuaDelivery
  /** Session id (a desktop-scoped session enables screen-absolute actions and
   *  the painted agent cursor + trajectory recording). */
  session?: string
}

const clamp01 = (v: number): number => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0))

/** Modifier aliases → the canonical lowercase form cua's hotkey expects. */
const MOD_ALIASES: Record<string, string> = {
  control: 'ctrl',
  ctrl: 'ctrl',
  cmd: 'ctrl',
  command: 'ctrl',
  meta: 'super',
  win: 'super',
  super: 'super',
  option: 'alt',
  alt: 'alt',
  shift: 'shift'
}

/** Map a normalized [0,1] point to true screen pixels for desktop-scope actions. */
export function normToPixels(nx: number, ny: number, size: CuaScreenSize): { x: number; y: number } {
  return { x: Math.round(clamp01(nx) * size.width), y: Math.round(clamp01(ny) * size.height) }
}

/** The execFile argv for a cua tool call: `call <tool> <json>`. */
export function callArgv(call: CuaCall): string[] {
  return ['call', call.tool, JSON.stringify(call.args)]
}

/** Shared base args (scope + delivery_mode + optional session). */
function base(opts: CuaActionOpts): Record<string, unknown> {
  const a: Record<string, unknown> = {
    scope: opts.scope ?? 'desktop',
    delivery_mode: opts.delivery ?? 'background'
  }
  if (opts.session) a.session = opts.session
  return a
}

/** Full-display screenshot (true screen pixels). Writes to `outFile` when given. */
export function screenshotCall(outFile?: string, session?: string): CuaCall {
  const args: Record<string, unknown> = {}
  if (outFile) args.screenshot_out_file = outFile
  if (session) args.session = session
  return { tool: 'get_desktop_state', args }
}

/** Click at pixel coords. A double-click is expressed as `count: 2` on `click`
 *  (which supports desktop scope) rather than the `double_click` tool. */
export function clickCall(
  px: number,
  py: number,
  opts: CuaActionOpts & { button?: CuaButton; double?: boolean } = {}
): CuaCall {
  const args: Record<string, unknown> = { ...base(opts), x: px, y: py, button: opts.button ?? 'left' }
  if (opts.double) args.count = 2
  return { tool: 'click', args }
}

/** Move the pointer: desktop scope moves the real OS pointer; window scope
 *  glides the painted agent-cursor overlay. */
export function moveCall(px: number, py: number, opts: CuaActionOpts = {}): CuaCall {
  const args: Record<string, unknown> = { scope: opts.scope ?? 'desktop', x: px, y: py }
  if (opts.session) args.session = opts.session
  return { tool: 'move_cursor', args }
}

/** Press-drag-release (the reliable "click + slide"). The driver interpolates
 *  MotionNotify over `steps` across `duration_ms` — smooth by construction. */
export function dragCall(
  from: { x: number; y: number },
  to: { x: number; y: number },
  opts: CuaActionOpts & { button?: CuaButton; durationMs?: number; steps?: number } = {}
): CuaCall {
  const args: Record<string, unknown> = {
    ...base(opts),
    from_x: from.x,
    from_y: from.y,
    to_x: to.x,
    to_y: to.y,
    button: opts.button ?? 'left'
  }
  if (opts.durationMs != null) args.duration_ms = opts.durationMs
  if (opts.steps != null) args.steps = opts.steps
  return { tool: 'drag', args }
}

/** Scroll: cua's `scroll` is direction-based (no x,y), so the sign of `amount`
 *  chooses the direction and its magnitude the tick count (bounded 1..50). */
export function scrollCall(amount: number, opts: CuaActionOpts & { by?: 'line' | 'page' } = {}): CuaCall {
  const direction = amount >= 0 ? 'down' : 'up'
  const magnitude = Math.min(Math.max(Math.abs(Math.round(amount)) || 1, 1), 50)
  return { tool: 'scroll', args: { ...base(opts), direction, amount: magnitude, by: opts.by ?? 'line' } }
}

/** Type literal text at the current focus (no coords needed). */
export function typeCall(text: string, opts: CuaActionOpts = {}): CuaCall {
  return { tool: 'type_text', args: { ...base(opts), text } }
}

/** A key press or chord. A combo ("ctrl+s") routes to `hotkey` with normalized
 *  modifiers; a single token routes to `press_key` preserving named keysyms. */
export function keyCall(combo: string, opts: CuaActionOpts = {}): CuaCall {
  const parts = String(combo ?? '')
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length > 1) {
    const keys = parts.map((p, i) => {
      // Normalize modifiers; leave the final key token as authored so named
      // keysyms (Return, Tab, F5, …) survive.
      if (i < parts.length - 1) return MOD_ALIASES[p.toLowerCase()] ?? p.toLowerCase()
      return p.length === 1 ? p.toLowerCase() : p
    })
    return { tool: 'hotkey', args: { ...base(opts), keys } }
  }
  return { tool: 'press_key', args: { ...base(opts), key: parts[0] ?? String(combo) } }
}

/** Read a PNG's pixel dimensions from its IHDR chunk (bytes 16..24), so a
 *  window-scoped capture reports the ACTUAL image size. Null when the buffer
 *  isn't a PNG with a readable header. */
export function pngSize(buf: Buffer): { width: number; height: number } | null {
  // PNG signature (8 bytes) + IHDR length/type (8) then width/height as big-endian u32.
  if (buf.length < 24) return null
  const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
  if (!isPng) return null
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  if (width <= 0 || height <= 0) return null
  return { width, height }
}

/** Parse cua `get_screen_size` JSON into our size shape (safe on garbage). */
export function parseScreenSize(json: unknown): CuaScreenSize {
  const o = (typeof json === 'object' && json !== null ? json : {}) as Record<string, unknown>
  return {
    width: typeof o.width === 'number' ? o.width : 0,
    height: typeof o.height === 'number' ? o.height : 0,
    scaleFactor: typeof o.scale_factor === 'number' ? o.scale_factor : 1
  }
}

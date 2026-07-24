import type { IDesktopController, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'

const norm = { type: 'number', description: 'Normalized coordinate in [0,1].' }

/** Max chars for a single desktop_type call — xdotool types char-by-char, so a
 *  longer string risks exceeding the tool timeout and being killed mid-type. */
const MAX_TYPE_CHARS = 2000

/** Strip C0/C1 control chars EXCEPT tab/newline before typing so an embedded
 *  ESC/etc. can't be emitted as a raw keypress that fires a shortcut. Mirrors
 *  the controller's own guard (defense-in-depth at the tool boundary). */
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f]/g

/**
 * Capability seams the desktop tools consult before driving the real machine.
 * Both are optional so existing callers / tests keep working unchanged; when
 * omitted, the tools behave exactly as before (no gating).
 */
export interface DesktopToolsDeps {
  /**
   * Vision capability of the currently-selected model (`ProviderService.modelVision`).
   * A coordinate-driven pointer action is only meaningful if the model can SEE
   * the screen to choose the point. `'no'` blocks the pointer tools (unless an
   * element-coordinate source exists); `'yes'` and `'unknown'` do NOT block —
   * matching how the Orchestrator uses it (`noVision = vision === 'no'`), so a
   * capable-but-unlisted model is never falsely gated.
   */
  modelVision?: () => 'yes' | 'no' | 'unknown'
  /**
   * Whether a non-vision element-coordinate source (a desktop accessibility /
   * element-tree read, analogous to `browser_snapshot`) is available to resolve
   * targets WITHOUT a screenshot. When present it satisfies the guard so a
   * text-only model can still target elements. That source is introduced in
   * task 9.2; until then this is absent (treated as `false`) and a no-vision
   * model's pointer actions stay gated behind the `requires_vision` error.
   */
  hasElementCoordinateSource?: () => boolean
  /**
   * Two-engine desktop-control mode switch (background = cua-driver, no focus
   * steal; foreground = xdotool, visible takeover). Present only when the
   * router is wired; lets the agent read/switch the mode and know whether the
   * background engine is available. Absent ⇒ the `desktop_control_mode` tool
   * reports single-engine.
   */
  modeControl?: {
    get(): 'background' | 'foreground'
    set(mode: 'background' | 'foreground'): void
    backgroundAvailable(): boolean
  }
}

/** The structured, fail-loud error a pointer tool returns instead of a false
 *  "Clicked at (x,y)" success when the active model cannot see the screen and
 *  has no element-coordinate source (§2.31/§2.32, Property 21). */
function requiresVision(action: string): ToolResult {
  return {
    text:
      `Cannot ${action}: the active model has no vision (it cannot see the screen to aim), and no ` +
      'desktop element-coordinate source is available. Switch to a vision-capable model, or orient ' +
      'without vision using desktop_snapshot (when an accessibility bridge is available) / ' +
      'desktop_list_windows / desktop_active_window / desktop_focus_window ' +
      '(and desktop_type / desktop_key act on the focused element without coordinates).',
    isError: true,
    code: 'requires_vision'
  }
}

/**
 * Computer-use tools (UI-TARS style). The model perceives via `desktop_screenshot`
 * and acts via normalized-coordinate pointer/keyboard tools, exactly like
 * `click(start_box:[x,y])`. Scoped to the owner surfaces (assistant/code/
 * telegram) and EXCLUDED from the external whatsapp surface — a contact must
 * never drive the owner's machine. The mutating ones are destructive.
 *
 * Coordinate-driven POINTER tools (`desktop_click`/`desktop_move`/`desktop_drag`/
 * `desktop_scroll`) are gated on capability (§2.31/§2.32): a model with no
 * vision AND no element-coordinate source cannot choose a meaningful point, so
 * they FAIL LOUD with a structured `requires_vision` error instead of pretending
 * to act. The Orchestrator surfaces that error through the existing `tool:failed`
 * path (Domain A §2.5) because it returns `isError: true`. Non-coordinate tools
 * (screenshot, type, key, window orientation, wait, cursor position, and the
 * `desktop_snapshot` element-tree read) are never gated — a text model uses
 * them to orient and act without vision. When `desktop_snapshot`'s accessibility
 * source IS available it also becomes the element-coordinate source that
 * relaxes the pointer guard above (§2.32).
 */
export function createDesktopTools(desktop: IDesktopController, deps: DesktopToolsDeps = {}): Tool[] {
  /**
   * True when a coordinate-driven pointer action must be refused: the model has
   * NO vision AND there is NO element-coordinate source to resolve the target.
   * `'yes'`/`'unknown'` vision, or an available element source, both pass.
   */
  const pointerGated = (): boolean =>
    deps.modelVision?.() === 'no' && deps.hasElementCoordinateSource?.() !== true
  const screenshot: Tool = {
    name: 'desktop_screenshot',
    description:
      'Capture the screen — or a SPECIFIC window. Pass `window` (a title/app substring, e.g. "chrome", "terminal", ' +
      'a document name) to capture just that application/window when the user asks for a screenshot of a particular ' +
      'app; omit it to capture the whole screen. Returns an image to look at before deciding the next action.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        window: { type: 'string', description: 'Optional: title/app substring to capture just that window.' }
      }
    },
    async run(input): Promise<ToolResult> {
      const query = typeof input.window === 'string' ? input.window.trim() : ''
      if (query && desktop.screenshotTarget) {
        const shot = await desktop.screenshotTarget(query)
        if (shot) {
          return { text: `Captured window matching "${query}" (${shot.width}x${shot.height}).`, images: [shot.dataUrl] }
        }
        const full = await desktop.screenshot()
        return {
          text: `No window matched "${query}"; captured the full screen instead (${full.width}x${full.height}).`,
          images: [full.dataUrl]
        }
      }
      const shot = await desktop.screenshot()
      return { text: `Screen captured (${shot.width}x${shot.height}).`, images: [shot.dataUrl] }
    }
  }

  const controlMode: Tool = {
    name: 'desktop_control_mode',
    description:
      'Read or switch the desktop-control MODE. "background" (the default) drives apps via cua-driver WITHOUT moving ' +
      'the user\'s real cursor or stealing focus — the user can keep working while you act. "foreground" takes over ' +
      'the visible cursor/keyboard (the classic on-screen takeover). Call with NO args to read the current mode and ' +
      'whether the background engine is available. Set `mode` to switch. GUIDANCE: prefer background by default; ' +
      'switch to foreground only when the user explicitly asks to watch it work, or when a background action reports ' +
      'it could not land on the target.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: { mode: { type: 'string', enum: ['background', 'foreground'] } }
    },
    async run(input): Promise<ToolResult> {
      const mc = deps.modeControl
      if (!mc) {
        return { text: 'This build has a single desktop-control engine; there is no background/foreground mode to switch.' }
      }
      const requested = input.mode === 'background' || input.mode === 'foreground' ? input.mode : undefined
      if (!requested) {
        const current = mc.get()
        const bg = mc.backgroundAvailable()
        return {
          text:
            `Desktop-control mode: ${current}. Background engine (cua-driver, no focus steal) is ` +
            `${bg ? 'AVAILABLE' : 'UNAVAILABLE — foreground fallback in effect'}. ` +
            'Modes: "background" (co-work, cursor/focus untouched) or "foreground" (visible takeover).'
        }
      }
      mc.set(requested)
      if (requested === 'background' && !mc.backgroundAvailable()) {
        return {
          text:
            'Mode set to background, but the cua-driver background engine is not available right now — actions will ' +
            'run in the foreground until it is ready.'
        }
      }
      return { text: `Desktop-control mode set to ${requested}.` }
    }
  }

  const click: Tool = {
    name: 'desktop_click',
    description:
      'Click the screen at normalized [0,1] coordinates (0,0 = top-left, 1,1 = bottom-right). WHEN: clicking ' +
      'a target you located — take a desktop_screenshot (vision) or desktop_snapshot (accessibility) first and ' +
      'aim at its CENTER. Optional right/middle button or double-click. RETURNS: the clicked coordinates. ' +
      'Refused with a requires_vision error if the model can neither see the screen nor read an element tree.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        x: norm,
        y: norm,
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        double: { type: 'boolean' }
      },
      required: ['x', 'y']
    },
    async run(input): Promise<ToolResult> {
      if (pointerGated()) return requiresVision('click')
      await desktop.click(num(input.x), num(input.y), {
        button: input.button === 'right' || input.button === 'middle' ? input.button : 'left',
        double: input.double === true
      })
      return { text: `Clicked at (${num(input.x).toFixed(3)}, ${num(input.y).toFixed(3)}).` }
    }
  }

  const move: Tool = {
    name: 'desktop_move',
    description: 'Move the mouse to normalized [0,1] coordinates without clicking.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    inputSchema: { type: 'object', properties: { x: norm, y: norm }, required: ['x', 'y'] },
    async run(input): Promise<ToolResult> {
      if (pointerGated()) return requiresVision('move the pointer')
      await desktop.move(num(input.x), num(input.y))
      return { text: 'Moved.' }
    }
  }

  const drag: Tool = {
    name: 'desktop_drag',
    description:
      'Press and hold at a start point, drag to an end point, and release — for selecting text, ' +
      'moving items, drag-and-drop, or sliders. Coordinates are normalized [0,1].',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        fromX: norm,
        fromY: norm,
        toX: norm,
        toY: norm,
        button: { type: 'string', enum: ['left', 'right', 'middle'] }
      },
      required: ['fromX', 'fromY', 'toX', 'toY']
    },
    async run(input): Promise<ToolResult> {
      if (pointerGated()) return requiresVision('drag')
      await desktop.drag(num(input.fromX), num(input.fromY), num(input.toX), num(input.toY), {
        button: input.button === 'right' || input.button === 'middle' ? input.button : 'left'
      })
      return {
        text: `Dragged from (${num(input.fromX).toFixed(3)}, ${num(input.fromY).toFixed(3)}) to (${num(input.toX).toFixed(3)}, ${num(input.toY).toFixed(3)}).`
      }
    }
  }

  const slide: Tool = {
    name: 'desktop_slide',
    description:
      'Click-and-slide: press the mouse button down and drag it to a destination, then release — the ' +
      'reliable primitive for sliders, range handles, drag-to-select, panning, and drag-and-drop. Give the ' +
      'DESTINATION `toX`/`toY` (normalized [0,1]); the slide STARTS at the current cursor position unless you ' +
      'pass an explicit `fromX`/`fromY`. This differs from a plain move: the button stays held the whole way so ' +
      'the app tracks a continuous drag. Refused with a requires_vision error if the model can neither see the ' +
      'screen nor read an element tree.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        toX: norm,
        toY: norm,
        fromX: { type: 'number', description: 'Optional start X in [0,1]; defaults to the current cursor position.' },
        fromY: { type: 'number', description: 'Optional start Y in [0,1]; defaults to the current cursor position.' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] }
      },
      required: ['toX', 'toY']
    },
    async run(input): Promise<ToolResult> {
      if (pointerGated()) return requiresVision('slide')
      // Resolve the start: an explicit fromX/fromY wins; otherwise slide from
      // wherever the pointer is now (the "grab where I am and drag" gesture).
      const hasFrom = typeof input.fromX === 'number' && typeof input.fromY === 'number'
      const from = hasFrom ? { x: num(input.fromX), y: num(input.fromY) } : await desktop.cursorPosition()
      const toX = num(input.toX)
      const toY = num(input.toY)
      await desktop.drag(from.x, from.y, toX, toY, {
        button: input.button === 'right' || input.button === 'middle' ? input.button : 'left'
      })
      return {
        text: `Slid from (${from.x.toFixed(3)}, ${from.y.toFixed(3)}) to (${toX.toFixed(3)}, ${toY.toFixed(3)}).`
      }
    }
  }

  const cursorPosition: Tool = {
    name: 'desktop_cursor_position',
    description: 'Return the current mouse position in normalized [0,1] coordinates (verify before precise clicks).',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    inputSchema: { type: 'object', properties: {} },
    async run(): Promise<ToolResult> {
      const { x, y } = await desktop.cursorPosition()
      return { text: `Cursor at (${x.toFixed(3)}, ${y.toFixed(3)}).` }
    }
  }

  const wait: Tool = {
    name: 'desktop_wait',
    description: 'Pause briefly (milliseconds, max 10000) to let the UI settle after an action before continuing.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    inputSchema: { type: 'object', properties: { ms: { type: 'number', description: 'Milliseconds to wait (0–10000).' } }, required: ['ms'] },
    async run(input): Promise<ToolResult> {
      const ms = num(input.ms)
      await desktop.wait(ms)
      return { text: `Waited ${Math.max(0, Math.min(Math.round(ms), 10_000))}ms.` }
    }
  }

  const type: Tool = {
    name: 'desktop_type',
    description:
      'Type text at the current keyboard focus (no coordinates needed). WHEN: entering text after focusing a ' +
      `field or window. RETURNS: confirmation. Control characters are stripped; max ${MAX_TYPE_CHARS} chars — ` +
      'split longer text into chunks.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: true,
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    async run(input): Promise<ToolResult> {
      const raw = String(input.text ?? '')
      // Clamp length: xdotool types character-by-character, so a very long
      // string would exceed the registry's 30s tool timeout and be killed
      // mid-type (leaving the input half-entered). Reject with a clear error so
      // the model splits it into chunks instead. Check the RAW length before
      // stripping so the model's own budgeting matches what it sent.
      if (raw.length > MAX_TYPE_CHARS) {
        return { text: `text too long (${raw.length} chars, max ${MAX_TYPE_CHARS}) — type it in smaller chunks.`, isError: true }
      }
      // Strip control chars that could trigger shortcuts rather than being
      // typed literally (defense-in-depth; the controller strips too).
      const text = raw.replace(CONTROL_CHARS, '')
      if (!text) {
        return { text: 'nothing to type (text was empty or only control characters).', isError: true }
      }
      await desktop.type(text)
      return { text: 'Typed.' }
    }
  }

  const key: Tool = {
    name: 'desktop_key',
    description:
      'Press a key or key combo using xdotool syntax (e.g. "Return", "ctrl+s", "alt+Tab"). WHEN: keyboard ' +
      'shortcuts and navigation — the reliable way to act WITHOUT vision. RETURNS: confirmation, or an error ' +
      'if the combo is unsafe (a screen-lock or VT-switch chord is refused).',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: true,
    inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
    async run(input): Promise<ToolResult> {
      // Strip control chars at the boundary (defense-in-depth); the controller
      // validates the combo against a safe-key allowlist and rejects
      // session-seizing chords, throwing on anything unsafe. Surface that as a
      // clean structured failure instead of letting it bubble as a crash.
      const combo = String(input.key ?? '').replace(CONTROL_CHARS, '')
      try {
        await desktop.key(combo)
      } catch (err) {
        return { text: err instanceof Error ? err.message : `key press failed: ${String(err)}`, isError: true }
      }
      return { text: `Pressed ${combo}.` }
    }
  }

  const scroll: Tool = {
    name: 'desktop_scroll',
    description: 'Scroll at normalized [0,1] coordinates. Positive amount scrolls down, negative up.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: { x: norm, y: norm, amount: { type: 'number' } },
      required: ['x', 'y', 'amount']
    },
    async run(input): Promise<ToolResult> {
      if (pointerGated()) return requiresVision('scroll')
      await desktop.scroll(num(input.x), num(input.y), num(input.amount))
      return { text: 'Scrolled.' }
    }
  }

  const listWindows: Tool = {
    name: 'desktop_list_windows',
    description:
      'List open application windows by title. WHEN: orienting WITHOUT vision before acting — pair with ' +
      'desktop_focus_window to switch apps. RETURNS: one window title per line.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    inputSchema: { type: 'object', properties: {} },
    async run(): Promise<ToolResult> {
      return { text: `Open windows:\n${await desktop.listWindows()}` }
    }
  }

  const focusWindow: Tool = {
    name: 'desktop_focus_window',
    description:
      'Raise and focus the window whose title contains `name` (no vision needed). WHEN: switching to an app ' +
      'before typing or acting. RETURNS: success, or an error naming the query that matched no window.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: true,
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    async run(input): Promise<ToolResult> {
      const name = String(input.name ?? '')
      const ok = await desktop.focusWindow(name)
      if (ok) return { text: `Focused window matching "${name}".` }
      // A failed focus is NOT a tool malfunction (usually just no title match, or
      // the target isn't a real app window like a desktop "panel"). Return the
      // live window list as a NORMAL result (not an error) so the agent can pick
      // a valid target in the next step instead of getting stuck on a bare error.
      const windows = await desktop.listWindows().catch(() => '')
      const hint =
        windows && !windows.startsWith('(')
          ? `\nOpen windows:\n${windows}\nRetry with a title fragment from this list, or check desktop_active_window — it may already be focused.`
          : ' No focusable windows were listed — the target may not be a normal application window.'
      return { text: `Could not focus a window matching "${name}".${hint}` }
    }
  }

  const activeWindow: Tool = {
    name: 'desktop_active_window',
    description: 'Return the title of the currently focused window. WHEN: confirming which app is active before you act.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    inputSchema: { type: 'object', properties: {} },
    async run(): Promise<ToolResult> {
      return { text: `Active window: ${await desktop.activeWindow()}` }
    }
  }

  const snapshot: Tool = {
    name: 'desktop_snapshot',
    description:
      'List on-screen UI elements as a numbered map (#ref <role> label @ (x,y)) read from the desktop ' +
      'accessibility tree — the non-vision analogue of browser_snapshot. Use this to orient and find what ' +
      'to target WITHOUT a screenshot, then act at the element\'s center coordinate with desktop_click. ' +
      'Returns a graceful "unavailable" note (never an error) when no accessibility bridge is present.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    // NOTE: NEVER gated by pointerGated() — a no-vision model must be able to
    // call this to orient (it is the very source that would relax the guard).
    inputSchema: { type: 'object', properties: {} },
    async run(): Promise<ToolResult> {
      const tree = await desktop.elementTree()
      if (!tree.available || tree.elements.length === 0) {
        const why = tree.detail ? ` (${tree.detail})` : ''
        return {
          text:
            `Desktop element tree unavailable${why}. Orient without vision using desktop_list_windows / ` +
            'desktop_active_window / desktop_focus_window instead.'
        }
      }
      const lines = tree.elements.map(
        (el) =>
          `#${el.ref} <${el.role}> ${el.label || '(no label)'} @ (${el.center.x.toFixed(3)}, ${el.center.y.toFixed(3)})`
      )
      return { text: `Desktop elements:\n${lines.join('\n')}` }
    }
  }

  return [screenshot, controlMode, click, move, drag, slide, cursorPosition, wait, type, key, scroll, listWindows, focusWindow, activeWindow, snapshot]
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0
}

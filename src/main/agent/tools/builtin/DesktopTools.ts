import type { DesktopElement, IDesktopController, ToolResult } from '../../../contracts'
import {
  optimizeScreenshotForModel,
  grayscaleThumb,
  diffThumbs,
  cropPngNative,
  dataUrlToBytes,
  type GrayThumb
} from '../../../provider/image'
import { tesseractEngine, type OcrEngine, type OcrWord } from '../../../system/ocr/tesseract'
import {
  BUILTIN_APP_ADAPTERS,
  matchAdapter,
  resolveIntent,
  formatAdapterGuide,
  type AppAdapter
} from '../../../system/adapters/appAdapters'
import { DesktopActionGuard } from '../../../system/task/desktopTask'
import { createLogger } from '@shared/logger'
import type { Tool } from '../../types'

const log = createLogger('desktop:tools')

const norm = { type: 'number', description: 'Normalized coordinate in [0,1].' }

/** Max chars for a single desktop_type call. xdotool types char-by-char, so a
 *  very long string is slow — but the tool grants itself a generous ceiling
 *  ({@link TYPE_TIMEOUT_MS}) so it is never killed mid-type, and the agent sets
 *  its own budget per call. */
const MAX_TYPE_CHARS = 8000
/** Generous per-tool timeout ceiling for desktop_type so a long type is never
 *  killed mid-way at the registry's 30s default (which used to leave the field
 *  half-filled). The agent chooses its own budget within this via `timeoutMs`. */
const TYPE_TIMEOUT_MS = 120_000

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
  /**
   * On-screen OCR engine consulted by `desktop_read_text` (default = system
   * tesseract). Injectable so tests can supply a fake, and so a build without
   * the binary degrades gracefully (the tool reports it is unavailable rather
   * than failing). OCR is NOT vision-gated: it produces its own coordinate
   * source from pixels, so a no-vision model can read AND locate targets.
   */
  ocr?: OcrEngine
  /**
   * Per-app adapter set consulted by `desktop_app_guide` (default = the built-in
   * seed adapters). Injectable so a future service can supply USER/AGENT-authored
   * adapters learned over time (the "smarter per app" goal) without changing the
   * tool. Absent ⇒ the built-in set.
   */
  appAdapters?: () => AppAdapter[]
  /**
   * Idempotency registry backing `desktop_guard` (default = a fresh
   * TTL-based guard). Injectable so tests can supply a fake clock. The desktop
   * tools live in one app-global closure, so the guard is TTL-scoped rather than
   * permanent (see {@link DesktopActionGuard}).
   */
  actionGuard?: DesktopActionGuard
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
  // OCR engine seam (real impl = system tesseract). Injectable for tests, and
  // lets desktop_read_text degrade gracefully when the binary is absent.
  const ocr: OcrEngine = deps.ocr ?? tesseractEngine
  // Idempotency registry backing desktop_guard (TTL-scoped; see DesktopActionGuard).
  const actionGuard = deps.actionGuard ?? new DesktopActionGuard()
  /**
   * True when a coordinate-driven pointer action must be refused: the model has
   * NO vision AND there is NO element-coordinate source to resolve the target.
   * `'yes'`/`'unknown'` vision, or an available element source, both pass.
   */
  const pointerGated = (): boolean =>
    deps.modelVision?.() === 'no' && deps.hasElementCoordinateSource?.() !== true
  // Geometry of the LAST frame shown to the model: the region of the FULL screen
  // it covers, in normalized full-screen coords (x0,y0,w,h), plus the pixel size
  // of the delivered image. A plain full-screen capture is {0,0,1,1}; a `region`
  // zoom is the crop rect. Pointer coordinates are mapped back to full-screen
  // normalized through this, so a click chosen on a ZOOMED crop still lands at
  // the right absolute point. Size 0 until the first capture (identity mapping).
  let lastFrame = { x0: 0, y0: 0, w: 1, h: 1, width: 0, height: 0 }

  const clamp01 = (v: number): number => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0))
  // Map a model-supplied coordinate to FULL-SCREEN normalized [0,1], applying
  // two corrections in one step:
  //   1. PIXEL vs normalized — computer-use models often emit RAW PIXELS; a
  //      value > 1 can only be a pixel, so divide by the delivered frame extent
  //      (previously a pixel like 640 was clamped to a screen edge → wrong click);
  //   2. ZOOM remap — when the frame was a cropped region, a coordinate within it
  //      maps to the full screen via x0 + n*w, so clicks on a zoom land precisely.
  const asNormX = (v: unknown): number => {
    const n = num(v)
    const inFrame = n > 1 && lastFrame.width > 1 ? n / lastFrame.width : n
    return clamp01(lastFrame.x0 + clamp01(inFrame) * lastFrame.w)
  }
  const asNormY = (v: unknown): number => {
    const n = num(v)
    const inFrame = n > 1 && lastFrame.height > 1 ? n / lastFrame.height : n
    return clamp01(lastFrame.y0 + clamp01(inFrame) * lastFrame.h)
  }
  // Elements from the most recent desktop_snapshot, keyed by #ref. desktop_click_ref
  // clicks the CENTER of the referenced element (from the accessibility tree) —
  // no pixel guessing, no DPI/scaling drift. Cleared + repopulated on every
  // snapshot so a #ref always refers to the latest reading.
  const lastElements = new Map<number, DesktopElement>()
  // Baseline grayscale thumbnail for desktop_screen_diff (before/after change
  // detection). Set on the first diff call, then refreshed on each subsequent one.
  let lastDiffBaseline: GrayThumb | null = null
  const screenshot: Tool = {
    name: 'desktop_screenshot',
    description:
      'Capture the screen to look at before acting. Options: pass `window` (a title/app substring, e.g. "chrome", ' +
      '"terminal") to capture just one application window; pass `region` (a normalized [0,1] box) to ZOOM into part ' +
      'of the screen at high detail — the way to READ small text or aim a PRECISE click, because a click you then ' +
      'make on the zoomed area is automatically mapped back to the full screen. Omit both to capture everything.',
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        window: { type: 'string', description: 'Optional: title/app substring to capture just that window.' },
        region: {
          type: 'object',
          description:
            'Optional ZOOM box in normalized [0,1] screen coords (x,y = top-left corner; width,height = size). Sent ' +
            'at high detail; a click made afterward is auto-mapped back to the full screen. Use it to read small ' +
            'text or hit a small control precisely.',
          properties: {
            x: { type: 'number', description: 'Left edge in [0,1].' },
            y: { type: 'number', description: 'Top edge in [0,1].' },
            width: { type: 'number', description: 'Width in [0,1].' },
            height: { type: 'number', description: 'Height in [0,1].' }
          }
        }
      }
    },
    async run(input): Promise<ToolResult> {
      // When the active model has NO vision the captured image is stripped
      // before it reaches the provider (it literally cannot see it) — which is
      // exactly why a text-only model "captures the screen" yet cannot say where
      // to click. Say so plainly and point it at the non-vision paths instead of
      // letting it loop on blind screenshots.
      const blind = deps.modelVision?.() === 'no'
      const blindNote = blind
        ? ' NOTE: this model has no vision and cannot SEE this capture. Do not keep screenshotting \u2014 ' +
          'orient with desktop_snapshot (a text element map; click the center coordinate it lists) and act ' +
          'via desktop_key / desktop_focus_window, or switch to a vision-capable model to view the screen.'
        : ''
      const region = parseRegion(input.region)
      // Deliver the frame AND record its geometry (region-of-screen + delivered
      // pixel size) into `lastFrame` — the reference the pointer tools use to map
      // a coordinate (pixel-or-normalized, full-screen-or-zoomed) back to a
      // precise full-screen point. A blind model's image is stripped downstream,
      // so skip the optimization work but still record an identity frame.
      const deliver = async (
        shot: { dataUrl: string; width: number; height: number },
        crop: { x: number; y: number; width: number; height: number } | null
      ): Promise<string[]> => {
        if (blind) {
          lastFrame = { x0: 0, y0: 0, w: 1, h: 1, width: shot.width, height: shot.height }
          return [shot.dataUrl]
        }
        const opt = await optimizeScreenshotForModel(shot.dataUrl, crop ? { crop } : {})
        lastFrame = {
          x0: crop?.x ?? 0,
          y0: crop?.y ?? 0,
          w: crop?.width ?? 1,
          h: crop?.height ?? 1,
          width: opt.width ?? shot.width,
          height: opt.height ?? shot.height
        }
        return [opt.dataUrl]
      }
      const query = typeof input.window === 'string' ? input.window.trim() : ''
      if (query && desktop.screenshotTarget) {
        // Window capture is screen-relative for clicks (no region remap), so a
        // `region` zoom is applied only to full-screen captures.
        const shot = await desktop.screenshotTarget(query)
        if (shot) {
          const images = await deliver(shot, null)
          return { text: `Captured window matching "${query}" (${lastFrame.width}x${lastFrame.height}).` + blindNote, images }
        }
        const full = await desktop.screenshot()
        const images = await deliver(full, region)
        const zoom = region ? ' [zoomed region]' : ''
        return {
          text: `No window matched "${query}"; captured the full screen instead (${lastFrame.width}x${lastFrame.height})${zoom}.` + blindNote,
          images
        }
      }
      const shot = await desktop.screenshot()
      const images = await deliver(shot, region)
      const zoom = region
        ? ` [zoomed to a ${Math.round(region.width * 100)}%x${Math.round(region.height * 100)}% region]`
        : ''
      return { text: `Screen captured (${lastFrame.width}x${lastFrame.height})${zoom}.` + blindNote, images }
    }
  }

  const controlMode: Tool = {
    name: 'desktop_control_mode',
    description:
      'Read or switch the desktop-control MODE. "background" (the default and the mode you ALWAYS use) drives apps ' +
      'via cua-driver WITHOUT moving the user\'s real cursor or stealing focus — the user keeps working while you ' +
      'act. "foreground" takes over the visible cursor/keyboard (a disruptive on-screen takeover). Call with NO ' +
      'args to read the current mode. GUIDANCE: STAY IN BACKGROUND. Do NOT switch to foreground on your own — not ' +
      'even when a background action fails (instead re-orient with desktop_snapshot / desktop_read_text and retry ' +
      'in background). Set mode:"foreground" ONLY if the OWNER explicitly orders a visible takeover; return to ' +
      'background as soon as it is done.',
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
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
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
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
      const x = asNormX(input.x)
      const y = asNormY(input.y)
      // Diagnostic: raw model coords → frame the model saw → normalized used, so
      // a pixel-vs-normalized or capture-vs-click mismatch is visible in the log.
      log.info('desktop_click', {
        rawX: num(input.x),
        rawY: num(input.y),
        frameW: lastFrame.width,
        frameH: lastFrame.height,
        region: [lastFrame.x0, lastFrame.y0, lastFrame.w, lastFrame.h],
        x,
        y
      })
      await desktop.click(x, y, {
        button: input.button === 'right' || input.button === 'middle' ? input.button : 'left',
        double: input.double === true
      })
      return { text: `Clicked at (${x.toFixed(3)}, ${y.toFixed(3)}).` }
    }
  }

  const clickRef: Tool = {
    name: 'desktop_click_ref',
    description:
      'Click a UI element by its #ref from the most recent desktop_snapshot — the RELIABLE, no-guessing click: ' +
      'it targets the CENTER of that element (from the accessibility tree), never a pixel you eyeballed, so it ' +
      'never drifts with DPI/scaling. PREFER this over desktop_click whenever the target appears in a ' +
      'desktop_snapshot. Re-run desktop_snapshot first if the screen changed (refs come from the last snapshot). ' +
      'Optional right/middle button or double-click.',
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
    destructive: true,
    // NOT gated by pointerGated(): a #ref only exists because desktop_snapshot
    // provided an element-coordinate source, so this IS the non-vision path.
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'number', description: 'The #ref number shown by desktop_snapshot.' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        double: { type: 'boolean' }
      },
      required: ['ref']
    },
    async run(input): Promise<ToolResult> {
      const ref = num(input.ref)
      const el = lastElements.get(ref)
      if (!el) {
        return {
          text:
            lastElements.size === 0
              ? 'No desktop_snapshot has been taken yet (or it listed no elements). Run desktop_snapshot first, then desktop_click_ref a #ref it shows.'
              : `No element #${ref} in the last desktop_snapshot. Re-run desktop_snapshot and use a #ref from its current list.`,
          isError: true
        }
      }
      const button = input.button === 'right' || input.button === 'middle' ? input.button : 'left'
      // The element center is already full-screen normalized [0,1], so click it
      // directly — no pixel/zoom remap (that only applies to model-supplied coords).
      log.info('desktop_click_ref', { ref, role: el.role, label: el.label, x: el.center.x, y: el.center.y })
      await desktop.click(el.center.x, el.center.y, { button, double: input.double === true })
      return {
        text: `Clicked #${ref} <${el.role}> ${el.label || '(no label)'} at (${el.center.x.toFixed(3)}, ${el.center.y.toFixed(3)}).`
      }
    }
  }

  const move: Tool = {
    name: 'desktop_move',
    description: 'Move the mouse to normalized [0,1] coordinates without clicking.',
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
    destructive: false,
    inputSchema: { type: 'object', properties: { x: norm, y: norm }, required: ['x', 'y'] },
    async run(input): Promise<ToolResult> {
      if (pointerGated()) return requiresVision('move the pointer')
      await desktop.move(asNormX(input.x), asNormY(input.y))
      return { text: 'Moved.' }
    }
  }

  const drag: Tool = {
    name: 'desktop_drag',
    description:
      'Press and hold at a start point, drag to an end point, and release — for selecting text, ' +
      'moving items, drag-and-drop, or sliders. Coordinates are normalized [0,1].',
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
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
      const fromX = asNormX(input.fromX)
      const fromY = asNormY(input.fromY)
      const toX = asNormX(input.toX)
      const toY = asNormY(input.toY)
      await desktop.drag(fromX, fromY, toX, toY, {
        button: input.button === 'right' || input.button === 'middle' ? input.button : 'left'
      })
      return {
        text: `Dragged from (${fromX.toFixed(3)}, ${fromY.toFixed(3)}) to (${toX.toFixed(3)}, ${toY.toFixed(3)}).`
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
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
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
      const from = hasFrom ? { x: asNormX(input.fromX), y: asNormY(input.fromY) } : await desktop.cursorPosition()
      const toX = asNormX(input.toX)
      const toY = asNormY(input.toY)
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
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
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
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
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
      'field/window. OPTIONS: `clear` selects-all and deletes the field FIRST (replace instead of appending); ' +
      '`pressEnter` presses Return after (submit/confirm); `timeoutMs` is how long YOU allow the type to run ' +
      `(default ${TYPE_TIMEOUT_MS} — it will NOT be cut off before then; raise it for a very long script). For a ` +
      'PRECISE mid-text edit you are NOT limited to appending at the end: position or select with desktop_key ' +
      'first (Home/End and arrow keys to move the caret; shift+arrow or ctrl+shift+Left/Right to select a word/' +
      'range; ctrl+a to select all), THEN desktop_type to insert or replace exactly that part. Control chars are ' +
      `stripped; max ${MAX_TYPE_CHARS} chars per call.`,
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
    destructive: true,
    // Generous ceiling so a long type is never killed mid-way at the registry's
    // 30s default (which used to corrupt the field). The agent still sets its
    // own budget per call via `timeoutMs`, clamped to this.
    timeoutMs: TYPE_TIMEOUT_MS,
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to type at the current focus.' },
        clear: { type: 'boolean', description: 'Select-all + delete the field BEFORE typing (replace, not append).' },
        pressEnter: { type: 'boolean', description: 'Press Enter/Return after typing (submit/confirm).' },
        timeoutMs: {
          type: 'number',
          description: `How long you allow this to run, in ms. YOU decide (default/cap ${TYPE_TIMEOUT_MS}); it will not be cut off before then.`
        }
      },
      required: ['text']
    },
    async run(input): Promise<ToolResult> {
      const raw = String(input.text ?? '')
      const clear = input.clear === true
      const pressEnter = input.pressEnter === true
      if (raw.length > MAX_TYPE_CHARS) {
        return {
          text: `text too long (${raw.length} chars, max ${MAX_TYPE_CHARS}) — type it in smaller chunks (or clear once, then append in parts).`,
          isError: true
        }
      }
      // Strip control chars that could trigger shortcuts rather than being typed
      // literally (defense-in-depth; the controller strips too).
      const text = raw.replace(CONTROL_CHARS, '')
      if (!text && !clear && !pressEnter) {
        return { text: 'nothing to do (text was empty/only control chars, and neither clear nor pressEnter was set).', isError: true }
      }
      // The agent's OWN budget for the whole sequence (clear → type → enter),
      // clamped to the tool's ceiling and self-enforced — so timing is the
      // agent's choice, not a fixed limit, and a slow field is reported honestly
      // instead of silently corrupting a half-typed value.
      const budget = Math.max(2000, Math.min(num(input.timeoutMs) || TYPE_TIMEOUT_MS, TYPE_TIMEOUT_MS))
      const sequence = (async (): Promise<void> => {
        if (clear) {
          await desktop.key('ctrl+a')
          await desktop.key('Delete')
        }
        if (text) await desktop.type(text)
        if (pressEnter) await desktop.key('Return')
      })()
      // If the budget wins the race the sequence is still pending; keep its later
      // settlement from becoming an unhandled rejection.
      void sequence.catch((err) => log.debug('desktop_type sequence errored after its budget', err))
      const TIMED_OUT = Symbol('timeout')
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), budget)
      })
      try {
        const result = await Promise.race([sequence.then(() => 'ok' as const), timeout])
        if (result === TIMED_OUT) {
          return {
            text: `Typing exceeded the ${budget}ms budget; the field may be partially filled. Raise timeoutMs or split the text into chunks.`,
            isError: true
          }
        }
      } catch (err) {
        return { text: err instanceof Error ? err.message : `type failed: ${String(err)}`, isError: true }
      } finally {
        if (timer) clearTimeout(timer)
      }
      const did = [clear ? 'cleared field' : '', text ? 'typed' : '', pressEnter ? 'pressed Enter' : ''].filter(Boolean).join(', ')
      return { text: `Done (${did}).` }
    }
  }

  const key: Tool = {
    name: 'desktop_key',
    description:
      'Press a key or key combo using xdotool syntax (e.g. "Return", "ctrl+s", "alt+Tab"). WHEN: keyboard ' +
      'shortcuts and navigation — the reliable way to act WITHOUT vision. RETURNS: confirmation, or an error ' +
      'if the combo is unsafe (a screen-lock or VT-switch chord is refused).',
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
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
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: { x: norm, y: norm, amount: { type: 'number' } },
      required: ['x', 'y', 'amount']
    },
    async run(input): Promise<ToolResult> {
      if (pointerGated()) return requiresVision('scroll')
      await desktop.scroll(asNormX(input.x), asNormY(input.y), num(input.amount))
      return { text: 'Scrolled.' }
    }
  }

  const listWindows: Tool = {
    name: 'desktop_list_windows',
    description:
      'List open application windows by title. WHEN: orienting WITHOUT vision before acting — pair with ' +
      'desktop_focus_window to switch apps. RETURNS: one window title per line.',
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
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
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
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
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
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
      'accessibility tree — the non-vision analogue of browser_snapshot, and the MOST RELIABLE way to click. ' +
      'Use it to find your target, then click it with desktop_click_ref(<ref>) — that hits the element\'s ' +
      'CENTER from the tree (no pixel guessing, no DPI drift). Returns a graceful "unavailable" note (never an ' +
      'error) when no accessibility bridge is present.',
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
    destructive: false,
    // NOTE: NEVER gated by pointerGated() — a no-vision model must be able to
    // call this to orient (it is the very source that would relax the guard).
    inputSchema: { type: 'object', properties: {} },
    async run(): Promise<ToolResult> {
      // A fresh reading replaces the ref cache so desktop_click_ref always
      // targets the LATEST element positions (stale refs never linger).
      lastElements.clear()
      const tree = await desktop.elementTree()
      if (!tree.available || tree.elements.length === 0) {
        const why = tree.detail ? ` (${tree.detail})` : ''
        return {
          text:
            `Desktop element tree unavailable${why}. Orient without vision using desktop_list_windows / ` +
            'desktop_active_window / desktop_focus_window instead.'
        }
      }
      for (const el of tree.elements) lastElements.set(el.ref, el)
      const lines = tree.elements.map(
        (el) =>
          `#${el.ref} <${el.role}> ${el.label || '(no label)'} @ (${el.center.x.toFixed(3)}, ${el.center.y.toFixed(3)})`
      )
      return { text: `Desktop elements:\n${lines.join('\n')}\n\nClick any of these with desktop_click_ref(<ref>).` }
    }
  }

  const waitFor: Tool = {
    name: 'desktop_wait_for',
    description:
      'Wait for a UI element to APPEAR (or, with absent:true, DISAPPEAR) by polling the accessibility tree \u2014 ' +
      'the deterministic alternative to a blind desktop_wait/sleep. `query` is matched against each element\u2019s ' +
      'role + label (e.g. "Export", "progress"). Returns as soon as the condition holds (with the element\u2019s ' +
      '#ref so you can desktop_click_ref it), or a timeout note. Needs an accessibility source (like ' +
      'desktop_snapshot); if none is available it says so immediately.',
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text matched (case-insensitive) against each element\u2019s role + label.' },
        timeout_ms: { type: 'number', description: 'Max wait in ms (default 8000, capped at 20000).' },
        absent: { type: 'boolean', description: 'Wait for the element to be GONE instead of present.' }
      },
      required: ['query']
    },
    async run(input, signal): Promise<ToolResult> {
      const query = String(input.query ?? '').toLowerCase().trim()
      if (!query) return { text: 'Provide a `query` to wait for (matched against element role + label).', isError: true }
      const absent = input.absent === true
      const timeout = Math.max(0, Math.min(num(input.timeout_ms) || 8000, 20_000))
      const deadline = Date.now() + timeout
      const findHit = (els: DesktopElement[]): DesktopElement | undefined =>
        els.find((el) => `${el.role} ${el.label}`.toLowerCase().includes(query))
      let firstPoll = true
      for (;;) {
        const tree = await desktop.elementTree()
        if (firstPoll && !tree.available) {
          return {
            text:
              'Cannot wait for elements: no desktop accessibility source is available here. Observe with ' +
              'desktop_screenshot, or desktop_screen_diff to confirm a change, instead.',
            isError: true
          }
        }
        firstPoll = false
        const els = tree.available ? tree.elements : []
        const hit = findHit(els)
        if (absent ? !hit : Boolean(hit)) {
          // Refresh the ref cache so desktop_click_ref targets THIS reading.
          lastElements.clear()
          for (const el of els) lastElements.set(el.ref, el)
          const elapsed = timeout - Math.max(0, deadline - Date.now())
          if (absent) return { text: `"${input.query}" is gone (after ~${elapsed}ms).` }
          const el = hit as DesktopElement
          return {
            text: `Found #${el.ref} <${el.role}> ${el.label || '(no label)'} @ (${el.center.x.toFixed(3)}, ${el.center.y.toFixed(3)}) after ~${elapsed}ms \u2014 click it with desktop_click_ref(${el.ref}).`
          }
        }
        if (signal.aborted || Date.now() >= deadline) break
        await new Promise((r) => setTimeout(r, Math.min(400, Math.max(1, deadline - Date.now()))))
        if (signal.aborted) break
      }
      return {
        text: signal.aborted
          ? `Wait for "${input.query}" was cancelled.`
          : `Timed out after ${timeout}ms waiting for "${input.query}" to ${absent ? 'disappear' : 'appear'}. Take a desktop_screenshot to see the current state, then decide the next step.`
      }
    }
  }

  const screenDiff: Tool = {
    name: 'desktop_screen_diff',
    description:
      'VERIFY an action by detecting what changed on screen since the last capture (catches silent failures ' +
      'without eyeballing two screenshots). The FIRST call sets a baseline; after you act, call it again to get ' +
      'the % of the screen that changed and the region where it changed. NO change usually means your action ' +
      'did not land \u2014 retry or target differently; a change lets you zoom there to confirm it is what you ' +
      'expected.',
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
    destructive: false,
    inputSchema: { type: 'object', properties: {} },
    async run(): Promise<ToolResult> {
      const shot = await desktop.screenshot()
      const thumb = await grayscaleThumb(shot.dataUrl)
      if (!thumb) return { text: 'Screen diff is unavailable in this environment (image decoding not available).' }
      const prev = lastDiffBaseline
      lastDiffBaseline = thumb
      if (!prev) {
        return { text: 'Baseline captured. Perform your action, then call desktop_screen_diff again to see what changed.' }
      }
      const { changedFraction, bbox } = diffThumbs(prev, thumb)
      const pct = (changedFraction * 100).toFixed(1)
      if (!bbox || changedFraction < 0.002) {
        return { text: `No visible change since the last capture (${pct}%). The action may not have taken effect \u2014 verify the target or retry.` }
      }
      const region = `x=${bbox.x.toFixed(2)}, y=${bbox.y.toFixed(2)}, w=${bbox.width.toFixed(2)}, h=${bbox.height.toFixed(2)}`
      return {
        text: `Screen changed (${pct}% of pixels). Largest changed region (normalized ${region}). Zoom there with a desktop_screenshot \`region\` to confirm it matches what you expected.`
      }
    }
  }

  const readText: Tool = {
    name: 'desktop_read_text',
    description:
      'Read on-screen TEXT with OCR — the way to see labels/values that the accessibility snapshot missed and ' +
      'that vision renders too small to read (Electron apps, canvases, games, tiny toolbar text). Call with NO ' +
      'args to read all visible text; pass `query` to LOCATE specific text and get a click point for it; pass ' +
      '`region` (a normalized [0,1] box) to OCR just that area at high detail. Any returned coordinate is ' +
      'FULL-SCREEN normalized [0,1] — click it with desktop_click(x,y). Not vision-gated (OCR needs no model ' +
      'vision). Needs the system `tesseract` binary; if it is missing it says so instead of failing.',
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
    destructive: false,
    // NOT gated by pointerGated(): OCR derives its own coordinate source from the
    // pixels, so a no-vision model uses it to READ and to LOCATE a click target
    // without ever seeing the screen.
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional: text to find (case-insensitive). Returns the best match and a click point for it.'
        },
        region: {
          type: 'object',
          description:
            'Optional [0,1] box to OCR at high detail (x,y = top-left corner; width,height = size). Omit to read ' +
            'the whole screen.',
          properties: {
            x: { type: 'number', description: 'Left edge in [0,1].' },
            y: { type: 'number', description: 'Top edge in [0,1].' },
            width: { type: 'number', description: 'Width in [0,1].' },
            height: { type: 'number', description: 'Height in [0,1].' }
          }
        }
      }
    },
    async run(input): Promise<ToolResult> {
      // Graceful degrade: no tesseract binary → an install hint, NOT an error, so
      // the agent falls back to snapshot/vision instead of treating it as a fault.
      if (!(await ocr.available())) {
        return {
          text:
            'On-screen OCR is unavailable: the system `tesseract` binary is not installed. Install it to read ' +
            'text from the screen (Debian/Ubuntu: `sudo apt install tesseract-ocr`; macOS: `brew install ' +
            'tesseract`). For now, orient with desktop_snapshot / desktop_list_windows, or read via vision.'
        }
      }
      const shot = await desktop.screenshot()
      const region = parseRegion(input.region)
      // Resolve the bytes to OCR + the mapping from IMAGE pixels back to
      // FULL-SCREEN normalized coords. A `region` crops at native resolution
      // (crisp + fast) and carries its own offset; otherwise OCR the whole frame
      // with an identity mapping. If a region was requested but native cropping
      // is unavailable (no Electron nativeImage), degrade to the full frame — the
      // coordinates still map correctly, we just lose the zoom.
      let bytes: Buffer | null = null
      let imgW = shot.width
      let imgH = shot.height
      let ox = 0
      let oy = 0
      let ow = 1
      let oh = 1
      if (region) {
        const crop = await cropPngNative(shot.dataUrl, region)
        if (crop) {
          bytes = crop.buf
          imgW = crop.width
          imgH = crop.height
          ox = region.x
          oy = region.y
          ow = region.width
          oh = region.height
        }
      }
      if (!bytes) {
        bytes = dataUrlToBytes(shot.dataUrl)
        imgW = shot.width
        imgH = shot.height
        ox = 0
        oy = 0
        ow = 1
        oh = 1
      }
      if (!bytes || imgW <= 0 || imgH <= 0) {
        return { text: 'Could not read the screen capture for OCR. Take a desktop_screenshot and try again.', isError: true }
      }
      let words: OcrWord[]
      try {
        words = await ocr.run(bytes)
      } catch (err) {
        // A run failure (misconfigured/killed binary) is reported plainly, not as
        // a hard tool error, so the agent can fall back rather than abort.
        log.debug('desktop_read_text OCR failed', err)
        return {
          text: `On-screen OCR failed to run (${err instanceof Error ? err.message : String(err)}). The tesseract binary may be misconfigured; orient with desktop_snapshot or vision instead.`
        }
      }
      if (words.length === 0) {
        return { text: region ? 'No text found in that region.' : 'No text found on screen.' }
      }
      // Map a word's CENTER (image pixels) → full-screen normalized [0,1] through
      // the crop offset, so a point read on a ZOOMED region still lands right.
      const centerOf = (w: OcrWord): { x: number; y: number } => ({
        x: clamp01(ox + ((w.left + w.width / 2) / imgW) * ow),
        y: clamp01(oy + ((w.top + w.height / 2) / imgH) * oh)
      })

      const q = String(input.query ?? '').toLowerCase().trim()
      if (q) {
        // Pick the best textual match (exact > prefix > substring > word-in-query),
        // tie-broken by OCR confidence, and return a ready-to-use click point.
        let best: OcrWord | undefined
        let bestScore = 0
        for (let i = 0; i < words.length; i++) {
          const w = words[i]!
          const t = w.text.toLowerCase()
          let score = 0
          if (t === q) score = 4
          else if (t.startsWith(q)) score = 3
          else if (t.includes(q)) score = 2
          else if (t.length >= 2 && q.includes(t)) score = 1
          if (score === 0) continue
          if (score > bestScore || (score === bestScore && best !== undefined && w.conf > best.conf)) {
            best = w
            bestScore = score
          }
        }
        if (!best) {
          const sample = joinWords(words).slice(0, 800)
          return { text: `Did not find "${input.query}" in the on-screen text. What OCR did read:\n${sample}` }
        }
        const c = centerOf(best)
        return {
          text: `Found "${best.text}" at (${c.x.toFixed(3)}, ${c.y.toFixed(3)}). Click it with desktop_click(${c.x.toFixed(3)}, ${c.y.toFixed(3)}).`
        }
      }

      const text = joinWords(words)
      const capped = text.length > 4000 ? text.slice(0, 4000) + '\n\u2026(truncated)' : text
      return { text: `On-screen text${region ? ' (region)' : ''}:\n${capped}` }
    }
  }

  const appGuide: Tool = {
    name: 'desktop_app_guide',
    description:
      'Get the known SHORTCUTS, controls, and quirks for the app you are driving — consult this FIRST so you act ' +
      'like someone who knows the app. Call with no args for the FOCUSED window, or pass `app` (a title/app ' +
      'substring) for a specific one. Pass `intent` (e.g. "save", "command palette", "address bar") to resolve ' +
      'just that one action to its exact shortcut or control. Prefer a returned shortcut over clicking \u2014 ' +
      'keyboard is pixel-perfect and needs no vision. Falls back to universal shortcuts when the app has no ' +
      'specific adapter (never an error).',
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
    destructive: false,
    // Read-only advice; never gated (a no-vision model benefits most from it).
    inputSchema: {
      type: 'object',
      properties: {
        app: { type: 'string', description: 'Optional app/window-title substring; defaults to the active window.' },
        intent: {
          type: 'string',
          description: 'Optional single action to resolve (e.g. "save", "new tab", "command palette").'
        }
      }
    },
    async run(input): Promise<ToolResult> {
      const adapters = deps.appAdapters?.() ?? BUILTIN_APP_ADAPTERS
      const app = typeof input.app === 'string' ? input.app.trim() : ''
      const title = app || (await desktop.activeWindow().catch(() => '')) || ''
      const intent = typeof input.intent === 'string' ? input.intent.trim() : ''
      const adapter = matchAdapter(title, adapters)
      const where = title ? `"${title}"` : 'the active window'
      if (!adapter) {
        // No specific profile — surface the universal shortcuts every app honors
        // so the agent still has a keyboard-first path (graceful, not an error).
        return {
          text: intent
            ? `No app adapter for ${where}. Try a universal shortcut for "${intent}", or find it with ` +
              `desktop_snapshot / desktop_read_text and desktop_click_ref it.`
            : `No specific adapter for ${where}. Universal shortcuts you can rely on: copy ctrl+c, paste ctrl+v, ` +
              `cut ctrl+x, undo ctrl+z, redo ctrl+shift+z, select-all ctrl+a, find ctrl+f, save ctrl+s, ` +
              `switch apps alt+Tab. Orient with desktop_snapshot / desktop_read_text, then act.`
        }
      }
      if (intent) {
        const hit = resolveIntent(adapter, intent)
        if (!hit) {
          const known = [...Object.keys(adapter.shortcuts ?? {}), ...Object.keys(adapter.controls ?? {})]
          return {
            text:
              `${adapter.name} has no mapping for "${intent}". Known intents: ${known.join(', ') || '(none)'}. ` +
              `Or find the control with desktop_snapshot and desktop_click_ref it.`
          }
        }
        return {
          text:
            hit.kind === 'shortcut'
              ? `${adapter.name}: "${intent}" \u2192 desktop_key("${hit.value}") (pixel-perfect; prefer over clicking).`
              : `${adapter.name}: "${intent}" \u2192 find "${hit.value}" in desktop_snapshot and desktop_click_ref it.`
        }
      }
      return { text: formatAdapterGuide(adapter) }
    }
  }

  const guard: Tool = {
    name: 'desktop_guard',
    description:
      'Idempotency guard \u2014 the safety check BEFORE a non-idempotent, hard-to-undo action (send, post, pay, ' +
      'submit, delete, publish). Call it with a stable `key` describing the SPECIFIC effect (e.g. ' +
      '"send:email:alice-invoice", "post:tweet:launch"). The first call returns PROCEED and remembers the key; a ' +
      'repeat of the same key returns BLOCKED so a retry loop cannot double-fire. Use mode "check" to peek without ' +
      'committing, or "release" to clear a key when a repeat is genuinely intended. Pairs with the verify step: ' +
      'guard \u2192 act \u2192 confirm the new state \u2014 don\u2019t re-do a step that already succeeded.',
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        key: {
          type: 'string',
          description:
            'Stable id for the specific effect (include target + intent, e.g. "send:msg:alice:invoice-reminder").'
        },
        mode: {
          type: 'string',
          enum: ['guard', 'check', 'release'],
          description: 'guard (default) = mark & check before acting; check = peek without marking; release = clear the key.'
        },
        ttl_ms: {
          type: 'number',
          description: 'Optional window (ms) within which a repeat counts as a duplicate (default 300000 = 5 min).'
        }
      },
      required: ['key']
    },
    async run(input): Promise<ToolResult> {
      const actionKey = String(input.key ?? '').trim()
      if (!actionKey) {
        return { text: 'Provide a stable `key` describing the specific action to guard (e.g. "post:tweet:launch").', isError: true }
      }
      const mode = input.mode === 'check' || input.mode === 'release' ? input.mode : 'guard'
      const ttlRaw = num(input.ttl_ms)
      const ttl = ttlRaw > 0 ? ttlRaw : undefined
      const secs = (ms: number): number => Math.max(1, Math.round(ms / 1000))
      if (mode === 'release') {
        const existed = actionGuard.release(actionKey)
        return {
          text: existed
            ? `Cleared the guard on "${actionKey}" \u2014 the action may be performed again now.`
            : `No active guard on "${actionKey}" (nothing to clear).`
        }
      }
      if (mode === 'check') {
        const r = actionGuard.check(actionKey, ttl)
        return {
          text: r.done
            ? `"${actionKey}" was ALREADY performed ~${secs(r.agoMs ?? 0)}s ago \u2014 do NOT repeat it.`
            : `"${actionKey}" has not been performed \u2014 safe to proceed (then guard it).`
        }
      }
      const r = actionGuard.guard(actionKey, ttl)
      if (r.firstTime) {
        return {
          text: `PROCEED: first time for "${actionKey}". Perform the action now, then confirm the expected new state (desktop_wait_for / desktop_screen_diff) before moving on.`
        }
      }
      return {
        text:
          `BLOCKED: "${actionKey}" was already performed ~${secs(r.agoMs ?? 0)}s ago \u2014 do NOT repeat it; the ` +
          `action almost certainly already succeeded. Verify its result instead (desktop_snapshot / desktop_read_text). ` +
          `If a repeat is truly intended, call desktop_guard with mode:"release" for this key first, or use a new key.`
      }
    }
  }

  return [screenshot, controlMode, click, clickRef, move, drag, slide, cursorPosition, wait, type, key, scroll, listWindows, focusWindow, activeWindow, snapshot, waitFor, screenDiff, readText, appGuide, guard]
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0
}

/**
 * Parse a `region` input into a validated normalized [0,1] crop rect, or null
 * when absent/invalid/degenerate. Rejects out-of-bounds boxes and a region that
 * is effectively the whole screen (a no-op zoom), so the caller only crops when
 * there is a real sub-rectangle to zoom into.
 */
function parseRegion(v: unknown): { x: number; y: number; width: number; height: number } | null {
  if (!v || typeof v !== 'object') return null
  const r = v as Record<string, unknown>
  const x = num(r.x)
  const y = num(r.y)
  const width = num(r.width)
  const height = num(r.height)
  if (![x, y, width, height].every((n) => Number.isFinite(n))) return null
  if (width <= 0 || height <= 0) return null
  // Must stay within the screen (tiny epsilon tolerates rounding at the edges).
  if (x < 0 || y < 0 || x + width > 1.001 || y + height > 1.001) return null
  // A region that covers (essentially) the whole screen adds no detail — skip it.
  if (x <= 0.001 && y <= 0.001 && width >= 0.999 && height >= 0.999) return null
  return { x, y, width, height }
}

/**
 * Reconstruct readable lines from OCR word boxes for a human/agent to read:
 * group words with a similar `top` onto one line (left→right), lines ordered
 * top→bottom. PURE — the ordering is deterministic for a given word set. Kept
 * simple on purpose (tesseract `--psm 11` returns unordered sparse words); the
 * goal is legibility, not perfect layout reconstruction.
 */
function joinWords(words: OcrWord[]): string {
  if (words.length === 0) return ''
  const sorted = [...words].sort((a, b) => a.top - b.top || a.left - b.left)
  const lines: OcrWord[][] = []
  for (const w of sorted) {
    const line = lines[lines.length - 1]
    const ref = line?.[0]
    // Same line when the tops are within ~60% of the word height (min 6px).
    if (line && ref && Math.abs(ref.top - w.top) <= Math.max(6, w.height * 0.6)) line.push(w)
    else lines.push([w])
  }
  return lines
    .map((line) =>
      line
        .slice()
        .sort((a, b) => a.left - b.left)
        .map((w) => w.text)
        .join(' ')
    )
    .join('\n')
}

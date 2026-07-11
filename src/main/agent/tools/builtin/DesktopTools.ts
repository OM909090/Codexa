import type { IDesktopController, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'

const norm = { type: 'number', description: 'Normalized coordinate in [0,1].' }

/** Max chars for a single desktop_type call — xdotool types char-by-char, so a
 *  longer string risks exceeding the tool timeout and being killed mid-type. */
const MAX_TYPE_CHARS = 2000

/**
 * Computer-use tools (UI-TARS style). The model perceives via `desktop_screenshot`
 * and acts via normalized-coordinate pointer/keyboard tools, exactly like
 * `click(start_box:[x,y])`. All are scoped to the assistant workspace and the
 * mutating ones are destructive (they drive the real machine).
 */
export function createDesktopTools(desktop: IDesktopController): Tool[] {
  const screenshot: Tool = {
    name: 'desktop_screenshot',
    description: 'Capture the current screen. Returns an image the assistant can look at to decide the next action.',
    workspaces: ['assistant'],
    destructive: false,
    inputSchema: { type: 'object', properties: {} },
    async run(): Promise<ToolResult> {
      const shot = await desktop.screenshot()
      return { text: `Screen captured (${shot.width}x${shot.height}).`, images: [shot.dataUrl] }
    }
  }

  const click: Tool = {
    name: 'desktop_click',
    description:
      'Click the screen at normalized [0,1] coordinates (0,0 = top-left, 1,1 = bottom-right). ' +
      'Take a desktop_screenshot first and aim at the CENTER of the target. Optionally right/middle ' +
      'button or double-click.',
    workspaces: ['assistant'],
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
    workspaces: ['assistant'],
    destructive: false,
    inputSchema: { type: 'object', properties: { x: norm, y: norm }, required: ['x', 'y'] },
    async run(input): Promise<ToolResult> {
      await desktop.move(num(input.x), num(input.y))
      return { text: 'Moved.' }
    }
  }

  const drag: Tool = {
    name: 'desktop_drag',
    description:
      'Press and hold at a start point, drag to an end point, and release — for selecting text, ' +
      'moving items, drag-and-drop, or sliders. Coordinates are normalized [0,1].',
    workspaces: ['assistant'],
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
      await desktop.drag(num(input.fromX), num(input.fromY), num(input.toX), num(input.toY), {
        button: input.button === 'right' || input.button === 'middle' ? input.button : 'left'
      })
      return {
        text: `Dragged from (${num(input.fromX).toFixed(3)}, ${num(input.fromY).toFixed(3)}) to (${num(input.toX).toFixed(3)}, ${num(input.toY).toFixed(3)}).`
      }
    }
  }

  const cursorPosition: Tool = {
    name: 'desktop_cursor_position',
    description: 'Return the current mouse position in normalized [0,1] coordinates (verify before precise clicks).',
    workspaces: ['assistant'],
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
    workspaces: ['assistant'],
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
    description: 'Type text at the current focus.',
    workspaces: ['assistant'],
    destructive: true,
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    async run(input): Promise<ToolResult> {
      const text = String(input.text ?? '')
      // Clamp length: xdotool types character-by-character, so a very long
      // string would exceed the registry's 30s tool timeout and be killed
      // mid-type (leaving the input half-entered). Reject with a clear error so
      // the model splits it into chunks instead.
      if (text.length > MAX_TYPE_CHARS) {
        return { text: `text too long (${text.length} chars, max ${MAX_TYPE_CHARS}) — type it in smaller chunks.`, isError: true }
      }
      await desktop.type(text)
      return { text: 'Typed.' }
    }
  }

  const key: Tool = {
    name: 'desktop_key',
    description: 'Press a key or combo using xdotool syntax (e.g. "Return", "ctrl+s", "alt+Tab").',
    workspaces: ['assistant'],
    destructive: true,
    inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
    async run(input): Promise<ToolResult> {
      await desktop.key(String(input.key ?? ''))
      return { text: `Pressed ${String(input.key)}.` }
    }
  }

  const scroll: Tool = {
    name: 'desktop_scroll',
    description: 'Scroll at normalized [0,1] coordinates. Positive amount scrolls down, negative up.',
    workspaces: ['assistant'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: { x: norm, y: norm, amount: { type: 'number' } },
      required: ['x', 'y', 'amount']
    },
    async run(input): Promise<ToolResult> {
      await desktop.scroll(num(input.x), num(input.y), num(input.amount))
      return { text: 'Scrolled.' }
    }
  }

  const listWindows: Tool = {
    name: 'desktop_list_windows',
    description: 'List open application windows by title. Use to orient WITHOUT vision before acting.',
    workspaces: ['assistant'],
    destructive: false,
    inputSchema: { type: 'object', properties: {} },
    async run(): Promise<ToolResult> {
      return { text: `Open windows:\n${await desktop.listWindows()}` }
    }
  }

  const focusWindow: Tool = {
    name: 'desktop_focus_window',
    description: 'Raise/focus the window whose title contains the given text (no vision needed).',
    workspaces: ['assistant'],
    destructive: true,
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    async run(input): Promise<ToolResult> {
      const ok = await desktop.focusWindow(String(input.name ?? ''))
      return ok
        ? { text: `Focused window matching "${String(input.name)}".` }
        : { text: `Could not focus a window matching "${String(input.name)}".`, isError: true }
    }
  }

  const activeWindow: Tool = {
    name: 'desktop_active_window',
    description: 'Return the title of the currently focused window.',
    workspaces: ['assistant'],
    destructive: false,
    inputSchema: { type: 'object', properties: {} },
    async run(): Promise<ToolResult> {
      return { text: `Active window: ${await desktop.activeWindow()}` }
    }
  }

  return [screenshot, click, move, drag, cursorPosition, wait, type, key, scroll, listWindows, focusWindow, activeWindow]
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0
}

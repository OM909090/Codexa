import type { Tool } from '../../types'
import type { ToolResult } from '../../../contracts'
import { type ComputerUseEngine, COMPUTER_USE_MCP_WORKSPACES } from '../../../system/ComputerUseEngine'

/**
 * Computer-use lifecycle tools. Native control of the REAL machine (apps,
 * windows, keyboard, mouse, screenshots, AT-SPI element reads, optional shell) is
 * the external Cua Driver (cua-driver) MCP server. The agent OPENS it here, works
 * through its `mcp__cua-driver__*` tools, and CLOSES it when done — mirroring the
 * BrowserOS engine lifecycle. These three tools live in the lazy `computer`
 * group; the `mcp__cua-driver__*` driving tools appear once the server starts.
 */
export function createComputerUseTools(engine: ComputerUseEngine): Tool[] {
  const start: Tool = {
    name: 'computer_use_start',
    description:
      'OPEN native computer control before you drive the machine. Starts Cua Driver (the cua-driver MCP ' +
      'server) and REGISTERS its tools as mcp__cua-driver__* (they do not exist until then). It drives apps ' +
      'IN THE BACKGROUND via AT-SPI + XTEST: it never moves the owner\'s cursor and never steals keyboard ' +
      'focus, so it works on windows that are visible but not focused, and the owner can keep working.\n\n' +
      'THE LOOP (do not improvise a different one):\n' +
      '1. ORIENT — mcp__cua-driver__list_windows (a TEXT table: "[xid=65011719] pid=Some(4060) "Title" ' +
      'WxH+X+Y" — xid is the window_id, the number in pid=Some(...) is the pid; this build gives no ' +
      'front-to-back order, so pick by title) or list_apps (running + installed apps, with launch_path to ' +
      'start one); get_accessibility_tree for a cheap discovery read.\n' +
      '2. OBSERVE — mcp__cua-driver__get_window_state {pid, window_id}: it returns the element list (with ' +
      'element_token per row), a Markdown tree and a screenshot. Use query / max_elements / max_depth to ' +
      'bound a huge tree.\n' +
      '3. ACT — one action on one element: click, type_text, set_value, press_key, hotkey, scroll, ' +
      'invoke_menu. Use element_token (e.g. "s00000001:14" — it carries the snapshot and the index); a bare ' +
      'element_index is refused unless you also pass the matching snapshot_id.\n' +
      '4. VERIFY — re-read the state (or verify_state) and look for the postcondition. A call that returned ' +
      'without an error is NOT proof the app did what you wanted.\n' +
      '5. END — computer_use_stop when the task is done.\n\n' +
      'TWO FIELDS BREAK THE CALL: pid is required by nearly every tool (get_window_state, click, type_text, ' +
      'press_key, hotkey, scroll, set_value, verify_state, invoke_menu) and window_id is required by ' +
      'get_window_state, verify_state, invoke_menu and zoom. Take both from the same list_windows row and ' +
      'pass them every time — "Missing required integer field: pid" means you left the target unnamed.\n\n' +
      'NEVER drive the desktop from the shell: xdotool, ydotool, wmctrl, xte, wtype, scrot, maim, import, ' +
      'gnome-screenshot and xfce4-screenshooter are refused and unreliable. The mcp__cua-driver__* tools are ' +
      'the only way to touch the desktop (launching an app has its own tool: launch_app).\n\n' +
      'Withheld on purpose (do not look for them): the session lifecycle, the driver\'s own browser, the ' +
      'cursor overlay and recording, driver self-configuration and the force-kill tool. The stateless tools ' +
      'above are the supported path. If the connection closes, call computer_use_start again.\n\n' +
      'THE SURFACE DEPENDS ON THE DRIVER RELEASE (the start result tells you which you have): newer drivers ' +
      'expose run_steps — send the actions you already know as ONE batch with observe:{} instead of an ' +
      'action call plus a read — and get_guide, the driver\'s own guide. On every driver, a refused call ' +
      'carries a `hint` (what to do next) and a `next_call` (safe to run as is): read them and follow them ' +
      'instead of guessing.\n\n' +
      'After this returns, load the "Computer Use" skill (load_skill "Computer Use") and follow it — it is ' +
      'the playbook for this machine: the exact call sequence, the element-cache rule, the failure map, and ' +
      'what is and is not a real limitation. Do not act on the desktop until you have loaded it.',
    workspaces: [...COMPUTER_USE_MCP_WORKSPACES],
    destructive: false,
    inputSchema: { type: 'object', properties: {} },
    run: async (): Promise<ToolResult> => {
      const res = await engine.ensureStarted()
      return { text: res.detail, isError: !res.ok }
    }
  }

  const stop: Tool = {
    name: 'computer_use_stop',
    description:
      'CLOSE native computer control when the task is done — stops the Cua Driver (cua-driver) MCP server and ' +
      'unregisters its mcp__cua-driver__* tools. Call this at the end of any machine-control task so nothing ' +
      'is left running on the owner\'s machine. Also call it before you report a blocked task. Safe to call ' +
      'when it was never started: it says so and does nothing.',
    workspaces: [...COMPUTER_USE_MCP_WORKSPACES],
    destructive: false,
    inputSchema: { type: 'object', properties: {} },
    run: async (): Promise<ToolResult> => {
      const res = await engine.shutdown()
      return { text: res.detail, isError: !res.ok }
    }
  }

  const status: Tool = {
    name: 'computer_use_status',
    description:
      'Report native computer control state (enabled / running / MCP tools registered) so you can decide ' +
      'whether to start it. Cheap, read-only. Use it when a computer-use call failed and you need to know ' +
      'whether the driver is still up — not as a substitute for starting it.',
    workspaces: [...COMPUTER_USE_MCP_WORKSPACES],
    destructive: false,
    parallelSafe: true,
    inputSchema: { type: 'object', properties: {} },
    run: async (): Promise<ToolResult> => {
      const s = engine.status()
      const v = engine.driverVersion()
      return {
        text:
          `Computer control — ${s.enabled ? 'enabled' : 'DISABLED in settings'}; ${
            s.running ? 'running' : 'not running'
          }; MCP tools ${s.mcpConnected ? 'registered (mcp__cua-driver__*)' : 'not registered'}` +
          `${v ? `; driver ${v}` : ''}. ` +
          'Start it with computer_use_start.'
      }
    }
  }

  return [start, stop, status]
}

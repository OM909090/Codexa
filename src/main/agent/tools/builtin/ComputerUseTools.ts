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
      'server) and REGISTERS its tools as mcp__cua-driver__* (they do not exist until then): get_window_state ' +
      '(AT-SPI tree), get_desktop_state / zoom (pixels), list_apps, list_windows, click, type_text, press_key, ' +
      'hotkey, scroll, set_value, invoke_menu, bring_to_front, launch_app, set_window_frame, verify_state, and ' +
      'more. Cua Driver reads the desktop via AT-SPI and acts IN THE BACKGROUND via XSendEvent/XTEST — it ' +
      'targets UI elements by element_index (from get_window_state) or coordinates and never moves your cursor ' +
      'or steals keyboard focus, so it works on windows that are visible but not focused. Requires the ' +
      'cua-driver binary (installed once via the vendor script); if it is missing this returns the exact ' +
      'install command. Call computer_use_stop when the task is finished.',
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
      'unregisters its mcp__cua-driver__* tools. Call this at the end of any machine-control task so ' +
      'nothing is left running.',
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
      'whether to start it. Cheap, read-only.',
    workspaces: [...COMPUTER_USE_MCP_WORKSPACES],
    destructive: false,
    parallelSafe: true,
    inputSchema: { type: 'object', properties: {} },
    run: async (): Promise<ToolResult> => {
      const s = engine.status()
      return {
        text:
          `Computer control — ${s.enabled ? 'enabled' : 'DISABLED in settings'}; ${
            s.running ? 'running' : 'not running'
          }; MCP tools ${s.mcpConnected ? 'registered (mcp__cua-driver__*)' : 'not registered'}. ` +
          'Start it with computer_use_start.'
      }
    }
  }

  return [start, stop, status]
}

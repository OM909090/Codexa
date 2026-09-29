import type { Tool } from '../../types'
import type { ToolResult } from '../../../contracts'
import type { BrowserOsEngine } from '../../../browser/BrowserOsEngine'
import { BROWSER_WORKSPACE_IDS } from '@shared/types'

/**
 * Browser lifecycle tools. Codexa's browser is BrowserOS — an EXTERNAL browser
 * running the owner's real Chrome profile (their logins + 40+ app integrations),
 * driven by its OWN MCP tools (`mcp__browseros__*`: tabs / navigate / snapshot /
 * act / read / screenshot / evaluate …, plus `execute_action`). Those tools only
 * exist once the engine is started, so the agent OPENS it here, works via the
 * `mcp__browseros__*` tools, and CLOSES it when finished. While it runs, the
 * render area shows a LIVE view-only mirror so the owner can watch.
 */
export function createBrowserEngineTools(browserOs: BrowserOsEngine): Tool[] {
  const start: Tool = {
    name: 'browser_engine_start',
    description:
      'OPEN the browser (BrowserOS) before you browse. It runs the owner\u2019s real Chrome profile — their ' +
      'logins (Gmail, GitHub, LinkedIn…) plus 40+ app integrations — and starting it launches the app if ' +
      'needed and REGISTERS its own tools as mcp__browseros__* (they do not exist until then). The render area ' +
      'then shows a LIVE view-only mirror so the owner can watch. Drive it with the mcp__browseros__* tools, ' +
      'then call browser_engine_stop when the task is finished.',
    workspaces: [...BROWSER_WORKSPACE_IDS],
    destructive: false,
    inputSchema: { type: 'object', properties: {} },
    run: async (): Promise<ToolResult> => {
      const res = await browserOs.ensureStarted()
      return { text: res.detail, isError: !res.ok }
    }
  }

  const stop: Tool = {
    name: 'browser_engine_stop',
    description:
      'CLOSE the browser (BrowserOS) when the work is done — unregisters its mcp__browseros__* tools, stops the ' +
      'live mirror, and shuts down the instance Codexa launched (a user-started instance is left running). ' +
      'Call this at the end of any browsing task so nothing is left running.',
    workspaces: [...BROWSER_WORKSPACE_IDS],
    destructive: false,
    inputSchema: { type: 'object', properties: {} },
    run: async (): Promise<ToolResult> => {
      const res = await browserOs.shutdown()
      return { text: res.detail, isError: !res.ok }
    }
  }

  const list: Tool = {
    name: 'browser_engines',
    description:
      'Report the browser\u2019s current state (enabled / running / MCP tools registered / mirroring) so you ' +
      'can decide whether to start it. Cheap, read-only.',
    workspaces: [...BROWSER_WORKSPACE_IDS],
    destructive: false,
    parallelSafe: true,
    inputSchema: { type: 'object', properties: {} },
    run: async (): Promise<ToolResult> => {
      const s = browserOs.status()
      return {
        text:
          `BrowserOS — ${s.enabled ? 'enabled' : 'DISABLED in settings'}; ${s.running ? 'running' : 'not running'}; ` +
          `MCP tools ${s.mcpConnected ? 'registered (mcp__browseros__*)' : 'not registered'}; mirror ${
            s.mirroring ? 'live' : 'off'
          }. Owner\u2019s real logins + 40+ app integrations. Start it with browser_engine_start.`
      }
    }
  }

  return [start, stop, list]
}

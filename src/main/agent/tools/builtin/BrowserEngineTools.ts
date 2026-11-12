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
      'then shows a LIVE view-only mirror so the owner can watch. Drive it with the mcp__browseros__* tools — ' +
      'prefer a `snapshot` + `act` loop, and `run` to compose several steps in one call — then call ' +
      'browser_engine_stop when the task is finished.',
    workspaces: [...BROWSER_WORKSPACE_IDS],
    destructive: false,
    // A COLD START IS SLOW and must not be cut off by the registry's 30 s
    // default. BrowserOS is a full Chromium (a ~300 MB AppImage): measured cold
    // start on this box runs 40–90 s before `/system/health` answers, and the
    // engine's own `browser.launchTimeoutMs` default is 90 s. At 30 s the tool
    // timed out while the browser it had launched was already coming up — so the
    // agent was told "failed" about a browser that was in fact opening, and it
    // retried blind. The headroom must exceed the engine's own launch budget
    // (plus MCP connect), or a genuinely stuck launch still surfaces as an error.
    timeoutMs: 180_000,
    inputSchema: { type: 'object', properties: {} },
    run: async (input): Promise<ToolResult> => {
      const taskId = typeof input.__taskId === 'string' && input.__taskId ? input.__taskId : 'orchestrator'
      const name =
        typeof input.__subAgentName === 'string' && input.__subAgentName
          ? input.__subAgentName
          : typeof input.__subAgentId === 'string' && input.__subAgentId
            ? input.__subAgentId
            : 'agent'
      const res = await browserOs.ensureStarted({ id: taskId, name })
      return { text: res.detail, isError: !res.ok }
    },
    /**
     * Observe-before-assert for `browser_engine_start`. The claim "browser is
     * open and its mcp__browseros__* tools exist" is checkable against the
     * engine's own status: the MCP server must be connected for the success
     * text to be true. A start that silently half-failed (launched but MCP
     * never connected) is exactly the false-completion case this gate exists
     * for. An observation that errors passes (fail-loud), per the readBack
     * contract.
     */
    async readBack() {
      const s = browserOs.status()
      if (!s.mcpConnected) {
        return { observed: false, detail: 'ensureStarted reported success but BrowserOS MCP tools are not registered/connected' }
      }
      return { observed: true }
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
    // Shutdown also needs headroom: it tears down the screencast, disconnects MCP,
    // closes the CDP browser, and SIGTERMs the whole detached process group —
    // enough sequential work to pass the 30 s default on a loaded machine.
    timeoutMs: 60_000,
    inputSchema: { type: 'object', properties: {} },
    run: async (input): Promise<ToolResult> => {
      const taskId = typeof input.__taskId === 'string' && input.__taskId ? input.__taskId : 'orchestrator'
      const name =
        typeof input.__subAgentName === 'string' && input.__subAgentName
          ? input.__subAgentName
          : typeof input.__subAgentId === 'string' && input.__subAgentId
            ? input.__subAgentId
            : 'agent'
      const res = await browserOs.stopForUser({ id: taskId, name })
      return { text: res.detail, isError: !res.ok }
    },
    /**
     * Observe-before-assert for `browser_engine_stop`. If the tool call succeeded
     * without error (either shutting down or unregistering while teammates continue),
     * the effect is observed. Only fail if the tool reported error and BrowserOS is
     * still connected.
     */
    async readBack(_input, res) {
      if (!res.isError) return { observed: true }
      const s = browserOs.status()
      if (s.mcpConnected || s.running) {
        return { observed: false, detail: 'shutdown reported success but BrowserOS is still running/connected' }
      }
      return { observed: true }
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
    run: async (input): Promise<ToolResult> => {
      const s = browserOs.status()
      // Report whether the CALLER can actually SEE the driving tools, not just
      // whether the server registered them. Those differ: a subagent (or any
      // caller on the small-window tiers) can be granted the browser lifecycle
      // tools without the mcp__browseros__* set being offered to it, and a
      // status line claiming "MCP tools registered" then reads as "you can drive
      // it" — which is how a browser-capable agent concluded it had no browser at
      // all. Naming the gap (and the way out) is the useful answer.
      const visible = canCallerSeeBrowserTools(input, s.mcpConnected)
      const activeList = browserOs.activeUserList()
      const activeText =
        activeList.length > 0 ? `; Active agents on browser: ${activeList.map((u) => `${u.name} (user #${u.serial})`).join(', ')}` : ''
      const state = `BrowserOS — ${s.enabled ? 'enabled' : 'DISABLED in settings'}; ${s.running ? 'running' : 'not running'}; ` +
        `MCP tools ${s.mcpConnected ? 'registered (mcp__browseros__*)' : 'not registered'}; mirror ${
          s.mirroring ? 'live' : 'off'
        }${activeText}. Owner’s real logins + 40+ app integrations.`
      if (!s.mcpConnected) return { text: `${state} Start it with browser_engine_start.` }
      if (visible) return { text: `${state} The mcp__browseros__* tools are in your catalog — drive it with them.` }
      return {
        text:
          `${state} WARNING: the mcp__browseros__* tools are registered on the server but are NOT in your ` +
          'catalog, so you cannot drive this browser from here. If browser_engine_start was just called by ' +
          'someone else, re-check on your next step; if you are a subagent, ask for the browser capability ' +
          'again (or have the agent that opened it do the browsing).'
      }
    }
  }

  return [start, stop, list]
}

/**
 * Whether THIS caller is being offered the `mcp__browseros__*` tools.
 *
 * The orchestrator injects the live catalog-relevant markers into every tool call
 * input (`__workspace`, `__scope`, …); `__seeMcpTools` is the flag it sets when
 * the browser group's tools are actually visible in the catalog this turn was
 * built from. Absent means "assume visible" for the ordinary main-agent path,
 * where the lazy `browser` group is loaded before browsing starts — so the
 * warning only fires where a real gap exists.
 */
function canCallerSeeBrowserTools(input: Record<string, unknown>, connected: boolean): boolean {
  if (!connected) return false
  return input.__seeMcpTools !== false
}

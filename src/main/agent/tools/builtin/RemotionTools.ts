import type { Tool } from '../../types'
import type { ToolResult } from '../../../contracts'
import { REMOTION_MCP_WORKSPACES, type RemotionEngine } from '../../../remotion/RemotionEngine'

/**
 * Lifecycle tools for the Remotion video engine (opt-in via
 * settings.remotion.enabled). They mirror the computer-use / browser-engine
 * lifecycle tools: the agent OPENS Remotion Studio (which provisions on first use
 * and registers its mcp__remotion-studio__* render tools), works via those tools,
 * and CLOSES it when done. All live in the lazy `video` tool group.
 */
export function createRemotionTools(engine: RemotionEngine): Tool[] {
  const start: Tool = {
    name: 'remotion_start',
    description:
      'OPEN Remotion Studio — the motion-graphics reel render backend — before producing a reel with it. Starts the ' +
      'bundled Remotion MCP server and REGISTERS its tools as mcp__remotion-studio__* (they do not exist until then): ' +
      'list_templates, render_reel, render_status, get_output_dir. It renders real motion (spring entrances, Ken Burns, ' +
      'dissolves, kinetic word-by-word captions, progress bar) to an mp4. FIRST start provisions it (copy + npm install + ' +
      'headless render browser) and can take a few minutes; later starts are fast. Opt-in: if disabled this returns how ' +
      'to enable it. For editing existing footage, prefer a video-editing MCP server if one is configured (mcp__* tools). ' +
      'Call remotion_stop when finished.',
    workspaces: [...REMOTION_MCP_WORKSPACES],
    destructive: false,
    timeoutMs: 300_000,
    inputSchema: { type: 'object', properties: {} },
    run: async (): Promise<ToolResult> => {
      const res = await engine.ensureStarted()
      return { text: res.detail, isError: !res.ok }
    },
    /**
     * Observe-before-assert for `remotion_start`. The whole point of the start
     * is that its mcp__remotion-studio__* tools exist; if the engine reports
     * success but the MCP server is not connected, advancing would leave the
     * agent calling tools that do not exist.
     */
    async readBack() {
      const s = engine.status()
      if (!s.mcpConnected) {
        return { observed: false, detail: 'ensureStarted reported success but Remotion MCP tools are not registered/connected' }
      }
      return { observed: true }
    }
  }

  const stop: Tool = {
    name: 'remotion_stop',
    description:
      'CLOSE Remotion Studio when done — stops the remotion-studio MCP server and unregisters its ' +
      'mcp__remotion-studio__* tools. The provisioned install is kept so the next start is fast.',
    workspaces: [...REMOTION_MCP_WORKSPACES],
    destructive: false,
    timeoutMs: 60_000,
    inputSchema: { type: 'object', properties: {} },
    run: async (): Promise<ToolResult> => {
      const res = await engine.shutdown()
      return { text: res.detail, isError: !res.ok }
    },
    /**
     * Observe-before-assert for `remotion_stop`. "Stopped" must be true in the
     * engine: the MCP tools unregistered and the server no longer running.
     */
    async readBack() {
      const s = engine.status()
      if (s.mcpConnected || s.running) {
        return { observed: false, detail: 'shutdown reported success but Remotion is still running/connected' }
      }
      return { observed: true }
    }
  }

  const status: Tool = {
    name: 'remotion_status',
    description:
      'Report Remotion Studio state (enabled / running / MCP tools registered / provisioned) so you can decide whether ' +
      'to start it. Cheap, read-only.',
    workspaces: [...REMOTION_MCP_WORKSPACES],
    destructive: false,
    parallelSafe: true,
    inputSchema: { type: 'object', properties: {} },
    run: async (): Promise<ToolResult> => {
      const s = engine.status()
      return {
        text:
          `Remotion Studio — ${s.enabled ? 'enabled' : 'DISABLED in settings (remotion.enabled=false)'}; ${
            s.running ? 'running' : 'not running'
          }; MCP tools ${s.mcpConnected ? 'registered (mcp__remotion-studio__*)' : 'not registered'}; ${
            s.prepared ? 'provisioned' : 'not yet provisioned (first start installs it)'
          }. Start it with remotion_start.`
      }
    }
  }

  return [start, stop, status]
}

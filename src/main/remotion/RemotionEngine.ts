import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import type { WorkspaceId } from '@shared/types'
import type { IConfigService, IMcpService } from '../contracts'
import { RemotionRuntime } from './RemotionRuntime'

const log = createLogger('remotion')

/** MCP server id — namespaces its tools as `mcp__remotion-studio__*`, which
 *  {@link toolGroupOf} routes into the lazy `video` tool group. */
export const REMOTION_MCP_ID = 'remotion-studio'

/**
 * Workspaces the Remotion tools are offered to: the owner's desktop surfaces
 * only — NEVER a third-party-driven channel (whatsapp).
 */
export const REMOTION_MCP_WORKSPACES: WorkspaceId[] = ['assistant', 'code']

/**
 * Remotion Studio engine manager — an opt-in motion-graphics video render
 * backend (spring entrances, Ken Burns, dissolves, kinetic captions) packaged as
 * a local MCP server. It is how the agent produces video now that the built-in
 * ffmpeg Content Studio has been retired in favour of MCP-based video editing.
 *
 * Division of labour (mirrors {@link ComputerUseEngine} / BrowserOsEngine — no
 * reimplementation of render actions here):
 *  • DRIVE — the bundled Remotion project's OWN stdio MCP server (`node
 *    server.mjs`). {@link ensureStarted} provisions it (first run: copy +
 *    `npm install` + browser) and registers it through {@link IMcpService}, so
 *    the agent gains its tools (`list_templates`, `render_reel`, `render_status`,
 *    `get_output_dir`) namespaced `mcp__remotion-studio__*`.
 *  • LIFECYCLE — the AGENT opens it on demand with `remotion_start` and closes it
 *    with `remotion_stop`.
 *
 * Launch constraints encoded here:
 *  • Spawned as `node <server.mjs>` — `node` is a validator-permitted launcher and
 *    the server path is an absolute, non-scratch data-dir path, so it passes the
 *    MCP command firewall. The provisioned dir also carries a stable `cwd`.
 *  • First start is SLOW (npm install + headless browser download can take a few
 *    minutes). {@link ensureStarted} is single-flight so parallel calls don't
 *    double-install, and it returns a clear message rather than hanging silently.
 */
export class RemotionEngine {
  private readonly runtime = new RemotionRuntime()
  private started = false
  private starting: Promise<{ ok: boolean; detail: string }> | null = null
  private disposed = false

  constructor(
    private readonly config: IConfigService,
    private readonly mcp: IMcpService
  ) {}

  /** True when the engine is selectable at all (settings gate). */
  enabled(): boolean {
    return this.config.get().remotion.enabled
  }

  /** Human-readable state for the agent's `remotion_status` tool + Settings UI. */
  status(): { enabled: boolean; running: boolean; mcpConnected: boolean; prepared: boolean } {
    const server = this.mcp.serverStatus(REMOTION_MCP_ID)
    return {
      enabled: this.enabled(),
      running: this.started,
      mcpConnected: server?.status === 'connected',
      prepared: this.runtime.isPrepared()
    }
  }

  /**
   * Provision (if needed) + connect the Remotion MCP server and register its
   * tools. Idempotent + single-flight. Returns a short report the agent reads.
   */
  async ensureStarted(): Promise<{ ok: boolean; detail: string }> {
    if (this.disposed) return { ok: false, detail: 'Codexa is shutting down.' }
    if (!this.enabled()) {
      return {
        ok: false,
        detail:
          'Remotion Studio is disabled. Enable it in Settings (remotion.enabled = true) to render videos with it, or use a video-editing MCP server you have configured.'
      }
    }
    if (this.started && this.mcp.serverStatus(REMOTION_MCP_ID)?.status === 'connected') {
      return { ok: true, detail: 'Remotion Studio already running and connected.' }
    }
    if (this.starting) return this.starting
    this.starting = this.startInner().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  private async startInner(): Promise<{ ok: boolean; detail: string }> {
    const prep = await this.runtime.ensurePrepared()
    if (!prep.ok) {
      return {
        ok: false,
        detail:
          `Remotion Studio could not be prepared: ${prep.reason ?? 'unknown error'}. ` +
          'It provisions on first use (copy + npm install + render browser), which needs Node 20+ and npm on PATH.'
      }
    }

    try {
      await this.mcp.connect(REMOTION_MCP_ID, 'Remotion Studio', {
        command: 'node',
        args: [this.runtime.serverPath],
        env: {
          REMOTION_MCP_HOME: this.runtime.root,
          REMOTION_MCP_OUT: this.runtime.outDir
        },
        cwd: this.runtime.root,
        workspaces: REMOTION_MCP_WORKSPACES
      })
    } catch (err) {
      return {
        ok: false,
        detail: `Remotion Studio is prepared but its MCP server could not be registered: ${
          err instanceof Error ? err.message : String(err)
        }`
      }
    }

    const server = this.mcp.serverStatus(REMOTION_MCP_ID)
    if (server?.status !== 'connected') {
      return { ok: false, detail: `Remotion MCP connect failed: ${server?.error ?? 'unknown error'}` }
    }

    this.started = true
    log.info('remotion-studio MCP connected', { tools: server.toolCount })
    return {
      ok: true,
      detail:
        `Remotion Studio ready — ${server.toolCount} tools as mcp__remotion-studio__* (renders to ${this.runtime.outDir}). ` +
        'Flow: list_templates → render_reel(spec) → poll render_status(jobId) until "done" → use the mp4 path. ' +
        'Call remotion_stop when finished.'
    }
  }

  /** Disconnect the MCP server (unregistering its tools). The provisioned
   *  install is left in place so the next start is fast. */
  async shutdown(): Promise<{ ok: boolean; detail: string }> {
    const wasRunning = this.started
    await this.mcp.disconnect(REMOTION_MCP_ID).catch((err) => swallow(err, 'remotion.disconnect_failed'))
    this.started = false
    return {
      ok: true,
      detail: wasRunning
        ? 'Remotion Studio closed; its mcp__remotion-studio__* tools are unregistered.'
        : 'Remotion Studio was not running.'
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.shutdown().catch((err) => swallow(err, 'remotion.dispose_failed'))
  }
}

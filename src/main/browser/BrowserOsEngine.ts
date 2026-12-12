import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Browser, type Page, type CDPSession } from 'playwright-core'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { BROWSER_WORKSPACE_IDS, type WorkspaceId } from '@shared/types'
import { BrowserSettings } from '@shared/settings'
import { dataSubdir } from '../core/paths'
import { scrubSecretEnv } from '../security/EnvScrubber'
import { cancelResponseBody, isLoopbackHostname } from '../security/SafeFetch'
import type { IEventBus, IConfigService, IMcpService } from '../contracts'
import { cdpUrlCandidates, readBrowserOsPorts } from './browserOsPorts'

const log = createLogger('browseros')

/** The setting's default DevTools URL — BrowserOS's DOCUMENTED `ports.cdp`. */
const DEFAULT_CDP_URL = BrowserSettings.parse({}).cdpUrl

/** JPEG quality for the live mirror — smooth to stream, still readable. */
const FRAME_QUALITY = 55
/** How often we re-check which BrowserOS tab is active and re-point the mirror. */
const RETARGET_INTERVAL_MS = 1_500
/**
 * Workspaces BrowserOS's MCP tools are offered to — exactly the workspaces that
 * can DRIVE a browser, from the shared {@link BROWSER_WORKSPACE_IDS}.
 *
 * This was hand-written and had drifted: it listed `whatsapp` (which has no
 * browser tools at all) while omitting `studio` (which does). Because an explicit
 * per-server list NARROWS `resolveMcpWorkspaces`, the Content Studio could start
 * BrowserOS and watch its mirror but never received a single
 * `mcp__browseros__*` tool — `load_tools(groups:["mcp"])` returned 0 — so the
 * agent had no way to act on the browser it had just opened and fell back to the
 * anonymous builtin profile (a sign-in wall on any logged-in site).
 */
export const BROWSEROS_MCP_WORKSPACES: WorkspaceId[] = [...BROWSER_WORKSPACE_IDS]
/** MCP server id — namespaces its tools as `mcp__browseros__*`, which
 *  {@link toolGroupOf} routes into the lazy `browser` group. */
export const BROWSEROS_MCP_ID = 'browseros'

/** Managed install paths (the AppImage is pre-extracted: some Linux boxes ship
 *  FUSE3 only, and AppImages need FUSE2 to self-mount). */
const managedHome = (): string => dataSubdir('browseros')
const managedAppRun = (): string => join(managedHome(), 'squashfs-root', 'AppRun')
const managedProfile = (): string => join(managedHome(), 'profile')

/** `http://127.0.0.1:9200/mcp` → `http://127.0.0.1:9200/system/health` (loopback-only). */
function healthUrlFrom(mcpUrl: string): string | null {
  try {
    const u = new URL(mcpUrl)
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !isLoopbackHostname(u.hostname)) {
      log.warn('refusing non-loopback BrowserOS MCP health URL', { host: u.hostname })
      return null
    }
    u.pathname = '/system/health'
    u.search = ''
    return u.toString()
  } catch (err) {
    swallow(err, 'browseros.bad_mcp_url')
    return 'http://127.0.0.1:9200/system/health'
  }
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * BrowserOS engine manager — the SECOND browser the agent can drive.
 *
 * Division of labour (deliberately no reimplementation of browser actions):
 *  • DRIVE  — BrowserOS's OWN built-in MCP server. {@link ensureStarted} registers
 *    it through {@link IMcpService}, so the agent gains BrowserOS's tools
 *    (tabs / navigate / snapshot / act / read / screenshot / evaluate …) plus
 *    `execute_action` for its 40+ app integrations.
 *  • VIEW   — a CDP screencast of the active tab, emitted as `browser:frame` so
 *    the render area mirrors the work read-only inside Codexa.
 *  • LIFECYCLE — the AGENT starts it on demand and closes it when finished
 *    ({@link ensureStarted} / {@link shutdown}), mirroring how it opens and closes
 *    the built-in browser.
 *
 * Hard-won constraints encoded here:
 *  • BrowserOS owns its ports (`<user-data-dir>/.browseros/config.json`:
 *    cdp 9100, proxy 9000, server 9200). We must NOT pass
 *    `--remote-debugging-port` — overriding it makes the bundled
 *    `browseros_server` fail to reach CDP and crash-loop, so MCP never comes up.
 *  • The child must be DETACHED. Its launcher is a `/bin/sh` wrapper, so if it
 *    stays in our process group it takes a SIGTERM when the parent shell is
 *    reaped and the browser dies seconds later.
 */
export class BrowserOsEngine {
  private browser: Browser | null = null
  private connecting: Promise<Browser | null> | null = null
  /** The endpoints of the last mirror attach failure already warned about (one warning each). */
  private mirrorFailureLogged: string | null = null
  private screencast: CDPSession | null = null
  private screencastPage: Page | null = null
  private retargetTimer: ReturnType<typeof setInterval> | null = null
  /** Single-flight guard for {@link retarget} — the poll must never overlap itself. */
  private retargeting = false
  /** PID of the BrowserOS process WE launched (null when the user started it). */
  private launchedPid: number | null = null
  /** Single-flight guard so parallel tool calls don't launch twice. */
  private starting: Promise<{ ok: boolean; detail: string }> | null = null
  private started = false
  private disposed = false

  /** Active agents registered as using the browser (reference counted). */
  private readonly activeUsers = new Map<string, { id: string; name: string; serial: number; startedAt: number }>()
  private userSerialCounter = 0
  private unsubAgentEvent: (() => void) | null = null

  constructor(
    private readonly bus: IEventBus,
    private readonly config: IConfigService,
    private readonly mcp: IMcpService
  ) {
    this.unsubAgentEvent = this.bus.on('agent:event', (ev: unknown) => {
      const e = ev as { type?: string; taskId?: string }
      if (e?.type === 'done' && typeof e?.taskId === 'string') {
        this.unregisterUser(e.taskId)
      }
    })
  }

  registerUser(caller: { id: string; name: string }): { serial: number; activeCount: number; isFirst: boolean } {
    const existing = this.activeUsers.get(caller.id)
    if (existing) {
      return { serial: existing.serial, activeCount: this.activeUsers.size, isFirst: false }
    }
    this.userSerialCounter++
    const serial = this.userSerialCounter
    this.activeUsers.set(caller.id, { id: caller.id, name: caller.name, serial, startedAt: Date.now() })
    return { serial, activeCount: this.activeUsers.size, isFirst: this.activeUsers.size === 1 }
  }

  unregisterUser(callerId: string): { remaining: number; user?: { id: string; name: string; serial: number } } {
    const user = this.activeUsers.get(callerId)
    if (user) {
      this.activeUsers.delete(callerId)
    }
    return { remaining: this.activeUsers.size, user }
  }

  activeUserList(): Array<{ id: string; name: string; serial: number }> {
    return [...this.activeUsers.values()]
  }

  /** True when the engine is selectable at all (settings gate). */
  enabled(): boolean {
    const engine = this.config.get().browser.engine
    return engine === 'browseros' || engine === 'both'
  }

  /** Human-readable state for the agent's `browser_engines` tool. */
  status(): { enabled: boolean; running: boolean; mcpConnected: boolean; mirroring: boolean } {
    const server = this.mcp.serverStatus(BROWSEROS_MCP_ID)
    return {
      enabled: this.enabled(),
      running: this.started,
      mcpConnected: server?.status === 'connected',
      mirroring: this.screencast !== null
    }
  }

  /** Whether BrowserOS's MCP server already answers (someone else started it). */
  private async healthy(): Promise<boolean> {
    const url = healthUrlFrom(this.config.get().browser.browserOsMcpUrl)
    if (!url) return false
    try {
      const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(2_500) })
      await cancelResponseBody(res, 'browseros.health')
      return res.ok
    } catch (err) {
      // Expected while BrowserOS is still cold-starting (or simply not running).
      swallow(err, 'browseros.health_probe_failed')
      return false
    }
  }

  /**
   * Bring BrowserOS up (launching it if needed), register its MCP tools, and
   * start the live mirror. Idempotent + single-flight. Returns a short report the
   * agent can read. If already running, returns immediately and registers the caller
   * as a concurrent user.
   */
  async ensureStarted(caller?: { id: string; name: string }): Promise<{ ok: boolean; detail: string; serial?: number }> {
    if (this.disposed) return { ok: false, detail: 'Codexa is shutting down.' }
    if (!this.enabled()) {
      return {
        ok: false,
        detail:
          'BrowserOS is disabled. Enable it in Settings (browser.engine = "browseros" or "both") to use it.'
      }
    }

    const reg = caller ? this.registerUser(caller) : undefined
    const activeList = [...this.activeUsers.values()]
    const userCount = activeList.length
    const activeNames = activeList.map((u) => `${u.name} (user #${u.serial})`).join(', ')

    // If browser is already running and connected, return immediately with zero wait!
    if (this.started && this.mcp.serverStatus(BROWSEROS_MCP_ID)?.status === 'connected') {
      const serialInfo = reg ? `Registered as browser user #${reg.serial} (${caller?.name}). ` : ''
      const parallelGuidance =
        userCount > 1
          ? `\n\nPARALLEL BROWSER ACTIVE (${userCount} concurrent agents: ${activeNames}):\n` +
            `• You are running concurrently with other agents. Work in your own tabs; remember your URLs.\n` +
            `• If other tabs are open, they belong to your teammates. Do not close or navigate away from them.\n` +
            `• When you finish, call browser_engine_stop to release your hold. The browser stays open until the last active agent finishes.`
          : ''
      return {
        ok: true,
        serial: reg?.serial,
        detail: `BrowserOS already running and connected. ${serialInfo}All mcp__browseros__* tools are available to you immediately.${parallelGuidance}`
      }
    }

    if (this.starting) {
      const res = await this.starting
      if (res.ok && reg) {
        return {
          ...res,
          serial: reg.serial,
          detail: `${res.detail}\nRegistered as browser user #${reg.serial} (${caller?.name}).`
        }
      }
      return res
    }

    this.starting = this.startInner().finally(() => {
      this.starting = null
    })
    const res = await this.starting
    if (res.ok && reg) {
      const parallelGuidance =
        userCount > 1
          ? `\n\nPARALLEL BROWSER ACTIVE (${userCount} concurrent agents: ${activeNames}):\n` +
            `• Work in your own tabs; remember your URLs.\n` +
            `• Do not close tabs opened by your teammates.\n` +
            `• Only the last active agent will close the browser.`
          : ''
      return {
        ...res,
        serial: reg.serial,
        detail: `${res.detail}\nRegistered as browser user #${reg.serial} (${caller?.name}).${parallelGuidance}`
      }
    }
    return res
  }

  private async startInner(): Promise<{ ok: boolean; detail: string }> {
    const cfg = this.config.get().browser
    let launched = false

    if (!(await this.healthy())) {
      if (!cfg.autoLaunch) {
        return {
          ok: false,
          detail:
            'BrowserOS is not running and auto-launch is off. Start it yourself, or set browser.autoLaunch = true.'
        }
      }
      const spawned = this.launch()
      if (!spawned.ok) return spawned
      launched = true
      const ready = await this.waitHealthy(cfg.launchTimeoutMs)
      if (!ready) {
        return {
          ok: false,
          detail: `BrowserOS was launched but its MCP server never became healthy within ${Math.round(
            cfg.launchTimeoutMs / 1000
          )}s (${healthUrlFrom(cfg.browserOsMcpUrl)}).`
        }
      }
    }

    // DRIVE: register BrowserOS's own MCP tools (namespaced mcp__browseros__*).
    try {
      await this.mcp.connect(BROWSEROS_MCP_ID, 'BrowserOS', {
        url: cfg.browserOsMcpUrl,
        workspaces: BROWSEROS_MCP_WORKSPACES
      })
    } catch (err) {
      return {
        ok: false,
        detail: `BrowserOS is up but its MCP server could not be registered: ${
          err instanceof Error ? err.message : String(err)
        }`
      }
    }
    const server = this.mcp.serverStatus(BROWSEROS_MCP_ID)
    if (server?.status !== 'connected') {
      return { ok: false, detail: `BrowserOS MCP connect failed: ${server?.error ?? 'unknown error'}` }
    }

    this.started = true
    // VIEW: mirror the live browser into the render area (best-effort).
    this.startMirror().catch((err) => swallow(err, 'browseros.start_mirror_failed'))

    return {
      ok: true,
      detail:
        `BrowserOS ready — ${server.toolCount} tools registered as mcp__browseros__*. ` +
        `${launched ? 'Launched by Codexa' : 'Attached to the already-running instance'}; ` +
        'the render area now mirrors it live (view-only). Close it with browser_engine_stop when done.'
    }
  }

  /** Spawn the BrowserOS process, detached, WITHOUT touching its debug port. */
  private launch(): { ok: boolean; detail: string } {
    const cfg = this.config.get().browser
    const bin = cfg.browserOsPath.trim() || managedAppRun()
    if (!existsSync(bin)) {
      return {
        ok: false,
        detail: `BrowserOS executable not found at ${bin}. Install it (or set browser.browserOsPath).`
      }
    }
    const profile = cfg.browserOsProfileDir.trim() || managedProfile()
    // Selecting the owner's signed-in profile is what makes Google-auth flows
    // "just work" (its cookies/passwords come along). Omitted ⇒ BrowserOS opens
    // its own last-used profile.
    const profileDirectory = cfg.browserOsProfileDirectory.trim()
    const args = [`--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check']
    if (profileDirectory) args.push(`--profile-directory=${profileDirectory}`)
    try {
      const child = spawn(
        bin,
        args,
        {
          detached: true,
          stdio: 'ignore',
          // A fresh session+group so a parent-shell teardown can't SIGTERM the
          // browser out from under us.
          //
          // SCRUBBED env: this browser is driven by the AGENT (`browser_navigate`,
          // `browser_extract`), and a Chromium process inherits its environment
          // into every page's subprocess tree and into any extension. Passing
          // `process.env` handed the provider key, bot token and cloud token to a
          // process whose whole job is to visit model-chosen URLs.
          env: scrubSecretEnv(process.env)
        }
      )
      child.unref()
      this.launchedPid = child.pid ?? null
      log.info('launched BrowserOS', {
        bin,
        profile,
        profileDirectory: profileDirectory || '(last used)',
        pid: this.launchedPid
      })
      return { ok: true, detail: 'launched' }
    } catch (err) {
      return {
        ok: false,
        detail: `Failed to launch BrowserOS: ${err instanceof Error ? err.message : String(err)}`
      }
    }
  }

  private async waitHealthy(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await this.healthy()) return true
      await delay(1_000)
    }
    return false
  }

  /**
   * Stop using BrowserOS for a specific agent/task.
   * If other agents are still active on the browser, unregisters this caller and leaves
   * the browser open so teammates can continue without interruption.
   * If this was the last active agent (or no agents remain), cleanly shuts down BrowserOS.
   */
  async stopForUser(caller?: { id: string; name: string }): Promise<{ ok: boolean; detail: string; closed: boolean }> {
    if (caller) {
      this.unregisterUser(caller.id)
    }
    const remaining = [...this.activeUsers.values()]
    if (remaining.length > 0) {
      const names = remaining.map((u) => `${u.name} (user #${u.serial})`).join(', ')
      return {
        ok: true,
        closed: false,
        detail:
          `Unregistered "${caller?.name ?? 'agent'}" from BrowserOS. ` +
          `The browser remains open because ${remaining.length} other agent(s) are actively using it: ${names}. ` +
          `The last active agent will close BrowserOS when finished.`
      }
    }

    const res = await this.shutdown()
    return { ok: res.ok, detail: res.detail, closed: true }
  }

  /**
   * Close BrowserOS down: stop the mirror, unregister its MCP tools (so the agent
   * stops being offered a dead tool set), and terminate the process if WE started
   * it. A user-started instance is left alone. Bounded with timeouts so it never hangs.
   */
  async shutdown(): Promise<{ ok: boolean; detail: string }> {
    const wasRunning = this.started
    this.activeUsers.clear()
    this.stopMirror()

    // Bounded disconnect (8s timeout) so a hanging MCP connection never locks the tool
    await Promise.race([
      this.mcp.disconnect(BROWSEROS_MCP_ID),
      new Promise((resolve) => setTimeout(resolve, 8_000))
    ]).catch((err) => swallow(err, 'browseros.mcp_disconnect_failed'))

    const browser = this.browser
    this.browser = null
    if (browser) {
      await Promise.race([
        browser.close(),
        new Promise((resolve) => setTimeout(resolve, 5_000))
      ]).catch((err) => swallow(err, 'browseros.cdp_close_failed'))
    }

    let killed = false
    if (this.launchedPid !== null) {
      try {
        // Negative pid → the whole detached process group (renderers, sidecar).
        process.kill(-this.launchedPid, 'SIGTERM')
        killed = true
      } catch (groupErr) {
        swallow(groupErr, 'browseros.kill_group_failed')
        try {
          process.kill(this.launchedPid, 'SIGTERM')
          killed = true
        } catch (err) {
          swallow(err, 'browseros.kill_failed')
        }
      }
      this.launchedPid = null
    }
    this.started = false
    return {
      ok: true,
      detail: wasRunning
        ? `BrowserOS closed${killed ? ' (process terminated)' : ' (left the user-started instance running)'}; its tools are unregistered.`
        : 'BrowserOS was not running.'
    }
  }

  // ── live view-only mirror ───────────────────────────────────────────────────
  private async startMirror(): Promise<void> {
    const browser = await this.ensureCdp()
    if (!browser) return
    await this.retarget()
    if (!this.retargetTimer) {
      this.retargetTimer = setInterval(() => {
        this.retarget().catch((err) => swallow(err, 'browseros.retarget_failed'))
      }, RETARGET_INTERVAL_MS)
      this.retargetTimer.unref?.()
    }
  }

  private async ensureCdp(): Promise<Browser | null> {
    if (this.browser?.isConnected()) return this.browser
    if (this.connecting) return this.connecting
    const cfg = this.config.get().browser
    // BrowserOS picks its DevTools port at launch and records it; the setting only
    // holds the documented default. See browserOsPorts.ts.
    const profile = cfg.browserOsProfileDir.trim() || managedProfile()
    const candidates = cdpUrlCandidates(cfg.cdpUrl, DEFAULT_CDP_URL, readBrowserOsPorts(profile).cdp)
    this.connecting = (async () => {
      let lastErr: unknown
      try {
        for (const cdpUrl of candidates) {
          try {
            const browser = await chromium.connectOverCDP(cdpUrl, { timeout: cfg.attachTimeoutMs })
            browser.on('disconnected', () => {
              this.browser = null
              this.screencast = null
              this.screencastPage = null
            })
            this.browser = browser
            this.mirrorFailureLogged = null
            log.info('mirror attached to BrowserOS DevTools', { cdpUrl })
            return browser
          } catch (err) {
            lastErr = err
          }
        }
        // Non-fatal: driving via MCP works regardless; only the live view is lost.
        // Worth one visible warning (without the mirror the owner cannot watch a
        // task), but the retarget poll retries every 1.5s — repeats stay in the file.
        const tried = candidates.join(' ')
        swallow(lastErr, 'browseros.mirror_attach_failed', { tried }, this.mirrorFailureLogged === tried ? 'debug' : 'warn')
        this.mirrorFailureLogged = tried
        return null
      } finally {
        this.connecting = null
      }
    })()
    return this.connecting
  }

  /** Follow the active BrowserOS tab so the mirror shows what the agent is doing. */
  private async retarget(): Promise<void> {
    if (this.disposed || !this.started) return
    // Single-flight. `retarget` is async but driven by a fixed-rate interval, and
    // `ensureCdp` can block for the whole CDP attach timeout — so a slow pass
    // could overlap the next tick and attach TWO screencasts to the same page,
    // leaking one CDP session and doubling the frame rate into `browser:frame`.
    // Previously the interval destroyed itself on the first switch (see
    // detachScreencast), which hid this; now that the poll survives, guard it.
    if (this.retargeting) return
    this.retargeting = true
    try {
      const browser = await this.ensureCdp()
      if (!browser) return
      const page = this.pickActivePage(browser)
      if (!page || page === this.screencastPage) return
      // Detach ONLY the screencast — never the poll that got us here.
      this.detachScreencast()
      await this.attachScreencast(page).catch((err) => swallow(err, 'browseros.screencast_attach_failed'))
    } finally {
      this.retargeting = false
    }
  }

  private pickActivePage(browser: Browser): Page | null {
    const ctx = browser.contexts()[0]
    if (!ctx) return null
    const pages = ctx.pages().filter((p) => !p.isClosed())
    if (pages.length === 0) return null
    const meaningful = pages.filter((p) => {
      const u = p.url()
      return u && u !== 'about:blank' && !u.startsWith('chrome://newtab')
    })
    const pool = meaningful.length > 0 ? meaningful : pages
    return pool[pool.length - 1] ?? null
  }

  private async attachScreencast(page: Page): Promise<void> {
    const session = await page.context().newCDPSession(page)
    this.screencast = session
    this.screencastPage = page
    session.on(
      'Page.screencastFrame',
      (evt: { data: string; sessionId: number; metadata?: { deviceWidth?: number; deviceHeight?: number } }) => {
        // Ack immediately or BrowserOS stops sending frames.
        session
          .send('Page.screencastFrameAck', { sessionId: evt.sessionId })
          .catch((err) => swallow(err, 'browseros.frame_ack_failed'))
        this.bus.emit('browser:frame', {
          dataUrl: `data:image/jpeg;base64,${evt.data}`,
          width: evt.metadata?.deviceWidth ?? 0,
          height: evt.metadata?.deviceHeight ?? 0
        })
      }
    )
    page.once('close', () => {
      // Drop the dead session but KEEP polling: the next tick re-points the
      // mirror at whatever tab is now active. This used to call `stopMirror()`,
      // which also killed the poll, so closing the mirrored tab left the render
      // area frozen on its last frame permanently — with nothing logged.
      if (this.screencastPage === page) this.detachScreencast()
    })
    await session.send('Page.startScreencast', {
      format: 'jpeg',
      quality: FRAME_QUALITY,
      maxWidth: 1600,
      maxHeight: 1000,
      everyNthFrame: 1
    })
  }

  /**
   * Tear down ONLY the CDP screencast session, leaving the retarget poll alive.
   *
   * This is the teardown a tab SWITCH (and a mirrored tab closing) needs: the
   * screencast has to move to another page, but the timer that noticed the switch
   * must survive it. `retarget()` and the page-close handler both used to call
   * {@link stopMirror}, which ALSO cleared `retargetTimer` — so the first tab
   * switch destroyed the poll from inside that poll's own callback. The freshly
   * attached tab kept streaming (its screencast had just been created), which is
   * why this looked fine at a glance, but nothing ever re-checked which tab was
   * active again: every LATER switch was silently ignored, and closing the
   * mirrored tab left the render area frozen on its last frame for good — no
   * session, no poll, no frames, and nothing logged.
   *
   * Ownership rule this encodes: the interval is owned by
   * {@link startMirror}/{@link stopMirror} (mirror lifetime) and never by the
   * per-page attach/detach path (mirror target).
   */
  private detachScreencast(): void {
    const session = this.screencast
    this.screencast = null
    this.screencastPage = null
    if (!session) return
    session.send('Page.stopScreencast').catch((err) => swallow(err, 'browseros.screencast_stop_failed'))
    session.detach().catch((err) => swallow(err, 'browseros.cdp_detach_failed'))
  }

  /** Full mirror teardown: stop FOLLOWING tabs and drop the current screencast. */
  private stopMirror(): void {
    if (this.retargetTimer) {
      clearInterval(this.retargetTimer)
      this.retargetTimer = null
    }
    this.detachScreencast()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.unsubAgentEvent?.()
    this.unsubAgentEvent = null
    await this.shutdown().catch((err) => swallow(err, 'browseros.dispose_failed'))
  }
}

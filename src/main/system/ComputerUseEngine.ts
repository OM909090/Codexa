import { createLogger } from '@shared/logger'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { swallow } from '@shared/swallow'
import type { WorkspaceId } from '@shared/types'
import type { IConfigService, IMcpService } from '../contracts'

const log = createLogger('computer-use')

/** Timeout for each one-shot accessibility-enable command. */
const A11Y_CMD_TIMEOUT_MS = 5_000

/** MCP server id — namespaces its tools as `mcp__cua-driver__*`, which
 *  {@link toolGroupOf} routes into the lazy `computer` tool group. */
export const COMPUTER_USE_MCP_ID = 'cua-driver'

/** The one-line installer for Cua Driver (native binary → ~/.local/bin/cua-driver). */
export const CUA_DRIVER_INSTALL_HINT = 'curl -fsSL https://cua.ai/driver/install.sh | bash'

/**
 * Workspaces the computer-use tools are offered to: the OWNER surfaces only.
 * NEVER `whatsapp` — a third-party contact must never be able to drive the
 * owner's real machine (mouse/keyboard/windows/shell).
 */
export const COMPUTER_USE_MCP_WORKSPACES: WorkspaceId[] = ['assistant', 'code', 'telegram']

/**
 * Cua Driver tools WITHHELD at registration (passed as the connect spec's
 * `toolDeny`, matched on the driver's ORIGINAL names).
 *
 * ── WHY THE SESSION TOOLS ARE HERE (the bug this fixes) ──
 * On this Linux pre-release backend the driver ENDS a named session within a few
 * seconds of creating it: the logs show `start_session` returning ok in ~3ms, then
 * the very next call (2–10s later) failing with "this session has ended; call
 * start_session explicitly to reuse its label" — reproducibly, across every
 * attempt. The MCP transport is healthy (it is one persistent stdio client, and
 * the STATELESS tools — get_window_state, click, type_text, … — succeed seconds
 * later WITHOUT any session), so this is the driver's own session lifecycle, not
 * a Codexa connection fault. Left exposed, it becomes a death-spiral: the model
 * opens a session, the driver kills it, the model calls `start_session` again,
 * and burns whole minutes (one trace: five retries back-to-back, each into a 60s
 * timeout). Sessions are OPTIONAL for the work the agent actually does here, so
 * the fix is to stop offering the footgun: with no session tools, the model drives
 * the desktop directly with the stateless tools, which is the supported path.
 *
 * ── THE REST are the tools the Computer-Use skill explicitly says "Do NOT use in
 * Codexa" ── denied so they neither tempt the model nor bloat every request's tool
 * schema (this server alone offered 60 tools):
 *   • browser_* — a SEPARATE Cua-prepared Chromium, not the owner's real profile;
 *     web work goes through BrowserOS (mcp__browseros__*).
 *   • the agent-cursor overlay + recording/replay tools — cosmetic / capture, never
 *     needed to complete a task.
 *   • driver self-configuration — a task must not reconfigure the driver.
 * Reversible: drop a name from this list to offer it again.
 */
export const CUA_DRIVER_TOOL_DENY: readonly string[] = [
  // Session lifecycle — the direct cause of the "session has ended" retry loop.
  'start_session',
  'end_session',
  'get_session',
  'list_sessions',
  'get_session_state',
  'escalate_session',
  'page',
  // Cua's own browser — use BrowserOS (the owner's real, logged-in Chrome) instead.
  'browser_prepare',
  'get_browser_state',
  'browser_navigate',
  'browser_click',
  'browser_type',
  'browser_pointer',
  'browser_dialog',
  'browser_download',
  'browser_set_input_files',
  // Cosmetic agent-cursor overlay.
  'get_agent_cursor_state',
  'set_agent_cursor_enabled',
  'set_agent_cursor_motion',
  'set_agent_cursor_theme',
  // Trajectory recording / replay.
  'get_recording_state',
  'start_recording',
  'stop_recording',
  'replay_trajectory',
  'install_ffmpeg',
  // Driver self-configuration — not part of task work.
  'get_config',
  'set_config',
  'check_for_update',
  // Force-kill a process (kill -9 equivalent). The agent closing an app by
  // KILLING it is the classic way to lose the owner's unsaved work, and the
  // agent has no reason to reach for it when the app's own UI can close it.
  // Reversible: drop the name from this list to offer it again.
  'kill_app',
  // Installs a Driver-managed extension (the local perception model). That is
  // a download and a driver self-configuration, not task work — and a task
  // must not quietly add software to the owner's machine.
  'install_extension',
  // ── The surface the agent does not need (keeps the catalog lean) ────────────
  // The driver's own browser family is denied above; its new HTML-select tool
  // belongs to it.
  'browser_select',
  // The owner's clipboard is THEIRS: reading it can pull out a password or a
  // private message, and writing it destroys what they just copied. Typing and
  // `set_value` cover the legitimate cases.
  'clipboard_read',
  'clipboard_write',
  // The synthetic agent pointer — cosmetic in a background-only workflow.
  'get_cursor_position',
  'get_screen_size',
  'move_cursor',
  // Low-level mouse primitives: `drag` is the tool for dragging, and
  // press/release separately is how an unattended script ends up holding a
  // button down on the owner's desktop.
  'mouse_button_down',
  'mouse_button_up',
  'mouse_drag',
  'parallel_mouse_drag',
  // Needs the `perception` extension, whose installer is denied above — it can
  // never succeed, so offering it only wastes a call.
  'parse_visual_regions',
  // A full-desktop capture is a very large image for a frame that carries no
  // elements (the X root window's tree is empty). Read the window you mean.
  'get_desktop_state',
  // Moving/resizing the owner's windows is an intrusive side effect the agent
  // rarely needs; `zoom` covers "I cannot read that".
  'set_window_frame'
]

/**
 * The ONLY absolute locations a `cua-driver` binary may be spawned from.
 *
 * WHY A FIXED LIST: this binary receives full native desktop control — synthetic
 * keyboard and mouse input, window manipulation, screen capture — so whatever
 * runs here can do anything the logged-in user can. Two paths previously reached
 * `spawn` without any check:
 *
 *  1. `CUA_DRIVER_BIN` was trusted VERBATIM. An environment variable is not an
 *     owner decision in the way a settings file is: it is inherited from whatever
 *     launched the app (a desktop file, a shell profile, a parent process), and it
 *     turned "start computer use" into "run this arbitrary program".
 *  2. the shim fell back to the bare name `'cua-driver'`, resolved through PATH.
 *     `~/.local/bin` is early in PATH on most desktop Linux setups and is
 *     user-writable, so anything that could drop a file there — including the
 *     agent's own `write_file`, in a workspace whose root is under `$HOME` —
 *     could name it `cua-driver` and be executed with desktop control.
 *
 * Note the shape of (2): the app allow-lists MCP launchers precisely so a pasted
 * config cannot run an arbitrary binary, and the shim existed to satisfy that
 * allow-list — then handed the decision to PATH. The gate was preserved in form
 * and bypassed in substance.
 */
const CUA_DRIVER_LOCATIONS: readonly string[] = [
  join(homedir(), '.local', 'bin', 'cua-driver'),
  '/usr/local/bin/cua-driver',
  '/opt/homebrew/bin/cua-driver',
  '/usr/bin/cua-driver'
]

/**
 * `CUA_DRIVER_BIN` is honoured ONLY when it names one of the known locations.
 * That keeps the override useful for someone who installed to a different one of
 * the supported prefixes, while refusing an arbitrary path.
 */
function cuaDriverOverride(): string | null {
  const raw = process.env.CUA_DRIVER_BIN?.trim()
  if (!raw) return null
  const resolved = resolve(raw)
  if (CUA_DRIVER_LOCATIONS.includes(resolved)) return resolved
  log.warn(
    `ignoring CUA_DRIVER_BIN="${raw}": a computer-use driver may only be launched from a known install location ` +
      `(${CUA_DRIVER_LOCATIONS.join(', ')}). This binary gets full keyboard, mouse and screen control.`
  )
  return null
}

/** Absolute locations to probe for the installed `cua-driver` binary, in order. */
function cuaDriverCandidates(): string[] {
  const override = cuaDriverOverride()
  return override ? [override, ...CUA_DRIVER_LOCATIONS] : [...CUA_DRIVER_LOCATIONS]
}

/**
 * The `node` launcher SHIM. Codexa's {@link McpCommandValidator} only permits
 * the launchers `npx/node/uvx/python` — never a bare/absolute third-party binary
 * — so `cua-driver mcp` cannot be spawned directly. This tiny app-authored
 * script IS launched by the allow-listed `node`, then locates the
 * owner-installed `cua-driver` and execs `cua-driver mcp` with stdio inherited,
 * so the JSON-RPC stream flows straight through. This keeps the security gate
 * intact (only trusted launchers run; the shim is app code, not pasted config)
 * while reaching a binary the app can't bundle. AUTO-GENERATED — do not edit by
 * hand; {@link ComputerUseEngine.writeShim} rewrites it on every start.
 */
const SHIM_SOURCE = `'use strict'
// Codexa -> Cua Driver launcher shim (AUTO-GENERATED; do not edit).
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const { existsSync } = fs
const path = require('node:path')

// Permitted install locations, INLINED at generation time from
// CUA_DRIVER_LOCATIONS so the shim keeps no list of its own to drift out of sync.
const LOCATIONS = ${JSON.stringify(CUA_DRIVER_LOCATIONS)}
// Canonical Cua Driver install root. The official installer drops VERSIONED
// binaries under here (~/.cua-driver/packages/releases/<ver>/cua-driver) and
// points an allowed LOCATION (e.g. ~/.local/bin/cua-driver) at them via symlink,
// so a link that resolves INTO this root is the normal, trusted install — not an
// escape. Baked in at generation time, same as LOCATIONS.
const INSTALL_ROOT = ${JSON.stringify(join(homedir(), '.cua-driver'))}

function resolveBin() {
  // An override is accepted only when it names one of the known locations, and
  // there is deliberately NO bare-name/PATH fallback. PATH contains user-writable
  // directories (notably ~/.local/bin), so the old \`return 'cua-driver'\` last
  // resort meant anything able to create a file with that name inherited full
  // keyboard, mouse and screen control.
  const envBin = (process.env.CUA_DRIVER_BIN || '').trim()
  const override = envBin ? path.resolve(envBin) : ''
  const candidates = override && LOCATIONS.indexOf(override) !== -1 ? [override].concat(LOCATIONS) : LOCATIONS
  for (const c of candidates) {
    try {
      if (!existsSync(c)) continue
      // Collapse symlinks: a link planted AT an allowed path must not point
      // somewhere ARBITRARY. The resolved target is trusted when it is an allowed
      // location itself, OR lives under the canonical install root
      // (~/.cua-driver/…) — which is exactly how the official installer lays out
      // ~/.local/bin/cua-driver. A target that escapes anywhere ELSE (e.g. /tmp)
      // is still refused, and the group/world-writable guard below still applies.
      const real = fs.realpathSync(c)
      const realAllowed =
        real === c || LOCATIONS.indexOf(real) !== -1 || real.indexOf(INSTALL_ROOT + path.sep) === 0
      if (!realAllowed) continue
      const st = fs.statSync(real)
      if (!st.isFile()) continue
      // Refuse a group/world-writable binary: on a shared machine that is a
      // hand-off of desktop control to another local account.
      if ((st.mode & 0o022) !== 0) {
        process.stderr.write('[cua-driver-launch] refusing "' + real + '": it is group/world-writable\\n')
        continue
      }
      return real
    } catch (_e) { /* try the next candidate */ }
  }
  return null
}

const bin = resolveBin()
if (!bin) {
  process.stderr.write(
    '[cua-driver-launch] no cua-driver binary found in an allowed install location.\\n' +
    'Install Cua Driver: ${CUA_DRIVER_INSTALL_HINT}\\n'
  )
  process.exit(127)
}
const child = spawn(bin, process.argv.slice(2), { stdio: 'inherit' })
child.on('error', (err) => {
  process.stderr.write(
    '[cua-driver-launch] failed to start "' + bin + '": ' + err.message + '\\n' +
    'Install Cua Driver: ${CUA_DRIVER_INSTALL_HINT}\\n'
  )
  process.exit(127)
})
child.on('exit', (code, signal) => {
  if (signal) { process.exit(1); return }
  process.exit(code == null ? 0 : code)
})
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => { try { child.kill(sig) } catch (_e) { /* ignore */ } })
}
`

/**
 * True when a `major.minor.patch` version string is at least `major.minor`.
 * An unreadable or empty version is NEVER "at least" anything — the caller
 * then assumes the older, smaller surface.
 */
export function versionAtLeast(version: string, major: number, minor: number): boolean {
  const m = version.trim().match(/^(\d+)\.(\d+)/)
  if (!m) return false
  const vmaj = Number(m[1])
  const vmin = Number(m[2])
  return vmaj > major || (vmaj === major && vmin >= minor)
}

/**
 * Manager for native computer control via the EXTERNAL Cua Driver MCP server
 * (trycua/cua — `cua-driver mcp`), the replacement for the previous
 * `@agent-sh/computer-use-linux` engine.
 *
 * Why Cua Driver: it drives real desktop apps IN THE BACKGROUND (AT-SPI + XTEST)
 * — it clicks, types, and verifies by re-snapshot WITHOUT stealing the cursor or
 * keyboard focus. That directly fixes the biggest failure of focus-dependent
 * control on X11/XFCE: an app that is on-screen but not keyboard-focused (which
 * previously returned a near-empty accessibility tree and led to blind clicking).
 *
 * Division of labour (no reimplementation of desktop actions here):
 *  • DRIVE — Cua Driver's OWN stdio MCP server. {@link ensureStarted} registers
 *    it through {@link IMcpService}, so the agent gains its tools (list_apps /
 *    list_windows / get_window_state / screenshot / click / type_text /
 *    press_key / scroll / launch_app / wait / … and, gated, shell_execute),
 *    namespaced `mcp__cua-driver__*`.
 *  • LIFECYCLE — the AGENT opens it on demand with `computer_use_start` and
 *    closes it with `computer_use_stop`, mirroring how it opens/closes BrowserOS.
 *
 * Launch constraints encoded here:
 *  • Cua Driver is a native binary installed out-of-band (the app cannot bundle
 *    it): `${CUA_DRIVER_INSTALL_HINT}`. It is NOT an npm package, so it is spawned
 *    through a `node` {@link SHIM_SOURCE | launcher shim} — `node` is the only
 *    launcher the MCP command validator permits, and the shim reaches the
 *    installed `cua-driver`. If the binary is absent, {@link ensureStarted}
 *    returns a clear install message instead of a cryptic connect failure.
 *  • The permission mode is `standard` (promptless observation + input, no
 *    shell) via `CUA_DRIVER_PERMISSION_MODE`. Shell / unrestricted access is a
 *    deliberate, owner-configured escalation and is NOT auto-enabled here.
 *  • Linux support in Cua Driver is a PRE-RELEASE backend; failures degrade to a
 *    reported error, never a crash.
 */
export class ComputerUseEngine {
  private started = false
  private starting: Promise<{ ok: boolean; detail: string }> | null = null
  private disposed = false
  /** Cached `cua-driver --version` ("" when it could not be read). */
  private driverVersionCache: string | null = null

  constructor(
    private readonly config: IConfigService,
    private readonly mcp: IMcpService
  ) {}

  /** True when computer control is selectable at all (settings gate). */
  enabled(): boolean {
    return this.config.get().computerUse.enabled
  }

  /**
   * The installed driver's version, e.g. "0.37.0" ("" when unknown).
   *
   * WHY IT MATTERS: the driver's tool surface CHANGES between releases —
   * 0.35 added `run_steps`/`run_script`, 0.36 reworked `list_windows`, 0.37
   * added `get_guide` and the `hint`/`next_call` recovery fields, and
   * `get_window_state` stopped requiring `window_id`. The agent is told which
   * surface it has, so the playbook can say "batch this" or "one call at a
   * time" truthfully instead of teaching tools that may not exist.
   */
  driverVersion(): string {
    return this.driverVersionCache ?? ''
  }

  /**
   * Surface advice for a given driver RELEASE.
   *
   * The tool surface MOVES between releases: batching (`run_steps`) arrived in
   * 0.35, `list_windows` was reworked in 0.36, and `get_guide` plus the
   * refusal `hint`/`next_call` recovery fields in 0.37. The agent must be told
   * which one it has, or the playbook teaches tools that do not exist.
   */
  private surfaceAdvice(version: string): string {
    const hasBatch = versionAtLeast(version, 0, 35)
    const hasGuide = versionAtLeast(version, 0, 37)
    return hasBatch
      ? 'This build BATCHES: send the actions you already know as ONE run_steps call (steps + observe:{}), ' +
        'name the window once on the batch, and put expect/wait_for checks in the steps — that replaces an ' +
        'action call plus a separate read. ' +
        (hasGuide
          ? 'It also has get_guide (the driver\'s own guide: batching, menus, drag, browser) and every refusal ' +
            'carries a hint plus a next_call to run — read them instead of guessing.'
          : 'Every refusal carries a hint plus a next_call to run — read them instead of guessing.')
      : 'This build has NO batching: one action per call, then a read. ' +
        'Every refusal carries a hint plus a next_call to run — read them instead of guessing.'
  }

  /** Read `cua-driver --version` once and cache it. Never throws. */
  private async readDriverVersion(binary: string): Promise<string> {
    if (this.driverVersionCache !== null) return this.driverVersionCache
    this.driverVersionCache = await new Promise<string>((resolve) => {
      execFile(binary, ['--version'], { timeout: A11Y_CMD_TIMEOUT_MS }, (err, stdout) => {
        if (err) {
          resolve('')
          return
        }
        const m = String(stdout).match(/(\d+\.\d+\.\d+)/)
        resolve(m?.[1] ?? '')
      })
    })
    return this.driverVersionCache
  }

  /** Human-readable state for the agent's `computer_use_status` tool + Settings UI. */
  status(): { enabled: boolean; running: boolean; mcpConnected: boolean } {
    const server = this.mcp.serverStatus(COMPUTER_USE_MCP_ID)
    return {
      enabled: this.enabled(),
      running: this.started,
      mcpConnected: server?.status === 'connected'
    }
  }

  /**
   * Bring the Cua Driver MCP server up and register its tools. Idempotent +
   * single-flight. Returns a short report the agent can read.
   */
  async ensureStarted(): Promise<{ ok: boolean; detail: string }> {
    if (this.disposed) return { ok: false, detail: 'Codexa is shutting down.' }
    if (!this.enabled()) {
      return {
        ok: false,
        detail: 'Computer control is disabled. Enable it in Settings → Computer to use it.'
      }
    }
    if (this.started && this.mcp.serverStatus(COMPUTER_USE_MCP_ID)?.status === 'connected') {
      // NOT a bare one-liner. The driver is often already up (another
      // workspace started it, or the same agent calls start twice) — and that
      // path used to return "already running and connected" with no version,
      // no surface advice and no "load the skill" instruction, so an agent
      // that arrived late got the LEAST guidance of all.
      return {
        ok: true,
        detail:
          `Computer control is already running and connected (Cua Driver ${this.driverVersion() || 'version unknown'}). ` +
          'Its mcp__cua-driver__* tools are in your catalog — call them exactly as listed. ' +
          this.surfaceAdvice(this.driverVersion()) +
          '\n\nREQUIRED NEXT STEP: load the "Computer Use" skill now (load_skill "Computer Use") and follow it — it ' +
          'is the playbook for driving this machine (the exact call sequence, the element-cache rule, the ' +
          'failure map, and what is / is not a real limitation). Do not act on the desktop until you have ' +
          'loaded it. Call computer_use_stop when done.'
      }
    }
    if (this.starting) return this.starting
    this.starting = this.startInner().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  /** First installed `cua-driver` path, or undefined when none is found. */
  private resolveBinary(): string | undefined {
    for (const candidate of cuaDriverCandidates()) {
      try {
        if (existsSync(candidate)) return candidate
        // A candidate we can't stat is simply skipped — not an error to report.
        // eslint-disable-next-line no-restricted-syntax
      } catch {
        continue
      }
    }
    return undefined
  }

  /** Codexa's per-user state dir (mirrors ~/.config/codexa), for the shim file. */
  private stateDir(): string {
    const base = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config')
    return join(base, 'codexa')
  }

  /** Write the launcher shim to a stable absolute path and return it. */
  private writeShim(): string {
    const dir = this.stateDir()
    mkdirSync(dir, { recursive: true })
    const shimPath = join(dir, 'cua-driver-launch.cjs')
    writeFileSync(shimPath, SHIM_SOURCE, 'utf8')
    return shimPath
  }

  /**
   * Turn the AT-SPI accessibility bus ON before the server starts.
   *
   * Cua Driver reads the desktop through AT-SPI on Linux, and the bus is OFF by
   * default on a stock XFCE session (`org.a11y.Status.IsEnabled` false), which
   * yields empty accessibility trees. Two writes cover the two lifetimes:
   *  • the GSettings key persists across reboots and is read by apps at startup;
   *  • the DBus property is the LIVE flag on the running bus, not persisted, so
   *    it is re-asserted on every start.
   *
   * Best-effort by design: a failure degrades to coordinate/screenshot control
   * rather than blocking computer use, so it logs and carries on. Both commands
   * are fixed literals with no interpolated input.
   */
  private async enableAccessibility(): Promise<void> {
    const run = (cmd: string, args: string[]): Promise<void> =>
      new Promise((resolve) => {
        execFile(cmd, args, { timeout: A11Y_CMD_TIMEOUT_MS }, (err) => {
          if (err) log.warn(`a11y enable step failed: ${cmd} ${args[0] ?? ''}`, err.message)
          resolve()
        })
      })
    // Persistent, read by apps at their own startup.
    await run('gsettings', ['set', 'org.gnome.desktop.interface', 'toolkit-accessibility', 'true'])
    // Live flag on the running bus — resets every login, so re-assert it now.
    await run('dbus-send', [
      '--session',
      '--dest=org.a11y.Bus',
      '/org/a11y/bus',
      'org.freedesktop.DBus.Properties.Set',
      'string:org.a11y.Status',
      'string:IsEnabled',
      'variant:boolean:true'
    ])
    log.info('AT-SPI accessibility enabled for element-level desktop control')
  }

  private async startInner(): Promise<{ ok: boolean; detail: string }> {
    // Fail fast with an actionable message when the binary isn't installed —
    // Cua Driver is installed out-of-band (the app can't bundle it).
    const binary = this.resolveBinary()
    if (!binary) {
      return {
        ok: false,
        detail:
          'Computer control could not start: the Cua Driver binary was not found. Install it once with:\n\n' +
          `    ${CUA_DRIVER_INSTALL_HINT}\n\n` +
          'That drops `cua-driver` in ~/.local/bin (Linux support is a pre-release backend). Then call ' +
          'computer_use_start again. If it lives elsewhere, set CUA_DRIVER_BIN to its absolute path.'
      }
    }
    // Read the version BEFORE spawning: the tool surface differs between
    // releases, and the agent has to be told which one it actually has.
    const version = await this.readDriverVersion(binary)
    // Do this BEFORE spawning the server: Cua Driver reads a11y state at startup,
    // so enabling afterwards would leave this run without an accessibility tree.
    await this.enableAccessibility()

    let shimPath: string
    try {
      shimPath = this.writeShim()
    } catch (err) {
      return {
        ok: false,
        detail: `Computer control could not start: failed to prepare the launcher shim (${err instanceof Error ? err.message : String(err)}).`
      }
    }

    // `node` is the only validator-permitted launcher that can reach a native
    // binary (via the app-authored shim). CUA_DRIVER_* keys are outside the
    // validator's dangerous-env set, so they pass the gate.
    const env: Record<string, string> = {
      CUA_DRIVER_PERMISSION_MODE: 'standard',
      CUA_DRIVER_BIN: binary
    }
    try {
      await this.mcp.connect(COMPUTER_USE_MCP_ID, 'Cua Driver', {
        command: 'node',
        args: [shimPath, 'mcp'],
        env,
        workspaces: COMPUTER_USE_MCP_WORKSPACES,
        // Withhold the broken session lifecycle (see CUA_DRIVER_TOOL_DENY) plus the
        // tools the skill says not to use here — so the model can't fall into the
        // "session has ended" retry loop and the tool schema stays lean.
        toolDeny: [...CUA_DRIVER_TOOL_DENY]
      })
    } catch (err) {
      return {
        ok: false,
        detail:
          `Computer control could not start: ${err instanceof Error ? err.message : String(err)}. ` +
          `Ensure Cua Driver is installed (${CUA_DRIVER_INSTALL_HINT}) and a display (X11/Wayland) is available.`
      }
    }
    const server = this.mcp.serverStatus(COMPUTER_USE_MCP_ID)
    if (server?.status !== 'connected') {
      return {
        ok: false,
        detail:
          `Computer control MCP connect failed: ${server?.error ?? 'unknown error'}. ` +
          'Check the daemon/display with: cua-driver doctor'
      }
    }
    this.started = true
    log.info('cua-driver MCP connected', { tools: server.toolCount, version })
    const surface = this.surfaceAdvice(version)
    return {
      ok: true,
      detail:
        `Computer control ready — ${server.toolCount} tools as mcp__cua-driver__* (Cua Driver ${version || 'version unknown'}, standard mode). ` +
        'It drives apps IN THE BACKGROUND via AT-SPI + XTEST: read the UI with get_window_state, act by ' +
        'element_token (click / type_text / press_key / scroll) or x,y, and VERIFY by re-reading — WITHOUT ' +
        'stealing your cursor or keyboard focus.\n\n' +
        'THE LOOP: list_windows (or list_apps) to pick the exact target → get_window_state {pid, window_id} ' +
        '→ ONE action on one element → re-read to verify → computer_use_stop at the end.\n' +
        'TWO FIELDS BREAK THE CALL: pid is required by nearly every tool and window_id by get_window_state, ' +
        'verify_state, invoke_menu and zoom — take both from the same list_windows row and pass them every ' +
        'time. Target an element with element_token (a bare element_index also needs the matching ' +
        'snapshot_id), and never drive the desktop from the shell (xdotool, import, wmctrl, … are refused).\n\n' +
        surface +
        '\n\n' +
        'REQUIRED NEXT STEP: load the "Computer Use" skill now (load_skill "Computer Use") and follow it — it ' +
        'is the playbook for driving this machine (the exact call sequence, the element-cache rule, the ' +
        'failure map, and what is / is not a real limitation). Do not act on the desktop until you have ' +
        'loaded it. Call computer_use_stop when done.'
    }
  }

  /**
   * Close computer control: disconnect the MCP server (unregistering its tools
   * so the agent stops being offered a dead set) and stop the child process.
   */
  async shutdown(): Promise<{ ok: boolean; detail: string }> {
    const wasRunning = this.started
    await this.mcp
      .disconnect(COMPUTER_USE_MCP_ID)
      .catch((err) => swallow(err, 'computer-use.disconnect_failed'))
    this.started = false
    return {
      ok: true,
      detail: wasRunning
        ? 'Computer control closed; its mcp__cua-driver__* tools are unregistered.'
        : 'Computer control was not running.'
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.shutdown().catch((err) => swallow(err, 'computer-use.dispose_failed'))
  }
}

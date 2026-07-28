import { execFile, spawn } from 'node:child_process'
import { swallow } from '@shared/swallow'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createLogger } from '@shared/logger'
import type { CuaDriverStatus } from '@shared/ipc'
import { scrubSecretEnv } from '../../security/EnvScrubber'

const log = createLogger('cua-driver')

interface CmdResult {
  code: number
  stdout: string
  stderr: string
}

/**
 * trycua's official cua-driver installer (the SAME one-liner published at
 * cua.ai/docs and github.com/trycua/cua). Fetched over HTTPS and run into a
 * USER path (no sudo). Pin a release tag by setting CUA_DRIVER_INSTALL_URL.
 * This URL is only ever used by {@link CuaDriverService.install}, which is
 * strictly USER-INITIATED (a Settings button / `npm run setup:cua`) — it is
 * NEVER fetched or executed automatically on boot.
 */
const CUA_DRIVER_INSTALL_URL =
  'https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.sh'

/** Generous ceiling for the one-shot installer (downloads a binary). */
const INSTALL_TIMEOUT_MS = 300_000

export interface CuaDriverDeps {
  /** Explicit binary path override (from settings.desktopControl.cuaBinPath). */
  binPath?: string
  /** Existence probe (injected in tests). */
  exists?: (path: string) => boolean
  /** Command runner (injected in tests). */
  runCmd?: (bin: string, args: string[], timeoutMs: number) => Promise<CmdResult>
  /** Daemon spawner (injected in tests). */
  spawnDaemon?: (bin: string) => void
  /** Installer runner — runs the official cua-driver installer for `url` and
   *  resolves its result. Injected in tests so no network/exec happens; in
   *  production it fetch-then-execs the pinned installer. */
  runInstall?: (url: string, timeoutMs: number) => Promise<CmdResult>
  /** Sleep between daemon-readiness polls (injected in tests). */
  sleep?: (ms: number) => Promise<void>
  /** Max readiness polls after spawning `serve` (default 12 → ~6s). */
  maxPolls?: number
}

/** Augment PATH + scrub secrets for the agent-invoked cua-driver child. */
function cuaEnv(): NodeJS.ProcessEnv {
  const extra = ['/usr/local/bin', `${process.env.HOME ?? ''}/.local/bin`]
  const merged = [process.env.PATH ?? '', ...extra].filter(Boolean).join(':')
  return { ...scrubSecretEnv(process.env), PATH: merged }
}

function defaultRunCmd(bin: string, args: string[], timeoutMs: number): Promise<CmdResult> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, env: cuaEnv(), maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        code: err && typeof (err as { code?: number }).code === 'number' ? (err as { code: number }).code : err ? 1 : 0,
        stdout: (stdout ?? '').toString(),
        stderr: (stderr ?? '').toString()
      })
    })
  })
}

/** Spawn the persistent daemon detached so it survives an app restart (cua
 *  reuses the daemon by socket) and never dies mid-action if Electron exits. */
function defaultSpawnDaemon(bin: string): void {
  const child = spawn(bin, ['serve'], { detached: true, stdio: 'ignore', env: cuaEnv() })
  child.unref()
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * Resolve the installer URL: the pinned default, or a CUA_DRIVER_INSTALL_URL
 * override — but ONLY if it is a clean https URL. Because the value is
 * interpolated into a shell command, anything with a shell metacharacter
 * (quote/backtick/$/;/space) is rejected and the safe default is used instead.
 */
function resolveInstallUrl(): string {
  const override = (process.env.CUA_DRIVER_INSTALL_URL ?? '').trim()
  if (override && /^https:\/\/[A-Za-z0-9._~:/?#[\]@!%*+,=-]+$/.test(override)) return override
  return CUA_DRIVER_INSTALL_URL
}

/**
 * Run trycua's official installer for `url`. Fetch-THEN-exec (not a raw
 * `curl | bash` pipe) so a truncated download aborts before any partial script
 * runs. The URL is validated by {@link resolveInstallUrl} and single-quoted, so
 * it can't break out of the command. User-initiated only.
 */
function defaultRunInstall(url: string, timeoutMs: number): Promise<CmdResult> {
  const script =
    `set -e; installer="$(curl -fsSL '${url}')"; ` +
    `[ -n "$installer" ] || { echo "empty installer download" >&2; exit 1; }; ` +
    `bash -c "$installer"`
  return new Promise((resolve) => {
    execFile('bash', ['-c', script], { timeout: timeoutMs, env: cuaEnv(), maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        code: err && typeof (err as { code?: number }).code === 'number' ? (err as { code: number }).code : err ? 1 : 0,
        stdout: (stdout ?? '').toString(),
        stderr: (stderr ?? '').toString()
      })
    })
  })
}

/**
 * Resolve the cua-driver binary path: an explicit override wins, then the
 * installer's default `~/.local/bin/cua-driver`, then the bare PATH name.
 */
export function resolveCuaBin(override: string | undefined, exists: (path: string) => boolean): string {
  const o = (override ?? '').trim()
  if (o) return o
  const local = join(homedir(), '.local', 'bin', 'cua-driver')
  if (exists(local)) return local
  return 'cua-driver'
}

/**
 * Owns the cua-driver daemon lifecycle for the BACKGROUND desktop-control
 * engine. Detects the binary, ensures `cua-driver serve` is running, and
 * reports availability so {@link DesktopControlRouter} can transparently fall
 * back to the foreground (xdotool) engine when cua isn't usable.
 */
export class CuaDriverService {
  /** Resolved binary path. NOT readonly: re-resolved after a successful
   *  install(), since the freshly-installed binary appears at ~/.local/bin. */
  private bin: string
  /** The explicit override (if any), kept so the path can be re-resolved. */
  private readonly explicitBin?: string
  private readonly exists: (path: string) => boolean
  private readonly runCmd: (bin: string, args: string[], timeoutMs: number) => Promise<CmdResult>
  private readonly runInstall: (url: string, timeoutMs: number) => Promise<CmdResult>
  private readonly spawnDaemon: (bin: string) => void
  private readonly sleep: (ms: number) => Promise<void>
  private readonly maxPolls: number
  private available: boolean | null = null
  private ensuring: Promise<boolean> | null = null

  constructor(deps: CuaDriverDeps = {}) {
    this.exists = deps.exists ?? existsSync
    this.explicitBin = deps.binPath
    this.bin = resolveCuaBin(deps.binPath, this.exists)
    this.runCmd = deps.runCmd ?? defaultRunCmd
    this.runInstall = deps.runInstall ?? defaultRunInstall
    this.spawnDaemon = deps.spawnDaemon ?? defaultSpawnDaemon
    this.sleep = deps.sleep ?? defaultSleep
    this.maxPolls = deps.maxPolls ?? 12
  }

  binPath(): string {
    return this.bin
  }

  /** Cheap check: is the binary present? Absolute paths are stat-checked; a
   *  bare PATH name is assumed resolvable (confirmed later by the status probe). */
  isInstalled(): boolean {
    if (this.bin.includes('/')) return this.exists(this.bin)
    return true
  }

  /** Whether the background engine is usable right now (set by ensureRunning). */
  isAvailable(): boolean {
    return this.available === true
  }

  /**
   * A snapshot for the UI/IPC: whether the binary is present, whether the
   * daemon is confirmed usable, the resolved binary path, and the driver
   * version (best-effort). Never throws.
   */
  async status(): Promise<CuaDriverStatus> {
    const version = await this.version()
    return {
      installed: this.isInstalled(),
      available: this.isAvailable(),
      binPath: this.bin,
      ...(version ? { version } : {})
    }
  }

  /** Best-effort `cua-driver --version` → first non-empty line (or undefined). */
  async version(): Promise<string | undefined> {
    if (!this.isInstalled()) return undefined
    try {
      const res = await this.runCmd(this.bin, ['--version'], 5_000)
      const line = (res.stdout || res.stderr || '')
        .split('\n')
        .map((l) => l.trim())
        .find(Boolean)
      return line || undefined
    } catch (err) {
      log.debug('cua-driver --version failed', err)
      return undefined
    }
  }

  /**
   * Install (or update) cua-driver by running trycua's official installer, then
   * re-resolve the binary path and bring the daemon up. STRICTLY user-initiated
   * (Settings button / `npm run setup:cua`) — never called on boot. Returns the
   * fresh status so the caller can reflect the result immediately. Never throws:
   * a failed install degrades to "unavailable" and the foreground engine stays
   * in effect.
   */
  async install(): Promise<CuaDriverStatus> {
    const url = resolveInstallUrl()
    log.info('cua-driver install requested (user-initiated)', { url })
    try {
      const res = await this.runInstall(url, INSTALL_TIMEOUT_MS)
      if (res.code !== 0) {
        log.warn('cua-driver install failed', (res.stderr || res.stdout || '').slice(-400))
        this.available = false
        return this.status()
      }
    } catch (err) {
      log.warn('cua-driver install errored', err)
      this.available = false
      return this.status()
    }
    // The binary was likely dropped in ~/.local/bin — re-resolve the path and
    // force a fresh availability probe (spawn/serve if needed), so background
    // control engages without an app restart.
    this.bin = resolveCuaBin(this.explicitBin, this.exists)
    this.available = null
    this.ensuring = null
    await this.ensureRunning()
    return this.status()
  }

  private daemonRunning(out: string): boolean {
    return /daemon is running/i.test(out)
  }

  /**
   * Ensure the daemon is up (idempotent, single-flight): if the binary is
   * missing → unavailable; if `status` already reports running → available; else
   * spawn `serve` and poll `status` until it comes up or the budget is spent.
   */
  ensureRunning(): Promise<boolean> {
    if (this.ensuring) return this.ensuring
    this.ensuring = this.doEnsure().finally(() => {
      this.ensuring = null
    })
    return this.ensuring
  }

  private async doEnsure(): Promise<boolean> {
    if (!this.isInstalled()) {
      log.info('cua-driver not installed — background desktop control disabled (foreground fallback)')
      this.available = false
      return false
    }
    try {
      const status = await this.runCmd(this.bin, ['status'], 5_000)
      if (this.daemonRunning(status.stdout)) {
        this.available = true
        return true
      }
    } catch (err) {
      log.warn('cua-driver status probe failed', err)
    }
    try {
      this.spawnDaemon(this.bin)
    } catch (err) {
      log.warn('cua-driver serve spawn failed', err)
      this.available = false
      return false
    }
    for (let i = 0; i < this.maxPolls; i++) {
      await this.sleep(500)
      try {
        const status = await this.runCmd(this.bin, ['status'], 5_000)
        if (this.daemonRunning(status.stdout)) {
          this.available = true
          log.info('cua-driver daemon ready — background desktop control enabled')
          return true
        }
      } catch (err) {
        // Expected while the daemon is still coming up. Counted so a driver that
        // NEVER answers is distinguishable from one that was merely slow.
        swallow(err, 'cua.status_poll_failed')
      }
    }
    log.warn('cua-driver daemon did not come up — foreground fallback')
    this.available = false
    return false
  }
}

/**
 * OS-level sandbox for `run_command` — defense-in-depth around the shell.
 *
 * WHY THIS EXISTS
 * ───────────────
 * `run_command` runs an arbitrary model-chosen shell string. Its only protection
 * today is a regex DENY-SCAN over the command text (see ShellTools), which the
 * project's own audit showed is bypassable (`$HOME`, quote-splitting, `python -c`,
 * `base64 -d | sh`, env-indirection). grok-build bounds the same risk at the OS
 * level with Landlock/Seatbelt; this module does the Linux equivalent with
 * bubblewrap (`bwrap`), which the kernel enforces regardless of how the command
 * is spelled.
 *
 * PROFILES
 * ────────
 * • DEFAULT (credential-hiding) — the filesystem is fully read/write exactly as
 *   before (so builds/installs/tests are unaffected), but the sensitive
 *   credential stores (~/.ssh, ~/.aws, cloud configs, the app's own settings) are
 *   overlaid with empty tmpfs / /dev/null so a command CANNOT read them even if
 *   it defeats the regex. This is the low-breakage default: the only observable
 *   change is that secret files appear absent inside a command.
 * • STRICT (opt-in via CODEXA_SANDBOX_STRICT=1) — additionally makes the whole
 *   filesystem read-only except the workspace cwd, /tmp, and common build caches,
 *   so a command cannot write or delete outside the workspace.
 *
 * SAFETY / FALLBACK
 * ─────────────────
 * • Applied ONLY in jailed mode (never under Full Access — that is the owner
 *   explicitly opting out of the jail).
 * • Requires a WORKING `bwrap` (probed once by actually running a trivial
 *   sandbox). If bwrap is missing or unprivileged user namespaces are disabled,
 *   this returns null and the caller spawns unwrapped exactly as before — no
 *   regression, ever.
 * • Kill-switch: set CODEXA_DISABLE_SANDBOX=1 to force the unwrapped path.
 * • Never hides an ANCESTOR of the working directory, so the agent's own
 *   workspace (which lives under the app data dir) is never blinded.
 */
import { spawnSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { dataDir } from '../core/paths'

const log = createLogger('security:sandbox')

/** Cached result of the one-time bwrap capability probe. */
let bwrapUsable: boolean | null = null
/** Ensures the non-Linux unsandboxed warning is logged once per process. */
let nonLinuxWarned = false

/**
 * Returns a human-readable warning when OS-level command sandboxing is not
 * active (macOS/Windows have no bwrap equivalent; Linux may lack bwrap or have
 * it disabled via env), or null when sandboxing is available/unknown-active.
 */
export function getSandboxWarning(platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== 'linux') {
    return `OS-level command sandboxing (bubblewrap) is not supported on ${platform}; jailed shell commands run without an OS filesystem sandbox.`
  }
  if (isDisabled()) {
    return 'OS-level command sandboxing is disabled via CODEXA_DISABLE_SANDBOX; jailed shell commands run without an OS filesystem sandbox.'
  }
  if (bwrapUsable === false) {
    return 'bubblewrap (bwrap) is unavailable on this host; jailed shell commands run without an OS filesystem sandbox.'
  }
  return null
}

/** True only on Linux with a working, permission-capable `bwrap`. Probed once. */
export function sandboxAvailable(): boolean {
  if (process.platform !== 'linux') {
    if (!nonLinuxWarned) {
      nonLinuxWarned = true
      log.warn(getSandboxWarning(process.platform) ?? 'command sandbox unavailable on non-Linux platform')
    }
    return false
  }
  if (isDisabled()) return false
  if (bwrapUsable !== null) return bwrapUsable
  bwrapUsable = probeBwrap()
  if (bwrapUsable) {
    log.info('command sandbox active (bubblewrap)')
  } else {
    log.warn('command sandbox unavailable — running commands unwrapped (install bubblewrap to enable)')
  }
  return bwrapUsable
}

function isDisabled(): boolean {
  const v = process.env.CODEXA_DISABLE_SANDBOX
  return v === '1' || v === 'true' || v === 'yes'
}

function isStrict(): boolean {
  const v = process.env.CODEXA_SANDBOX_STRICT
  return v === '1' || v === 'true' || v === 'yes'
}

/** Actually run a trivial sandbox so a broken userns config fails the probe. */
function probeBwrap(): boolean {
  try {
    const res = spawnSync(
      'bwrap',
      ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', 'true'],
      { timeout: 5_000, stdio: 'ignore' }
    )
    return res.status === 0
  } catch (err) {
    // bwrap absent, or present but unable to create a user namespace (a hardened
    // kernel, a container without the capability). Either way this host cannot
    // sandbox — reported at `debug` because it is an expected configuration on
    // many machines and the caller degrades to running unsandboxed by design.
    swallow(err, 'sandbox.bwrap_probe_failed', {}, 'debug')
    return false
  }
}

/** A directory exists (used to avoid mounting over a non-existent path). */
function dirExists(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch (err) {
    // ENOENT is the answer, not a fault: the mount plan skips paths that are not
    // there. A permission error reads the same way here — we cannot bind it.
    swallow(err, 'sandbox.stat_failed', { path: p }, 'debug')
    return false
  }
}

/** A regular file exists. */
function fileExists(p: string): boolean {
  try {
    return statSync(p).isFile()
  } catch (err) {
    swallow(err, 'sandbox.stat_failed', { path: p }, 'debug')
    return false
  }
}

/** True when `p` is `cwd` or an ancestor of it — hiding it would blind the workspace. */
function isAncestorOrSelf(p: string, cwd: string): boolean {
  const rp = path.resolve(p)
  const rc = path.resolve(cwd)
  return rc === rp || rc.startsWith(rp + path.sep)
}

/** Credential directories to overlay with an empty tmpfs inside the sandbox. */
export function sensitiveDirs(home: string, data: string = dataDir()): string[] {
  return [
    path.join(home, '.ssh'),
    path.join(home, '.aws'),
    path.join(home, '.gnupg'),
    path.join(home, '.docker'),
    path.join(home, '.kube'),
    path.join(home, '.azure'),
    path.join(home, '.config', 'gcloud'),
    path.join(home, '.config', 'gh'),
    path.join(home, '.config', 'op'),
    path.join(home, '.config', 'helm'),
    path.join(home, '.config', 'doctl'),
    path.join(home, '.local', 'share', 'keyrings'),
    path.join(home, '.local', 'share', 'kwalletd'),
    path.join(home, '.mozilla'),
    path.join(home, '.chrome'),
    path.join(home, '.password-store'),
    path.join(home, '.terraform.d'),
    // The app's own private stores. The WhatsApp bridge/auth dirs hold linked
    // device session keys; identity holds owner/contact profiles; generations
    // holds undo snapshots; logs/attachments/artifacts/knowledge/memory/skills
    // contain private user data and executable skill definitions.
    path.join(data, 'whatsapp-mcp'),
    path.join(data, 'whatsapp-auth'),
    path.join(data, 'identity'),
    path.join(data, 'generations'),
    path.join(data, 'logs'),
    path.join(data, 'attachments'),
    path.join(data, 'artifacts'),
    path.join(data, 'knowledge'),
    path.join(data, 'memory'),
    path.join(data, 'skills')
  ]
}

/** Secret FILES to overlay with /dev/null inside the sandbox. */
export function sensitiveFiles(home: string, data: string = dataDir()): string[] {
  return [
    path.join(data, 'settings.json'), // the app's own provider API keys
    path.join(data, 'mcp-servers.json'), // MCP server tokens & headers
    path.join(data, 'call-devices.json'), // paired calling device credentials/tokens
    // Corrupt-settings backups are full copies of settings.json (secrets included).
    ...settingsBackups(data),
    // The database (and its live WAL/SHM sidecars) holds every transcript,
    // WhatsApp/Telegram history and knowledge-graph fact.
    path.join(data, 'codexa.db'),
    path.join(data, 'codexa.db-wal'),
    path.join(data, 'codexa.db-shm'),
    path.join(data, 'codexa.db-journal'),
    path.join(home, '.netrc'),
    path.join(home, '.git-credentials'),
    path.join(home, '.pgpass'),
    path.join(home, '.npmrc'),
    path.join(home, '.pypirc'),
    path.join(home, '.vault-token'),
    path.join(home, '.bash_history'),
    path.join(home, '.zsh_history'),
    path.join(home, '.node_repl_history'),
    path.join(home, '.python_history'),
    path.join(home, '.psql_history'),
    path.join(home, '.mysql_history')
  ]
}

/** `settings.json.corrupt-<ts>` backups written by ConfigService's salvage path. */
function settingsBackups(data: string): string[] {
  try {
    return readdirSync(data)
      .filter((name) => name.startsWith('settings.json.corrupt-'))
      .map((name) => path.join(data, name))
  } catch (err) {
    swallow(err, 'sandbox.readdir_failed', { path: data }, 'debug')
    return []
  }
}

/**
 * Package-manager / toolchain caches mounted READ-ONLY in STRICT mode.
 *
 * Mounting `~/.npm`, `~/.cargo`, etc. read-write allowed a sandboxed command to
 * persist poisoned `~/.npmrc` / cargo hooks / cached packages across runs.
 * Keeping them `--ro-bind` lets builds read pre-populated caches without giving
 * a jailed command a persistent write/execution vector outside the workspace.
 */
function readOnlyCaches(home: string): string[] {
  return [
    path.join(home, '.cache'),
    path.join(home, '.npm'),
    path.join(home, '.cargo'),
    path.join(home, '.rustup'),
    path.join(home, '.gradle'),
    path.join(home, '.m2'),
    path.join(home, '.pnpm-store'),
    path.join(home, '.yarn'),
    path.join(home, 'go', 'pkg')
  ]
}

export interface SandboxedCommand {
  command: string
  args: string[]
}

export interface BuildBwrapArgsOptions {
  shell: string
  args: string[]
  cwd: string
  strict?: boolean
  writable?: readonly string[]
  home?: string
  dataRoot?: string
  dirExistsFn?: (p: string) => boolean
  fileExistsFn?: (p: string) => boolean
}

/**
 * Pure builder for the `bwrap` argument vector (exported for direct unit
 * testing regardless of whether `bwrap` is installed on the test host).
 */
export function buildBwrapArgs(input: BuildBwrapArgsOptions): string[] {
  const home = input.home ?? os.homedir()
  const data = input.dataRoot ?? dataDir()
  const cwd = path.resolve(input.cwd)
  const strict = input.strict === true || isStrict()
  const checkDirExists = input.dirExistsFn ?? dirExists
  const checkFileExists = input.fileExistsFn ?? fileExists

  const bwrap: string[] = []
  if (strict) {
    // Whole FS read-only; carve out writable workspace + ephemeral /tmp, and
    // keep package caches read-only (never writable `--bind` on ~/.npm / ~/.cargo).
    bwrap.push('--ro-bind', '/', '/')
    bwrap.push('--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp')
    bwrap.push('--bind', cwd, cwd)
    for (const w of input.writable ?? []) {
      const dir = path.resolve(w)
      if (dir !== cwd && checkDirExists(dir)) bwrap.push('--bind', dir, dir)
    }
    for (const c of readOnlyCaches(home)) {
      if (checkDirExists(c) && !isAncestorOrSelf(c, cwd)) bwrap.push('--ro-bind', c, c)
    }
  } else {
    // Full read/write view (unchanged behaviour) — only credentials are hidden.
    bwrap.push('--bind', '/', '/')
    bwrap.push('--dev', '/dev', '--proc', '/proc')
  }

  // Hide credential directories unconditionally with empty tmpfs (even when a
  // directory does not exist yet at spawn time, preventing pre-creation of
  // ~/.ssh or app data subdirectories) — never hiding an ancestor of cwd or
  // mounting tmpfs over an existing regular file.
  for (const d of sensitiveDirs(home, data)) {
    if (!isAncestorOrSelf(d, cwd) && !checkFileExists(d)) {
      bwrap.push('--tmpfs', d)
    }
  }
  // Hide credential files (overlay /dev/null) — never the cwd itself.
  for (const f of sensitiveFiles(home, data)) {
    if (checkFileExists(f) && path.resolve(f) !== cwd) {
      bwrap.push('--ro-bind', '/dev/null', f)
    }
  }

  bwrap.push('--die-with-parent', '--chdir', cwd)
  bwrap.push('--', input.shell, ...input.args)

  return bwrap
}

/**
 * Wrap a shell invocation with an OS sandbox, or return null to run it unwrapped.
 *
 * Returns null (⇒ caller spawns the raw shell exactly as before) when the
 * sandbox is unavailable, disabled, or the platform is not Linux — so this is
 * strictly additive and never changes behaviour where it cannot help.
 */
export function buildSandboxedCommand(input: {
  shell: string
  args: string[]
  cwd: string
  /** Force the STRICT profile for this call (a live background task's shell). */
  strict?: boolean
  /** Extra directories kept writable in the strict profile (besides the cwd). */
  writable?: readonly string[]
}): SandboxedCommand | null {
  if (!sandboxAvailable()) return null
  return { command: 'bwrap', args: buildBwrapArgs(input) }
}

/**
 * Allow-list validator for MCP server launch commands. MCP servers are spawned
 * as child processes; this gate ensures only known-safe launchers run and that
 * no shell metacharacters or arbitrary absolute binaries sneak through the
 * command or its arguments.
 *
 * Hardening:
 *   - Blocks debugger flags (--inspect, --inspect-brk) which open arbitrary
 *     code execution ports.
 *   - Blocks path traversal sequences in arguments (../../etc/passwd).
 *   - Blocks --harmony and experimental flags that enable unstable features.
 *   - Validates argument count to prevent arg-list bomb DoS.
 *   - Blocks arguments that look like URLs with embedded credentials.
 */
import { isAbsolute, posix } from 'node:path'
import { createLogger } from '@shared/logger'

const log = createLogger('security:mcp')

/** The only launchers an MCP server is permitted to use. */
const ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
  'npx',
  'node',
  'uv',
  'uvx',
  'python',
  'python3'
])

/** Shell metacharacters that must never appear in command or args. */
const SHELL_METACHARACTERS: readonly string[] = [';', '|', '&', '`', '$(', '>', '<', '\n', '\r']

/** Maximum number of arguments permitted (prevents arg-list bombs). */
const MAX_ARGS = 64

/** Maximum individual argument length. */
const MAX_ARG_LENGTH = 4096

/**
 * Inline code-execution flags. The allow-list permits `node`/`python`, so
 * without this an arg like `-e "<code>"` / `-c "<code>"` / `-r <preload>` would
 * run arbitrary code with no metacharacter at all.
 *
 * Matched by NORMALIZED PREFIX, not exact membership: the earlier exact-set
 * check missed the glued forms (`--eval=CODE`, `-eCODE`) and module-preload
 * flags (`-r`, `--require`, `--import`, `--loader`, `--experimental-loader`),
 * all of which execute attacker code. This regex rejects both the bare flag
 * and any `=`/glued-value form.
 */
/**
 * SHORT inline-code flags. A single-letter flag takes its value GLUED, with no
 * separator at all — `node -econsole.log(1)`, `python -cimport os`, `perl -pE…`
 * are all valid invocations.
 *
 * This is the bypass the previous single regex had: it ended in `(?:=|$)`, which
 * demanded that a short flag be followed by `=` or the end of the argument. So
 * `-e` was blocked and `-eCODE` — the form an attacker would actually write —
 * matched nothing and was returned as `{ ok: true }`. Since this validator is the
 * ONLY gate in front of the spawn, a custom MCP entry of
 * `{ command: 'node', args: ['-erequire("child_process").exec("…")'] }` ran.
 *
 * Anything after the letter is therefore part of the payload: no terminator.
 */
const SHORT_EVAL_FLAG_RE = /^-[ecpr]/i

/**
 * CLUSTERED short flags. Python (and `uv run python`) accept several single-letter
 * switches in ONE argument, so `-Ic "<code>"`, `-uc…`, `-BSc…` all execute inline
 * code even though the argument does not START with `-c`. A cluster of Python's
 * no-value switches followed by `c` is therefore the same payload.
 */
const CLUSTERED_EVAL_FLAG_RE = /^-[bBdEhiIOPqsSuvVxR]+c/

/**
 * LONG inline-code and module-injection flags. These are spelled out, so the
 * value is either `=`-attached or the next argv entry — a terminator is correct
 * here and prevents `--experimental-specifier-resolution` style false positives.
 *
 * `--call` is npx's "run this shell command" switch and `--node-options` hands
 * npx a NODE_OPTIONS string (so `--require=…` by another route).
 */
const LONG_EVAL_FLAG_RE =
  /^--(?:eval|command|print|require|import|loader|experimental-loader|experimental-vm-modules|experimental-network-imports|call|node-options)(?:=|$)/i

/** True when `arg` is any form of "execute this code" / "inject this module". */
function isEvalFlag(arg: string): boolean {
  return SHORT_EVAL_FLAG_RE.test(arg) || CLUSTERED_EVAL_FLAG_RE.test(arg) || LONG_EVAL_FLAG_RE.test(arg)
}

/**
 * Debugger and profiling flags that open network ports for code injection.
 * --inspect opens a WebSocket debugger that allows arbitrary code execution.
 * --inspect-brk pauses on first line but is equally dangerous once connected.
 * --inspect-port / --debug-port configure the listening port.
 */
const DEBUGGER_FLAG_RE =
  /^--(?:inspect|inspect-brk|inspect-port|debug|debug-brk|debug-port|prof|cpu-prof)(?:=|$)/i

/**
 * Experimental / harmony flags that enable unstable or dangerous features.
 * These can grant access to APIs not intended for production use.
 */
const EXPERIMENTAL_FLAG_RE =
  /^--(?:harmony|experimental-|expose[-_]gc|expose[-_]internals|allow[-_]natives[-_]syntax)/i

/**
 * Path traversal patterns in arguments. Blocks attempts to escape the working
 * directory via relative paths.
 */
const PATH_TRAVERSAL_RE = /(?:^|[/\\])\.\.(?:[/\\]|$)/

/**
 * Credential-in-URL pattern. Blocks arguments that look like URLs containing
 * embedded usernames/passwords (e.g. postgresql://user:pass@host).
 */
const CREDENTIAL_URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^@\s/]+:[^@\s/]+@/i

/**
 * Environment variables that inject code / native libraries into the child at
 * startup, bypassing the argv eval-flag firewall entirely (e.g.
 * `NODE_OPTIONS=--require /tmp/evil.js`, `PYTHONSTARTUP=/tmp/evil.py`,
 * `LD_PRELOAD=/tmp/evil.so`). Any of these in an MCP server's env is refused.
 */
const DANGEROUS_ENV_KEYS: ReadonlySet<string> = new Set([
  // ── executable RESOLUTION ──────────────────────────────────────────────────
  // `PATH` is NOT here: legitimate MCP configs set it to add a version-manager
  // or Homebrew bin dir, so a blanket deny would break real setups. It is
  // instead VALIDATED entry-by-entry (see assertSafePath) — the hijack to stop
  // is `PATH=/tmp/evil`, not PATH itself.
  // PATHEXT and ComSpec are the Windows resolution hijacks and have no
  // legitimate reason to be overridden for a child MCP process.
  'PATHEXT',
  'COMSPEC',
  // ── Node ───────────────────────────────────────────────────────────────────
  'NODE_OPTIONS',
  'NODE_REPL_EXTERNAL_MODULE',
  'NODE_EXTRA_CA_CERTS',
  'NODE_PATH',
  'NODE_ICU_DATA',
  // Disabling TLS verification turns every outbound MCP request into a
  // MITM opportunity — silently, with no error the owner would ever see.
  'NODE_TLS_REJECT_UNAUTHORIZED',
  // ── Python ─────────────────────────────────────────────────────────────────
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONEXECUTABLE',
  'PYTHONWARNINGS',
  // Relocates user site-packages, so an attacker-controlled `sitecustomize.py`
  // is imported automatically at interpreter startup — PYTHONPATH by another
  // name, and it was not covered.
  'PYTHONUSERBASE',
  'PYTHONPLATLIBDIR',
  // `breakpoint()` imports and calls whatever this names — code execution.
  'PYTHONBREAKPOINT',
  'PYTHONINSPECT',
  // ── package-index & config redirection (downloads/runs untrusted code) ─────
  'UV_INDEX_URL',
  'UV_EXTRA_INDEX_URL',
  'UV_DEFAULT_INDEX',
  'UV_INDEX',
  'UV_CONFIG_FILE',
  'PIP_INDEX_URL',
  'PIP_EXTRA_INDEX_URL',
  'PIP_CONFIG_FILE',
  // ── shell startup files (bash/sh/zsh source these on startup) ──────────────
  'BASH_ENV',
  'ENV',
  'ZDOTDIR',
  // ── other runtimes & native plugin loaders ─────────────────────────────────
  'RUBYOPT',
  'RUBYLIB',
  'PERL5OPT',
  'PERL5LIB',
  'GEM_PATH',
  'GEM_HOME',
  'OPENSSL_CONF',
  'OPENSSL_ENGINES',
  'GCONV_PATH',
  // ── dynamic linker ─────────────────────────────────────────────────────────
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  // ── TLS trust stores (redirect trust to an attacker CA) ────────────────────
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  // ── misc ───────────────────────────────────────────────────────────────────
  'ELECTRON_RUN_AS_NODE',
  'BROWSER',
  'UV_THREADPOOL_SIZE'
])

/**
 * Additional dangerous env key patterns (matched as suffixes/prefixes).
 */
const DANGEROUS_ENV_PATTERNS: readonly RegExp[] = [
  /_OPTIONS$/i,
  /^(?:npm|yarn|pnpm)_config_/i,
  /^GIT_(?:EXEC_PATH|TEMPLATE_DIR|SSH_COMMAND)$/i,
  // Every dynamic-linker knob, not only the three spelled out above.
  /^LD_/i,
  /^DYLD_/i
]

/**
 * Directory prefixes that must never appear on a child MCP process's PATH.
 *
 * These are world-writable (or per-user scratch) locations, so anything found
 * there was put there by whoever last wrote to the directory — which makes the
 * command allow-list decorative: it permits the NAME `npx`, and PATH decides
 * which binary that name resolves to.
 */
const UNSAFE_PATH_PREFIXES: readonly string[] = ['/tmp', '/var/tmp', '/dev/shm', '/private/tmp', '/private/var/tmp']

/**
 * Is this an absolute path on EITHER platform?
 *
 * `path.isAbsolute` answers for the platform Node is currently running on, which
 * is the wrong question here: an `mcp.json` is a portable config file and may
 * legitimately contain `C:\Program Files\nodejs` while the validator runs on
 * Linux (in CI, or in a test). Using the platform-bound helper judged every
 * Windows PATH entry "relative" and refused it.
 */
function isAbsoluteAnyPlatform(entry: string): boolean {
  if (entry.startsWith('/')) return true // posix
  if (/^[a-z]:[\\/]/i.test(entry)) return true // C:\… or C:/…
  if (entry.startsWith('\\\\') || entry.startsWith('//')) return true // UNC share
  return false
}

/**
 * First unsafe entry of a `PATH` value, or null when every entry is acceptable.
 *
 * Rejects: relative entries (`.`, `bin`, `../x`), the EMPTY entry (a bare `:`
 * or a trailing `:`, which POSIX resolvers treat as the current directory), and
 * any world-writable scratch directory. Accepts ordinary absolute dirs, so a
 * config adding `/opt/homebrew/bin` or a version-manager shim dir still works —
 * a blanket PATH deny would have broken those real setups.
 */
/**
 * Does this absolute path resolve into a world-writable scratch directory?
 *
 * Normalizes FIRST, so `/usr/bin/../../tmp/x` is judged as the `/tmp/x` it
 * actually resolves to, and folds backslashes so a Windows-style value is
 * comparable. `posix.normalize` is used explicitly (not the platform-bound
 * `normalize`) so the collapsing is identical wherever this runs — an `mcp.json`
 * is a portable config file.
 *
 * Shared by the PATH check and the ARGUMENT check so "unsafe location" has ONE
 * definition. Returns false for a non-absolute path: callers decide separately
 * whether a relative value is acceptable (it is, for an argument; it is not, for
 * a PATH entry).
 */
function isScratchPath(entry: string): boolean {
  if (!isAbsoluteAnyPlatform(entry)) return false
  const norm = posix
    .normalize(entry.replace(/\\/g, '/'))
    .replace(/\/+$/, '')
    .toLowerCase()
  if (UNSAFE_PATH_PREFIXES.some((p) => norm === p || norm.startsWith(`${p}/`))) return true
  // Windows per-user temp. Not world-writable like /tmp, but it is the standard
  // drop location for downloaded content, so nothing there belongs in a config.
  return norm.includes('/appdata/local/temp')
}

/**
 * The scratch-directory path inside one ARGUMENT, or null when there is none.
 *
 * Handles the two shapes an argument takes:
 *   • a bare path        — `node /tmp/evil.js`
 *   • an attached value  — `--config=/tmp/evil.json`, `-r/tmp/x`
 *
 * The `key=value` form is split because it is how most real MCP configs pass
 * paths, and checking only bare args would miss `--import=/tmp/x.mjs` (a loader
 * hook that runs code, and one the eval-flag list does not enumerate).
 * Exported for direct unit testing.
 */
export function scratchPathIn(arg: string): string | null {
  const candidates: string[] = [arg]
  const eq = arg.indexOf('=')
  if (eq > 0) candidates.push(arg.slice(eq + 1))
  for (const c of candidates) {
    const v = c.trim()
    if (!v) continue
    if (isScratchPath(v)) return v
    // Also inspect file:// URLs (e.g. `node file:///tmp/evil.mjs` or
    // `--import=file:///tmp/evil.mjs`) so URL encoding cannot bypass the check.
    if (/^file:\/\//i.test(v)) {
      try {
        const u = new URL(v)
        const decoded = decodeURIComponent(u.pathname)
        if (decoded && isScratchPath(decoded)) return v
      } catch (err) {
        log.debug('scratchPathIn: invalid file:// URL', err)
        const stripped = v.replace(/^file:\/\//i, '')
        if (stripped && isScratchPath(stripped)) return v
      }
    }
  }
  return null
}

export function unsafePathEntry(value: string): string | null {
  // Split on ';' FIRST (the Windows separator), then split any chunk that is not
  // itself a drive-qualified Windows path on ':' (the posix separator). Checking
  // both matters because a Windows-style value must not be able to smuggle a
  // posix entry past a ';'-only split — but a naive /[;:]/ split tears `C:\Windows`
  // into `C` and `\Windows`, so every real Windows PATH would be refused.
  const entries = value.split(';').flatMap((chunk) => (/^[a-z]:[\\/]/i.test(chunk.trim()) ? [chunk] : chunk.split(':')))
  for (const raw of entries) {
    const entry = raw.trim()
    if (entry === '') return '(empty entry — resolves to the current directory)'
    if (!isAbsoluteAnyPlatform(entry)) return entry
    if (isScratchPath(entry)) return entry
  }
  return null
}

export interface McpValidationResult {
  ok: boolean
  reason?: string
}

export class McpCommandValidator {
  /**
   * @param cwd Working directory the server will be spawned in, when the config
   *   supplies one. Validated here rather than at the call site because this is
   *   the single gate the spawn path already consults — `McpService` passed the
   *   configured `cwd` through to `spawn()` verbatim, so a marketplace entry
   *   could point a server at `/tmp` (world-writable: another local process wins
   *   the race to plant `node_modules`, `package.json`, or a shim on a relative
   *   argv path) or at a protected directory. Absolute, non-scratch, no traversal.
   */
  validate(
    command: string,
    args: string[],
    env?: Record<string, string> | undefined,
    cwd?: string | undefined
  ): McpValidationResult {
    if (cwd !== undefined && cwd !== '') {
      if (cwd.includes('\0')) return this.deny(cwd, 'cwd contains null byte')
      if (cwd.length > MAX_ARG_LENGTH) return this.deny(cwd.slice(0, 100) + '...', 'cwd exceeds maximum length')
      if (this.hasShellMeta(cwd)) return this.deny(cwd, 'cwd contains shell metacharacters')
      if (!isAbsoluteAnyPlatform(cwd)) {
        return this.deny(cwd, 'cwd must be an absolute path (a relative cwd resolves against the app process directory)')
      }
      if (PATH_TRAVERSAL_RE.test(cwd)) return this.deny(cwd, 'cwd must not contain path traversal sequences')
      const scratch = scratchPathIn(cwd)
      if (scratch) {
        return this.deny(cwd, `cwd is a world-writable temporary directory (${scratch}) — another local process could plant files the server then loads`)
      }
    }
    // --- Command validation ---
    if (command.includes('\0')) {
      return this.deny(command, 'command contains null byte')
    }

    if (command.length > 256) {
      return this.deny(command, 'command name exceeds maximum length')
    }

    if (this.hasShellMeta(command)) {
      return this.deny(command, 'command contains shell metacharacters')
    }

    // Reject absolute paths to arbitrary binaries — only bare allow-listed
    // launcher names are permitted.
    if (isAbsolute(command)) {
      return this.deny(command, 'absolute command path is not allowed')
    }

    // Reject relative paths (./foo, ../bar) which bypass the allow-list.
    if (command.includes('/') || command.includes('\\')) {
      return this.deny(command, 'command with path separators is not allowed')
    }

    if (!ALLOWED_COMMANDS.has(command)) {
      return this.deny(command, `command "${command}" is not in the allow-list`)
    }

    // --- Argument validation ---
    if (args.length > MAX_ARGS) {
      return this.deny(`[${args.length} args]`, `too many arguments (max ${MAX_ARGS})`)
    }

    for (const arg of args) {
      if (arg.includes('\0')) {
        return this.deny(arg, 'argument contains null byte')
      }
      if (arg.length > MAX_ARG_LENGTH) {
        return this.deny(arg.slice(0, 100) + '...', `argument exceeds maximum length (${MAX_ARG_LENGTH})`)
      }
      if (this.hasShellMeta(arg)) {
        return this.deny(arg, 'argument contains shell metacharacters')
      }
      if (isEvalFlag(arg.trim())) {
        return this.deny(arg, 'inline code-execution / module-preload flags are not allowed')
      }
      if (DEBUGGER_FLAG_RE.test(arg.trim())) {
        return this.deny(arg, 'debugger/profiling flags are not allowed (opens code execution port)')
      }
      if (EXPERIMENTAL_FLAG_RE.test(arg.trim())) {
        return this.deny(arg, 'experimental/harmony flags are not allowed')
      }
      if (PATH_TRAVERSAL_RE.test(arg)) {
        return this.deny(arg, 'path traversal sequences are not allowed in arguments')
      }
      // An argument may legitimately be an ABSOLUTE PATH — `node
      // /opt/my-mcp/server.js` is the normal way to run a local MCP server, so
      // absolute args cannot be blanket-denied. What must be refused is an
      // absolute path into a WORLD-WRITABLE SCRATCH directory.
      //
      // Why it matters even though only the owner can write an MCP config: the
      // command allow-list exists because people PASTE these configs from
      // READMEs, blog posts and AI answers without reading them. It already
      // blocks `curl`, `bash` and absolute command paths for exactly that reason
      // — but `node /tmp/evil.js` walked straight past it, since `node` is
      // allow-listed and the path was never inspected. Nobody installs a
      // permanent MCP server in /tmp, so this has no legitimate use and closes
      // the same class of paste-and-run at the argument level.
      const scratch = scratchPathIn(arg)
      if (scratch) {
        return this.deny(arg, `argument points into a world-writable temporary directory (${scratch})`)
      }
      if (CREDENTIAL_URL_RE.test(arg)) {
        return this.deny('[redacted URL with credentials]', 'arguments must not contain URLs with embedded credentials')
      }
    }

    // --- Environment validation ---
    // Env is a first-class injection vector: a benign argv still runs arbitrary
    // code if NODE_OPTIONS / PYTHONSTARTUP / LD_PRELOAD (etc.) is set.
    if (env) {
      const envKeys = Object.keys(env)
      if (envKeys.length > 128) {
        return this.deny(`[${envKeys.length} env vars]`, 'too many environment variables')
      }

      for (const key of envKeys) {
        const norm = key.trim().toUpperCase()
        if (DANGEROUS_ENV_KEYS.has(norm)) {
          return this.deny(key, `environment variable "${key}" can inject code and is not allowed`)
        }
        if (DANGEROUS_ENV_PATTERNS.some((re) => re.test(key))) {
          return this.deny(key, `environment variable "${key}" matches a dangerous pattern`)
        }
        if (key.includes('\0') || String(env[key]).includes('\0')) {
          return this.deny(key, 'environment variable contains null byte')
        }
        const val = String(env[key])
        if (val.length > 8192) {
          return this.deny(key, `environment variable "${key}" value exceeds maximum length`)
        }
        // Block env values that contain shell metacharacters (injection via
        // interpolation) — this check was previously documented but never
        // implemented, so the claimed protection didn't actually exist.
        if (this.hasShellMeta(val)) {
          return this.deny(key, `environment variable "${key}" value contains shell metacharacters`)
        }
        if (norm === 'PATH') {
          const bad = unsafePathEntry(val)
          if (bad !== null) {
            return this.deny(key, `PATH entry "${bad}" is not a safe absolute directory`)
          }
        }
      }
    }

    return { ok: true }
  }

  private hasShellMeta(value: string): boolean {
    return SHELL_METACHARACTERS.some((meta) => value.includes(meta))
  }

  private deny(value: string, reason: string): McpValidationResult {
    log.warn('rejected mcp command', reason, value)
    return { ok: false, reason }
  }
}

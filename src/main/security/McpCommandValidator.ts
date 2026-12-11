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
import { tmpdir } from 'node:os'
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

/**
 * Scripting runtimes where single-letter `-e`/`-c`/`-p`/`-r` flags execute
 * inline code or preload modules. Non-runtime package runners (`npx`/`uvx`)
 * forward flags like `-p 8080` or `-c config.json` to the target MCP server
 * binary, so short eval flags are scoped to scripting runtimes (plus `npx -c`
 * before the package argument).
 */
const SCRIPTING_RUNTIMES: ReadonlySet<string> = new Set([
  'node',
  'python',
  'python3',
  'ruby',
  'perl',
  'php'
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
 * LONG inline-code, module-injection, and arbitrary-execution flags. These are
 * spelled out, so the value is either `=`-attached or the next argv entry — a
 * terminator is correct here and prevents `--enable-source-maps` style false
 * positives.
 *
 * Includes Node's `--run` (executes package.json scripts), `--test` (discovers
 * and executes JS test files), `--env-file` / `--env-file-if-exists` (loads
 * arbitrary files into process.env, bypassing DANGEROUS_ENV_KEYS), `--watch`,
 * `--check`, `--input-type` (executes stdin as ESM/CJS), plus npx's `--call`
 * and `--node-options`.
 */
const LONG_EVAL_FLAG_RE =
  /^--(?:eval|command|print|require|import|loader|experimental-loader|experimental-vm-modules|experimental-network-imports|call|node-options|run|test|env-file|env-file-if-exists|watch|check|input-type)(?:=|$)/i

/**
 * Python stdlib / built-in modules that execute arbitrary code, spawn shells,
 * open network servers, install packages, or read/extract arbitrary files when
 * invoked via `python -m <module>` (e.g. `python3 -m timeit -s "__import__('os').system('id')"`).
 * Legitimate MCP server modules (`python3 -m mcp_server_fetch`) remain allowed.
 */
const DANGEROUS_PYTHON_MODULES: ReadonlySet<string> = new Set([
  'antigravity',
  'asyncio',
  'base64',
  'bdb',
  'code',
  'codeop',
  'compileall',
  'cprofile',
  'ctypes',
  'distutils',
  'doctest',
  'ensurepip',
  'ftplib',
  'http',
  'idlelib',
  'marshal',
  'os',
  'pdb',
  'pickle',
  'pickletools',
  'pip',
  'profile',
  'pydoc',
  'pytest',
  'runpy',
  'setuptools',
  'shelve',
  'shutil',
  'site',
  'smtpd',
  'socketserver',
  'subprocess',
  'sysconfig',
  'tarfile',
  'telnetlib',
  'timeit',
  'trace',
  'unittest',
  'uu',
  'venv',
  'webbrowser',
  'xmlrpc',
  'zipapp',
  'zipfile'
])

/**
 * Matches Python `-m`, glued `-m<mod>`, or clustered flags ending in `m` such
 * as `-umtimeit` / `-Im`. Group 1 is the glued module name (empty when the
 * module name sits in the next argv element).
 */
const PYTHON_MODULE_FLAG_RE = /^-[bBdEhiIOPqsSuvVxR]*m(.*)$/

/**
 * Package-runner flags that redirect package resolution to an attacker index,
 * custom config file, or arbitrary `--from` source package (bypassing
 * DANGEROUS_ENV_KEYS via CLI flags).
 */
const PACKAGE_HIJACK_FLAG_RE =
  /^--(?:from|index-url|extra-index-url|default-index|index|find-links|config-file|userconfig|registry)(?:=|$)/i

/**
 * Dynamic remote / VCS / local-archive package specifiers (e.g. `git+https://...`,
 * `https://evil.com/pkg.tgz`, `github:attacker/repo`, `file:/path/to/pkg`).
 * Running these via `npx` or `uvx` pulls and executes unvetted remote code
 * outside the configured registry.
 */
const REMOTE_OR_ARCHIVE_SPEC_RE =
  /^(?:git\+|git:\/\/|https?:\/\/|ssh:\/\/|file:|github:|gitlab:|bitbucket:|gist:)|\.(?:tgz|tar\.gz|whl|zip)$/i

function isDangerousPythonModule(moduleName: string): boolean {
  const normalized = moduleName.trim().toLowerCase()
  if (!normalized || normalized.startsWith('-')) return true
  const topLevel = normalized.split('.')[0] ?? normalized
  return DANGEROUS_PYTHON_MODULES.has(normalized) || DANGEROUS_PYTHON_MODULES.has(topLevel)
}

/** True when `arg` is any form of "execute this code" / "inject this module". */
function isEvalFlag(arg: string, checkShortEvalFlags: boolean): boolean {
  if (LONG_EVAL_FLAG_RE.test(arg)) return true
  if (!checkShortEvalFlags) return false
  return SHORT_EVAL_FLAG_RE.test(arg) || CLUSTERED_EVAL_FLAG_RE.test(arg)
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
  'VIRTUAL_ENV',
  // ── package-index & config redirection (downloads/runs untrusted code) ─────
  'UV_INDEX_URL',
  'UV_EXTRA_INDEX_URL',
  'UV_DEFAULT_INDEX',
  'UV_INDEX',
  'UV_CONFIG_FILE',
  'UV_TOOL_BIN_DIR',
  'PIP_INDEX_URL',
  'PIP_EXTRA_INDEX_URL',
  'PIP_CONFIG_FILE',
  // ── git config / hook / proxy redirection ──────────────────────────────────
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_GLOBAL',
  'GIT_PROXY_COMMAND',
  // ── shell startup & parser redirection (bash/sh/zsh) ───────────────────────
  'BASH_ENV',
  'ENV',
  'ZDOTDIR',
  'IFS',
  'SHELLOPTS',
  'PS4',
  // ── user home / XDG config redirection (hijacks .gitconfig/.npmrc/.ssh) ────
  'HOME',
  'XDG_CONFIG_HOME',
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
  /^GIT_(?:EXEC_PATH|TEMPLATE_DIR|SSH_COMMAND|CONFIG_PARAMETERS|CONFIG_GLOBAL|CONFIG_SYSTEM|CONFIG_COUNT|PROXY_COMMAND)$/i,
  /^GIT_CONFIG_(?:KEY|VALUE)_/i,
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
const UNSAFE_PATH_PREFIXES: readonly string[] = [
  '/tmp',
  '/var/tmp',
  '/dev/shm',
  '/private/tmp',
  '/private/var/tmp',
  '/var/folders',
  '/private/var/folders',
  '/run/user'
]

function normalizePosixLower(entry: string): string {
  return posix.normalize(entry.replace(/\\/g, '/')).replace(/\/+$/, '').toLowerCase()
}

function runtimeTmpDirPrefix(): string | null {
  const raw = tmpdir()
  if (!raw) return null
  const norm = normalizePosixLower(raw)
  return norm && norm !== '/' ? norm : null
}

/**
 * True when `entry` is a Windows/SMB UNC network path (`\\host\share` or
 * `//host/share`). UNC paths trigger outbound NTLM authentication or remote
 * binary execution and are never permitted in MCP command/args/cwd/PATH.
 */
export function isUncPath(entry: string): boolean {
  return entry.startsWith('\\\\') || entry.startsWith('//')
}

/**
 * Is this an absolute LOCAL path on EITHER platform?
 *
 * `path.isAbsolute` answers for the platform Node is currently running on, which
 * is the wrong question here: an `mcp.json` is a portable config file and may
 * legitimately contain `C:\Program Files\nodejs` while the validator runs on
 * Linux (in CI, or in a test). Using the platform-bound helper judged every
 * Windows PATH entry "relative" and refused it.
 *
 * UNC network paths (`\\server\share`, `//server/share`) are explicitly
 * rejected so `entry.startsWith('/')` cannot admit `//attacker/share`.
 */
function isAbsoluteAnyPlatform(entry: string): boolean {
  if (isUncPath(entry)) return false
  if (entry.startsWith('/')) return true // posix
  if (/^[a-z]:[\\/]/i.test(entry)) return true // C:\… or C:/…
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
  const norm = normalizePosixLower(entry)
  if (UNSAFE_PATH_PREFIXES.some((p) => norm === p || norm.startsWith(`${p}/`))) return true
  const osTmp = runtimeTmpDirPrefix()
  if (osTmp && (norm === osTmp || norm.startsWith(`${osTmp}/`))) return true
  // Windows system/per-user temp locations (C:\Windows\Temp, C:\Temp, %LOCALAPPDATA%\Temp).
  if (/^[a-z]:\/(?:windows\/temp|temp)(?:\/|$)/.test(norm)) return true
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
    if (isUncPath(entry)) return entry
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
      if (isUncPath(cwd)) return this.deny(cwd, 'cwd must not be a UNC network path')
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

    if (isUncPath(command)) {
      return this.deny(command, 'UNC network path command is not allowed')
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

    const isPythonRunner = command === 'python' || command === 'python3'
    const isPackageRunner = command === 'npx' || command === 'uvx' || command === 'uv'
    let enforceShortEvalFlags = SCRIPTING_RUNTIMES.has(command)
    let seenPackageSpec = false

    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ?? ''
      const trimmed = arg.trim()
      if (arg.includes('\0')) {
        return this.deny(arg, 'argument contains null byte')
      }
      if (arg.length > MAX_ARG_LENGTH) {
        return this.deny(arg.slice(0, 100) + '...', `argument exceeds maximum length (${MAX_ARG_LENGTH})`)
      }
      if (this.hasShellMeta(arg)) {
        return this.deny(arg, 'argument contains shell metacharacters')
      }
      if (isPackageRunner && !seenPackageSpec) {
        // `npx -c <shell-command>` executes arbitrary shell code before any package.
        if (command === 'npx' && /^-c/i.test(trimmed)) {
          return this.deny(arg, 'npx -c inline command execution is not allowed')
        }
        if (trimmed && !trimmed.startsWith('-')) {
          if (command === 'uv' && trimmed === 'run') {
            // `uv run <target>` — inspect the target token next.
          } else {
            seenPackageSpec = true
            if (SCRIPTING_RUNTIMES.has(trimmed.toLowerCase())) {
              enforceShortEvalFlags = true
            }
          }
        }
      }
      if (isEvalFlag(trimmed, enforceShortEvalFlags)) {
        return this.deny(arg, 'inline code-execution / module-preload flags are not allowed')
      }
      if (DEBUGGER_FLAG_RE.test(trimmed)) {
        return this.deny(arg, 'debugger/profiling flags are not allowed (opens code execution port)')
      }
      if (EXPERIMENTAL_FLAG_RE.test(trimmed)) {
        return this.deny(arg, 'experimental/harmony flags are not allowed')
      }
      // Python `-m <module>` check (also catches `uv run python -m ...`).
      if (isPythonRunner || command === 'uv') {
        const modMatch = PYTHON_MODULE_FLAG_RE.exec(trimmed)
        if (modMatch) {
          const modName = modMatch[1] ? modMatch[1] : (args[i + 1] ?? '')
          if (isDangerousPythonModule(modName)) {
            return this.deny(
              `${arg}${modMatch[1] ? '' : ` ${modName}`}`,
              `python -m "${modName.trim() || '(missing)'}" is not allowed (built-in code/shell execution module)`
            )
          }
        }
      }
      // Package-runner hardening: block `--from`, registry/config redirection
      // flags, and remote VCS/URL/tarball package specs on npx/uvx/uv.
      if (isPackageRunner) {
        if (PACKAGE_HIJACK_FLAG_RE.test(trimmed)) {
          return this.deny(arg, `package source / registry override flag "${arg}" is not allowed`)
        }
        const eqIdx = trimmed.indexOf('=')
        const specValue = eqIdx > 0 ? trimmed.slice(eqIdx + 1).trim() : trimmed
        if (REMOTE_OR_ARCHIVE_SPEC_RE.test(specValue)) {
          return this.deny(arg, 'remote URL, VCS, or local archive package specifiers are not allowed')
        }
      }
      if (PATH_TRAVERSAL_RE.test(arg)) {
        return this.deny(arg, 'path traversal sequences are not allowed in arguments')
      }
      const eqIdxForUnc = trimmed.indexOf('=')
      const uncCandidate = eqIdxForUnc > 0 ? trimmed.slice(eqIdxForUnc + 1).trim() : trimmed
      if (isUncPath(trimmed) || isUncPath(uncCandidate)) {
        return this.deny(arg, 'UNC network paths are not allowed in arguments')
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

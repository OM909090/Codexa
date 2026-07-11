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
import { isAbsolute } from 'node:path'
import { createLogger } from '@shared/logger'

const log = createLogger('security:mcp')

/** The only launchers an MCP server is permitted to use. */
const ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
  'npx',
  'node',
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
const EVAL_FLAG_RE =
  /^-(?:e|c|p|r|-eval|-command|-print|-require|-import|-loader|-experimental-loader|-experimental-vm-modules)(?:=|$)/i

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
  'NODE_OPTIONS',
  'NODE_REPL_EXTERNAL_MODULE',
  'NODE_EXTRA_CA_CERTS',
  'NODE_PATH',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONEXECUTABLE',
  'PYTHONWARNINGS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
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
  /^GIT_(?:EXEC_PATH|TEMPLATE_DIR|SSH_COMMAND)$/i
]

export interface McpValidationResult {
  ok: boolean
  reason?: string
}

export class McpCommandValidator {
  validate(command: string, args: string[], env?: Record<string, string> | undefined): McpValidationResult {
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
      if (EVAL_FLAG_RE.test(arg.trim())) {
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

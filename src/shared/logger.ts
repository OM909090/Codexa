/**
 * Tiny structured logger shared by main, preload, and renderer. Namespaced so
 * log lines are greppable: `[codexa:chat] ...`. Zero dependencies.
 *
 * Console is always written. In addition, the MAIN process may register a file
 * sink (see `main/core/fileLogger.ts`) so every line is also persisted to
 * `~/.config/codexa/logs/codexa.log` for later inspection — the renderer never
 * touches the filesystem, it just no-ops the sink.
 */
export interface Logger {
  info: (...args: unknown[]) => void
  warn: (...args: unknown[]) => void
  error: (...args: unknown[]) => void
  debug: (...args: unknown[]) => void
  child: (sub: string) => Logger
}

export type LogLevel = 'info' | 'warn' | 'error' | 'debug'
export type LogSink = (level: LogLevel, scope: string, args: unknown[]) => void

let sink: LogSink | null = null

/** Register a persistent log sink (main process only). Pass null to detach. */
export function setLogSink(fn: LogSink | null): void {
  sink = fn
}

/**
 * Whether log lines are still mirrored to the console.
 *
 * The main process turns this off once its stdout/stderr is gone, for example
 * when the terminal Codexa was launched from is closed. From then on every
 * console write fails with EIO/EPIPE. Before this switch existed, each failure
 * became an `uncaughtException`, whose handler logged it to the same dead
 * console, which failed again. That loop is what filled codexa.log with
 * thousands of `write EIO` lines. With the console off, lines still reach the
 * file sink.
 */
let consoleOn = true

/** Stop (or resume) console output. Lines keep going to the file sink either way. */
export function setConsoleEnabled(enabled: boolean): void {
  consoleOn = enabled
}

export function isConsoleEnabled(): boolean {
  return consoleOn
}

/** Error codes that mean the console's underlying stream is gone for good. */
const DEAD_CONSOLE_CODES: ReadonlySet<string> = new Set(['EIO', 'EPIPE', 'EBADF', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END'])

/** True when a console write failure means the console will never work again. */
export function isDeadConsoleCode(code: unknown): boolean {
  return typeof code === 'string' && DEAD_CONSOLE_CODES.has(code)
}

type ConsoleMethod = 'log' | 'warn' | 'error' | 'debug'

function toConsole(method: ConsoleMethod, tag: string, args: unknown[]): void {
  if (!consoleOn) return
  try {
    // eslint-disable-next-line no-console -- core logger transport; intentionally dispatches to console
    console[method](tag, ...args)
  } catch (err) {
    // SILENT-OK: a synchronous write failure must never reach the code that was
    // only trying to log. A dead stream turns the console off; the file sink
    // still records the line.
    if (isDeadConsoleCode((err as { code?: unknown } | null)?.code)) consoleOn = false
  }
}

function emit(level: LogLevel, scope: string, args: unknown[]): void {
  if (!sink) return
  try {
    sink(level, scope, args)
  } catch (err) {
    // SILENT-OK (Wave 2.4): this is the log transport itself. Reporting a sink
    // failure would re-enter the sink, and a logging fault must never propagate
    // into the code that was merely trying to log.
    void err
  }
}

function fmt(scope: string): string {
  return `[codexa:${scope}]`
}

export function createLogger(scope: string): Logger {
  const tag = fmt(scope)
  return {
    info: (...a) => {
      toConsole('log', tag, a)
      emit('info', scope, a)
    },
    warn: (...a) => {
      toConsole('warn', tag, a)
      emit('warn', scope, a)
    },
    error: (...a) => {
      toConsole('error', tag, a)
      emit('error', scope, a)
    },
    debug: (...a) => {
      if (process.env.CODEXA_DEBUG) toConsole('debug', tag, a)
      // Debug always goes to the file sink (kept out of the console unless
      // CODEXA_DEBUG) so the persisted log is complete for diagnosis.
      emit('debug', scope, a)
    },
    child: (sub) => createLogger(`${scope}:${sub}`)
  }
}

// ── structured event trace ────────────────────────────────────────────────

/**
 * Field keys whose VALUE is redacted so an accidental secret can never land in
 * the persisted log. Substring + case-insensitive so camelCase/snake/kebab all
 * hit — `apiKey`, `botToken`, `accessToken`, `authorization`, `session_key`,
 * `password`, `cookie`… The singular `token(?!s)` matches `botToken`/`authToken`
 * but deliberately spares a plural `inputTokens`/`tokens` COUNT, which is a
 * metric, not a secret. Biased toward over-redaction: for a log safety-net,
 * hiding a benign field is far cheaper than leaking a credential.
 */
const SECRET_KEY_RE =
  /(token(?!s)|secret|password|passwd|authorization|bearer|credential|cookie|api[_-]?key|access[_-]?key|session[_-]?key|private[_-]?key)/i

/** Max rendered length of ONE field value — logEvent is for metadata (ids,
 *  counts, statuses, hostnames, durations), never message bodies. */
const MAX_FIELD_LEN = 200

/** Render one `key=value` token: redact secret-ish keys, stringify + truncate
 *  everything else, and collapse whitespace so the line stays single-spaced and
 *  greppable. Returns null for undefined values (omitted from the line). */
function renderField(key: string, value: unknown): string | null {
  if (value === undefined) return null
  if (SECRET_KEY_RE.test(key)) return `${key}=[redacted]`
  let out: string
  if (typeof value === 'string') out = value
  else if (typeof value === 'number' || typeof value === 'boolean' || value === null) out = String(value)
  else {
    try {
      out = JSON.stringify(value) ?? String(value)
    } catch (err) {
      // SILENT-OK: circular/unserializable field falls back to String(value) inside the logger itself.
      void err
      out = String(value)
    }
  }
  if (out.length > MAX_FIELD_LEN) out = `${out.slice(0, MAX_FIELD_LEN)}…`
  return `${key}=${out.replace(/\s+/g, ' ')}`
}

const eventLog = createLogger('event')

/**
 * Supplies ambient fields (a correlation id, the owning workspace) that are
 * merged into EVERY {@link logEvent} line without any call site passing them
 * down. Injected rather than imported so this shared module never pulls in
 * `node:async_hooks` — the main process installs an AsyncLocalStorage-backed
 * provider (see `main/core/correlation.ts`); the renderer leaves it unset.
 */
export type CorrelationProvider = () => Record<string, string> | undefined

let correlation: CorrelationProvider | null = null

/** Register the ambient-field provider (main process only). Pass null to detach. */
export function setCorrelationProvider(fn: CorrelationProvider | null): void {
  correlation = fn
}

/** Ambient fields for the current async context. Never throws — a broken
 *  provider must not stop the line it was supposed to annotate. */
function ambient(): Record<string, string> | undefined {
  if (!correlation) return undefined
  try {
    return correlation() ?? undefined
  } catch (err) {
    // SILENT-OK: broken ambient correlation provider must never abort the log line it annotates.
    void err
    return undefined
  }
}

/**
 * Structured, greppable event trace. Emits ONE line through the same
 * console+file sink as {@link createLogger}:
 *
 *   [codexa:event] <category>.<event> key=val key2=val2
 *
 * Defaults to `debug` so the persisted log file captures the FULL trace
 * (fileLogger always writes debug lines) while the dev console stays quiet
 * unless CODEXA_DEBUG — pass `level` ('info'|'warn'|'error') to ALSO surface a
 * notable event (a failure, a channel drop) on the console.
 *
 * Secret-safe by construction: secret-ish field keys are redacted and every
 * value is truncated to {@link MAX_FIELD_LEN} chars with newlines collapsed.
 * NEVER pass raw message bodies or secret values — this is for METADATA only.
 */
export function logEvent(
  category: string,
  event: string,
  fields?: Record<string, unknown>,
  level: LogLevel = 'debug'
): void {
  // Correlation fields come FIRST so every line reads `task=… ws=… key=val`,
  // and are overridable by an explicit field of the same name.
  const merged = { ...ambient(), ...fields }
  const rendered = Object.entries(merged)
    .map(([k, v]) => renderField(k, v))
    .filter((s): s is string => s !== null)
  eventLog[level](`${category}.${event}${rendered.length ? ` ${rendered.join(' ')}` : ''}`)
}

import { homedir } from 'node:os'
import { redactSecretsInText } from '../security/EnvScrubber'
import { createLogger } from '@shared/logger'
import type { AppError, AppErrorSeverity } from '@shared/types'
import type { IEventBus } from '../contracts'

const log = createLogger('error')

/** Fields a caller supplies to report a failure loudly. */
export interface ReportInput {
  /** Stable machine-readable code, e.g. 'mcp.connect_failed'. */
  code: string
  /** Subsystem, e.g. 'voice' | 'telegram' | 'provider' | 'process'. */
  source: string
  /** Defaults to 'error'. */
  severity?: AppErrorSeverity
  /** Short human-facing message shown in a toast. */
  userMessage: string
  /** The caught value (Error or anything). Its stack/message becomes technicalDetail. */
  error?: unknown
  /** Whether the subsystem recovered / will retry automatically. */
  recoverable?: boolean
  /** Optional next step for the user. */
  suggestedAction?: string
  /**
   * Defaults to true. Pass `false` for a high-frequency BACKGROUND failure that
   * belongs in the trace and the metrics but must not interrupt the user — see
   * {@link AppError.notify}.
   */
  notify?: boolean
}

/**
 * Redact + bound a technical detail before it leaves the main process.
 * See {@link toAppError} for why this exists.
 */
function sanitizeDetail(detail: string | undefined): string | undefined {
  if (!detail) return undefined
  let out = redactSecretsInText(detail)
  const home = homedir()
  if (home && home.length > 3) out = out.split(home).join('~')
  if (out.length > MAX_DETAIL_LEN) out = `${out.slice(0, MAX_DETAIL_LEN)}… [truncated]`
  return out
}

/** Extract a technical-detail string from an arbitrary caught value. */
function detailOf(error: unknown): string | undefined {
  if (error === undefined || error === null) return undefined
  if (error instanceof Error) return error.stack ?? error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch (err) {
    // A circular/unserializable thrown value. `reportError` must never cascade,
    // and String() still yields a usable detail, so this is absorbed on purpose
    // rather than hidden — the caller's failure is reported either way.
    void err
    return String(error)
  }
}

/**
 * Max length of the technical detail carried in an error envelope.
 *
 * A full V8 stack is 2–8 KB, and these envelopes are RETAINED (a 200-entry ring in
 * `ErrorLogRegistry`), BROADCAST to every renderer over `app:error`, and served to
 * any renderer through `diagnostics:snapshot`. Unbounded, a burst of errors is
 * megabytes of resident memory and megabytes of IPC.
 */
const MAX_DETAIL_LEN = 2_000

/**
 * Build an {@link AppError} envelope from a partial + optional caught error.
 *
 * The detail is REDACTED and BOUNDED here, at the one place every envelope is
 * constructed.
 *
 * `detailOf` returns a raw stack or a `JSON.stringify` of an arbitrary thrown
 * value, and that string then travelled to every renderer and into the persisted
 * diagnostics ring. `fileLogger` redacts LINES on their way to disk and `logEvent`
 * redacts FIELD KEYS, but neither covers an object handed to `report*()` — so a
 * thrown provider error carrying `{ headers: { authorization: 'Bearer sk-…' } }`,
 * a credentialed URL in a stack frame, or a WhatsApp JID in a message body reached
 * the renderer verbatim and was served back out of `diagnostics:snapshot`.
 *
 * Two transformations, in order:
 *  1. `redactSecretsInText` over the whole detail — the same chokepoint the log
 *     file uses, so a credential shape is replaced wherever it appears, including
 *     inside a stack frame or a serialized object;
 *  2. the user's home directory is replaced with `~`. An absolute path leaks the
 *     OS account name into every screenshot and bug report, and it is never the
 *     part that makes a stack useful.
 */
export function toAppError(input: ReportInput): AppError {
  const technicalDetail = sanitizeDetail(detailOf(input.error))
  return {
    code: input.code,
    source: input.source,
    severity: input.severity ?? 'error',
    userMessage: input.userMessage,
    ...(technicalDetail ? { technicalDetail } : {}),
    ...(input.recoverable !== undefined ? { recoverable: input.recoverable } : {}),
    ...(input.suggestedAction ? { suggestedAction: input.suggestedAction } : {}),
    ...(input.notify !== undefined ? { notify: input.notify } : {}),
    at: Date.now()
  }
}

/**
 * The single "fail loud" primitive. Logs the failure WITH context and emits
 * `app:error` on the bus so it surfaces in the UI. Use this instead of a bare
 * `catch { log.error(...) }` whenever a failure isn't fully + silently
 * recoverable. Never throws — a reporting failure must not cascade into the
 * very path that was already handling an error (which is why it's also safe to
 * call from a process-level crash handler).
 */
export function reportError(bus: IEventBus, input: ReportInput): AppError {
  const envelope = toAppError(input)
  const line = `[${envelope.source}] ${envelope.code}: ${envelope.userMessage}`
  const detail = envelope.technicalDetail ?? ''
  if (envelope.severity === 'info') log.info(line, detail)
  else if (envelope.severity === 'warning') log.warn(line, detail)
  else log.error(line, detail)
  try {
    // A report with NO subscribers yet is held for replay rather than dropped.
    // Composition order makes this unavoidable: the database is constructed near
    // the top of `createBackend` and can report `db.unavailable` there, while the
    // three `app:error` sinks (renderer fanout, error log, metrics) are registered
    // hundreds of lines later. Those early reports — the most important ones,
    // since they describe a broken boot — used to vanish into all three sinks.
    if (bus.listenerCount?.('app:error') === 0) {
      queuePreSink(envelope)
      return envelope
    }
    bus.emit('app:error', envelope)
  } catch (err) {
    // SILENT-OK (Wave 2.2): log-only ON PURPOSE. This is the reporter itself —
    // reporting a reporting failure would re-enter the path that just threw.
    // Reporting must never cascade.
    log.error('failed to emit app:error (isolated):', err)
  }
  return envelope
}

// ── pre-sink replay queue ───────────────────────────────────────────────────

/** Bounded: a boot that reports in a loop must not grow this without limit. */
const MAX_PRE_SINK = 50
const preSink: AppError[] = []

function queuePreSink(envelope: AppError): void {
  preSink.push(envelope)
  if (preSink.length > MAX_PRE_SINK) preSink.splice(0, preSink.length - MAX_PRE_SINK)
}

/**
 * Replay every report that was made before any `app:error` subscriber existed.
 *
 * Called by the composition root immediately after the sinks are registered. Safe
 * to call more than once — the queue is drained, so nothing is delivered twice.
 */
export function flushPreSinkErrors(bus: IEventBus): number {
  if (preSink.length === 0) return 0
  const pending = preSink.splice(0, preSink.length)
  for (const envelope of pending) {
    try {
      bus.emit('app:error', envelope)
    } catch (err) {
      log.error('failed to replay a pre-sink app:error (isolated):', err)
    }
  }
  log.info(`replayed ${pending.length} error report(s) queued before the sinks were wired`)
  return pending.length
}

// ── ambient sink ────────────────────────────────────────────────────────────

/**
 * The process-wide bus for {@link report}.
 *
 * `reportError(bus, …)` needs a bus, and roughly half the modules that hold a
 * genuinely-silent failure have none: `DatabaseService`, `IdentityService`,
 * `RecipeService`, `WorkingMemoryService`, `SearchEngineService`,
 * `KnowledgeExtractor`, `ProviderService`, plus pure modules like
 * `browser/stealth.ts`. Threading a bus into all of them would be a wide,
 * high-risk constructor change touching every test that builds them — so instead
 * the composition root installs the bus ONCE here.
 *
 * Deliberately a module-level singleton: there is exactly one main process and
 * exactly one bus, and this is a diagnostics channel, not a dependency that
 * behaviour varies on. If no sink is installed (unit tests, or a failure before
 * `createBackend` runs) `report` degrades to logging, which is what the call
 * sites did before.
 */
let ambientBus: IEventBus | null = null

/** Install (or with `null`, remove) the process-wide sink used by {@link report}. */
export function setErrorSink(bus: IEventBus | null): void {
  ambientBus = bus
}

/**
 * Report a failure through the ambient sink — the bus-free form of
 * {@link reportError}, for the many modules that legitimately don't hold a bus.
 *
 * Identical semantics otherwise: logs at the severity's level, emits `app:error`
 * when a sink is installed, and never throws.
 */
export function report(input: ReportInput): AppError {
  if (ambientBus) return reportError(ambientBus, input)

  // No sink: still log at the right level so the failure is not lost. This is
  // the pre-boot / unit-test path.
  const envelope = toAppError(input)
  const line = `[${envelope.source}] ${envelope.code}: ${envelope.userMessage}`
  const detail = envelope.technicalDetail ?? ''
  if (envelope.severity === 'info') log.info(line, detail)
  else if (envelope.severity === 'warning') log.warn(line, detail)
  else log.error(line, detail)
  return envelope
}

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

/** Build an {@link AppError} envelope from a partial + optional caught error. */
export function toAppError(input: ReportInput): AppError {
  const technicalDetail = detailOf(input.error)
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
    bus.emit('app:error', envelope)
  } catch (err) {
    // SILENT-OK (Wave 2.2): log-only ON PURPOSE. This is the reporter itself —
    // reporting a reporting failure would re-enter the path that just threw.
    // Reporting must never cascade.
    log.error('failed to emit app:error (isolated):', err)
  }
  return envelope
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

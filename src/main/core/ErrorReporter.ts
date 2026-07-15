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
}

/** Extract a technical-detail string from an arbitrary caught value. */
function detailOf(error: unknown): string | undefined {
  if (error === undefined || error === null) return undefined
  if (error instanceof Error) return error.stack ?? error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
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
    // Reporting must never cascade. Log and move on.
    log.error('failed to emit app:error (isolated):', err)
  }
  return envelope
}

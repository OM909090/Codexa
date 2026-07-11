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

function emit(level: LogLevel, scope: string, args: unknown[]): void {
  if (!sink) return
  try {
    sink(level, scope, args)
  } catch {
    /* never let logging throw */
  }
}

function fmt(scope: string): string {
  return `[codexa:${scope}]`
}

export function createLogger(scope: string): Logger {
  const tag = fmt(scope)
  return {
    info: (...a) => {
      console.log(tag, ...a)
      emit('info', scope, a)
    },
    warn: (...a) => {
      console.warn(tag, ...a)
      emit('warn', scope, a)
    },
    error: (...a) => {
      console.error(tag, ...a)
      emit('error', scope, a)
    },
    debug: (...a) => {
      if (process.env.CODEXA_DEBUG) console.debug(tag, ...a)
      // Debug always goes to the file sink (kept out of the console unless
      // CODEXA_DEBUG) so the persisted log is complete for diagnosis.
      emit('debug', scope, a)
    },
    child: (sub) => createLogger(`${scope}:${sub}`)
  }
}

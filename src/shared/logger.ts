/**
 * Minimal structured logger for Codexa.
 * Routes through console.error (visible in Electron logs) — never console.log.
 */

type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const LEVEL_PRIORITY: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 }

const minLevel: LogLevel = 'info'

function log(level: LogLevel, tag: string, ...args: unknown[]): void {
  if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[minLevel]) return
  const prefix = `[${tag}]`
  if (level === 'error') console.error(prefix, ...args)
  else if (level === 'warn') console.warn(prefix, ...args)
  else console.error(prefix, ...args)
}

export function createLogger(tag: string) {
  return {
    debug: (...args: unknown[]) => log('debug', tag, ...args),
    info: (...args: unknown[]) => log('info', tag, ...args),
    warn: (...args: unknown[]) => log('warn', tag, ...args),
    error: (...args: unknown[]) => log('error', tag, ...args),
  }
}

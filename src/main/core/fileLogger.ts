import { createWriteStream, mkdirSync, statSync, renameSync, type WriteStream } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { setLogSink, type LogLevel } from '@shared/logger'

/**
 * Persist every log line (from any process that runs in main) to
 * `~/.config/codexa/logs/codexa.log`, in addition to the console. Best-effort:
 * any failure silently disables file logging so the app never breaks over logs.
 *
 * A single previous file is kept: when the log passes ~5 MB it is rotated to
 * `codexa.log.1` on startup so the log can't grow without bound.
 */

const MAX_BYTES = 5 * 1024 * 1024

let stream: WriteStream | null = null

export function initFileLogging(): string | null {
  try {
    const dir = join(homedir(), '.config', 'codexa', 'logs')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'codexa.log')

    // Rotate once on startup if the current log is large.
    try {
      if (statSync(file).size > MAX_BYTES) renameSync(file, `${file}.1`)
    } catch {
      /* no existing file / rotate failed — ignore */
    }

    // Owner-only (0600): logs can incidentally capture tokens/paths/PII, so no
    // other user on a shared machine should be able to read them.
    stream = createWriteStream(file, { flags: 'a', mode: 0o600 })
    stream.on('error', () => {
      stream = null
    })
    stream.write(`\n${new Date().toISOString()} INFO  [codexa:log] ── session start ──\n`)

    setLogSink((level: LogLevel, scope: string, args: unknown[]) => {
      const s = stream
      if (!s) return
      const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [codexa:${scope}] ${args.map(fmtArg).join(' ')}\n`
      s.write(line)
    })
    return file
  } catch {
    return null
  }
}

/** Detach the sink and close the stream (called on shutdown). Awaits the
 *  stream flush so buffered lines (including shutdown/disposer logs) aren't
 *  lost when the caller `app.exit()`s immediately afterward. */
export function disposeFileLogging(): Promise<void> {
  setLogSink(null)
  const s = stream
  stream = null
  if (!s) return Promise.resolve()
  return new Promise<void>((resolve) => {
    try {
      s.end(() => resolve())
    } catch {
      resolve()
    }
  })
}

/** Render a log argument to a compact, safe string (Errors → message + stack). */
function fmtArg(a: unknown): string {
  if (typeof a === 'string') return a
  if (a instanceof Error) return a.stack || `${a.name}: ${a.message}`
  try {
    return JSON.stringify(a)
  } catch {
    return String(a)
  }
}

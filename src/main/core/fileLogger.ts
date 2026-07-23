import { createWriteStream, mkdirSync, statSync, renameSync, type WriteStream } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { setLogSink, type LogLevel } from '@shared/logger'

/**
 * Persist every log line (from any process that runs in main) to
 * `~/.config/codexa/logs/codexa.log`, in addition to the console. Best-effort:
 * any failure silently disables file logging so the app never breaks over logs.
 *
 * A rolling window of {@link KEEP_FILES} previous files is kept: when the live
 * log passes {@link MAX_BYTES} (at startup or mid-session) it is rotated to
 * `codexa.log.1`, the older generations shift down (`.1`→`.2` … dropping the
 * oldest), so the trace survives long enough to diagnose an issue without
 * growing without bound (~{@link MAX_BYTES} × ({@link KEEP_FILES}+1) total).
 */

const MAX_BYTES = 10 * 1024 * 1024
/** How many rotated generations to retain (codexa.log.1 … codexa.log.N). */
const KEEP_FILES = 5

let stream: WriteStream | null = null
/** Bytes written to the CURRENT log file since it was opened (drives rotation). */
let written = 0

export function initFileLogging(): string | null {
  try {
    const dir = join(homedir(), '.config', 'codexa', 'logs')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'codexa.log')

    // Rotate once on startup if the current log is large.
    try {
      if (statSync(file).size > MAX_BYTES) rotateFiles(file)
    } catch {
      /* no existing file / rotate failed — ignore */
    }

    // Owner-only (0600): logs can incidentally capture tokens/paths/PII, so no
    // other user on a shared machine should be able to read them.
    stream = createWriteStream(file, { flags: 'a', mode: 0o600 })
    stream.on('error', () => {
      stream = null
    })
    try { written = statSync(file).size } catch { written = 0 }

    // Mid-session rotation: a long-running app would otherwise let a single
    // startup-rotated file grow without bound for days. When the live file
    // crosses MAX_BYTES, roll it to `.1` and reopen a fresh one. The old stream
    // is closed AFTER the rename so any buffered trailing lines flush into `.1`.
    const rotate = (): void => {
      const old = stream
      stream = null
      rotateFiles(file)
      try {
        const next = createWriteStream(file, { flags: 'a', mode: 0o600 })
        next.on('error', () => { stream = null })
        stream = next
        written = 0
        if (old) { try { old.end() } catch { /* ignore */ } }
      } catch {
        // Reopen failed — keep writing to the old stream rather than losing logs.
        stream = old
      }
    }

    const startLine = `\n${new Date().toISOString()} INFO  [codexa:log] ── session start ──\n`
    stream.write(startLine)
    written += Buffer.byteLength(startLine)

    setLogSink((level: LogLevel, scope: string, args: unknown[]) => {
      const s = stream
      if (!s) return
      const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [codexa:${scope}] ${args.map(fmtArg).join(' ')}\n`
      s.write(line)
      written += Buffer.byteLength(line)
      if (written > MAX_BYTES) rotate()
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

/**
 * Shift the rotated generations and move the live file to `.1`:
 *   `.{KEEP_FILES-1}` → `.{KEEP_FILES}` (dropping the oldest) … `.1` → `.2`,
 *   then `codexa.log` → `codexa.log.1`.
 * Each rename is independent + best-effort, so a missing generation (a gap)
 * just skips rather than aborting the whole rotation.
 */
function rotateFiles(file: string): void {
  for (let i = KEEP_FILES - 1; i >= 1; i--) {
    try {
      renameSync(`${file}.${i}`, `${file}.${i + 1}`)
    } catch {
      /* that generation doesn't exist yet — skip */
    }
  }
  try {
    renameSync(file, `${file}.1`)
  } catch {
    /* no live file to rotate — ignore */
  }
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

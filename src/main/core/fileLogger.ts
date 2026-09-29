import { createWriteStream, mkdirSync, statSync, renameSync, type WriteStream } from 'node:fs'
import { join } from 'node:path'
import { setLogSink, type LogLevel } from '@shared/logger'
import { logsDir } from './paths'
import { redactSecretsInText } from '../security/EnvScrubber'

/**
 * Persist every log line (from any process that runs in main) to
 * `~/.config/codexa/logs/codexa.log`, in addition to the console.
 *
 * A rolling window of {@link KEEP_FILES} previous files is kept: when the live
 * log passes {@link MAX_BYTES} (at startup or mid-session) it is rotated to
 * `codexa.log.1`, the older generations shift down (`.1`→`.2` … dropping the
 * oldest), so the trace survives long enough to diagnose an issue without
 * growing without bound (~{@link MAX_BYTES} × ({@link KEEP_FILES}+1) total).
 *
 * THIS MODULE IS THE LOG TRANSPORT, so it is the one place that must never route
 * its own failures through the logger (that would recurse). Every failure is
 * therefore reported on `console.warn` and every catch BINDS its error — a
 * silent transport is a transport you cannot trust.
 */

const MAX_BYTES = 10 * 1024 * 1024
/** How many rotated generations to retain (codexa.log.1 … codexa.log.N). */
const KEEP_FILES = 5

let stream: WriteStream | null = null
/** Bytes written to the CURRENT log file since it was opened (drives rotation). */
let written = 0

/** Diagnostics for the transport itself — never routed through the logger. */
function transportWarn(what: string, err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err)
  console.warn(`[codexa:log] ${what}: ${detail}`)
}

export function initFileLogging(): string | null {
  try {
    const dir = logsDir()
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'codexa.log')

    // Rotate once on startup if the current log is large. A missing file is the
    // normal first-run case (ENOENT); anything else is a real IO fault worth
    // reporting, because it also means the size check below can't be trusted.
    try {
      if (statSync(file).size > MAX_BYTES) rotateFiles(file)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        transportWarn('could not stat the log file before rotation', err)
      }
    }

    // Owner-only (0600): logs can incidentally capture tokens/paths/PII, so no
    // other user on a shared machine should be able to read them.
    stream = createWriteStream(file, { flags: 'a', mode: 0o600 })
    stream.on('error', (err) => {
      transportWarn('log stream error — file logging disabled for this session', err)
      stream = null
    })
    try {
      written = statSync(file).size
    } catch (err) {
      // The size is UNKNOWN. Starting at 0 would silently DISARM rotation
      // against an already-oversized file (it would then grow without bound for
      // the whole session). Fail toward rotating instead: seed at the threshold
      // so the very next write rolls the file into a known-empty state.
      written = MAX_BYTES
      transportWarn('could not determine log size — forcing a rotation on the next write', err)
    }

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
        next.on('error', (err) => {
          transportWarn('rotated log stream error', err)
          stream = null
        })
        stream = next
        written = 0
        if (old) {
          try {
            old.end()
          } catch (err) {
            transportWarn('could not close the rotated log stream', err)
          }
        }
      } catch (err) {
        // Reopen failed — keep writing to the old stream rather than losing logs.
        transportWarn('could not reopen the log file after rotation', err)
        stream = old
      }
    }

    const startLine = `\n${new Date().toISOString()} INFO  [codexa:log] ── session start ──\n`
    stream.write(startLine)
    written += Buffer.byteLength(startLine)

    setLogSink((level: LogLevel, scope: string, args: unknown[]) => {
      const s = stream
      if (!s) return
      // Redact secret-shaped spans before anything touches disk. `logEvent`
      // redacts only its own FIELD KEYS, so a plain `log.error(err)` whose
      // message or stack embeds a token/credentialed URL was previously written
      // verbatim. This is the one chokepoint every persisted line passes through.
      const body = redactSecretsInText(args.map(fmtArg).join(' '))
      const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [codexa:${scope}] ${body}\n`
      s.write(line)
      written += Buffer.byteLength(line)
      if (written > MAX_BYTES) rotate()
    })
    return file
  } catch (err) {
    transportWarn('file logging unavailable', err)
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
    } catch (err) {
      transportWarn('could not flush the log stream on shutdown', err)
      resolve()
    }
  })
}

/**
 * Shift the rotated generations and move the live file to `.1`:
 *   `.{KEEP_FILES-1}` → `.{KEEP_FILES}` (dropping the oldest) … `.1` → `.2`,
 *   then `codexa.log` → `codexa.log.1`.
 * Each rename is independent + best-effort, so a missing generation (a gap)
 * just skips rather than aborting the whole rotation. A missing generation is
 * expected (ENOENT); any other failure is reported.
 */
function rotateFiles(file: string): void {
  for (let i = KEEP_FILES - 1; i >= 1; i--) {
    try {
      renameSync(`${file}.${i}`, `${file}.${i + 1}`)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        transportWarn(`could not shift log generation .${i}`, err)
      }
    }
  }
  try {
    renameSync(file, `${file}.1`)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      transportWarn('could not rotate the live log file', err)
    }
  }
}

/**
 * JSON replacer that renders an Error NESTED inside a logged object.
 *
 * `JSON.stringify` serializes an Error as `{}` (its fields are non-enumerable),
 * so every `log.x('failed', { id, err })` call wrote `"err":{}` — the failure's
 * cause silently vanished from the persisted log. That is exactly why the
 * knowledge-fabric ingest failures read `fabric ingest failed … "err":{}` for
 * thousands of lines with no way to tell they were LightRAG 409 conflicts.
 */
function errorAwareReplacer(_key: string, value: unknown): unknown {
  if (value instanceof Error) {
    const code = (value as NodeJS.ErrnoException).code
    const cause = (value as { cause?: unknown }).cause
    return {
      name: value.name,
      message: value.message,
      ...(code ? { code } : {}),
      ...(cause instanceof Error ? { cause: `${cause.name}: ${cause.message}` } : {})
    }
  }
  return value
}

/** Render a log argument to a compact, safe string (Errors → message + stack). */
function fmtArg(a: unknown): string {
  if (typeof a === 'string') return a
  if (a instanceof Error) return a.stack || `${a.name}: ${a.message}`
  try {
    return JSON.stringify(a, errorAwareReplacer) ?? String(a)
  } catch (err) {
    // Circular/unserializable value. Warning here would fire once per offending
    // log line, so the failure is absorbed deliberately — String() below still
    // renders the value, so nothing is lost and nothing is hidden.
    void err
    return String(a)
  }
}

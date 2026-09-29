import { isConsoleEnabled, isDeadConsoleCode, setConsoleEnabled } from '@shared/logger'

/**
 * Keep a dead terminal from crashing the main process.
 *
 * When the terminal that launched Codexa is closed, or its output pipe is
 * broken, every write to stdout/stderr fails with EIO or EPIPE. The failure is
 * emitted as an `error` event on the stream, and a stream `error` with no
 * listener becomes an `uncaughtException`. The crash handler then logged that
 * exception to the same dead console, which failed again. The logs recorded
 * this loop thousands of times (`uncaughtException: Error: write EIO` from
 * `console.warn`).
 *
 * The guard puts a permanent `error` listener on both streams. The first
 * failure turns console output off (see `setConsoleEnabled`). Logging carries
 * on to the file sink, and later writes by third-party code to the destroyed
 * streams fail quietly instead of throwing.
 *
 * Idempotent. Returns a disposer that is only used in tests.
 */
export interface ConsoleGuardOptions {
  /** Streams to guard. Defaults to process.stdout and process.stderr. */
  streams?: NodeJS.EventEmitter[]
  /** Called once, when the console is first turned off. */
  onConsoleLost?: (err: unknown) => void
}

let installedDisposer: (() => void) | null = null

export function installConsoleGuard(opts: ConsoleGuardOptions = {}): () => void {
  if (installedDisposer && !opts.streams) return installedDisposer
  const streams = opts.streams ?? [process.stdout, process.stderr]
  let reported = false
  const onError = (err: unknown): void => {
    // Any error on these streams leaves them destroyed, so later writes would
    // only fail again. Turn the console off regardless of the exact code.
    const wasOn = isConsoleEnabled()
    setConsoleEnabled(false)
    if (wasOn && !reported) {
      reported = true
      try {
        opts.onConsoleLost?.(err)
      } catch (cbErr) {
        // SILENT-OK: the callback only records a diagnostic line.
        void cbErr
      }
    }
  }
  for (const s of streams) s.on('error', onError)
  const dispose = (): void => {
    for (const s of streams) s.removeListener('error', onError)
    if (installedDisposer === dispose) installedDisposer = null
  }
  if (!opts.streams) installedDisposer = dispose
  return dispose
}

/**
 * True when an uncaught error is a failed console write, meaning EIO or EPIPE
 * from a `write` syscall on a stream Node could not recover.
 *
 * The crash handler checks this to avoid showing the owner an "unexpected
 * internal error" toast for a closed terminal. It only matches once the guard
 * has already turned the console off, because an EPIPE from a child process's
 * stdin looks identical and is a real fault that should be reported.
 */
export function isLostConsoleError(err: unknown): boolean {
  if (isConsoleEnabled()) return false
  const e = err as { code?: unknown; syscall?: unknown } | null
  return !!e && isDeadConsoleCode(e.code) && (e.syscall === undefined || e.syscall === 'write')
}

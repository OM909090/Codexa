import { setLogSink, type LogLevel } from '@shared/logger'

/**
 * Renderer-side structured logging + a global crash backstop.
 *
 * Before this module the renderer had NO path into the persisted trace: zero
 * files used `createLogger`, six bypassed straight to `console.*`, and there was
 * no `window.onerror` / `onunhandledrejection` handler anywhere — so a failed
 * IPC call, a rejected promise, or a render throw left nothing on disk.
 *
 * `installClientLogging` closes that by:
 *   1. registering a BATCHING {@link setLogSink} that forwards every renderer log
 *      line through the existing `log:client` IPC channel (which clamps, caps and
 *      redacts on the main side), so `createLogger(...)` in the renderer now lands
 *      in `~/.config/codexa/logs/codexa.log` like any main-process line; and
 *   2. installing `error` + `unhandledrejection` listeners so an otherwise-silent
 *      floating promise or a script error is recorded AND surfaced to the user.
 *
 * Batching matters: `log:client` is rate-limited to 600 calls per window, and a
 * chatty render loop could otherwise trip the guard's lockout. Lines are
 * coalesced into one invoke per {@link FLUSH_MS} and the queue is bounded.
 */

/** Coalescing window — one IPC invoke per flush, not one per line. */
const FLUSH_MS = 250
/** Hard bound on the pending queue so a runaway loop can't grow it forever. */
const MAX_QUEUE = 200
/** Max rendered length of one forwarded log line (main clamps again at 200). */
const MAX_LINE = 400

/** Which renderer window a line came from, so the trace is attributable. */
export type RendererSurface = 'main' | 'island' | 'overlay'

interface Pending {
  level: LogLevel
  scope: string
  text: string
}

/** The minimal `window.codexa` surface this module needs (no api.ts import, so
 *  the overlay — which has no other bridge usage — can install it too). */
interface LogBridge {
  logClient(category: string, event: string, fields?: Record<string, unknown>): Promise<void>
}

function bridge(): LogBridge | null {
  const api = (globalThis as unknown as { codexa?: Partial<LogBridge> }).codexa
  return api && typeof api.logClient === 'function' ? (api as LogBridge) : null
}

/** Render one log argument compactly. Errors keep their message + stack. */
function fmtArg(a: unknown): string {
  if (typeof a === 'string') return a
  if (a instanceof Error) return a.stack || `${a.name}: ${a.message}`
  if (a === null || a === undefined) return String(a)
  if (typeof a === 'object') {
    try {
      return JSON.stringify(a) ?? String(a)
    } catch {
      return '[unserializable]'
    }
  }
  return String(a)
}

/**
 * Monaco's own cancellation: a `CancellationError` (name and message both
 * "Canceled") that it rejects internal promises with when an editor is disposed
 * mid-work — the word highlighter's pending delay, for one. Nothing awaits those,
 * so each became an "unhandled rejection" and an error toast on an ordinary tab
 * switch in the code editor. A cancellation is not a failure (VS Code drops them
 * the same way); everything else still reaches the backstop.
 */
function isCancellation(reason: unknown): boolean {
  return reason instanceof Error && reason.name === 'Canceled' && reason.message === 'Canceled'
}

let installedCleanup: (() => void) | null = null

/**
 * Install the renderer log sink + global crash handlers for `surface`.
 * Idempotent — a second call returns the existing cleanup handle without
 * registering duplicate window listeners. `onUserVisible` is an optional hook
 * (the main window passes `pushToast`) so a crash is not only recorded but SEEN;
 * the island/overlay omit it and stay silent-but-logged.
 */
export function installClientLogging(
  surface: RendererSurface,
  onUserVisible?: (message: string) => void
): () => void {
  if (installedCleanup) return installedCleanup

  const queue: Pending[] = []
  let timer: ReturnType<typeof setTimeout> | null = null
  let dropped = 0

  const flush = (): void => {
    timer = null
    const api = bridge()
    if (!api) {
      queue.length = 0
      return
    }
    const batch = queue.splice(0, queue.length)
    if (dropped > 0) {
      batch.push({ level: 'warn', scope: 'log', text: `${dropped} renderer log line(s) dropped (queue full)` })
      dropped = 0
    }
    for (const line of batch) {
      // One invoke per line, but only ever `batch.length` per flush window — the
      // main handler is cheap (clamp + logEvent) and this keeps each line's
      // level/scope intact rather than mashing them into one blob.
      // NEVER log from this catch: that would recurse back into the sink.
      void api.logClient(`${surface}.${line.scope}`, line.level, { m: line.text }).catch(() => undefined)
    }
  }

  setLogSink((level, scope, args) => {
    if (queue.length >= MAX_QUEUE) {
      dropped++
      return
    }
    const text = args.map(fmtArg).join(' ').slice(0, MAX_LINE)
    queue.push({ level, scope, text })
    if (!timer) timer = setTimeout(flush, FLUSH_MS)
  })

  // ── Global crash backstop ────────────────────────────────────────────────
  const report = (kind: string, detail: unknown, extra?: Record<string, unknown>): void => {
    const text = fmtArg(detail).slice(0, MAX_LINE)
    const api = bridge()
    if (api) void api.logClient(`${surface}.crash`, kind, { m: text, ...extra }).catch(() => undefined)
    // Keep the console line too — it is the only signal in a dev browser tab.
    console.error(`[codexa:${surface}] ${kind}:`, detail)
    const firstLine = text.split('\n')[0]?.slice(0, 120) ?? ''
    onUserVisible?.(
      kind === 'unhandled_rejection'
        ? `An operation failed unexpectedly${firstLine ? `: ${firstLine}` : ''}`
        : 'A UI error occurred.'
    )
  }

  const onError = (e: ErrorEvent): void => {
    report('script_error', e.error ?? e.message, {
      src: typeof e.filename === 'string' ? e.filename.slice(-120) : undefined,
      line: typeof e.lineno === 'number' ? e.lineno : undefined
    })
  }
  const onUnhandledRejection = (e: PromiseRejectionEvent): void => {
    if (isCancellation(e.reason)) {
      e.preventDefault()
      return
    }
    report('unhandled_rejection', e.reason)
  }

  window.addEventListener('error', onError)
  window.addEventListener('unhandledrejection', onUnhandledRejection)

  const cleanup = (): void => {
    if (installedCleanup !== cleanup) return
    installedCleanup = null
    window.removeEventListener('error', onError)
    window.removeEventListener('unhandledrejection', onUnhandledRejection)
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    queue.length = 0
  }
  installedCleanup = cleanup
  return cleanup
}

/**
 * Report a caught renderer failure that would otherwise be swallowed. This is
 * the renderer's counterpart to main's `reportError` — use it instead of
 * `.catch(() => undefined)` wherever the user or the trace should learn about it.
 */
export function logClientError(scope: string, message: string, err?: unknown): void {
  const api = bridge()
  if (!api) return
  const fields: Record<string, unknown> = { m: message.slice(0, MAX_LINE) }
  if (err !== undefined) fields.err = fmtArg(err).slice(0, MAX_LINE)
  void api.logClient(scope, 'error', fields).catch(() => undefined)
}

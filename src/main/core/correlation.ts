import { AsyncLocalStorage } from 'node:async_hooks'
import { setCorrelationProvider } from '@shared/logger'

/**
 * Correlation IDs (Wave 2.8).
 *
 * A failure deep in the provider/tool/memory stack used to log a line with no
 * way to tie it back to WHICH turn caused it. With 4 sub-agents running in
 * parallel and three channels feeding the same services, interleaved log lines
 * were unattributable — which is why "a sub-agent's result is lost" could sit in
 * the log for months without anyone being able to say whose result it was.
 *
 * An {@link AsyncLocalStorage} carries a small immutable context across every
 * `await` inside a turn, and `logEvent` auto-injects it, so EVERY structured log
 * line and every `swallow()` inside that turn is stamped without a single call
 * site passing an id down. Node's async_hooks propagate through promises,
 * timers and I/O callbacks, so a service ten frames deep needs no plumbing.
 *
 * Main-process only — the renderer keeps its own surface tag (see clientLog).
 */

export interface CorrelationContext {
  /** The root task id: a ChatService turn, or the PARENT turn for a sub-agent. */
  readonly taskId?: string
  /** Which surface drove it: assistant | code | telegram | whatsapp | voice. */
  readonly workspace?: string
  /** The sub-agent id, when the work is running inside one. */
  readonly subAgentId?: string
  /** The IPC channel, for renderer-initiated work. */
  readonly channel?: string
}

const storage = new AsyncLocalStorage<CorrelationContext>()

/** The context for the currently-executing async chain, if any. */
export function currentCorrelation(): CorrelationContext | undefined {
  return storage.getStore()
}

/**
 * Run `fn` with `ctx` merged over any enclosing context, so a nested scope can
 * refine (e.g. add `subAgentId`) without losing the parent's `taskId`.
 *
 * Synchronous and async both work: the return value is passed straight through,
 * so this never changes the caller's control flow or error propagation.
 */
export function withCorrelation<T>(ctx: CorrelationContext, fn: () => T): T {
  const merged: CorrelationContext = { ...storage.getStore(), ...prune(ctx) }
  return storage.run(merged, fn)
}

/** Drop undefined/empty keys so a partial refinement can't erase an inherited
 *  field — a sub-agent scope that only sets `subAgentId` must keep the parent's
 *  `taskId`, and a plain spread would overwrite it with undefined. */
function prune(ctx: CorrelationContext): CorrelationContext {
  const out: { -readonly [K in keyof CorrelationContext]: string } = {}
  if (ctx.taskId) out.taskId = ctx.taskId
  if (ctx.workspace) out.workspace = ctx.workspace
  if (ctx.subAgentId) out.subAgentId = ctx.subAgentId
  if (ctx.channel) out.channel = ctx.channel
  return out
}

/**
 * A task id is a full UUID (36 chars) and would dominate every log line, so it
 * is shortened to its first segment — still unique enough to correlate within a
 * session, and it matches the `taskId` prefix the renderer's timeline shows.
 */
function shortId(id: string): string {
  const dash = id.indexOf('-')
  return dash > 0 ? id.slice(0, dash) : id.slice(0, 8)
}

/**
 * Install the AsyncLocalStorage-backed provider into the shared logger. Called
 * once from the main-process entry point; `shared/logger` stays free of any
 * `node:async_hooks` import so the renderer bundle is unaffected.
 */
export function installCorrelation(): void {
  setCorrelationProvider(() => {
    const ctx = storage.getStore()
    if (!ctx) return undefined
    const fields: Record<string, string> = {}
    if (ctx.taskId) fields.task = shortId(ctx.taskId)
    if (ctx.workspace) fields.ws = ctx.workspace
    if (ctx.subAgentId) fields.sub = ctx.subAgentId
    if (ctx.channel) fields.ch = ctx.channel
    return Object.keys(fields).length > 0 ? fields : undefined
  })
}

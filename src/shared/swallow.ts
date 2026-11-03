import { logEvent, type LogLevel } from './logger'

/**
 * The one sanctioned way to DISCARD a rejection (Wave 2.6).
 *
 * A `.catch(() => undefined)` is not error handling — it is deletion. The repo
 * had 83 of them, so a failed MCP reconnect, a discarded tool-execution
 * rejection and a dead UI refresh were all indistinguishable from success and
 * left nothing on disk. `swallow` keeps the same control flow (the rejection is
 * still absorbed, nothing throws) while making the failure **counted and
 * traceable**:
 *
 *   promise.catch((err) => swallow(err, 'mcp.reconnect_failed', { id }))
 *
 * It also satisfies the `no-restricted-syntax` guard from Wave 0: the handler
 * binds its error, so it can never silently regress back to a bodyless no-op.
 *
 * Use it ONLY where discarding is genuinely correct — a best-effort UI refresh,
 * the losing side of a settled race, a cleanup on a path that already failed. If
 * the user should know, use `reportError` instead; if the caller should know,
 * rethrow.
 */

/** How many distinct contexts to track before refusing new keys, so a
 *  dynamically-built ctx string can never grow the map without bound. */
const MAX_TRACKED_CONTEXTS = 200

const counts = new Map<string, number>()

/** Split `'category.event'` into its two logEvent parts. A ctx with no dot is
 *  recorded under the generic `swallowed` event so it still lands in the trace. */
function split(ctx: string): { category: string; event: string } {
  const dot = ctx.indexOf('.')
  if (dot <= 0 || dot === ctx.length - 1) return { category: ctx || 'unknown', event: 'swallowed' }
  return { category: ctx.slice(0, dot), event: ctx.slice(dot + 1) }
}

/** Best-effort message for an arbitrary caught value. Never throws. */
function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message || err.name
  if (typeof err === 'string') return err
  if (err === undefined) return 'undefined'
  if (err === null) return 'null'
  try {
    return JSON.stringify(err) ?? String(err)
  } catch (stringifyErr) {
    // A circular/unserializable thrown value. There is nothing to report — this
    // function's whole job is to produce a message for something that already
    // failed — and String() still yields a usable one.
    void stringifyErr
    return String(err)
  }
}

/**
 * Record a deliberately-discarded rejection and return `undefined`, so it drops
 * straight into a `.catch()` or a `catch {}` body.
 *
 * @param err    The caught value.
 * @param ctx    `'category.event'` — the same shape {@link logEvent} takes, e.g.
 *               `'tool.timeout_race_loser'`. Must be a literal, not built from
 *               user input, so the trace stays greppable.
 * @param fields Metadata only (ids, counts, names). Secret-ish keys are redacted
 *               by `logEvent`; never pass message bodies.
 * @param level  Defaults to `'debug'` — always persisted to the log file, quiet
 *               on the console. Pass `'warn'` when the discard is worth seeing.
 */
export function swallow(
  err: unknown,
  ctx: string,
  fields?: Record<string, unknown>,
  level: LogLevel = 'debug'
): undefined {
  if (counts.has(ctx)) counts.set(ctx, (counts.get(ctx) ?? 0) + 1)
  else if (counts.size < MAX_TRACKED_CONTEXTS) counts.set(ctx, 1)

  const { category, event } = split(ctx)
  // Isolated: a logging fault must never turn a swallowed rejection into a
  // thrown one — that would convert a benign discard into a crash.
  try {
    logEvent(category, event, { ...fields, error: messageOf(err) }, level)
  } catch (logErr) {
    void logErr
  }
  return undefined
}

/**
 * Start an async action WITHOUT awaiting it, and make sure a rejection can
 * never escape unhandled: it is counted and traced like any other discarded
 * rejection, instead of dying as an unhandled rejection the UI never sees.
 *
 * Use it for fire-and-forget work whose failures are already handled INSIDE
 * the action (a best-effort refresh, a re-list) — the catch here is the
 * safety net, not the error handling.
 */
export function runQuiet(p: Promise<unknown>, ctx: string, fields?: Record<string, unknown>): void {
  p.catch((err) => swallow(err, ctx, fields, 'warn'))
}

/**
 * Snapshot of how many rejections each context has discarded this session, in
 * descending order. Read by the main-process metrics registry so "we are
 * silently dropping 4 000 MCP reconnects an hour" becomes a visible number
 * instead of an invisible one.
 */export function swallowCounts(): Array<{ ctx: string; count: number }> {
  return [...counts.entries()]
    .map(([ctx, count]) => ({ ctx, count }))
    .sort((a, b) => b.count - a.count)
}

/** Total discarded rejections across every context. */
export function swallowTotal(): number {
  let total = 0
  for (const n of counts.values()) total += n
  return total
}

/** Clear the counters. Test-only — production never resets them. */
export function resetSwallowCounts(): void {
  counts.clear()
}

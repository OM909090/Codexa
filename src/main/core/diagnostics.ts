import type {
  AppError,
  ChannelHealth,
  DiagnosticsSnapshot,
  LedgerAccountingSnapshot,
  MetricCount,
  MetricsSnapshot,
  ToolFailure
} from '@shared/types'
import { swallowCounts, swallowTotal } from '@shared/swallow'
import type { IEventBus } from '../contracts'

/**
 * Diagnostics registries (Wave 2.7).
 *
 * Waves 2.1–2.6 make failures LOUD. Loud is not the same as VISIBLE: a reported
 * failure previously produced one toast that the user dismissed, and one line in
 * a log file they never open. Nothing in the app could answer "what has actually
 * been going wrong?".
 *
 * Two passive bus subscribers close that, modelled exactly on
 * {@link ChannelHealthRegistry}: they only ever READ the existing bus events, so
 * no emit site imports them and no new notification mechanism is introduced.
 *
 *   • {@link ErrorLogRegistry}  — a bounded ring of the last N `AppError`s, so
 *     the reports that scrolled past as toasts remain inspectable.
 *   • {@link MetricsRegistry}   — counters over the same events, which turn
 *     "something occasionally fails" into "provider.stream_failed ×47".
 *
 * Both are read-only snapshots served over one IPC getter; neither writes to the
 * database (diagnostics must never be able to corrupt user data, and a fresh
 * count per session is what makes a regression obvious).
 */

/** How many reported errors to retain. Bounded so a failure loop can't grow it. */
export const ERROR_LOG_CAPACITY = 200

/** How many distinct counter keys to track before refusing new ones. */
const MAX_COUNTER_KEYS = 300

// ── error log ───────────────────────────────────────────────────────────────

export interface IErrorLogRegistry {
  /** The retained errors, newest first. */
  snapshot(): AppError[]
}

/**
 * Bounded, in-memory ring of reported {@link AppError}s, newest first.
 *
 * A pure `app:error` subscriber — the same event `reportError` already emits and
 * the renderer already toasts — so adopting it required no change at any of the
 * (now many) report sites.
 */
export class ErrorLogRegistry implements IErrorLogRegistry {
  /** Newest-first. Trimmed on push, so length never exceeds the capacity. */
  private readonly entries: AppError[] = []
  private unsubscribe: (() => void) | null = null

  constructor(
    bus: IEventBus,
    private readonly capacity = ERROR_LOG_CAPACITY
  ) {
    // Subscribe at construction so recording begins at boot, before any
    // subsystem starts — a boot-time failure is exactly the one worth keeping.
    this.unsubscribe = bus.on('app:error', (e: unknown) => {
      const err = e as AppError | undefined
      if (!err || typeof err.code !== 'string') return
      this.entries.unshift(err)
      if (this.entries.length > this.capacity) this.entries.length = this.capacity
    })
  }

  snapshot(): AppError[] {
    return [...this.entries]
  }

  dispose(): void {
    this.unsubscribe?.()
    this.unsubscribe = null
    this.entries.length = 0
  }
}

// ── metrics ─────────────────────────────────────────────────────────────────

export interface IMetricsRegistry {
  snapshot(): MetricsSnapshot
}

/**
 * Counters over the failure events already on the bus, plus the `swallow()`
 * counters from the shared helper.
 *
 * Deliberately NOT a general-purpose metrics system: it counts the four things
 * Wave 2 made observable, which is what makes "is this getting better or worse?"
 * answerable without a live debugger.
 */
export class MetricsRegistry implements IMetricsRegistry {
  private readonly since = Date.now()
  private readonly errorsByCode = new Map<string, number>()
  private readonly errorsBySeverity = new Map<string, number>()
  private readonly toolFailures = new Map<string, number>()
  private readonly channelDrops = new Map<string, number>()
  private readonly unsubscribes: Array<() => void> = []

  constructor(bus: IEventBus) {
    this.unsubscribes.push(
      bus.on('app:error', (e: unknown) => {
        const err = e as AppError | undefined
        if (!err || typeof err.code !== 'string') return
        bump(this.errorsByCode, err.code)
        bump(this.errorsBySeverity, err.severity ?? 'error')
      })
    )
    this.unsubscribes.push(
      bus.on('tool:failed', (f: unknown) => {
        const fail = f as ToolFailure | undefined
        if (!fail || typeof fail.name !== 'string') return
        bump(this.toolFailures, fail.name)
      })
    )
    this.unsubscribes.push(
      bus.on('channel:health', (h: unknown) => {
        const health = h as ChannelHealth | undefined
        if (!health || typeof health.channel !== 'string') return
        // Only count the transitions that represent a LOSS. Counting 'connected'
        // too would make a flapping channel and a stable one look alike.
        if (health.status === 'connected') return
        bump(this.channelDrops, `${health.channel}:${health.status}`)
      })
    )
  }

  snapshot(): MetricsSnapshot {
    const swallowed = swallowCounts().map(({ ctx, count }) => ({ key: ctx, count }))
    return {
      since: this.since,
      errorsByCode: sorted(this.errorsByCode),
      errorsBySeverity: sorted(this.errorsBySeverity),
      toolFailures: sorted(this.toolFailures),
      channelDrops: sorted(this.channelDrops),
      swallowed,
      totals: {
        errors: total(this.errorsByCode),
        toolFailures: total(this.toolFailures),
        channelDrops: total(this.channelDrops),
        swallowed: swallowTotal()
      }
    }
  }

  dispose(): void {
    for (const off of this.unsubscribes) off()
    this.unsubscribes.length = 0
    this.errorsByCode.clear()
    this.errorsBySeverity.clear()
    this.toolFailures.clear()
    this.channelDrops.clear()
  }
}

/**
 * Compose the one DTO the `diagnostics:snapshot` getter returns. Kept here so
 * the IPC controller stays a thin pass-through with no assembly logic.
 */
export function diagnosticsSnapshot(
  errorLog: IErrorLogRegistry,
  metrics: IMetricsRegistry,
  ledgerAccounting?: LedgerAccountingSnapshot
): DiagnosticsSnapshot {
  return {
    errors: errorLog.snapshot(),
    metrics: metrics.snapshot(),
    ...(ledgerAccounting ? { ledgerAccounting } : {})
  }
}

/** Increment a counter, refusing new keys past the cap so an unbounded key
 *  space (a tool name from a remote MCP server, say) can't grow the map. */
function bump(map: Map<string, number>, key: string): void {
  const existing = map.get(key)
  if (existing !== undefined) map.set(key, existing + 1)
  else if (map.size < MAX_COUNTER_KEYS) map.set(key, 1)
}

function sorted(map: Map<string, number>): MetricCount[] {
  return [...map.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
}

function total(map: Map<string, number>): number {
  let sum = 0
  for (const n of map.values()) sum += n
  return sum
}

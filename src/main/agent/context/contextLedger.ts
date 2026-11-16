import type { CompactionReason, ContextState, WorkspaceId } from '@shared/types'
import type { ContextStatePersistence, PersistedContextLedger } from '../../contracts'
import { createLogger } from '@shared/logger'

const log = createLogger('context:ledger')

/**
 * THE LIVE-CONTEXT LEDGER — one number for "how full is this conversation".
 *
 * Three consumers used to compute three different numbers:
 *   • the compaction trigger compared a LOCAL estimate (history + an upper-bound
 *     overhead) against 85% of the usable capacity;
 *   • the meter divided a local estimate by `usable` while a turn was fresh, and
 *     fell back to the provider's RAW last input over the RAW window after a
 *     restore — a different numerator AND denominator;
 *   • the backstop compared the raw last input against 92% of the raw window.
 * So the gauge could read 70% while compaction fired, or 91% while it did not,
 * and a restored session showed a number unrelated to either.
 *
 * The ledger replaces all three with ONE figure, `contextTokens`:
 *
 *     contextTokens = calibration × localEstimate(system + tools + memory + history)
 *
 * The local estimate is cheap and available at any moment (before a request, right
 * after a compaction, on a restored session). `calibration` grounds it in reality:
 * after every provider call it is nudged toward
 *
 *     provider-reported input ÷ local estimate of exactly what was sent
 *
 * (an EWMA, clamped, reset when the model changes, never fed by a locally
 * ESTIMATED usage). The meter headline, the compaction trigger and the
 * post-compaction baseline are all this one quantity, on the one denominator
 * (`usableContext`), so "the bar reaches the 85% tick" and "compaction fires" are
 * the same event by construction.
 *
 * It deliberately measures the PERSISTENT context — what the next request
 * re-sends — not the last request's raw input: a screenshot or a 50k-token tool
 * result is sent once and then stored compacted, so it must not move the gauge
 * (or fold real history) on its own. The raw last input is kept alongside as
 * `lastInputTokens` for the hover.
 */

/** Calibration bounds. Outside this band a sample is a measurement error (a
 *  wire that trimmed the request, a proxy that double-counted), not a tokenizer. */
export const CALIBRATION_MIN = 0.5
export const CALIBRATION_MAX = 2.5
/** EWMA weight of a new sample once calibrated (the first sample sets it outright). */
const CALIBRATION_ALPHA = 0.3
/** Requests smaller than this (local estimate) say little about the tokenizer
 *  ratio — fixed per-message framing dominates — so they are not used. */
const MIN_SAMPLE_TOKENS = 2_000

/** What one provider call tells the ledger. */
export interface CalibrationSample {
  /** Provider-reported input tokens of the call. */
  realInput: number
  /** Local estimate of exactly what that call sent (messages + tool schemas). */
  estimatedSent: number
  model?: string
  /** True when the provider reported NO usage and main estimated it locally. */
  estimated?: boolean
  /** The request carried images: their real cost varies by provider and detail,
   *  so the flat local charge makes the ratio meaningless for that call. */
  hasImages?: boolean
}

/** The per-turn measurement a reading is built from (all LOCAL estimates). */
export interface LedgerParts {
  workspace: WorkspaceId
  /** System messages + tool schemas re-sent every step. */
  overheadTokens: number
  /** The retained conversation (durable window). */
  historyTokens: number
  usableContext: number
  contextWindow: number
  /** Calibrated whole-context size at which compaction fires. */
  compactionThreshold: number
}

interface LedgerEntry extends PersistedContextLedger {
  lastInputTokens: number
  latest?: ContextState
  sessionId?: string
  /** Monotonic tick of the last touch — used by the bounded in-memory cache to
   *  evict least-recently-used scopes when the working set exceeds
   *  {@link ContextLedger.ENTRY_CAP}. */
  lastTouched?: number
}

/** Clamp a calibration ratio into the accepted band (non-finite → 1). */
export function clampCalibration(v: number | undefined): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return 1
  return Math.min(CALIBRATION_MAX, Math.max(CALIBRATION_MIN, v))
}

export class ContextLedger {
  /**
   * Bounded in-memory working set. Each scope is one entry (a few hundred bytes
   * of calibration state + the last reading). Long-running processes that mint a
   * scope per conversation key could otherwise grow this Map without bound — the
   * exact unbounded-growth class the verification matrix is tracking (P4-1 /
   * F-09). Entries are evicted least-recently-used first; anything worth keeping
   * for a restored session is already written through to the persisted store on
   * every `persist()` call, so eviction never loses data the gauge needs.
   */
  static readonly ENTRY_CAP = 256
  /** Monotonic touch counter (Date.now() is fine too, but a counter avoids
   *  ties on fast machines and is cheap). */
  private touchSeq = 1
  /** Evictions since construction — the growth accounting this class was
   *  missing. Exposed via {@link accounting} for the diagnostics/ledger gauge. */
  private evictions = 0
  private readonly entries = new Map<string, LedgerEntry>()
  /** Per-model ratio learned across scopes — seeds a scope that has no samples
   *  yet, so a brand-new conversation on a known model starts calibrated. */
  private readonly modelPrior = new Map<string, number>()
  /** The model of the most recent accepted sample (the prior a new scope uses). */
  private currentModel: string | undefined

  constructor(private readonly store: ContextStatePersistence | null = null) {}

  /** The calibration a scope's next measurement will use. */
  calibrationFor(scope: string): { ratio: number; calibrated: boolean } {
    const e = this.entry(scope)
    return { ratio: clampCalibration(e.calibration), calibrated: e.calibrated }
  }

  /**
   * Feed one provider call. Returns whether the sample was accepted into the
   * calibration (the raw input is recorded either way, for the hover).
   */
  observe(scope: string, sample: CalibrationSample): boolean {
    const e = this.entry(scope)
    const real = Number.isFinite(sample.realInput) ? Math.floor(sample.realInput) : 0
    if (real > 0) e.lastInputTokens = real
    if (sample.estimated) return false
    // Skip image-carrying requests ONLY when prompt is small (< 10,000 tokens)
    // where image tile variance can noticeably distort calibration. When >= 10,000 tokens,
    // text overwhelmingly dominates (>95%), so image tile variance is negligible.
    if (sample.hasImages && sample.estimatedSent < 10_000) return false
    if (!(real > 0) || !(sample.estimatedSent >= MIN_SAMPLE_TOKENS)) return false
    const ratio = real / sample.estimatedSent
    // An out-of-band ratio is rejected, not clamped: clamping would still move the
    // EWMA toward a value that is known to be a measurement artefact or upstream truncation.
    if (ratio < CALIBRATION_MIN) {
      if (sample.estimatedSent >= 8_000) {
        log.warn('contextLedger: input token drop detected (likely upstream truncation)', {
          scope,
          real,
          estimatedSent: sample.estimatedSent,
          ratio
        })
      }
      return false
    }
    if (ratio > CALIBRATION_MAX) return false
    const model = sample.model || undefined
    if (model && e.model && model !== e.model) {
      // A different model means a different tokenizer: the old ratio says nothing.
      e.calibration = this.modelPrior.get(model) ?? 1
      e.calibrated = false
      e.samples = 0
    }
    e.calibration = e.calibrated ? e.calibration + CALIBRATION_ALPHA * (ratio - e.calibration) : ratio
    e.calibration = clampCalibration(e.calibration)
    e.calibrated = true
    e.samples += 1
    if (model) {
      e.model = model
      this.currentModel = model
      const prior = this.modelPrior.get(model)
      this.modelPrior.set(model, prior === undefined ? ratio : clampCalibration(prior + CALIBRATION_ALPHA * (ratio - prior)))
    }
    return true
  }

  /** Build (and remember) a reading from this turn's local measurement. */
  measure(scope: string, parts: LedgerParts, sessionId?: string): ContextState {
    const e = this.entry(scope)
    if (sessionId) e.sessionId = sessionId
    const overhead = nonNeg(parts.overheadTokens)
    const history = nonNeg(parts.historyTokens)
    const estimatedTokens = overhead + history
    const ratio = clampCalibration(e.calibration)
    const contextTokens = Math.round(estimatedTokens * ratio)
    e.peakContextTokens = Math.max(e.peakContextTokens, contextTokens)
    const state: ContextState = {
      workspace: parts.workspace,
      scope,
      contextTokens,
      estimatedTokens,
      overheadTokens: overhead,
      historyTokens: history,
      usableContext: nonNeg(parts.usableContext),
      contextWindow: nonNeg(parts.contextWindow),
      compactionThreshold: nonNeg(parts.compactionThreshold),
      calibration: Math.round(ratio * 1000) / 1000,
      calibrated: e.calibrated,
      lastInputTokens: e.lastInputTokens,
      peakContextTokens: e.peakContextTokens,
      compactions: e.compactions,
      ...(e.lastCompaction ? { lastCompaction: { ...e.lastCompaction } } : {}),
      ...(e.model ? { model: e.model } : {}),
      at: Date.now()
    }
    e.latest = state
    return state
  }

  /** Record a finished compaction cycle (calibrated before/after sizes). */
  recordCompaction(scope: string, beforeTokens: number, afterTokens: number, reason: CompactionReason): void {
    const e = this.entry(scope)
    e.compactions += 1
    e.lastCompaction = { at: Date.now(), beforeTokens: nonNeg(beforeTokens), afterTokens: nonNeg(afterTokens), reason }
    e.peakContextTokens = Math.max(e.peakContextTokens, nonNeg(beforeTokens))
  }

  /** Write a scope's ledger + latest reading through to the store. Best-effort. */
  persist(scope: string, sessionId?: string): void {
    const e = this.entries.get(scope)
    this.persistEntry(scope, e, sessionId)
  }

  /**
   * Write one entry through to the store (shared by {@link persist} and the
   * eviction path, so an evicted scope is durable BEFORE it leaves memory).
   * Best-effort: a failed write is logged, never thrown.
   */
  private persistEntry(scope: string, e: LedgerEntry | undefined, sessionId?: string): void {
    if (!e || !this.store) return
    if (sessionId) e.sessionId = sessionId
    try {
      this.store.saveLedger(
        scope,
        e.sessionId,
        {
          calibration: e.calibration,
          calibrated: e.calibrated,
          samples: e.samples,
          ...(e.model ? { model: e.model } : {}),
          peakContextTokens: e.peakContextTokens,
          compactions: e.compactions,
          ...(e.lastCompaction ? { lastCompaction: e.lastCompaction } : {})
        },
        e.latest ?? null
      )
    } catch (err) {
      // The meter then hydrates a restored session from the last successful
      // write (or re-derives it on the next turn) — never fatal to the run.
      log.warn('context ledger persist failed', scope, err)
    }
  }

  /** The latest reading for a scope (in memory, else persisted). */
  latest(scope: string): ContextState | null {
    const live = this.entries.get(scope)?.latest
    if (live) return live
    try {
      return this.store?.snapshotForScope(scope) ?? null
    } catch (err) {
      log.warn('context snapshot read failed', scope, err)
      return null
    }
  }

  /** The latest reading for any scope bound to `sessionId` (in memory, else persisted). */
  latestForSession(sessionId: string): ContextState | null {
    let best: ContextState | null = null
    for (const e of this.entries.values()) {
      if (e.sessionId !== sessionId || !e.latest) continue
      if (!best || e.latest.at > best.at) best = e.latest
    }
    if (best) return best
    try {
      return this.store?.snapshotForSession(sessionId) ?? null
    } catch (err) {
      log.warn('context snapshot read failed', sessionId, err)
      return null
    }
  }

  /** Drop a scope entirely (a genuinely fresh conversation). */
  forget(scope: string): void {
    this.entries.delete(scope)
    try {
      this.store?.deleteScope(scope)
    } catch (err) {
      log.warn('context ledger delete failed', scope, err)
    }
  }

  /** Lazily load (or create) a scope's entry. */
  private entry(scope: string): LedgerEntry {
    let e = this.entries.get(scope)
    if (e) {
      this.touch(e)
      return e
    }
    let persisted: PersistedContextLedger | null = null
    let snapshot: ContextState | null = null
    try {
      persisted = this.store?.getLedger(scope) ?? null
      snapshot = persisted ? (this.store?.snapshotForScope(scope) ?? null) : null
    } catch (err) {
      log.warn('context ledger load failed; starting uncalibrated', scope, err)
    }
    const prior = this.currentModel ? this.modelPrior.get(this.currentModel) : undefined
    e = persisted
      ? {
          calibration: clampCalibration(persisted.calibration),
          calibrated: persisted.calibrated === true,
          samples: Number.isFinite(persisted.samples) ? persisted.samples : 0,
          ...(persisted.model ? { model: persisted.model } : {}),
          peakContextTokens: nonNeg(persisted.peakContextTokens),
          compactions: nonNeg(persisted.compactions),
          ...(persisted.lastCompaction ? { lastCompaction: persisted.lastCompaction } : {}),
          lastInputTokens: nonNeg(snapshot?.lastInputTokens ?? 0),
          ...(snapshot ? { latest: snapshot } : {})
        }
      : {
          calibration: prior ?? 1,
          calibrated: prior !== undefined,
          samples: 0,
          ...(prior !== undefined && this.currentModel ? { model: this.currentModel } : {}),
          peakContextTokens: 0,
          compactions: 0,
          lastInputTokens: 0
        }
    e.lastTouched = this.touchSeq++
    this.entries.set(scope, e)
    this.evictIfNeeded()
    return e
  }

  /** Bump the LRU touch for an entry. */
  private touch(e: LedgerEntry): void {
    e.lastTouched = this.touchSeq++
  }

  /**
   * Evict least-recently-used entries once the working set exceeds
   * {@link ENTRY_CAP}. An evicted entry is FIRST written through to the
   * persisted store (when wired), then dropped from memory — so eviction never
   * loses a reading the gauge needs. The oldest entry is found by scanning —
   * the cap is 256, this is cheap.
   */
  private evictIfNeeded(): void {
    while (this.entries.size > ContextLedger.ENTRY_CAP) {
      let oldestKey: string | null = null
      let oldestTick = Infinity
      for (const [key, entry] of this.entries) {
        const tick = entry.lastTouched ?? 0
        if (tick < oldestTick) {
          oldestTick = tick
          oldestKey = key
        }
      }
      if (oldestKey === null) break
      // Persist BEFORE dropping from memory: this is what keeps a long-running
      // process safe against unbounded growth without discarding data.
      const victim = this.entries.get(oldestKey)
      this.persistEntry(oldestKey, victim)
      this.entries.delete(oldestKey)
      this.evictions += 1
    }
  }

  /**
   * Growth accounting for the diagnostics/ledger gauge: how many scopes are
   * held in memory, how many were evicted since boot, and the cap. Safe to
   * expose to the renderer (no content, just counters).
   */
  accounting(): { live: number; evicted: number; cap: number } {
    return { live: this.entries.size, evicted: this.evictions, cap: ContextLedger.ENTRY_CAP }
  }
}

function nonNeg(v: number | undefined): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0
}

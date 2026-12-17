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
const MIN_SAMPLE_TOKENS = 500

/** What one provider call tells the ledger. */
export interface CalibrationSample {
  /** Provider-reported input tokens of the call. */
  realInput: number
  /** Local estimate of exactly what that call sent (messages + tool schemas). */
  estimatedSent: number
  model?: string
  /** True when the provider reported NO usage and main estimated it locally. */
  estimated?: boolean
  /** A partial prompt is not a measurement of the full request's tokenizer. */
  upstreamTruncated?: boolean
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
  /** Effective model used for the next generation; keeps the meter model-aware before usage arrives. */
  model?: string
}

interface LedgerEntry extends PersistedContextLedger {
  lastInputTokens: number
  latest?: ContextState
  sessionId?: string
  /**
   * Cumulative FRESH-input + output tokens charged to this scope's session
   * budget (see `limits.sessionTokenBudget`). Lives on the same entry as the
   * calibration so it rides the existing `context_state` JSON persistence
   * with no schema change — and so a scope rebound to a different session
   * resets it (see {@link ContextLedger.measure}).
   */
  sessionSpent?: number
  /** The budget value the 80% session-budget warning was issued against. */
  sessionWarned80Budget?: number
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
    if (sample.estimated || sample.upstreamTruncated) return false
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
  measure(scope: string, parts: LedgerParts, sessionId?: string, sessionBudget?: { spent: number; budget: number }): ContextState {
    const e = this.entry(scope)
    if (parts.model && e.model !== parts.model) {
      // A model switch changes both the denominator and tokenizer calibration.
      // Reset to a learned prior for the selected model (or 1.0) before this
      // reading, rather than showing the old model until the next usage event.
      e.calibration = this.modelPrior.get(parts.model) ?? 1
      e.calibrated = false
      e.samples = 0
      e.model = parts.model
      this.currentModel = parts.model
    }
    if (sessionId) {
      // A scope rebound to a DIFFERENT session starts its budget at zero: the
      // spent total belongs to the old session, and a new session (different
      // session id) must never inherit it. The binding point is here — every
      // turn measures with its own session — so a flip is caught before any
      // charge for the new session lands.
      if (e.sessionId && e.sessionId !== sessionId) {
        e.sessionSpent = undefined
        e.sessionWarned80Budget = undefined
      }
      e.sessionId = sessionId
    }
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
      // The session's cumulative token spend vs its budget (see
      // `limits.sessionTokenBudget`) — attached only when the caller passes a
      // finite budget, so an unlimited session carries no budget fields and
      // the gauge shows nothing to fill. Spent is the persisted total, so a
      // restored session hydrates the reading it ended on.
      ...(sessionBudget
        ? {
            sessionTokensSpent: sessionBudget.spent,
            sessionTokenBudget: sessionBudget.budget,
            sessionBudgetExhausted: sessionBudget.spent >= sessionBudget.budget
          }
        : {}),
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

  // ── Session token budget (limits.sessionTokenBudget) ─────────────────────
  //
  // Cumulative FRESH-input + output spend for ONE session, across every run in
  // it. The caller charges with ALREADY-fresh input (input − cached, floored
  // at 0) — the same accounting as the per-run TokenBudget, so cache reads
  // (the re-sent prefix) never count. The total lives on the scope's ledger
  // entry and rides its existing JSON persistence, so a restart never resets
  // it; only a scope rebound to a different session (see measure()) does.
  //
  // The LIMIT itself is config, read live by the Orchestrator — only the spent
  // total and the warning marker are persisted. Exhaustion is DERIVED
  // (spent >= budget), never latched, so raising the limit un-blocks a spent
  // session; the 80% warning re-arms when the budget value changes.

  /**
   * Charge `freshInput + output` tokens to a session's cumulative budget.
   * `sessionId` is the budget's owner: when the entry is already bound to a
   * DIFFERENT session the total resets first (a new session starts at zero).
   * Returns the session's new spent total. Pure arithmetic + the in-memory
   * entry — persistence is the caller's job (`persist`, on run end and on
   * warning/exhaustion transitions).
   */
  chargeSessionBudget(scope: string, sessionId: string, freshInput: number, output: number): number {
    const e = this.entry(scope)
    if (e.sessionId && e.sessionId !== sessionId) {
      e.sessionSpent = undefined
      e.sessionWarned80Budget = undefined
    }
    e.sessionId = sessionId
    // Non-finite / negative charges count as zero — a NaN here would poison
    // the persisted total (and every later comparison against it).
    const fresh = Number.isFinite(freshInput) ? Math.max(0, Math.floor(freshInput)) : 0
    const out = Number.isFinite(output) ? Math.max(0, Math.floor(output)) : 0
    e.sessionSpent = (e.sessionSpent ?? 0) + fresh + out
    return e.sessionSpent
  }

  /** Spent total for a session on a scope (0 when the scope belongs to another session, or never spent). */
  sessionSpent(scope: string, sessionId: string): number {
    const e = this.entry(scope)
    if (e.sessionId && e.sessionId !== sessionId) return 0
    return e.sessionSpent ?? 0
  }

  /** True when the 80% warning was already issued for THIS budget value. */
  sessionWarnedFor(scope: string, budget: number): boolean {
    return this.entry(scope).sessionWarned80Budget === budget
  }

  /** Record that the 80% warning was issued against `budget`. */
  markSessionWarned(scope: string, budget: number): void {
    this.entry(scope).sessionWarned80Budget = budget
  }

  /**
   * The ledger scope that owns a session's budget record: the in-memory entry
   * already bound to that session, else the multi-session scope-key shape
   * `<workspace>#<sessionId>` (exact for assistant/code, whose memKey IS that
   * shape). Single-session surfaces (telegram/whatsapp/voice) bind their scope
   * to the session on first measure, so the scan finds them while the process
   * lives; a cold start there falls back to the derived key, which mints a
   * fresh row — bounded by the team budget for member runs, and corrected on
   * the parent scope's next turn.
   */
  scopeForSession(sessionId: string, workspace: WorkspaceId): string {
    for (const [scope, e] of this.entries) {
      if (e.sessionId === sessionId) return scope
    }
    return `${workspace}#${sessionId}`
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
          ...(e.lastCompaction ? { lastCompaction: e.lastCompaction } : {}),
          // The session this record belongs to (mirrors the session_id column)
          // + the session-budget state — same JSON blob, no schema change —
          // so a restart never resets the spent total or re-arms the warning,
          // and a cold load can still tell a rebound scope from a resume.
          ...(e.sessionId ? { sessionId: e.sessionId } : {}),
          ...(e.sessionSpent !== undefined ? { sessionSpent: e.sessionSpent } : {}),
          ...(e.sessionWarned80Budget !== undefined ? { sessionWarned80Budget: e.sessionWarned80Budget } : {})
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
          // Session-budget state survives a restart through the same blob —
          // including WHICH session it belongs to, so a scope rebound to a
          // different session still resets instead of inheriting the total.
          ...(persisted.sessionId ? { sessionId: persisted.sessionId } : {}),
          ...(typeof persisted.sessionSpent === 'number' && Number.isFinite(persisted.sessionSpent) && persisted.sessionSpent > 0
            ? { sessionSpent: Math.floor(persisted.sessionSpent) }
            : {}),
          ...(typeof persisted.sessionWarned80Budget === 'number' && Number.isFinite(persisted.sessionWarned80Budget)
            ? { sessionWarned80Budget: persisted.sessionWarned80Budget }
            : {}),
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

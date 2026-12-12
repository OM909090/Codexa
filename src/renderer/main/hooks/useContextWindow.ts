import { useCallback, useEffect, useRef, useState } from 'react'
import {
  agentEventIsForShownSession,
  parseSessionWorkspace,
  type AgentEvent,
  type CompactionReason,
  type ContextState,
  type WorkspaceId
} from '@shared/types'
import type { ModelInfo } from '@shared/ipc'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'
import { usableContextWindow, contextFillPct } from '@shared/contextFill'

export interface ContextWindowInfo {
  /**
   * Active model's context window in tokens. 0 when unknown (see `contextKnown`).
   *
   * Sourced from the backend's per-turn `context_breakdown` once a turn has run —
   * i.e. the exact number `ProviderService.contextWindowFor()` returned and
   * compaction was sized against — falling back to the model registry's
   * `contextLength` before the first turn.
   */
  contextWindow: number
  /**
   * The USABLE ceiling (tokens) for this session's input — the point at which
   * compaction fires. Equals {@link compactionThreshold} once a turn has run,
   * else falls back to {@link contextWindow}.
   *
   * WHY THIS EXISTS: the fill % is measured against THIS, not the raw window.
   * The pipeline can never send the full window — the reply allowance, the system
   * prompt, the volatile memory blocks, the tool schemas and a safety margin are
   * all reserved first — so a bar drawn against the raw window is mathematically
   * incapable of reaching 100%. On a 1M-window model with a large tool catalog it
   * topped out near 87% and then compaction fired, which reads as "the window
   * never fills / the meter is broken". Measuring against the usable ceiling makes
   * 100% mean exactly "compaction fires now", which is the number that matters.
   */
  usableWindow: number
  /**
   * Whether the window is a REAL provider-reported value. False when the provider
   * didn't advertise a context length (guessed / inferred / missing) — we do NOT
   * fabricate a fallback number, so the gauge shows "unknown" instead of a
   * misleading % against an invented window. Overflow is handled by compaction.
   */
  contextKnown: boolean
  /** Input tokens of the most recent turn for this workspace (≈ window fill). */
  lastInputTokens: number
  /** Output tokens of the most recent turn for this workspace. */
  lastOutputTokens: number
  /** Reasoning/thinking tokens of the most recent turn, when the provider reports them. */
  lastReasoningTokens: number
  /** Prompt tokens served from a provider-side cache on the most recent turn. */
  lastCachedTokens: number
  /** How full the window is, clamped to 0..100: the last turn's REAL input tokens
   *  over the raw context window. This is the honest "how much of the window did
   *  the request use" — it moves as the real input moves. */
  contextPct: number
  /** The fixed prompt overhead (system + memory + skills + tools) plus the live
   *  conversation — what the session re-sends every turn, shown in the hover as a
   *  reference. NOT the headline fill (that is the real last-turn input). */
  sessionContextTokens: number
  /**
   * TOTAL-input tokens at which THIS session compacts (backend-authoritative,
   * from `context_breakdown`). 0 before the first turn. The meter marks this so
   * the user sees WHERE compaction fires — the bar divides by the raw window, so
   * without it the gauge looks like it never fills.
   */
  compactionThreshold: number
  /** {@link compactionThreshold} as a % of the window, clamped 0..100. 0 = unknown. */
  compactionPct: number
  /** Live history size (tokens, local estimate) after the last turn's compaction
   *  seam — the number the hysteresis trigger is measured against. 0 before the
   *  first turn. Shown in the meter hover so a compaction that fires while the
   *  provider-reported % looks low reads as intended (the two estimates can
   *  diverge on code/tool-heavy turns) rather than as a stuck gauge. */
  historyTokens: number
  /** History-side compaction trigger (tokens): the live history size at which a
   *  typed turn compacts. 0 before the first turn. */
  historyTrigger: number
  /** High-water input tokens this session — does NOT drop when compaction shrinks
   *  the live window, so the meter can show the level reached before a compaction. */
  peakInputTokens: number
  /** Peak fill %, clamped 0..100 (the highest the window reached this session). */
  peakPct: number
  /**
   * True when the window is a registry-INFERRED value (curated DB / name
   * heuristic / family floor / safe default) rather than one the provider
   * reported over `/models`. The gauge still SHOWS it (the agent budgets against
   * this exact number, and the model card displays it too), just flagged so the
   * UI can mark it approximate with a leading `~`.
   */
  contextEstimated: boolean
  /** Whether the active model supports reasoning/thinking (gates the Thinking line). */
  supportsReasoning: boolean
  /**
   * METER B — cumulative INPUT tokens across the whole session (every provider
   * call). LIFETIME counter: a compaction shrinks the live context but NEVER
   * reduces this. Only a new chat resets it.
   */
  sessionInputTokens: number
  /** METER B — cumulative OUTPUT tokens across the whole session. Never reduced. */
  sessionOutputTokens: number
  /** METER B — cumulative reasoning/thinking tokens (a subset of output). */
  sessionReasoningTokens: number
  /** METER B — cumulative cache-read input tokens (a subset of input). */
  sessionCachedTokens: number
  /** METER B — provider calls made this session (one per usage event). */
  llmCalls: number
  /**
   * METER C — how many compaction cycles have run this session. With
   * {@link sessionContextTokens} this says "the live context is the CURRENT
   * segment", instead of implying the whole session is still in the model window.
   */
  compactionCount: number
  /** Fixed per-turn prompt overhead (local token estimates) for the hover breakdown. */
  breakdown: ContextBreakdown
  /**
   * Session token budget (`limits.sessionTokenBudget`) — the session's
   * cumulative FRESH-input + output spend vs its ceiling. From the ledger
   * reading when present (hydrated on restore), else the latest
   * `context_breakdown`. Undefined when the budget is unlimited. The meter
   * renders these as spent vs budget; the 80% warning / exhaustion refusal
   * arrive as `notice` events.
   */
  sessionTokensSpent?: number
  sessionTokenBudget?: number
  sessionBudgetExhausted?: boolean
  /**
   * True when the headline comes from the backend's live-context LEDGER (see
   * ContextState) — the calibrated number the compaction trigger fires on —
   * rather than the pre-ledger fallback (last raw input over the window).
   */
  fromLedger: boolean
  /**
   * Whether a provider-MEASURED usage calibrated the reading. False ⇒ the number
   * is a pure local estimate so far, and the UI marks it approximate (`~`).
   */
  calibrated: boolean
  /** Real ÷ estimated ratio the ledger applies (1 = uncalibrated). */
  calibration: number
  /** The most recent compaction, as positions on the same axis as the bar. */
  lastCompaction: { at: number; beforePct: number; afterPct: number; reason: CompactionReason } | null
}

/** Where the fixed per-turn input tokens go (local estimates). */
export interface ContextBreakdown {
  systemPrompt: number
  memory: number
  skills: number
  tools: number
  mcp: number
  /** Per-source tool cost: `mcp:<server>` for MCP servers, `builtin` otherwise.
   *  Lets the popover name the offender instead of one aggregate `tools` figure. */
  toolSources?: Record<string, number>
  /** The lazy groups / MCP selectors active for this conversation right now. */
  activeGroups?: string[]
  /**
   * Session token budget (`limits.sessionTokenBudget`) — the session's
   * cumulative FRESH-input + output spend vs its ceiling, straight off
   * `context_breakdown`. Absent when the budget is unlimited. The meter reads
   * these to show spent vs budget next to the live-context bar.
   */
  sessionTokensSpent?: number
  sessionTokenBudget?: number
  sessionBudgetExhausted?: boolean
}

const ZERO_BREAKDOWN: ContextBreakdown = { systemPrompt: 0, memory: 0, skills: 0, tools: 0, mcp: 0 }

// The fill arithmetic lives in `shared/` (no renderer imports) so the meter and
// the tests compute the identical number. Re-exported here for existing callers.
export { usableContextWindow, contextFillPct } from '@shared/contextFill'

/**
 * In-flight settings + model-list fetch, shared across every mounted instance of
 * {@link useContextWindow}.
 *
 * Three components mount this hook at once (WorkspaceUsage, ContextGauge,
 * ContextMeter). Each ran its own `listModels()`, and on the main side that can
 * fan out to one HTTP request PER MODEL to fill in missing context windows — so a
 * single settings save produced three full registry refreshes back to back.
 *
 * Only the IN-FLIGHT promise is shared, not the result: callers that arrive while
 * a fetch is running join it, and the next call after it settles fetches fresh.
 * Nothing is cached beyond that, so a settings change is still reflected
 * immediately.
 */
let inFlightResolve: Promise<{ settings: Awaited<ReturnType<typeof codexa.getSettings>>; models: ModelInfo[] }> | null = null

function sharedResolve(forceFresh = false): Promise<{ settings: Awaited<ReturnType<typeof codexa.getSettings>>; models: ModelInfo[] }> {
  if (!forceFresh && inFlightResolve) return inFlightResolve
  // `getActiveModel()` is the AUTHORITATIVE resolution — the same one the agent
  // budgets against — and it always carries a contextLength. Fetched alongside the
  // list and prepended so the lookup below prefers it.
  const p = Promise.all([codexa.getSettings(), codexa.listModels(), codexa.getActiveModel().catch(() => null)])
    .then(([settings, models, active]) => ({
      settings,
      models: active ? [active, ...models.filter((m) => m.id !== active.id)] : models
    }))
    .finally(() => {
      if (inFlightResolve === p) inFlightResolve = null
    })
  inFlightResolve = p
  return p
}

/**
 * Resolves the active model's context length and tracks how full the window
 * currently is for a single workspace. Mirrors the Dashboard's context meter:
 * the most recent turn's input tokens approximate the live window fill (using
 * cumulative session tokens would wrongly peg the bar at 100%).
 */
export function useContextWindow(workspace: WorkspaceId): ContextWindowInfo {
  const [models, setModels] = useState<ModelInfo[]>([])
  const [activeModelId, setActiveModelId] = useState<string>('')
  const [lastInputTokens, setLastInputTokens] = useState(0)
  const [lastOutputTokens, setLastOutputTokens] = useState(0)
  const [lastReasoningTokens, setLastReasoningTokens] = useState(0)
  const [lastCachedTokens, setLastCachedTokens] = useState(0)
  // ── METER B: CUMULATIVE SESSION TOTALS ────────────────────────────────────
  // Σ over every provider call this session. These are LIFETIME counters and are
  // NEVER reduced by a compaction — a compaction shrinks the LIVE context (meter
  // A) while the session's spend keeps climbing. Only a genuinely new chat zeroes
  // them. Reasoning/cached are tracked separately because the API reports them as
  // distinct dimensions of the same call (reasoning ⊂ output, cached ⊂ input), so
  // summing them into input/output would double-count.
  const [sessionInputTokens, setSessionInputTokens] = useState(0)
  const [sessionOutputTokens, setSessionOutputTokens] = useState(0)
  const [sessionReasoningTokens, setSessionReasoningTokens] = useState(0)
  const [sessionCachedTokens, setSessionCachedTokens] = useState(0)
  /** LLM calls this session — one per `usage` event (a ReAct step is a call). */
  const [llmCalls, setLlmCalls] = useState(0)
  const [peakInputTokens, setPeakInputTokens] = useState(0)
  // ── METER C: SEGMENT ──────────────────────────────────────────────────────
  // How many compactions have run this session, so the UI can say "the live
  // context is segment N" rather than implying the whole session is still in the
  // model's window. Counted from `compaction_report` cycles (deduped by `at`,
  // because one cycle emits twice: pending, then the LLM summary).
  const [compactionCount, setCompactionCount] = useState(0)
  const lastCompactionAt = useRef(0)
  const [breakdown, setBreakdown] = useState<ContextBreakdown>(ZERO_BREAKDOWN)
  // The window the BACKEND budgeted this workspace's last turn against, straight
  // off `context_breakdown` (i.e. `ProviderService.contextWindowFor()` — the same
  // number ContextAssembler sizes compaction from). Authoritative when present:
  // the model-list lookup below is a re-derivation that can disagree, and did —
  // it misses adaptive-window learning (an overflow rejection or an acceptance
  // proof shifts the real window mid-session), a per-model `contextWindow`
  // override, and any model absent from the list. 0 = no turn seen yet.
  const [reportedWindow, setReportedWindow] = useState(0)
  // The compaction threshold the BACKEND reported for this workspace's last turn
  // (`context_breakdown.compactionThreshold`) — the total-input size at which it
  // compacts. Rendered as a marker so the gauge explains its own ceiling instead
  // of looking stuck below 100%. 0 = no turn seen yet.
  const [reportedThreshold, setReportedThreshold] = useState(0)
  // The live history size + history-side trigger from the same event — the
  // LOCAL estimate the hysteresis decision actually runs on. Surfaced so the
  // hover can show WHY compaction fired even when the provider-reported % (the
  // bar) disagrees with it. Per-run estimates, not persisted: 0 until a turn.
  const [reportedHistoryTokens, setReportedHistoryTokens] = useState(0)
  const [reportedHistoryTrigger, setReportedHistoryTrigger] = useState(0)
  /** USABLE capacity from the backend (`window − reserved output − safety
   *  margin`) — the DENOMINATOR of meter A, so 85% on the bar means "compaction
   *  fires now". 0 until the first turn reports it. */
  const [reportedUsableContext, setReportedUsableContext] = useState(0)
  // High-water of the PERSISTENT per-turn context (fixed overhead + durable
  // history) — the axis the bar fills. The "compacted from X%" marker keys off
  // this, so it reflects a real fold of the durable window, never a one-off
  // payload (a transient screenshot is in neither the overhead nor the history).
  const [peakSessionContextTokens, setPeakSessionContextTokens] = useState(0)
  /**
   * The session whose numbers this gauge is currently showing.
   *
   * WHY IT EXISTS: `usage` and `context_breakdown` were folded in on
   * `e.workspace === workspace` alone. assistant/code hold several
   * concurrent sessions, so a turn running in session B wrote ITS last-turn
   * input, peak, window, compaction threshold and live history into the gauge
   * for session A — and `sessionInputTokens` is a running ACCUMULATOR, so B's
   * every provider call was also added to A's session total. The displayed
   * percentage then belonged to neither session.
   *
   * A ref (not state) because the event listener must read the CURRENT value
   * without re-subscribing on every session switch.
   */
  const shownSessionId = useRef<string | null>(null)
  /**
   * The hydrate generation guard — a ref (not a local) because the hydrate is
   * shared by the session events and the mount-time prime, and a hydrate that
   * no longer owns the generation must write nothing.
   */
  const hydrateGen = useRef(0)
  /**
   * The backend's live-context LEDGER reading for the shown session — ONE number
   * for "how full is it", the same one compaction fires on. Arrives live as
   * `context_state` (after assembly, every step, every compaction) and is
   * HYDRATED from the persisted snapshot on a restore/switch, so a reopened
   * session shows the reading it ended on instead of re-deriving a different
   * number from its last raw input.
   */
  const [ledger, setLedger] = useState<ContextState | null>(null)
  // Resolve the model list + configured model; re-resolve when settings change.
  // The configured model may be empty ("auto") — activeModelId is then filled
  // from the model id carried on each usage event below, so the meter resolves
  // even in auto mode instead of staying blank.
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    // Provider identity (type + base URL) so a real provider SWITCH is handled
    // differently from an unrelated settings change. On a switch: replace the
    // model list (drop the old provider's models) AND reset the resolved model
    // to the configured value (which the provider-switch flow sets to '' →
    // clears), so the gauge stops sizing to the previous provider's window until
    // the next usage event resolves the new one. On an unrelated change: keep the
    // last non-empty list and the usage-derived model (no gauge flicker).
    let prevKey: string | null = null
    let prevModel: string | null = null
    const resolve = async (forceFresh = false) => {
      const { settings, models: ms } = await sharedResolve(forceFresh)
      if (!alive) return
      const key = `${settings.provider.type}|${settings.provider.baseURL}`
      const nextModel = settings.provider.model
      const providerChanged = prevKey !== null && key !== prevKey
      const modelChanged = prevModel !== null && nextModel !== prevModel
      const initial = prevKey === null
      prevKey = key
      prevModel = nextModel
      if (initial || providerChanged || ms.length > 0) setModels(ms)
      if (initial || providerChanged) setActiveModelId(nextModel)
      else if (nextModel) setActiveModelId(nextModel)
      // When the user switches provider or model, drop stale backend-reported
      // window/threshold/usable readings from the previous model so the meter
      // immediately syncs to the newly selected model's actual context window.
      if (providerChanged || modelChanged) {
        setReportedWindow(0)
        setReportedThreshold(0)
        setReportedUsableContext(0)
        setLedger((prev) => {
          if (!prev) return null
          const nextActive = ms.find((m) => m.id === nextModel)
          const nextWin = nextActive?.contextLength
          if (typeof nextWin === 'number' && nextWin > 0 && nextWin !== prev.contextWindow) {
            return null
          }
          return prev
        })
      }
    }
    void resolve(false).catch((err) => swallow(err, 'ui.context_window_resolve_failed', {}, 'warn'))
    const unsub = codexa.onSettingsChanged(() => {
      void resolve(true).catch((err) => swallow(err, 'ui.context_window_resolve_failed', {}, 'warn'))
    })
    return () => {
      alive = false
      unsub()
    }
  }, [])

  // Track the most recent turn's input tokens for this workspace, and resolve
  // the active model from the id carried on the usage event (handles "auto").
  useEffect(() => {
    if (!hasBridge) return
    const unsub = codexa.onAgentEvent((e: AgentEvent) => {
      // SESSION isolation — see `shownSessionId`. Fails open on both unknowns (an
      // unstamped event from a single-session surface, or no session hydrated
      // yet), so only a genuine cross-session write is rejected.
      if (!agentEventIsForShownSession(e.sessionId, shownSessionId.current)) return
      if (e.type === 'usage' && e.workspace === workspace && e.purpose !== undefined) {
        // An AUXILIARY call — the compaction SUMMARIZER, or a live-voice narration
        // line: real spend, so it counts toward the cumulative session totals — but
        // it is not a conversation turn (the summarizer's input is the EVICTED
        // transcript, a narration's is a small side prompt), so it must never read
        // as the last turn, the peak, or the live context.
        if (e.inputTokens > 0) setSessionInputTokens((n) => n + e.inputTokens)
        if (e.outputTokens > 0) setSessionOutputTokens((n) => n + e.outputTokens)
        if (e.inputTokens > 0 || e.outputTokens > 0) setLlmCalls((n) => n + 1)
      } else if (e.type === 'context_state' && e.workspace === workspace) {
        // Keep only the ledger fields (drop the event envelope).
        const { type: _type, taskId: _taskId, sessionId: _sessionId, ...state } = e
        setLedger(state)
      } else if (e.type === 'usage' && e.workspace === workspace) {
        if (e.inputTokens > 0) setLastInputTokens(e.inputTokens)
        // High-water mark: the peak survives a compaction drop so the meter can
        // show the level the window reached before older turns were compacted.
        if (e.inputTokens > 0) setPeakInputTokens((p) => Math.max(p, e.inputTokens))
        if (e.outputTokens > 0) setLastOutputTokens(e.outputTokens)
        if (typeof e.reasoningTokens === 'number') setLastReasoningTokens(e.reasoningTokens)
        if (typeof e.cachedTokens === 'number') setLastCachedTokens(e.cachedTokens)
        if (e.model) setActiveModelId(e.model)
        // METER B — accumulate cumulative session spend. Each `usage` event is ONE
        // provider call, so summing them gives the session's lifetime totals. These
        // only ever increase; a compaction never rolls them back.
        if (e.inputTokens > 0) setSessionInputTokens((n) => n + e.inputTokens)
        if (e.outputTokens > 0) setSessionOutputTokens((n) => n + e.outputTokens)
        const rt = e.reasoningTokens
        if (typeof rt === 'number' && rt > 0) {
          setSessionReasoningTokens((n) => n + rt)
        }
        const ct = e.cachedTokens
        if (typeof ct === 'number' && ct > 0) {
          setSessionCachedTokens((n) => n + ct)
        }
        if (e.inputTokens > 0 || e.outputTokens > 0) setLlmCalls((n) => n + 1)
      } else if (e.type === 'compaction_report' && e.workspace === workspace) {
        // METER C — one count per CYCLE. A cycle emits twice (pending, then the
        // LLM summary) with the SAME `at`, so dedupe on it.
        if (typeof e.at === 'number' && e.at !== lastCompactionAt.current) {
          lastCompactionAt.current = e.at
          setCompactionCount((n) => n + 1)
        }
      } else if (e.type === 'context_breakdown' && e.workspace === workspace) {
        setBreakdown({
          systemPrompt: e.systemPrompt,
          memory: e.memory,
          skills: e.skills,
          tools: e.tools,
          mcp: e.mcp,
          ...(e.toolSources ? { toolSources: e.toolSources } : {}),
          ...(e.activeGroups ? { activeGroups: e.activeGroups } : {}),
          ...(typeof e.sessionTokensSpent === 'number' ? { sessionTokensSpent: e.sessionTokensSpent } : {}),
          ...(typeof e.sessionTokenBudget === 'number' ? { sessionTokenBudget: e.sessionTokenBudget } : {}),
          ...(typeof e.sessionBudgetExhausted === 'boolean' ? { sessionBudgetExhausted: e.sessionBudgetExhausted } : {})
        })
        if (e.contextWindow > 0) setReportedWindow(e.contextWindow)
        if (e.compactionThreshold > 0) setReportedThreshold(e.compactionThreshold)
        if (typeof e.historyTokens === 'number' && e.historyTokens >= 0) {
          const h = Math.floor(e.historyTokens)
          setReportedHistoryTokens(h)
          // The PERSISTENT per-turn context this event describes — the same
          // overhead + durable history the bar now fills with — so its high-water
          // tracks the real pre-compaction level (a one-off payload is in neither
          // the overhead nor the durable history, so it can't inflate this).
          const fill = e.systemPrompt + e.memory + e.skills + e.tools + h
          setPeakSessionContextTokens((p) => Math.max(p, fill))
        }
        if (typeof e.historyTrigger === 'number' && e.historyTrigger > 0) {
          setReportedHistoryTrigger(Math.floor(e.historyTrigger))
        }
        // The EFFECTIVE capacity the live-context bar fills toward (window minus
        // the reply reserve and the safety margin). Authoritative from main so the
        // gauge divides by the same number the 85% threshold is a fraction of.
        if (typeof e.usableContext === 'number' && e.usableContext > 0) {
          setReportedUsableContext(Math.floor(e.usableContext))
        }
      }
    })
    return () => unsub()
  }, [workspace])

  // Keep the gauge in sync with session lifecycle for this workspace:
  //   • New chat  → zero the fill (fresh, empty window).
  //   • Restore/switch to an existing session → HYDRATE from the persisted
  //     last-turn ledger so the meter shows *that* session's fill instead of
  //     resetting to 0. This is the fix for the gauge collapsing to empty when
  //     switching between sessions — the fill now survives the switch because
  //     it's re-read from disk rather than kept only in volatile live state.
  //
  // The reset/hydrate pair is at HOOK scope (not inside the effect) so the
  // mount-time prime below can use it too.
  const reset = useCallback((): void => {
    setLastInputTokens(0)
    setLastOutputTokens(0)
    setLastReasoningTokens(0)
    setLastCachedTokens(0)
    // METER B/C are LIFETIME counters, so they are zeroed ONLY here — on a
    // genuinely new chat. A compaction never touches them (that is the whole
    // point of keeping them separate from the live-context meter).
    setSessionInputTokens(0)
    setSessionOutputTokens(0)
    setSessionReasoningTokens(0)
    setSessionCachedTokens(0)
    setLlmCalls(0)
    setCompactionCount(0)
    lastCompactionAt.current = 0
    setPeakInputTokens(0)
    setBreakdown(ZERO_BREAKDOWN)
    setReportedUsableContext(0)
    // Threshold is model-derived and repopulates on the first turn; clear it so
    // a brand-new empty window shows no stale "compacts at" marker.
    setReportedThreshold(0)
    setReportedHistoryTokens(0)
    setReportedHistoryTrigger(0)
    // Reset the high-water: a brand-new chat must not seed a false
    // "compacted from X%" from the previous conversation's peak.
    setPeakSessionContextTokens(0)
    setLedger(null)
  }, [])

  // Guards the hydrate against interleaving. It performs TWO sequential awaits
  // and then seven setStates, so switching sessions quickly (or a `new chat`
  // landing mid-hydrate) let an older session's numbers write over the current
  // ones — and worse, a `reset()` could be sandwiched between the two awaits,
  // leaving a gauge that mixed one session's last turn with another's totals.
  // Every writer bumps this; a hydrate that no longer owns it writes nothing.
  const hydrate = useCallback(async (id: string): Promise<void> => {
    const mine = ++hydrateGen.current
    const u = await codexa.getLastTurnUsage(id)
    if (mine !== hydrateGen.current) return
    // The second fetch is issued BEFORE any state is written, so the whole
    // hydrate applies as one atomic batch rather than in two visible halves.
    const s = await codexa.getSessionUsage(id)
    if (mine !== hydrateGen.current) return
    // The persisted live-context reading (null for a session that has not run
    // since the ledger existed — the legacy fallback below then applies).
    const state = typeof codexa.getContextState === 'function' ? await codexa.getContextState(id).catch(() => null) : null
    if (mine !== hydrateGen.current) return
    setLedger(state)
    setLastInputTokens(u.inputTokens)
    // Seed the peak from the session's TRUE high-water (MAX over the ledger),
    // not the last turn — the last turn is usually smaller than the peak after
    // a compaction, so seeding from it erased the pre-compaction level and the
    // "compacted from X%" marker vanished on restart. `Math.max` still guards a
    // higher live peak from being lowered by a restore.
    setPeakInputTokens((p) => Math.max(p, u.peakInputTokens ?? u.inputTokens))
    setLastOutputTokens(u.outputTokens)
    setLastReasoningTokens(u.reasoningTokens)
    setLastCachedTokens(u.cachedTokens)
    // Resolve the model from the ledger row too, so the window (and thus the
    // fill %) is correct for a restored session even in "auto" mode.
    if (u.model) setActiveModelId(u.model)
    // Cumulative session spend (persisted) so the hover reflects the whole
    // restored session, not just turns seen live since mount. The breakdown
    // repopulates on the next turn (it's a per-run estimate, not persisted).
    setSessionInputTokens(s.inputTokens)
    setSessionOutputTokens(s.outputTokens)
    // METER B/C for the session being ADOPTED. The reasoning/cached dimensions
    // and the call/compaction counters are live-only tallies (the ledger keeps
    // input/output), so they restart for the adopted session rather than
    // carrying the previous one's numbers across the switch.
    setSessionReasoningTokens(0)
    setSessionCachedTokens(0)
    setLlmCalls(0)
    setCompactionCount(0)
    lastCompactionAt.current = 0
    setBreakdown(ZERO_BREAKDOWN)
    // …and DROP the per-run numbers from the session we were just showing.
    //
    // These four come only from `context_breakdown`, which is emitted per TURN
    // and is not persisted, so there is nothing to hydrate them from. Leaving
    // them behind produced the contradiction visible in the popup: a per-turn
    // overhead of 0 with "(runs after the next message)", yet a populated
    // "Compacts at" + "Live history" — and, worse, the fill divided THIS
    // session's last-turn input by the PREVIOUS session's compaction threshold,
    // so the percentage described neither session. They repopulate on this
    // session's next turn, exactly like the breakdown above.
    //
    // `reportedWindow` is deliberately KEPT: the context window is a property of
    // the MODEL, not of the conversation, so it is still correct here and holding
    // it avoids the denominator flickering to the registry value on every switch.
    setReportedThreshold(0)
    setReportedHistoryTokens(0)
    setReportedHistoryTrigger(0)
    setReportedUsableContext(0)
    setPeakSessionContextTokens(0)
  }, [])

  useEffect(() => {
    if (!hasBridge) return
    // The session this gauge is currently showing. `session:history` is re-emitted
    // on every restore — including `restoreWorkspace()`, which the channel views
    // call on EVERY mount — so without this a workspace switch re-hydrated the
    // session already on screen and overwrote live state with the persisted
    // snapshot: the peak collapsed to the last turn (hiding the "compacted from"
    // marker) and the session totals rolled back to whatever had been flushed.
    // Re-hydrating a session we are already showing can only lose information.
    // Held in a ref (declared at hook scope) because the agent-event listener in
    // the effect above has to read it to reject another session's numbers.
    const shownSession = shownSessionId
    const genRef = hydrateGen
    const unsubCreated = codexa.onSessionCreated((id) => {
      if (parseSessionWorkspace(id) !== workspace) return
      // Supersede any hydrate in flight — this is a brand-new empty window.
      genRef.current++
      shownSession.current = id
      reset()
    })
    const unsubHistory = codexa.onSessionHistory((id) => {
      if (parseSessionWorkspace(id) !== workspace) return
      // Already showing this session live — a re-emitted history is a re-render
      // cue, not new information. Hydrating again would only overwrite live state
      // with a staler persisted snapshot.
      if (id === shownSession.current) return
      // Adopt the identity NOW, before the two awaits inside `hydrate`. The event
      // filter above keys off it, so adopting it only after the fetches resolved
      // left a window in which the newly-opened session's own `usage` /
      // `context_breakdown` were rejected as belonging to the OLD session. The
      // identity is a property of the intent to show, not of a successful fetch —
      // a failed hydrate falls through to `reset()`, which is still THIS session.
      shownSession.current = id
      // On any failure, fall back to an empty gauge rather than a stale one.
      void hydrate(id).catch((err) => {
        swallow(err, 'ui.context_window_hydrate_failed', {}, 'warn')
        reset()
      })
    })
    return () => {
      genRef.current++
      unsubCreated()
      unsubHistory()
    }
  }, [workspace, hydrate, reset])

  // PRIME ON MOUNT — the gauge must not depend on having seen the restore.
  //
  // WHY: this hook is mounted THREE times for one workspace (the composer's
  // gauge, the sidebar meter, the workspace usage strip), and each instance
  // learns which session is on screen from the `session:history` event. An
  // instance that mounts AFTER that event (the composer is mounted later than
  // the panel that restored the session) never learns it: it has no ledger, so
  // it showed no reading at all while the other instance showed the real
  // numbers — two meters, one workspace, two answers, and no way to tell which
  // one was right.
  //
  // The backend knows the workspace's ACTIVE session, so ask it once on mount
  // and hydrate from the same persisted reading every other instance uses.
  useEffect(() => {
    if (!hasBridge) return
    if (typeof codexa.listSessionState !== 'function') return
    let alive = true
    void (async () => {
      try {
        const list = await codexa.listSessionState()
        if (!alive) return
        const active = (list ?? []).find((s) => s.workspace === workspace)
        if (!active) return
        // The session:history event may have adopted it already.
        if (shownSessionId.current === active.sessionId) return
        shownSessionId.current = active.sessionId
        await hydrate(active.sessionId)
      } catch (err) {
        swallow(err, 'ui.context_window_prime_failed', {}, 'warn')
      }
    })()
    return () => {
      alive = false
    }
  }, [workspace, hydrate])

  const activeModel = models.find((m) => m.id === activeModelId)
  // Show the window whenever the active model carries a POSITIVE context length —
  // whether the provider REPORTED it or the registry INFERRED it (curated DB /
  // name heuristic / family floor / safe default).
  //
  // WHY THIS CHANGED: the meter used to treat an inferred window as UNKNOWN and
  // render blank/0%. But the agent budgets against this exact number
  // (ProviderService.contextWindowFor → ContextAssembler), AND the model-card
  // surfaces (Composer/Settings) already display it with a `~`. So blanking the
  // meter was the sole reason it DISAGREED with the model card and looked like the
  // input "never grew" — the fill couldn't move because the divisor was forced to
  // 0. `inputTokens` already includes the cached prefix (both wires normalize it),
  // so once the window shows, the fill grows turn over turn as it should. An
  // inferred window is flagged `contextEstimated` so the UI marks it approximate.
  const listed = activeModel?.contextLength
  // Resolution order: the window the BACKEND actually budgeted the last turn
  // against (`context_breakdown`) wins over the model-list lookup. They agree in
  // the steady state, but only the reported one tracks adaptive-window learning
  // and per-model overrides — and it is the number compaction fires against, so
  // it is the only denominator that makes the % mean anything.
  const reported =
    reportedWindow > 0 ? reportedWindow : typeof listed === 'number' && Number.isFinite(listed) ? listed : undefined
  const hasWindow = typeof reported === 'number' && Number.isFinite(reported) && reported > 0
  // Provenance is a property of the MODEL, not of which of the two sources we
  // happened to read the number from — a window the registry inferred is still an
  // inference after the backend reports it. So this stays keyed to the registry
  // flag, and the `~` shows for exactly the models the picker also marks.
  const contextEstimated = hasWindow && activeModel?.contextInferred === true
  // `contextKnown` now means "we have a usable window number to render" (reported
  // OR estimated). Only a genuinely missing window — no active model resolved yet,
  // or a non-positive length — stays unknown.
  const contextKnown = hasWindow
  const contextWindow = hasWindow && typeof reported === 'number' ? reported : 0
  const supportsReasoning = activeModel?.reasoning ?? false
  // The compaction ceiling as reported by the backend for this workspace's last
  // turn (total input tokens at which it compacts). 0 before the first turn.
  const compactionThreshold = hasWindow ? reportedThreshold : 0
  // THE FILL IS THE WHOLE SESSION AGAINST THE WHOLE WINDOW.
  //
  // `lastInputTokens` is the provider's TOTAL input for the last turn — system
  // prompt + tool schemas + memory + the ENTIRE conversation + the current prompt.
  // Under the send-everything strategy that IS the entire session's context, not
  // one user prompt. Dividing it by the RAW context window gives "how full is the
  // 1M window right now", which is the number the user actually wants to watch
  // climb toward the limit.
  //
  // It used to divide by `usableWindow` (the compaction threshold, ~90% of the
  // fit room), which pinned the bar at 100% while the real window was ~90% full —
  // so a 1M model "never showed" its true fill and the meter read like a per-turn
  // throttle gauge. The threshold is now a MARKER on this real-window axis
  // (`compactionPct`), not the denominator.
  // METER A's DENOMINATOR: the backend-reported USABLE capacity when present
  // (`window − reserved output − safety margin`), else a local derivation. This is
  // the effective capacity a request can occupy — NOT the raw window — so the bar
  // reaching 85% means exactly "compaction fires now".
  const usableWindow = !hasWindow
    ? 0
    : reportedUsableContext > 0
      ? Math.min(reportedUsableContext, contextWindow)
      : usableContextWindow(contextWindow, reportedThreshold)

  // THE NUMERATOR IS THE PERSISTENT SESSION, NOT THE PER-TURN SPIKE.
  //
  // `lastInputTokens` is the provider's REAL total input for the last turn — the
  // exact number of tokens the request carried: system prompt + tools + memory +
  // the whole conversation + this turn's tool results. That IS "how full is the
  // window right now", so the gauge is that over the raw window: 146k on a 272k
  // model reads 54%, not a fraction of some throttle ceiling.
  //
  // An earlier version divided by the compaction threshold (pinned the bar at
  // 100% before the window was full), and a later one showed only a "persistent"
  // subset that EXCLUDED the current turn's tool payload (so 146k of real input
  // read 9%). Both were wrong: the honest fill is the real input over the real
  // window. It moves turn to turn because the real input does — that is correct,
  // not a bug. `sessionContextTokens` (overhead + live history) is still exported
  // for the hover as "what re-sends every turn", but it is NOT the headline.
  const overheadTokens = breakdown.systemPrompt + breakdown.memory + breakdown.skills + breakdown.tools
  // THE HEADLINE: the whole PERSISTENT per-turn context = fixed overhead (system
  // prompt + memory + skills + tool schemas) + the durable conversation. This is
  // the honest "how full is the window" number, and the SAME axis the compaction
  // trigger uses (durable history vs its trigger, overhead cancels), so the bar
  // reaching the "compacts at" line means compaction fires. Key properties:
  //   • it GROWS as the session grows and steps down ONLY when a real compaction
  //     folds history — never because of the current prompt's length;
  //   • it does NOT swing with a one-off payload — a screenshot is stripped from
  //     the durable window and is not part of the fixed overhead, so a transient
  //     tool/image turn leaves it unchanged (the old raw-input axis lurched here);
  //   • it falls back to the last provider input ONLY before the first breakdown
  //     of a (re)opened session, so a switched-to session shows a seeded fill
  //     rather than collapsing to 0% until its next turn.
  const sessionContextTokens = reportedHistoryTokens > 0 ? reportedHistoryTokens + overheadTokens : lastInputTokens
  // Measured against the USABLE capacity, so the bar and the 85% trigger line live
  // on one axis: 85% on the gauge ⇔ the threshold ⇔ compaction runs.
  const contextPct = contextFillPct(sessionContextTokens, usableWindow)
  // Peak on the SAME axis as the bar, so "compacted from X%" reflects a real fold
  // of the durable window — a transient input spike never moved it.
  const peakPct = contextFillPct(peakSessionContextTokens, usableWindow)
  // Where compaction fires: the live-context threshold (85% of usable) as a
  // position on the same axis. Lands at ~85% by construction.
  const compactionPct = hasWindow && reportedThreshold > 0 ? contextFillPct(reportedThreshold, usableWindow) : 0

  // ── THE LEDGER WINS whenever it has a reading ──────────────────────────────
  // It is the backend's calibrated persistent context over the usable capacity —
  // the exact quantity the compaction trigger compares with its 85% line — and it
  // is re-emitted every step and hydrated on restore, so the headline never has
  // to fall back to "last raw input over the raw window" (a different numerator
  // AND denominator, which is why a restored session used to jump).
  const L = ledger && ledger.usableContext > 0 ? ledger : null
  const lu = L ? L.usableContext : 0
  const lastCompaction =
    L && L.lastCompaction
      ? {
          at: L.lastCompaction.at,
          beforePct: contextFillPct(L.lastCompaction.beforeTokens, lu),
          afterPct: contextFillPct(L.lastCompaction.afterTokens, lu),
          reason: L.lastCompaction.reason
        }
      : null

  return {
    contextWindow: L && L.contextWindow > 0 ? L.contextWindow : contextWindow,
    usableWindow: L ? lu : usableWindow,
    contextKnown: contextKnown || !!L,
    contextEstimated,
    // The provider's real input of the latest request (includes one-off payloads).
    lastInputTokens: L && L.lastInputTokens > 0 ? L.lastInputTokens : lastInputTokens,
    lastOutputTokens,
    lastReasoningTokens,
    lastCachedTokens,
    contextPct: L ? contextFillPct(L.contextTokens, lu) : contextPct,
    // The persistent session footprint (overhead + live history) the % is drawn
    // against — surfaced so the meter's headline number matches the bar.
    sessionContextTokens: L ? L.contextTokens : sessionContextTokens,
    compactionThreshold: L ? L.compactionThreshold : compactionThreshold,
    compactionPct: L ? contextFillPct(L.compactionThreshold, lu) : compactionPct,
    historyTokens: L ? L.historyTokens : reportedHistoryTokens,
    historyTrigger: reportedHistoryTrigger,
    peakInputTokens,
    peakPct: L ? contextFillPct(L.peakContextTokens, lu) : peakPct,
    supportsReasoning,
    sessionInputTokens,
    sessionOutputTokens,
    sessionReasoningTokens,
    sessionCachedTokens,
    llmCalls,
    // Persisted per scope, so it survives a restore (the live tally does not).
    compactionCount: L ? Math.max(L.compactions, compactionCount) : compactionCount,
    breakdown,
    // Session token budget: the ledger reading wins (hydrated on restore, so
    // a reopened session shows the spend it ended on); the per-turn breakdown
    // is the live fallback before the first `context_state` of a turn.
    sessionTokensSpent: L?.sessionTokensSpent ?? breakdown.sessionTokensSpent,
    sessionTokenBudget: L?.sessionTokenBudget ?? breakdown.sessionTokenBudget,
    sessionBudgetExhausted: L?.sessionBudgetExhausted ?? breakdown.sessionBudgetExhausted,
    fromLedger: !!L,
    calibrated: L ? L.calibrated : false,
    calibration: L ? L.calibration : 1,
    lastCompaction
  }
}

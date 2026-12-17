/**
 * LLM-written compaction summary.
 *
 * When the calibrated context crosses the compaction trigger (85% of the usable context)
 * it is compacted HARD down to the ~10% carryover, and the turns that fall out
 * are folded into the rolling digest. That fold is DETERMINISTIC (regex/section
 * extraction) — cheap, instant, and never fails, so it is always produced first
 * as the fallback. This module is the OPTIONAL refinement: it asks the model
 * itself to write the carryover summary, which captures intent, the WHY behind
 * decisions, and what's left far better than the heuristic can.
 *
 * Design constraints this respects:
 *  • On a typed turn it runs INSIDE the compaction seam, awaited and bounded
 *    (ContextAssembler, 90 s), so the turn that compacted already carries the
 *    summary; a voice turn runs it detached (latency first). Either way a
 *    slow/failed summary loses nothing — the deterministic digest is already in
 *    place.
 *  • Its INPUT is bounded ({@link SUMMARY_INPUT_CHAR_BUDGET}). The evicted turns
 *    can be huge (most of a large window); re-sending all of them to a summarizer
 *    would re-incur the very cost compaction exists to avoid. The prior digest
 *    already holds the older gist, so we pass it in full plus a bounded, most-
 *    recent slice of the evicted turns.
 *  • It returns null on ANY error/empty result, so the caller simply keeps the
 *    deterministic digest.
 */
import type { ChatMessage } from '@shared/types'
import type { ReasoningEffort } from '@shared/settings'
import type { IProviderService } from '../../contracts'
import { createLogger } from '@shared/logger'

const log = createLogger('memory:compaction-summary')

/** Max characters of rendered evicted-turn text fed to the summarizer (~30k
 *  tokens). Raised 48k → 120k for Strategy-1: the evicted slice can be most of
 *  a large window, and summarizing it from a 48k newest-only sliver meant the
 *  OLDEST evicted turns — the ones the prior digest covers least precisely —
 *  never reached the LLM at all. The prior digest (passed in full) already
 *  carries everything older than this slice, and the call stays off the turn's
 *  critical path, so the extra input buys recall without costing latency. */
const SUMMARY_INPUT_CHAR_BUDGET = 120_000

/** How many of the owner's most recent prompts are pinned into the summary input
 *  verbatim, independent of the transcript budget (see the `user` message below). */
const RECENT_USER_PROMPTS = 6

/** Per-message content truncation when rendering the evicted turns. Raised
 *  2k → 4k so file paths, decisions and the WHY survive into the summary. */
const PER_MESSAGE_CHARS = 4_000

export interface CompactionSummaryInput {
  /** The rolling digest as it stood BEFORE this compaction cycle. */
  priorDigest: string
  /** The raw turns evicted this cycle (oldest → newest). */
  evicted: ChatMessage[]
  /** Target size (tokens) for the produced summary — the resolved digest budget
   *  (window-derived). This is the HARD budget the summary must fit, because the
   *  summary is re-pinned every turn and the volatile budget will drop anything
   *  larger. */
  targetTokens: number
  /** The active model's full context window (tokens) — the SAME number the
   *  context meter shows. Used to teach the model its budget in concrete terms
   *  (window size, the 10% carryover figure, and this summary's share of it). */
  contextWindow: number
  /** The same model the agent is currently using, not the provider-global default. */
  model?: string
  /** Agent's explicit reasoning preference; the summarizer still applies its reduced-effort ladder. */
  reasoningEffort?: ReasoningEffort
}

export interface CompactionSummaryResult {
  summary: string
  /** Resolved model id that wrote the summary, when the provider reports it. */
  model?: string
  /**
   * The summarizer's OWN provider usage. Compaction is itself an LLM call, so its
   * tokens are real session spend and must be added to the CUMULATIVE session
   * totals (never to the live-context meter — the summary request is not part of
   * the conversation context). Absent when the provider reported no usage.
   */
  usage?: { inputTokens: number; outputTokens: number; reasoningTokens?: number; cachedTokens?: number; costUsd?: number; estimated?: boolean }
}

/**
 * Outcome of a summary attempt. A FAILURE carries a human-readable `reason`
 * instead of collapsing to `null`, so the caller can log it and surface it on the
 * compaction report — a permanently-degraded LLM path used to be invisible
 * (the UI just said `heuristic` forever with no way to tell why).
 */
export type CompactionSummaryOutcome =
  | ({ ok: true } & CompactionSummaryResult)
  | { ok: false; reason: string }

/**
 * Reasoning effort used for the summary call, in attempt order.
 *
 * WHY THIS IS NOT THE CONFIGURED EFFORT — this is the bug that made LLM
 * compaction never land. The summarizer inherited the session's effort, which for
 * a thinking model is typically `high`. Summarization then spent its entire
 * output allowance on THINKING tokens and returned little or no `text`, so the
 * function fell through its `summary.length < 8` guard and returned null — and
 * because every failure silently keeps the deterministic digest, the UI reported
 * `heuristic` forever with nothing logged.
 *
 * Summarizing an already-written transcript needs no deep reasoning, so the first
 * attempt runs at `low`. If that still yields no usable prose (a model that
 * refuses to stop thinking, or a proxy that drops text blocks), the retry
 * disables reasoning entirely — which is the configuration most likely to
 * produce plain text.
 */
const SUMMARY_EFFORTS = ['low', 'off'] as const

/** Render one evicted turn compactly: role + truncated content + tool trail. */
function renderTurn(m: ChatMessage): string {
  const parts: string[] = []
  const content = (m.content ?? '').trim()
  if (content) parts.push(`${m.role}: ${content.slice(0, PER_MESSAGE_CHARS)}`)
  for (const use of m.toolUses ?? []) {
    const args = use.input ? ` ${JSON.stringify(use.input).slice(0, 500)}` : ''
    parts.push(`  → tool ${use.name}${args}`)
  }
  for (const res of m.toolResults ?? []) {
    // Raised 400 → 1000 chars: at 400 a file read's leading lines survived but
    // the values/decisions buried mid-output did not — exactly what the summary
    // then failed to carry and the model hallucinated back.
    const text = (res.content ?? '').toString().slice(0, 1000)
    if (text) parts.push(`  ← result${res.isError ? ' (error)' : ''}: ${text}`)
  }
  return parts.join('\n')
}

/**
 * Render the evicted turns NEWEST-first into a bounded transcript, then flip back
 * to chronological. Newest-first admission means that when the budget binds we
 * keep the most recent (most relevant) turns and drop the oldest — which the
 * prior digest already summarized anyway.
 */
function renderEvicted(evicted: ChatMessage[]): string {
  const kept: string[] = []
  let used = 0
  for (let i = evicted.length - 1; i >= 0; i--) {
    const turn = evicted[i]
    if (!turn) continue
    const rendered = renderTurn(turn)
    if (!rendered) continue
    if (used + rendered.length > SUMMARY_INPUT_CHAR_BUDGET && kept.length > 0) break
    kept.push(rendered)
    used += rendered.length + 1
  }
  return kept.reverse().join('\n')
}

/**
 * Produce an LLM-written compaction summary.
 *
 * Returns a typed outcome: `{ ok: true, summary }` or `{ ok: false, reason }`
 * (the caller then keeps the deterministic digest and surfaces the reason). Uses
 * the configured chat model with NO tools, at a REDUCED reasoning effort (see
 * {@link SUMMARY_EFFORTS}), retrying once with reasoning disabled if the first
 * attempt produced no usable prose.
 */
export async function summarizeForCompaction(
  provider: IProviderService,
  input: CompactionSummaryInput,
  signal: AbortSignal
): Promise<CompactionSummaryOutcome> {
  const evictedText = renderEvicted(input.evicted)
  if (!evictedText.trim() && !input.priorDigest.trim()) {
    return { ok: false, reason: 'nothing to summarize (no evicted turns and no prior digest)' }
  }

  const targetTokens = Math.max(200, Math.floor(input.targetTokens || 1_200))
  // Teach the model its budget in CONCRETE, window-derived terms (the same window
  // the context meter shows). `carryoverTokens` is the ~10% the live window is
  // compacted down to; `targetTokens` is THIS summary's slice of it (the rest is
  // the most recent turns kept verbatim). Stated so the model sizes its output to
  // real numbers instead of guessing.
  const contextWindow = Math.max(0, Math.floor(input.contextWindow || 0))
  const carryoverTokens = contextWindow > 0 ? Math.floor(contextWindow * 0.1) : 0
  const pctOfWindow = contextWindow > 0 ? Math.max(1, Math.round((targetTokens / contextWindow) * 100)) : 0
  const budgetLine =
    contextWindow > 0
      ? `SIZING (derived from this model's context window): the window is ${contextWindow.toLocaleString()} tokens. ` +
        `On compaction the live context is trimmed to a ~10% carryover (~${carryoverTokens.toLocaleString()} tokens); ` +
        `this summary is the DURABLE part of that carryover and is re-sent on EVERY future turn, so it must fit within ` +
        `${targetTokens.toLocaleString()} tokens (~${pctOfWindow}% of the window). Be as dense as possible and NEVER exceed ${targetTokens.toLocaleString()} tokens — ` +
        'anything over budget is dropped, losing that context. '
      : `Keep the summary within ~${targetTokens.toLocaleString()} tokens (be dense; never exceed it). `

  const system: ChatMessage = {
    role: 'system',
    content:
      'You are a context-compaction summarizer for a long-running autonomous coding agent. ' +
      'The conversation reached the model context limit; the turns below are being DROPPED from ' +
      'the live window. Write a dense, factual OPERATIONAL HANDOVER so the same agent or a fresh ' +
      'session can resume without repeating completed work or losing owner requirements. Rules: ' +
      '(1) preserve the session goal and exact latest user requirements; (2) separate DONE, IN ' +
      'PROGRESS, BLOCKED and NOT STARTED; (3) preserve exact file paths, symbols, commands, tool ' +
      'outcomes, errors, ids, branch/worktree details and evidence; (4) preserve architecture ' +
      'discoveries, interface contracts, ownership boundaries and decisions with their reasons; ' +
      '(5) preserve parent/team instructions, inbox messages, worker dependencies and handoff state; ' +
      '(6) distinguish verified test results from assumptions and unverified claims; (7) preserve ' +
      'working-memory and durable-memory actions separately; (8) do NOT invent details absent below; ' +
      '(9) no preamble, pleasantries or meta-commentary. ' +
      budgetLine +
      'Use these markdown sections, omitting only those truly empty:\n' +
      '**Session intent:** <objective and acceptance criteria>\n' +
      '**Latest user requirements:** <requirements that must still govern the next action>\n' +
      '**Agent and model:** <role, effective model and relevant capability/context facts when present>\n' +
      '**Task and team state:** <DONE / IN PROGRESS / BLOCKED / NOT STARTED; owners and dependencies>\n' +
      '**Repository and architecture:** <verified discoveries, contracts, boundaries and exact symbols>\n' +
      '**Files touched:** <exact paths and concise changes; distinguish edited from only inspected>\n' +
      '**Implementation and verification:** <commands/tests run, exact outcomes, failures and unverified checks>\n' +
      '**Tools and external actions:** <important calls/results and side effects actually completed>\n' +
      '**Decisions:** <decision and WHY; include rejected alternatives only when useful>\n' +
      '**Live coordination:** <parent instructions, team messages, assigned work, pending handoffs>\n' +
      '**Memory handover:** <update_notes state, durable memory candidates/saves, evidence and dedupe status>\n' +
      '**Next actions:** <ordered, concrete next steps and blockers>'
  }
  // The owner's most recent REQUESTS, pinned separately and unconditionally.
  // `renderEvicted` is budget-bounded and a single turn can carry tens of
  // thousands of characters of tool output, so the actual user prompts — the most
  // important thing to carry across a compaction — could be crowded out entirely.
  // Extracting them into their own section guarantees the summary knows what the
  // owner last ASKED FOR, which is what the next turn has to continue.
  const recentUserPrompts = input.evicted
    .filter((m) => m.role === 'user' && (m.content ?? '').trim() && !m.toolResults?.length)
    .slice(-RECENT_USER_PROMPTS)
    .map((m) => `- ${(m.content ?? '').trim().replace(/\s+/g, ' ').slice(0, 600)}`)

  const user: ChatMessage = {
    role: 'user',
    content:
      (input.priorDigest.trim()
        ? `EARLIER SUMMARY (already condensed — fold this in, do not repeat verbatim):\n${input.priorDigest.trim()}\n\n`
        : '') +
      (recentUserPrompts.length > 0
        ? `THE OWNER'S MOST RECENT REQUESTS (verbatim, newest last — these MUST survive into the summary):\n${recentUserPrompts.join('\n')}\n\n`
        : '') +
      `RUNTIME MODEL: ${input.model || 'provider default (not resolved in this run)'}\n` +
      `RUNTIME REASONING EFFORT: ${input.reasoningEffort || 'provider default'}\n\n` +
      `TURNS BEING DROPPED (oldest → newest):\n${evictedText.trim() || '(none)'}`
  }

  let lastReason = 'the model returned no summary text'
  for (const effort of SUMMARY_EFFORTS) {
    if (signal.aborted) return { ok: false, reason: 'the turn was cancelled' }
    let text = ''
    let reasoningChars = 0
    let model: string | undefined
    let providerError: string | undefined
    // The summarizer's own token spend. Accumulated across the (at most two)
    // effort attempts, because every attempt is billed — the caller adds this to
    // the CUMULATIVE session totals so a compaction's cost is never invisible.
    const usage = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cachedTokens: 0, costUsd: 0, estimated: false }
    try {
      // Reduced effort (and, on the retry, none) so the output allowance is spent
      // on the SUMMARY rather than on thinking tokens — see SUMMARY_EFFORTS.
      // Always request the model's full maxOutputTokens so providers with a small
      // default cap (4k) never truncate the compaction summary mid-sentence.
      const maxOut = provider.maxOutputTokensFor?.(input.model)
      for await (const ev of provider.stream([system, user], [], signal, {
        ...(input.model ? { model: input.model } : {}),
        reasoningEffort: effort,
        requestMaxOutput: true,
        ...(maxOut && maxOut > 0 ? { maxTokens: maxOut } : {})
      })) {
        if (signal.aborted) return { ok: false, reason: 'the turn was cancelled' }
        if (ev.type === 'text' && ev.text) text += ev.text
        else if (ev.type === 'reasoning' && ev.text) reasoningChars += ev.text.length
        else if (ev.type === 'usage' && ev.usage) {
          if (ev.usage.model) model = ev.usage.model
          usage.inputTokens += ev.usage.inputTokens ?? 0
          usage.estimated ||= ev.usage.estimated === true
          usage.outputTokens += ev.usage.outputTokens ?? 0
          usage.reasoningTokens += ev.usage.reasoningTokens ?? 0
          usage.cachedTokens += ev.usage.cachedTokens ?? 0
          usage.costUsd += ev.usage.costUsd ?? 0
        } else if (ev.type === 'error') {
          providerError = ev.message ?? 'provider stream error'
          break
        }
      }
    } catch (err) {
      providerError = err instanceof Error ? err.message : String(err)
    }

    if (providerError) {
      lastReason = `provider error: ${providerError}`
      log.warn(`compaction summary provider error at effort=${effort} — ${providerError}`)
      // A provider-level failure will repeat identically at another effort, so
      // stop rather than burning a second call on the same error.
      break
    }

    const summary = text.trim()
    if (summary.length >= 8 && !/^i (?:cannot|can't|am unable)/i.test(summary)) {
      const spent = usage.inputTokens > 0 || usage.outputTokens > 0
      return { ok: true, summary, ...(model ? { model } : {}), ...(spent ? { usage } : {}) }
    }

    // Empty / refused. Record WHY so a permanently-degraded path is diagnosable,
    // then let the ladder try again with reasoning off.
    lastReason =
      summary.length === 0
        ? reasoningChars > 0
          ? `the model produced ${reasoningChars} chars of thinking but no summary text (effort=${effort})`
          : `the model returned an empty completion (effort=${effort})`
        : summary.length < 8
          ? `the model returned a ${summary.length}-char completion (effort=${effort})`
          : `the model declined to summarize (effort=${effort})`
    log.warn(`compaction summary unusable — ${lastReason}`)
  }

  return { ok: false, reason: lastReason }
}

/**
 * Context awareness — the AGENT's own view of its token budget.
 *
 * WHY THIS EXISTS
 * The context meter (`ContextMeter` / `ContextGauge`) is a HUMAN instrument: it
 * renders a percentage the owner watches. The model itself was told nothing —
 * no tool, no injected note, no number anywhere in the prompt. So an agent could
 * not budget its own tokens: it had no way to know a whole-file read would
 * consume 30k of a 700k budget, or that it was at 80% and two more large reads
 * would fold earlier turns into the digest. It found out only AFTER the fact,
 * via the binary `TRIM_NOTICE` ("history was trimmed").
 *
 * This module renders the missing half: a compact, factual statement of the
 * session's LIVE context position, in the same units and against the same
 * denominator the meter and the compaction trigger use (`contextTokens` over
 * `usableContext`, with the trigger at `compactionThreshold`). There is exactly
 * ONE arithmetic source — {@link contextFillPct} / the ledger — so the agent and
 * the owner can never be looking at different numbers.
 *
 * It is deliberately PURE (no Electron, no imports beyond the shared fill
 * arithmetic) so the Orchestrator can re-render it on every step and the tests
 * can pin the exact wording and maths.
 */

import { contextFillPct } from '@shared/contextFill'

/** The live position handed to {@link renderContextAwareness}. All token counts. */
export interface ContextAwarenessInput {
  /** Calibrated size of the whole live context (fixed overhead + retained history). */
  contextTokens: number
  /** The usable capacity the fill is measured against (window − reply reserve − margin). */
  usableContext: number
  /** Size at which compaction folds the oldest turns into the digest. */
  compactionThreshold: number
  /** The retained conversation alone (the half that compaction can shrink). */
  historyTokens: number
  /** History-side trigger — `compactionThreshold` minus the fixed overhead. */
  historyTrigger: number
  /** Compaction cycles already run in this session. */
  compactions: number
}

/** Tokens reserved for the rendered note so the reading never chases its own size. */
export const CONTEXT_NOTE_RESERVE_TOKENS = 200

/**
 * Compact token count an agent can reason with: 342_000 → "342k", 1_240_000 → "1.24M".
 * Deliberately lossy — precision is noise at this scale, and every extra digit
 * is paid for on every step.
 */
export function formatContextTokens(tokens: number): string {
  const n = Number.isFinite(tokens) && tokens > 0 ? Math.round(tokens) : 0
  if (n < 1_000) return String(n)
  if (n < 1_000_000) return `${Math.round(n / 1_000)}k`
  return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`
}

/**
 * Render the agent-facing context note. Returns '' when there is no usable
 * capacity yet (no window resolved), because a percentage against an invented
 * denominator would be worse than silence — the same rule the meter follows
 * when it shows "unknown".
 */
export function renderContextAwareness(input: ContextAwarenessInput): string {
  const usable = Number.isFinite(input.usableContext) && input.usableContext > 0 ? Math.floor(input.usableContext) : 0
  if (usable <= 0) return ''

  const context = Number.isFinite(input.contextTokens) && input.contextTokens > 0 ? Math.floor(input.contextTokens) : 0
  const pct = contextFillPct(context, usable)
  const threshold =
    Number.isFinite(input.compactionThreshold) && input.compactionThreshold > 0
      ? Math.floor(input.compactionThreshold)
      : 0
  const triggerPct = threshold > 0 ? contextFillPct(threshold, usable) : 0
  const headroom = Math.max(0, (threshold > 0 ? threshold : usable) - context)

  const lines: string[] = []
  lines.push(
    `CONTEXT AWARENESS (live runtime data, re-measured every step — not from the owner)\n` +
      `- Your context is ${formatContextTokens(context)} of ${formatContextTokens(usable)} usable tokens (${pct}%). ` +
      (threshold > 0
        ? `At ${formatContextTokens(threshold)} tokens (${triggerPct}%) compaction folds the oldest turns into the digest — you have about ${formatContextTokens(headroom)} tokens of headroom before that.`
        : `No compaction threshold is known for this model, so treat ${formatContextTokens(usable)} as the hard ceiling.`)
  )

  const history = Number.isFinite(input.historyTokens) && input.historyTokens > 0 ? Math.floor(input.historyTokens) : 0
  const historyTrigger =
    Number.isFinite(input.historyTrigger) && input.historyTrigger > 0 ? Math.floor(input.historyTrigger) : 0
  if (history > 0) {
    lines.push(
      `- The retained conversation is ${formatContextTokens(history)}${historyTrigger > 0 ? ` of its ${formatContextTokens(historyTrigger)} trigger` : ''}` +
        (input.compactions > 0 ? `, after ${input.compactions} compaction${input.compactions === 1 ? '' : 's'}` : '') +
        `. Text costs roughly 1 token per 3.1 characters of code (1 per 4 of prose), so a 1,000-line source file is about 12k tokens.`
    )
  }

  lines.push(
    `- Spend it deliberately: prefer targeted reads (offset/limit, search_files) over dumping a whole large file or directory, and put anything you must not lose into update_notes — a compaction can fold the turns that held it.`
  )

  return lines.join('\n')
}

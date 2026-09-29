/**
 * Pure arithmetic for the context-window FILL gauge.
 *
 * Lives in `shared/` (no Electron / no renderer imports) so the meter, the main
 * process and the tests can all compute the identical number — the same
 * "exported pure so everyone agrees" contract the budget math in
 * `agent/context/volatileBudget.ts` follows.
 */

/**
 * The USABLE input ceiling for the fill gauge: the compaction threshold when the
 * backend has reported one (clamped to the window), else the raw window.
 *
 * WHY THIS IS THE DENOMINATOR — a request never carries the whole window. The
 * reply allowance, the system prompt, the volatile memory blocks, the tool schemas
 * and a safety margin are all reserved BEFORE history is fitted, and compaction
 * fires at 85% of it. A bar drawn against the RAW window is therefore
 * mathematically unable to reach 100%: on a 1M-window model with a large tool
 * catalog it stalls in the mid-80s and then compaction fires, which reads as "the
 * 1M window is never hit / the meter is broken". Measured against this ceiling,
 * 100% means exactly "compaction fires now".
 */
export function usableContextWindow(contextWindow: number, compactionThreshold: number): number {
  const win = Number.isFinite(contextWindow) && contextWindow > 0 ? Math.floor(contextWindow) : 0
  if (win <= 0) return 0
  const threshold =
    Number.isFinite(compactionThreshold) && compactionThreshold > 0 ? Math.floor(compactionThreshold) : 0
  return threshold > 0 ? Math.min(threshold, win) : win
}

/** Fill percentage of `tokens` against a usable ceiling, clamped to 0..100. */
export function contextFillPct(tokens: number, usableWindow: number): number {
  if (!(Number.isFinite(usableWindow) && usableWindow > 0)) return 0
  const t = Number.isFinite(tokens) && tokens > 0 ? tokens : 0
  return Math.min(100, Math.max(0, Math.round((t / usableWindow) * 100)))
}

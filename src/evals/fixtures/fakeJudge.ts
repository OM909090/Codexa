/**
 * Offline fake judges for tests and dry runs.
 *
 * These NEVER make a network call. `makeFakeJudge` returns a judge that always
 * emits the given per-dimension scores (with placeholder evidence), so tests can
 * assert exact rubric math with no model and no API keys.
 */

import type { JudgeFn, JudgeInput, Judgment } from '../types'

/**
 * Build a deterministic judge that scores each requested dimension from a fixed
 * lookup. Dimensions absent from `scores` are scored 0.
 */
export function makeFakeJudge(scores: Record<string, number>, confidence = 0.9): JudgeFn {
  return async (_prompt: string, input: JudgeInput): Promise<Judgment> => ({
    dimensions: input.dimensions.map((d) => {
      const score = scores[d.key] ?? 0
      return {
        key: d.key,
        evidence: [`fake-judge: '${d.key}' scored ${score}`],
        score,
        reasoning: `deterministic fake judgment for '${d.key}'`
      }
    }),
    overallReasoning: 'deterministic fake judge (offline, no network)',
    confidence
  })
}

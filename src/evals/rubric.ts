/**
 * Multi-dimensional rubric scorer — stage 2 of the harness.
 *
 * Scores an output across independent dimensions (each 0..1) with relative
 * weights and per-dimension floors. The evaluation FAILS if ANY dimension is
 * below its floor, even when the weighted overall looks healthy — a single
 * aggregate number must never hide a dimension-specific failure (evaluation
 * skill, gotcha #5). Per-dimension detail is always reported alongside the
 * overall score.
 *
 * Pure and synchronous.
 */

import type { DimensionScore, RubricDimension, RubricResult, ScoredDimension } from './types'

/** A sensible default rubric for agent turns (callers may supply their own). */
export const DEFAULT_RUBRIC: RubricDimension[] = [
  { key: 'factual_accuracy', label: 'Factual accuracy', weight: 0.35, minScore: 0.7 },
  { key: 'completeness', label: 'Completeness', weight: 0.25, minScore: 0.6 },
  { key: 'tool_efficiency', label: 'Tool efficiency', weight: 0.15, minScore: 0.5 },
  { key: 'process_quality', label: 'Process quality', weight: 0.25, minScore: 0.6 }
]

export interface RubricOptions {
  /** Optional overall floor applied in addition to the per-dimension floors. */
  overallMin?: number
}

function clamp01(n: number): number {
  if (Number.isNaN(n)) return 0
  return n < 0 ? 0 : n > 1 ? 1 : n
}

/**
 * Compute a weighted, floored rubric result.
 *
 * - Missing scores count as 0 and record a failure.
 * - Out-of-range scores are clamped for the math but record a failure.
 * - `overall` = Σ(weightᵢ · scoreᵢ) / Σ(weightᵢ)  (weights are normalized).
 */
export function scoreRubric(
  dimensions: readonly RubricDimension[],
  scores: readonly DimensionScore[],
  options: RubricOptions = {}
): RubricResult {
  const failures: string[] = []

  if (dimensions.length === 0) {
    return { passed: false, overall: 0, dimensions: [], failures: ['no rubric dimensions defined'] }
  }

  const byKey = new Map<string, DimensionScore>()
  for (const s of scores) byKey.set(s.key, s)

  const totalWeight = dimensions.reduce((sum, d) => sum + (d.weight > 0 ? d.weight : 0), 0)
  if (totalWeight <= 0) {
    return { passed: false, overall: 0, dimensions: [], failures: ['rubric weights must sum to > 0'] }
  }

  let weightedSum = 0
  const scored: ScoredDimension[] = dimensions.map((d) => {
    const raw = byKey.get(d.key)
    let score = 0
    let belowFloor = false

    if (raw === undefined) {
      failures.push(`${d.key}: missing score`)
      belowFloor = true
    } else {
      if (typeof raw.score !== 'number' || Number.isNaN(raw.score) || raw.score < 0 || raw.score > 1) {
        failures.push(`${d.key}: score ${String(raw.score)} out of range [0,1]`)
      }
      score = clamp01(typeof raw.score === 'number' ? raw.score : 0)
      belowFloor = score < d.minScore
      if (belowFloor) failures.push(`${d.key}: ${score.toFixed(2)} below floor ${d.minScore.toFixed(2)}`)
    }

    const weight = d.weight > 0 ? d.weight : 0
    weightedSum += weight * score

    return {
      key: d.key,
      label: d.label,
      weight: weight / totalWeight,
      score,
      minScore: d.minScore,
      belowFloor,
      evidence: raw?.evidence,
      reasoning: raw?.reasoning
    }
  })

  const overall = weightedSum / totalWeight
  if (options.overallMin !== undefined && overall < options.overallMin) {
    failures.push(`overall ${overall.toFixed(2)} below overall floor ${options.overallMin.toFixed(2)}`)
  }

  return { passed: failures.length === 0, overall, dimensions: scored, failures }
}

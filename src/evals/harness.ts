/**
 * Evaluation harness — wires the three stages together in the correct order.
 *
 *   deterministic gates  →  (fail fast, skip judgment)
 *   ↓ ok
 *   judge (optional, injected)  →  dimension scores
 *   ↓
 *   multi-dimensional rubric  →  weighted overall + per-dimension floors
 *
 * The deterministic stage ALWAYS runs first. If it fails, the harness returns
 * immediately and NEVER invokes the judge — no tokens spent, no subjective score
 * on a structurally invalid artifact.
 *
 * Async only because an injected judge may be async; with no judge it is
 * effectively synchronous and fully offline.
 */

import { runDeterministicGates } from './deterministicGates'
import { runJudge } from './judge'
import { scoreRubric } from './rubric'
import type {
  DimensionScore,
  EvalReport,
  GateResult,
  JudgeFn,
  JudgeInput,
  RubricDimension,
  Judgment
} from './types'

export interface EvaluateParams {
  /** The agent output artifact (validated defensively as `unknown`). */
  output: unknown
  /** The rubric dimensions to score against. */
  rubric: RubricDimension[]
  /**
   * Dimension scores supplied directly (e.g. from human labels or a prior run).
   * Ignored when `judge` is provided.
   */
  dimensionScores?: DimensionScore[]
  /** An injected judge + its input. When present, it produces the dimension scores. */
  judge?: { fn: JudgeFn; input: JudgeInput }
  /** Optional overall floor, in addition to per-dimension floors. */
  overallMin?: number
  /** Optional id echoed back in the report (useful when batching cases). */
  caseId?: string
}

/** Evaluate one output end-to-end. Deterministic gates run first and can short-circuit. */
export async function evaluateOutput(params: EvaluateParams): Promise<EvalReport> {
  const gate: GateResult = runDeterministicGates(params.output)
  if (!gate.ok) {
    // Deterministic failure: stop here. The judge is intentionally never called.
    return { caseId: params.caseId, passed: false, stage: 'deterministic', gate }
  }

  let dimensionScores: DimensionScore[] = params.dimensionScores ?? []
  let judgment: Judgment | undefined
  if (params.judge) {
    try {
      const result = await runJudge(params.judge.fn, params.judge.input)
      judgment = result.judgment
      dimensionScores = result.dimensionScores
    } catch (err) {
      // An unusable judgment is a FAILED evaluation, not a crashed run.
      //
      // `runJudge` throws for exactly the right reasons — missing dimensions,
      // out-of-range scores, evidence-free verdicts, a judge sharing the agent's
      // model family. But letting that escape `evaluateOutput` means one bad
      // judgment aborts a whole batch, and the natural fix at the call site is a
      // `try/catch` that swallows it. Convert it here instead: the case fails, the
      // reason is recorded as a gate error so it appears in the report, and the
      // remaining cases still run.
      const message = err instanceof Error ? err.message : String(err)
      return {
        caseId: params.caseId,
        passed: false,
        stage: 'rubric',
        gate,
        rubric: {
          passed: false,
          overall: 0,
          dimensions: [],
          failures: [`judge produced an unusable judgment: ${message}`]
        }
      }
    }
  }

  const rubric = scoreRubric(params.rubric, dimensionScores, { overallMin: params.overallMin })
  return { caseId: params.caseId, passed: rubric.passed, stage: 'rubric', gate, rubric, judgment }
}

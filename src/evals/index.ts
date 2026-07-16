/**
 * Public surface of Codexa's offline evaluation harness.
 *
 * Typical usage (see integration notes in the task summary):
 *
 *   import { evaluateOutput, DEFAULT_RUBRIC } from '@/evals'
 *   const report = await evaluateOutput({
 *     output,                       // an AgentOutput-shaped artifact
 *     rubric: DEFAULT_RUBRIC,
 *     judge: { fn: myJudgeAdapter, input: judgeInput } // different model family!
 *   })
 *
 * With no `judge`, supply `dimensionScores` directly and the harness stays fully
 * synchronous/offline.
 */

// Types (data shapes only).
export type * from './types'

// Stage 1 — deterministic gates.
export { runDeterministicGates, isNonEmptyString, findDuplicateIds } from './deterministicGates'

// Stage 2 — rubric.
export { scoreRubric, DEFAULT_RUBRIC } from './rubric'
export type { RubricOptions } from './rubric'

// Stage 3 — LLM-as-judge scaffold.
export { buildJudgePrompt, validateJudgment, runJudge, assertDifferentModelFamily, JudgeError } from './judge'
export type { RunJudgeResult } from './judge'

// Pipeline.
export { evaluateOutput } from './harness'
export type { EvaluateParams } from './harness'

// Fixtures / offline judge.
export { makeFakeJudge } from './fixtures/fakeJudge'
export { REGRESSION_SET } from './fixtures/regressionSet'

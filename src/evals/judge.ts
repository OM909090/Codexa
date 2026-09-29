/**
 * LLM-as-judge scaffold — stage 3 of the harness (optional).
 *
 * This module builds a structured, evidence-first judge prompt and runs an
 * INJECTED judge function. It deliberately makes NO network calls: the model
 * adapter is provided by the caller, so tests run fully offline with a fake
 * judge and no API keys.
 *
 * Bias mitigation (advanced-evaluation skill):
 * - The judge MUST use a DIFFERENT model family than the agent under test.
 *   Models rate their own outputs higher (self-enhancement bias). Use
 *   {@link assertDifferentModelFamily} in wiring code where both are known.
 * - The prompt requires EVIDENCE BEFORE the score and explicitly instructs the
 *   judge to ignore response length/verbosity.
 */

import type {
  DimensionScore,
  JudgeDimensionVerdict,
  JudgeFn,
  JudgeInput,
  Judgment,
  RubricDimension
} from './types'

/** Thrown when an injected judge returns a structurally invalid judgment. */
export class JudgeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'JudgeError'
  }
}

/** Result of {@link runJudge}: the validated judgment plus rubric-ready scores. */
export interface RunJudgeResult {
  judgment: Judgment
  dimensionScores: DimensionScore[]
}

/**
 * Build the structured judge prompt. Evidence is requested BEFORE the score for
 * every dimension so the judgment is auditable and grounded, not a bare number.
 */
export function buildJudgePrompt(input: JudgeInput): string {
  const criteria = input.dimensions
    .map((d) => `- ${d.key} (${d.label}): score 0.0–1.0. List evidence from the response BEFORE giving the score.`)
    .join('\n')

  const groundTruth = input.groundTruth ? `\n## Ground Truth\n${input.groundTruth}\n` : ''

  return [
    'You are an expert evaluator. Judge the response strictly against the criteria below.',
    '',
    'Critical instructions:',
    '- Ground every score in specific evidence from the response.',
    '- Do NOT reward length or verbosity — a concise, correct answer earns full marks.',
    '- Do NOT credit facts that are not present in the response.',
    '',
    '## Task',
    input.task,
    groundTruth,
    '## Response To Evaluate',
    input.output,
    '',
    '## Criteria',
    criteria,
    '',
    '## Output Format',
    'Return JSON of shape:',
    '{ "dimensions": [{ "key": string, "evidence": string[], "score": number, "reasoning": string }],',
    '  "overallReasoning": string, "confidence": number }'
  ].join('\n')
}

/**
 * Structurally validate an untrusted judgment. Enforces: every requested
 * dimension is present, each score is in [0,1], and evidence is non-empty
 * (evidence-first). Throws {@link JudgeError} on any violation so a malformed
 * judgment cannot silently pass through to the rubric.
 */
export function validateJudgment(judgment: unknown, dimensions: readonly RubricDimension[]): Judgment {
  if (typeof judgment !== 'object' || judgment === null) {
    throw new JudgeError('judgment must be a non-null object')
  }
  const j = judgment as Record<string, unknown>

  if (!Array.isArray(j.dimensions)) {
    throw new JudgeError('judgment.dimensions must be an array')
  }
  if (typeof j.confidence !== 'number' || Number.isNaN(j.confidence) || j.confidence < 0 || j.confidence > 1) {
    throw new JudgeError('judgment.confidence must be a number in [0,1]')
  }

  const verdicts: JudgeDimensionVerdict[] = (j.dimensions as unknown[]).map((raw, i) => {
    if (typeof raw !== 'object' || raw === null) {
      throw new JudgeError(`dimensions[${i}] must be an object`)
    }
    const d = raw as Record<string, unknown>
    if (typeof d.key !== 'string' || d.key.length === 0) {
      throw new JudgeError(`dimensions[${i}].key must be a non-empty string`)
    }
    if (typeof d.score !== 'number' || Number.isNaN(d.score) || d.score < 0 || d.score > 1) {
      throw new JudgeError(`dimensions[${d.key}].score must be a number in [0,1]`)
    }
    if (!Array.isArray(d.evidence) || d.evidence.length === 0) {
      throw new JudgeError(`dimensions[${d.key}] must include non-empty evidence before the score`)
    }
    const evidence = (d.evidence as unknown[]).filter((e): e is string => typeof e === 'string')
    if (evidence.length === 0) {
      throw new JudgeError(`dimensions[${d.key}].evidence must contain strings`)
    }
    return {
      key: d.key,
      score: d.score,
      evidence,
      reasoning: typeof d.reasoning === 'string' ? d.reasoning : ''
    }
  })

  const provided = new Set(verdicts.map((v) => v.key))
  const missing = dimensions.filter((d) => !provided.has(d.key)).map((d) => d.key)
  if (missing.length > 0) {
    throw new JudgeError(`judgment is missing required dimensions: ${missing.join(', ')}`)
  }

  return {
    dimensions: verdicts,
    overallReasoning: typeof j.overallReasoning === 'string' ? j.overallReasoning : '',
    confidence: j.confidence
  }
}

/**
 * Execute an injected judge offline and map its judgment to rubric-ready
 * {@link DimensionScore}s. Never performs I/O itself — `judge` is the caller's
 * adapter.
 */
export async function runJudge(judge: JudgeFn, input: JudgeInput): Promise<RunJudgeResult> {
  // ENFORCED here, not merely offered as a helper. `assertDifferentModelFamily`
  // had zero call sites, so the bias guard the module documents as mandatory was
  // never applied to an actual run — a pipeline could score Claude output with
  // Claude and the harness would report the inflated numbers as measurements.
  // Only enforced when BOTH families are known; an unlabelled run is unchanged.
  if (input.agentModelFamily && input.judgeModelFamily) {
    assertDifferentModelFamily(input.agentModelFamily, input.judgeModelFamily)
  }
  const prompt = buildJudgePrompt(input)
  const raw = await judge(prompt, input)
  const judgment = validateJudgment(raw, input.dimensions)
  const dimensionScores: DimensionScore[] = judgment.dimensions.map((v) => ({
    key: v.key,
    score: v.score,
    evidence: v.evidence,
    reasoning: v.reasoning
  }))
  return { judgment, dimensionScores }
}

/**
 * Guard against self-enhancement bias: the judge model family MUST differ from
 * the agent-under-test model family. Call this in wiring code where both are
 * known (comparison is case-insensitive, whitespace-trimmed).
 */
export function assertDifferentModelFamily(agentFamily: string, judgeFamily: string): void {
  if (agentFamily.trim().toLowerCase() === judgeFamily.trim().toLowerCase()) {
    throw new JudgeError(
      `judge model family "${judgeFamily}" must differ from agent model family "${agentFamily}" ` +
        '(self-enhancement bias: a model rates its own outputs higher)'
    )
  }
}

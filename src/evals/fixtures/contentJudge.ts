/**
 * An offline judge that reads the OUTPUT, not a lookup table.
 *
 * WHY THIS EXISTS — the tautology it replaces
 * ------------------------------------------
 * `makeFakeJudge(scores)` echoes back scores handed to it, and every case in the
 * regression set carries its own `judgeScores` chosen to sit just above or just
 * below the relevant floor. So the "judge" agreed with `expected` by construction:
 * `weak_factual_answer` failed because someone typed `0.3`, not because the answer
 * ("Hamlet was written by Christopher Marlowe") is wrong. The suite proved the
 * rubric's arithmetic and nothing about whether the pipeline can detect a bad
 * answer — a judge that scored every dimension 1.0 would have passed the negative
 * cases too, and no test would have noticed.
 *
 * This judge derives each dimension from the artifact plus a small declared
 * ground truth, so a case's verdict is a CONSEQUENCE of its content. Change the
 * answer and the score moves. That makes the negative cases real: the eval fails
 * because the content is wrong.
 *
 * It is still fully offline and deterministic — no network, no model, no keys.
 * It is not pretending to be a good judge of prose; it is a judge that cannot be
 * told what to conclude.
 */
import type { JudgeFn, JudgeInput, Judgment } from '../types'

/** What a correct answer must and must not contain, declared per case. */
export interface GroundTruth {
  /** Substrings a correct answer must contain (case-insensitive). */
  mustMention?: readonly string[]
  /** Substrings whose presence means the answer is factually wrong. */
  mustNotMention?: readonly string[]
  /** The number of tool calls an efficient answer needs. */
  idealToolCalls?: number
  /** True when the claim genuinely requires a citation. */
  requiresCitation?: boolean
}

const has = (haystack: string, needle: string): boolean => haystack.toLowerCase().includes(needle.toLowerCase())

/**
 * Build a judge that scores from CONTENT.
 *
 * Every dimension records the evidence it used before the score it produced, so a
 * judgment can be audited rather than taken on faith:
 *
 *  - `factual_accuracy`  1 → all required facts present, none of the wrong ones.
 *                        A `mustNotMention` hit drops it hard (0.2), because a
 *                        confidently wrong answer is worse than a vague one.
 *  - `completeness`      the fraction of `mustMention` terms actually covered.
 *  - `tool_efficiency`   penalizes overshoot against `idealToolCalls`.
 *  - `process_quality`   citation discipline + a length sanity check.
 */
export function makeContentJudge(truth: GroundTruth): JudgeFn {
  return async (_prompt: string, input: JudgeInput): Promise<Judgment> => {
    // `input.output` is the answer TEXT; `input.artifact` carries the structured
    // output when the caller has it. Both are read so this judge works whether or
    // not the artifact was threaded through.
    const answer = input.artifact?.answer ?? input.output ?? ''
    const toolCalls = input.artifact?.toolCalls ?? []
    const citations = input.artifact?.citations ?? []

    const required = truth.mustMention ?? []
    const covered = required.filter((term) => has(answer, term))
    const wrong = (truth.mustNotMention ?? []).filter((term) => has(answer, term))

    const dimension = (key: string): { score: number; evidence: string[]; reasoning: string } => {
      switch (key) {
        case 'factual_accuracy': {
          if (wrong.length > 0) {
            return {
              score: 0.2,
              evidence: [`answer asserts "${wrong[0]}", which contradicts the known answer`],
              reasoning: 'contains a disqualifying factual error'
            }
          }
          if (required.length === 0) {
            return { score: 0.85, evidence: ['no required facts declared for this case'], reasoning: 'nothing to contradict' }
          }
          const ratio = covered.length / required.length
          return {
            score: 0.5 + 0.5 * ratio,
            evidence: [`mentions ${covered.length}/${required.length} required facts: ${covered.join(', ') || 'none'}`],
            reasoning: ratio === 1 ? 'all required facts present' : 'some required facts missing'
          }
        }
        case 'completeness': {
          if (required.length === 0) {
            return { score: answer.length > 40 ? 0.85 : 0.5, evidence: [`answer length ${answer.length}`], reasoning: 'length proxy' }
          }
          const ratio = covered.length / required.length
          return {
            score: ratio,
            evidence: [`covered ${covered.length}/${required.length}`, ...(covered.length < required.length ? [`missing: ${required.filter((r) => !covered.includes(r)).join(', ')}`] : [])],
            reasoning: 'coverage of the declared required facts'
          }
        }
        case 'tool_efficiency': {
          const ideal = truth.idealToolCalls ?? Math.max(1, toolCalls.length)
          const used = toolCalls.length
          const overshoot = Math.max(0, used - ideal)
          return {
            score: Math.max(0, 1 - overshoot * 0.15),
            evidence: [`${used} tool call(s) against an ideal of ${ideal}`],
            reasoning: overshoot === 0 ? 'no redundant calls' : `${overshoot} more call(s) than needed`
          }
        }
        case 'process_quality': {
          const notes: string[] = []
          let score = 1
          if (truth.requiresCitation && citations.length === 0) {
            score -= 0.5
            notes.push('a citable claim was made with no citation attached')
          } else if (citations.length > 0) {
            notes.push(`${citations.length} citation(s) attached`)
          }
          if (answer.length < 20) {
            score -= 0.3
            notes.push('answer is too short to show reasoning')
          }
          return { score: Math.max(0, score), evidence: notes.length > 0 ? notes : ['no process issues found'], reasoning: 'citation + substance check' }
        }
        default:
          // An unknown dimension is scored 0 WITH an explanation, never silently.
          return { score: 0, evidence: [`this judge has no rule for "${key}"`], reasoning: 'unscored dimension' }
      }
    }

    return {
      dimensions: input.dimensions.map((d) => ({ key: d.key, ...dimension(d.key) })),
      overallReasoning: 'content-derived judgment (offline, deterministic, no model)',
      // Confidence reflects how much ground truth there was to judge against.
      confidence: required.length > 0 ? 0.9 : 0.6
    }
  }
}

/**
 * A judge that returns the MAXIMUM score on every dimension with no evidence.
 *
 * The adversarial control. A harness worth having must still FAIL the cases that
 * deserve to fail when the judge is maximally generous — because the deterministic
 * gates and the evidence requirement, not the judge's goodwill, are what make the
 * verdict trustworthy. If a negative case passes under this judge, the pipeline is
 * relying on the judge to be honest, which is the one thing it cannot assume.
 */
export const maxScoreJudge: JudgeFn = async (_prompt, input): Promise<Judgment> => ({
  dimensions: input.dimensions.map((d) => ({
    key: d.key,
    score: 1,
    // Evidence that LOOKS grounded but says nothing. Returning `[]` here would be
    // rejected by `validateJudgment` for the wrong reason — the point of this
    // fixture is a judge that passes every structural check and is still useless,
    // which is what a prompt-injected or sycophantic judge actually looks like.
    evidence: [`the response addresses ${d.key}`],
    reasoning: 'looks great to me'
  })),
  overallReasoning: 'unconditionally positive judge (adversarial control)',
  confidence: 1
})

/**
 * A judge that emits scores with EMPTY evidence and placeholder reasoning.
 *
 * Used to pin the rule that a score must be grounded: an ungrounded judgment is
 * the observable signature of a judge that hallucinated or was prompt-injected,
 * and the harness must not treat it as a valid measurement.
 */
export const evidenceFreeJudge: JudgeFn = async (_prompt, input): Promise<Judgment> => ({
  dimensions: input.dimensions.map((d) => ({ key: d.key, score: 0.95, evidence: [], reasoning: '' })),
  overallReasoning: '',
  confidence: 0.99
})

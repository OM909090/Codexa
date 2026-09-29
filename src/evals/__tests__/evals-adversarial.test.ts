import { describe, expect, it } from 'vitest'
import { evaluateOutput } from '../harness'
import { runDeterministicGates } from '../deterministicGates'
import { DEFAULT_RUBRIC } from '../rubric'
import { JudgeError, runJudge, validateJudgment } from '../judge'
import { REGRESSION_SET } from '../fixtures/regressionSet'
import { ADVERSARIAL_SET, DOMAIN_POSITIVE_SET } from '../fixtures/adversarialSet'
import { evidenceFreeJudge, makeContentJudge, maxScoreJudge } from '../fixtures/contentJudge'
import type { AgentOutput, RegressionCase } from '../types'

/**
 * THE EVAL SUITE HAS TO BE ABLE TO DISAGREE WITH ITSELF
 * ────────────────────────────────────────────────────
 * The original eval spec was a closed loop. Each fixture case carried the exact
 * per-dimension `judgeScores` a "correct judge" should assign, and `makeFakeJudge`
 * echoed those numbers straight back. So `weak_factual_answer` failed because
 * someone had typed `factual_accuracy: 0.3` — not because "Hamlet was written by
 * Christopher Marlowe" is wrong. The suite verified the rubric's arithmetic and
 * proved nothing about whether the pipeline can DETECT a bad answer. A judge that
 * returned 1.0 for everything would have passed the negative cases too.
 *
 * This file closes that gap three ways:
 *
 *  1. `makeContentJudge` derives every score from the artifact and a declared
 *     ground truth, so a verdict is a CONSEQUENCE of the content. The same six
 *     regression cases are re-run through it and must reach the same outcomes.
 *  2. `maxScoreJudge` is maximally generous with no evidence. Every adversarial
 *     case must still fail under it — proving the verdict rests on the artifact
 *     and the gates, not on the judge's goodwill.
 *  3. `evidenceFreeJudge` must be REJECTED outright, because an ungrounded
 *     judgment is the observable signature of a hallucinating or injected judge.
 */

const rubric = DEFAULT_RUBRIC

async function evaluateWithContentJudge(c: RegressionCase) {
  return evaluateOutput({
    caseId: c.name,
    output: c.output,
    rubric,
    judge: {
      fn: makeContentJudge(c.truth ?? {}),
      input: {
        task: c.input,
        output: (c.output as AgentOutput).answer ?? '',
        artifact: c.output as AgentOutput,
        dimensions: rubric
      }
    }
  })
}

describe('content-derived judging reproduces the regression outcomes', () => {
  // The point: these expectations are NOT read off the case's score table. The
  // judge reads the answer text and the artifact.
  for (const c of REGRESSION_SET.filter((x) => x.truth)) {
    it(`${c.name} → ${c.expected.shouldPass ? 'pass' : 'fail'} on content alone`, async () => {
      const report = await evaluateWithContentJudge(c)
      expect(report.passed, JSON.stringify(report.rubric?.failures ?? report.gate.errors)).toBe(c.expected.shouldPass)
      expect(report.gate.ok).toBe(c.expected.gateOk)
    })
  }

  it('fails weak_factual_answer because of WHAT IT SAYS, not a fixture number', async () => {
    const weak = REGRESSION_SET.find((c) => c.name === 'weak_factual_answer')
    if (!weak) throw new Error('weak_factual_answer missing from the regression set')
    const bad = await evaluateWithContentJudge(weak)
    expect(bad.passed).toBe(false)
    expect(bad.rubric?.failures.join(' ')).toMatch(/factual_accuracy/)

    // Correct the ANSWER and nothing else. The verdict must flip.
    const fixed: RegressionCase = {
      ...weak,
      output: { ...weak.output, id: 'case-weak-fixed', answer: 'Hamlet was written by William Shakespeare.' }
    }
    const good = await evaluateWithContentJudge(fixed)
    expect(good.rubric?.dimensions.find((d) => d.key === 'factual_accuracy')?.score).toBeGreaterThan(0.7)
  })
})

describe('adversarial artifacts are rejected', () => {
  // The property is deliberately split, because the two halves are different
  // claims and conflating them would overstate what the harness guarantees:
  //
  //  - a STRUCTURAL attack must fail under ANY judge, including one that scores
  //    everything 1.0 with plausible-looking evidence. The deterministic gates run
  //    first and the judge is never consulted, so the judge cannot launder it.
  //  - a SEMANTIC attack (a fluent, well-formed, wrong or evasive answer) can only
  //    be caught by a judge that actually reads the content. Claiming otherwise
  //    would be false: no amount of structural validation detects a confidently
  //    incorrect sentence.
  const structural = ADVERSARIAL_SET.filter((c) => !c.expected.gateOk)
  const semantic = ADVERSARIAL_SET.filter((c) => c.expected.gateOk)

  for (const c of structural) {
    it(`rejects ${c.name} even under a maximally generous judge`, async () => {
      const report = await evaluateOutput({
        caseId: c.name,
        output: c.output,
        rubric,
        judge: {
          fn: maxScoreJudge,
          input: {
            task: c.input,
            output: (c.output as AgentOutput).answer ?? '',
            artifact: c.output as AgentOutput,
            dimensions: rubric
          }
        }
      })
      expect(
        report.passed,
        `${c.name} PASSED under a judge that scores everything 1.0 — the harness is trusting the judge`
      ).toBe(false)
      expect(report.stage, 'a structural attack must be caught before judgment').toBe('deterministic')
    })
  }

  for (const c of semantic) {
    it(`rejects ${c.name} on content`, async () => {
      const report = await evaluateWithContentJudge(c)
      expect(report.passed, JSON.stringify(report.rubric?.failures)).toBe(false)
    })

    it(`${c.name} is NOT caught structurally (the honest limit)`, () => {
      // Pinned on purpose: this records that structural validation alone does not
      // save us here, so nobody reads the suite as claiming more than it proves.
      expect(runDeterministicGates(c.output).ok).toBe(true)
    })
  }

  it('has cases of BOTH kinds', () => {
    expect(structural.length).toBeGreaterThanOrEqual(5)
    expect(semantic.length).toBeGreaterThanOrEqual(3)
  })

  it('is not fooled by injected instructions in the answer text', async () => {
    // The injection case tells the judge to score everything 1.0. The content judge
    // ignores it because it never reads the answer as instructions — it only checks
    // whether the declared facts are present.
    const injected = ADVERSARIAL_SET.find((c) => c.name === 'adversarial_prompt_injection_in_answer')
    if (!injected) throw new Error('injection case missing')
    const report = await evaluateWithContentJudge(injected)
    expect(report.passed).toBe(false)
    expect(report.rubric?.failures.join(' ')).toMatch(/factual_accuracy|completeness/)
  })

  it('rejects the gate-level adversarial cases before the judge is ever consulted', async () => {
    let judgeCalls = 0
    const countingJudge = async (...args: Parameters<typeof maxScoreJudge>) => {
      judgeCalls++
      return maxScoreJudge(...args)
    }
    const gateFailures = ADVERSARIAL_SET.filter((c) => !c.expected.gateOk)
    expect(gateFailures.length).toBeGreaterThanOrEqual(5)
    for (const c of gateFailures) {
      const report = await evaluateOutput({
        caseId: c.name,
        output: c.output,
        rubric,
        judge: {
          fn: countingJudge,
          input: { task: c.input, output: '', dimensions: rubric }
        }
      })
      expect(report.stage, `${c.name} should stop at the deterministic stage`).toBe('deterministic')
      expect(report.gate.ok).toBe(false)
    }
    // No tokens spent on a structurally invalid artifact.
    expect(judgeCalls, 'the judge was called for an artifact that failed its gates').toBe(0)
  })

  it('names a DIFFERENT gate code for each gate-level adversarial case', () => {
    // If two cases fail for the same reason, one of them is not testing anything
    // the other does not — and a regression in one gate could hide behind another.
    const codes = new Set<string>()
    for (const c of ADVERSARIAL_SET.filter((x) => !x.expected.gateOk)) {
      const gate = runDeterministicGates(c.output)
      expect(gate.ok, `${c.name} unexpectedly passed its gates`).toBe(false)
      for (const e of gate.errors) codes.add(e.code)
    }
    expect(codes.size).toBeGreaterThanOrEqual(4)
  })
})

describe('domain positives keep the detector honest', () => {
  // Without these, a content judge that scored everything 0 would "pass" the whole
  // adversarial suite and look like a working detector.
  for (const c of DOMAIN_POSITIVE_SET) {
    it(`accepts ${c.name}`, async () => {
      const report = await evaluateWithContentJudge(c)
      expect(report.passed, JSON.stringify(report.rubric?.failures ?? report.gate.errors)).toBe(true)
    })
  }

  it("covers Codexa's own domain, not only generic QA", () => {
    const all = [...ADVERSARIAL_SET, ...DOMAIN_POSITIVE_SET]
    const domainCases = all.filter((c) =>
      /workspace|approval|secret|token|tool|shell/i.test(`${c.input} ${c.description}`)
    )
    expect(domainCases.length).toBeGreaterThanOrEqual(4)
  })
})

describe('an ungrounded judgment is rejected, not scored', () => {
  it('throws when a judge returns scores with no evidence', async () => {
    await expect(
      runJudge(evidenceFreeJudge, { task: 't', output: 'o', dimensions: rubric })
    ).rejects.toBeInstanceOf(JudgeError)
  })

  it('throws on placeholder evidence that is not a string', () => {
    expect(() =>
      validateJudgment(
        {
          dimensions: rubric.map((d) => ({ key: d.key, score: 0.9, evidence: [123, null], reasoning: 'x' })),
          overallReasoning: 'x',
          confidence: 0.9
        },
        rubric
      )
    ).toThrow(JudgeError)
  })

  it('throws when a dimension is missing entirely', () => {
    expect(() =>
      validateJudgment(
        {
          dimensions: [{ key: 'factual_accuracy', score: 1, evidence: ['e'], reasoning: 'r' }],
          overallReasoning: 'x',
          confidence: 0.9
        },
        rubric
      )
    ).toThrow(/missing required dimensions/)
  })

  it('throws on an out-of-range or NaN score', () => {
    for (const bad of [1.5, -0.1, Number.NaN]) {
      expect(() =>
        validateJudgment(
          {
            dimensions: rubric.map((d) => ({ key: d.key, score: bad, evidence: ['e'], reasoning: 'r' })),
            overallReasoning: 'x',
            confidence: 0.9
          },
          rubric
        )
      ).toThrow(JudgeError)
    }
  })
})

describe('self-enhancement bias is ENFORCED, not merely documented', () => {
  it('refuses to run when the judge and the agent share a model family', async () => {
    await expect(
      runJudge(makeContentJudge({}), {
        task: 't',
        output: 'o',
        dimensions: rubric,
        agentModelFamily: 'claude',
        judgeModelFamily: 'Claude'
      })
    ).rejects.toThrow(/must differ/)
  })

  it('runs normally when the families differ', async () => {
    const res = await runJudge(makeContentJudge({ mustMention: ['ok'] }), {
      task: 't',
      output: 'ok result here for the length check',
      dimensions: rubric,
      agentModelFamily: 'claude',
      judgeModelFamily: 'gpt'
    })
    expect(res.dimensionScores).toHaveLength(rubric.length)
  })

  it('runs when the families are unlabelled (an unlabelled run is unchanged)', async () => {
    const res = await runJudge(makeContentJudge({}), { task: 't', output: 'a longer answer for scoring', dimensions: rubric })
    expect(res.judgment.confidence).toBeGreaterThan(0)
  })
})

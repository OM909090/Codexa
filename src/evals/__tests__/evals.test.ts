/**
 * Offline evaluation-harness spec. Exercises the deterministic gates and rubric
 * math directly, and the full pipeline with a FAKE judge. No network, no API
 * keys — everything here runs deterministically.
 */

import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_RUBRIC,
  JudgeError,
  REGRESSION_SET,
  assertDifferentModelFamily,
  buildJudgePrompt,
  evaluateOutput,
  findDuplicateIds,
  isNonEmptyString,
  makeFakeJudge,
  runDeterministicGates,
  runJudge,
  scoreRubric,
  validateJudgment,
  type AgentOutput,
  type DimensionScore,
  type JudgeInput,
  type RubricDimension
} from '../index'

// ── Stage 1: deterministic gates ────────────────────────────────────────────
describe('deterministic gates', () => {
  const good: AgentOutput = {
    id: 'out-1',
    answer: 'A clear, complete answer.',
    toolCalls: [{ id: 't1', name: 'search' }],
    citations: [{ id: 'c1', source: 'https://example.org' }],
    steps: 2
  }

  it('passes a well-formed output', () => {
    const res = runDeterministicGates(good)
    expect(res.ok).toBe(true)
    expect(res.errors).toHaveLength(0)
  })

  it('rejects a non-object', () => {
    const res = runDeterministicGates(null)
    expect(res.ok).toBe(false)
    expect(res.errors[0]?.code).toBe('not_an_object')
  })

  it('requires a non-empty id', () => {
    const res = runDeterministicGates({ ...good, id: '' })
    expect(res.ok).toBe(false)
    expect(res.errors.some((e) => e.field === 'id')).toBe(true)
  })

  it('rejects a badly formatted id', () => {
    const res = runDeterministicGates({ ...good, id: 'has spaces' })
    expect(res.ok).toBe(false)
    expect(res.errors.some((e) => e.code === 'bad_format')).toBe(true)
  })

  it('requires a non-empty answer', () => {
    const res = runDeterministicGates({ ...good, answer: '   ' })
    expect(res.ok).toBe(false)
    expect(res.errors.some((e) => e.field === 'answer')).toBe(true)
  })

  it('fails on duplicate tool-call ids', () => {
    const res = runDeterministicGates({
      ...good,
      toolCalls: [
        { id: 'dup', name: 'a' },
        { id: 'dup', name: 'b' }
      ]
    })
    expect(res.ok).toBe(false)
    expect(res.errors.some((e) => e.code === 'duplicate_ids' && e.field === 'toolCalls')).toBe(true)
  })

  it('fails on duplicate citation ids', () => {
    const res = runDeterministicGates({
      ...good,
      citations: [
        { id: 'dup', source: 'x' },
        { id: 'dup', source: 'y' }
      ]
    })
    expect(res.ok).toBe(false)
    expect(res.errors.some((e) => e.code === 'duplicate_ids' && e.field === 'citations')).toBe(true)
  })

  it('rejects a non-array toolCalls field', () => {
    const res = runDeterministicGates({ ...good, toolCalls: 'nope' })
    expect(res.ok).toBe(false)
    expect(res.errors.some((e) => e.field === 'toolCalls' && e.code === 'bad_type')).toBe(true)
  })

  it('rejects a negative steps count', () => {
    const res = runDeterministicGates({ ...good, steps: -1 })
    expect(res.ok).toBe(false)
    expect(res.errors.some((e) => e.field === 'steps')).toBe(true)
  })

  it('collects multiple failures at once', () => {
    const res = runDeterministicGates({ id: '', answer: '' })
    expect(res.ok).toBe(false)
    expect(res.errors.length).toBeGreaterThanOrEqual(2)
  })

  it('helper: findDuplicateIds', () => {
    expect(findDuplicateIds(['a', 'b', 'a', 'c', 'c'])).toEqual(['a', 'c'])
    expect(findDuplicateIds(['a', 'b'])).toEqual([])
  })

  it('helper: isNonEmptyString', () => {
    expect(isNonEmptyString('x')).toBe(true)
    expect(isNonEmptyString('  ')).toBe(false)
    expect(isNonEmptyString(42)).toBe(false)
  })
})

// ── Stage 2: rubric math ────────────────────────────────────────────────────
describe('rubric scorer', () => {
  it('computes a weight-normalized overall', () => {
    const rubric: RubricDimension[] = [
      { key: 'a', label: 'A', weight: 1, minScore: 0 },
      { key: 'b', label: 'B', weight: 3, minScore: 0 }
    ]
    const scores: DimensionScore[] = [
      { key: 'a', score: 0.5 },
      { key: 'b', score: 1.0 }
    ]
    const res = scoreRubric(rubric, scores)
    // (1*0.5 + 3*1.0) / 4 = 0.875
    expect(res.overall).toBeCloseTo(0.875, 6)
    expect(res.passed).toBe(true)
    const weightSum = res.dimensions.reduce((s, d) => s + d.weight, 0)
    expect(weightSum).toBeCloseTo(1, 6)
  })

  it('fails when one dimension is below its floor even if overall is high', () => {
    const rubric: RubricDimension[] = [
      { key: 'x', label: 'X', weight: 9, minScore: 0 },
      { key: 'y', label: 'Y', weight: 1, minScore: 0.8 }
    ]
    const res = scoreRubric(rubric, [
      { key: 'x', score: 1 },
      { key: 'y', score: 0.1 }
    ])
    expect(res.overall).toBeCloseTo(0.91, 6) // high overall
    expect(res.passed).toBe(false) // …but y is below its floor
    expect(res.dimensions.find((d) => d.key === 'y')?.belowFloor).toBe(true)
    expect(res.failures.some((f) => f.includes('below floor'))).toBe(true)
  })

  it('fails on a missing dimension score', () => {
    const res = scoreRubric([{ key: 'a', label: 'A', weight: 1, minScore: 0 }], [])
    expect(res.passed).toBe(false)
    expect(res.failures.some((f) => f.includes('missing'))).toBe(true)
  })

  it('clamps and fails on an out-of-range score', () => {
    const res = scoreRubric([{ key: 'a', label: 'A', weight: 1, minScore: 0 }], [{ key: 'a', score: 1.5 }])
    expect(res.passed).toBe(false)
    expect(res.dimensions[0]?.score).toBe(1) // clamped for the math
    expect(res.failures.some((f) => f.includes('out of range'))).toBe(true)
  })

  it('respects an optional overall floor', () => {
    const res = scoreRubric([{ key: 'a', label: 'A', weight: 1, minScore: 0 }], [{ key: 'a', score: 0.6 }], {
      overallMin: 0.7
    })
    expect(res.passed).toBe(false)
    expect(res.failures.some((f) => f.includes('overall'))).toBe(true)
  })

  it('fails when no dimensions are defined', () => {
    expect(scoreRubric([], []).passed).toBe(false)
  })
})

// ── Stage 3: LLM-as-judge scaffold (fake, offline) ──────────────────────────
describe('judge scaffold', () => {
  const input: JudgeInput = { task: 'Explain photosynthesis', output: 'Plants convert light to energy.', dimensions: DEFAULT_RUBRIC }

  it('builds an evidence-first, length-neutral prompt', () => {
    const prompt = buildJudgePrompt(input)
    expect(prompt).toContain('Explain photosynthesis')
    expect(prompt).toContain('factual_accuracy')
    expect(prompt.toLowerCase()).toContain('evidence')
    expect(prompt).toContain('Do NOT reward length')
  })

  it('runs an injected fake judge and maps to rubric scores', async () => {
    const judge = makeFakeJudge({ factual_accuracy: 0.9, completeness: 0.8, tool_efficiency: 0.7, process_quality: 0.6 })
    const { judgment, dimensionScores } = await runJudge(judge, input)
    expect(dimensionScores).toHaveLength(4)
    const fa = dimensionScores.find((d) => d.key === 'factual_accuracy')
    expect(fa?.score).toBe(0.9)
    expect((fa?.evidence?.length ?? 0)).toBeGreaterThan(0) // evidence present
    expect(judgment.confidence).toBe(0.9)
  })

  it('rejects a judgment missing a required dimension', () => {
    const bad = {
      dimensions: [{ key: 'factual_accuracy', evidence: ['e'], score: 0.9, reasoning: '' }],
      overallReasoning: '',
      confidence: 0.9
    }
    expect(() => validateJudgment(bad, DEFAULT_RUBRIC)).toThrow(JudgeError)
    expect(() => validateJudgment(bad, DEFAULT_RUBRIC)).toThrow(/missing/)
  })

  it('rejects a judgment with empty evidence (evidence-first)', () => {
    const single: RubricDimension[] = [{ key: 'a', label: 'A', weight: 1, minScore: 0 }]
    const bad = { dimensions: [{ key: 'a', evidence: [], score: 0.5, reasoning: '' }], overallReasoning: '', confidence: 0.5 }
    expect(() => validateJudgment(bad, single)).toThrow('evidence')
  })

  it('rejects an out-of-range dimension score', () => {
    const single: RubricDimension[] = [{ key: 'a', label: 'A', weight: 1, minScore: 0 }]
    const bad = { dimensions: [{ key: 'a', evidence: ['e'], score: 2, reasoning: '' }], overallReasoning: '', confidence: 0.5 }
    expect(() => validateJudgment(bad, single)).toThrow('[0,1]')
  })

  it('rejects a bad confidence value', () => {
    const single: RubricDimension[] = [{ key: 'a', label: 'A', weight: 1, minScore: 0 }]
    const bad = { dimensions: [{ key: 'a', evidence: ['e'], score: 0.5, reasoning: '' }], overallReasoning: '', confidence: 2 }
    expect(() => validateJudgment(bad, single)).toThrow('confidence')
  })

  it('guards against self-enhancement bias (same model family)', () => {
    expect(() => assertDifferentModelFamily('claude', 'Claude')).toThrow(JudgeError)
    expect(() => assertDifferentModelFamily('claude', 'gpt-4o')).not.toThrow()
  })
})

// ── Pipeline: deterministic-first ordering ──────────────────────────────────
describe('evaluateOutput pipeline', () => {
  it('short-circuits on a deterministic failure and NEVER calls the judge', async () => {
    const judgeSpy = vi.fn(makeFakeJudge({ factual_accuracy: 1, completeness: 1, tool_efficiency: 1, process_quality: 1 }))
    const report = await evaluateOutput({
      output: { id: 'x', answer: '' }, // empty answer → gate fails
      rubric: DEFAULT_RUBRIC,
      judge: { fn: judgeSpy, input: { task: 't', output: '', dimensions: DEFAULT_RUBRIC } }
    })
    expect(report.passed).toBe(false)
    expect(report.stage).toBe('deterministic')
    expect(report.rubric).toBeUndefined()
    expect(judgeSpy).not.toHaveBeenCalled()
  })

  it('passes a good output through gates + rubric with a fake judge', async () => {
    const output: AgentOutput = {
      id: 'ok-1',
      answer: 'A complete and correct answer.',
      toolCalls: [{ id: 't1', name: 'search' }],
      citations: [{ id: 'c1', source: 's' }],
      steps: 2
    }
    const report = await evaluateOutput({
      output,
      rubric: DEFAULT_RUBRIC,
      judge: {
        fn: makeFakeJudge({ factual_accuracy: 0.9, completeness: 0.85, tool_efficiency: 0.9, process_quality: 0.85 }),
        input: { task: 't', output: output.answer, dimensions: DEFAULT_RUBRIC }
      }
    })
    expect(report.stage).toBe('rubric')
    expect(report.passed).toBe(true)
    expect(report.judgment).toBeDefined()
    expect(report.rubric?.dimensions).toHaveLength(4)
  })

  it('supports supplying dimension scores directly (no judge, fully sync path)', async () => {
    const report = await evaluateOutput({
      output: { id: 'ok-2', answer: 'answer' },
      rubric: DEFAULT_RUBRIC,
      dimensionScores: [
        { key: 'factual_accuracy', score: 0.9 },
        { key: 'completeness', score: 0.8 },
        { key: 'tool_efficiency', score: 0.8 },
        { key: 'process_quality', score: 0.8 }
      ]
    })
    expect(report.passed).toBe(true)
    expect(report.judgment).toBeUndefined()
  })
})

// ── Stratified regression set ───────────────────────────────────────────────
describe('regression set', () => {
  it('covers all four complexity strata', () => {
    const strata = new Set(REGRESSION_SET.map((c) => c.complexity))
    for (const level of ['simple', 'medium', 'complex', 'very_complex'] as const) {
      expect(strata.has(level)).toBe(true)
    }
  })

  it.each(REGRESSION_SET)('case "$name" ($complexity) matches its expected outcome', async (c) => {
    const report = await evaluateOutput({
      output: c.output,
      rubric: DEFAULT_RUBRIC,
      caseId: c.name,
      judge: { fn: makeFakeJudge(c.judgeScores), input: { task: c.input, output: c.output.answer, dimensions: DEFAULT_RUBRIC } }
    })
    expect(report.gate.ok).toBe(c.expected.gateOk)
    expect(report.passed).toBe(c.expected.shouldPass)
  })
})

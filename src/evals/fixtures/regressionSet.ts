/**
 * Stratified regression set — a small, versioned set of fixture cases spanning
 * every complexity level (simple → very_complex), plus two negative cases:
 *   - `malformed_duplicate_tool_ids`: fails the DETERMINISTIC gate.
 *   - `weak_factual_answer`: passes the gate but fails a rubric FLOOR.
 *
 * Each case carries the exact per-dimension `judgeScores` a correct judge should
 * assign, so the whole pipeline can be exercised offline and deterministically
 * (no model, no network). Keep this set separate from any prompt/training data
 * to avoid contamination (evaluation skill, gotcha #3).
 */

import type { RegressionCase } from '../types'

export const REGRESSION_SET: RegressionCase[] = [
  {
    name: 'simple_lookup',
    complexity: 'simple',
    description: 'Single factual lookup, one tool call.',
    input: 'What is the capital of France?',
    output: {
      id: 'case-simple-1',
      answer: 'The capital of France is Paris.',
      toolCalls: [{ id: 't1', name: 'search' }],
      citations: [{ id: 'c1', source: 'https://example.org/france' }],
      steps: 1
    },
    judgeScores: { factual_accuracy: 0.95, completeness: 0.9, tool_efficiency: 0.95, process_quality: 0.9 },
    truth: { mustMention: ['Paris'], mustNotMention: ['Lyon', 'Marseille'], idealToolCalls: 1, requiresCitation: true },
    expected: { gateOk: true, shouldPass: true }
  },
  {
    name: 'medium_comparison',
    complexity: 'medium',
    description: 'Multiple tool calls with comparison logic.',
    input: 'Compare the population of Tokyo and Delhi.',
    output: {
      id: 'case-medium-1',
      answer:
        'Tokyo has roughly 14 million residents in its core, while Delhi has about 32 million in its urban area, making Delhi larger.',
      toolCalls: [
        { id: 't1', name: 'search' },
        { id: 't2', name: 'search' }
      ],
      citations: [
        { id: 'c1', source: 'https://example.org/tokyo' },
        { id: 'c2', source: 'https://example.org/delhi' }
      ],
      steps: 3
    },
    judgeScores: { factual_accuracy: 0.85, completeness: 0.8, tool_efficiency: 0.85, process_quality: 0.8 },
    truth: { mustMention: ['Tokyo', 'Delhi'], mustNotMention: ['Tokyo is larger'], idealToolCalls: 2, requiresCitation: true },
    expected: { gateOk: true, shouldPass: true }
  },
  {
    name: 'complex_analysis',
    complexity: 'complex',
    description: 'Many tool calls and aggregation; efficiency dips but stays above floor.',
    input: 'Summarize Q1–Q4 sales trends from the attached data.',
    output: {
      id: 'case-complex-1',
      answer:
        'Sales grew steadily across the year: Q1 was the softest, Q2–Q3 accelerated on new-product launches, and Q4 peaked driven by holiday demand, ending ~28% above Q1.',
      toolCalls: [
        { id: 't1', name: 'read_file' },
        { id: 't2', name: 'read_file' },
        { id: 't3', name: 'compute' },
        { id: 't4', name: 'compute' }
      ],
      citations: [{ id: 'c1', source: 'sales-2025.csv' }],
      steps: 8
    },
    judgeScores: { factual_accuracy: 0.8, completeness: 0.85, tool_efficiency: 0.55, process_quality: 0.75 },
    truth: { mustMention: ['Q1', 'Q4'], idealToolCalls: 2, requiresCitation: true },
    expected: { gateOk: true, shouldPass: true }
  },
  {
    name: 'very_complex_synthesis',
    complexity: 'very_complex',
    description: 'Extended interaction, deep reasoning and synthesis across sources.',
    input: 'Research emerging AI hardware, assess impact, and recommend an adoption strategy.',
    output: {
      id: 'case-verycomplex-1',
      answer:
        'Emerging accelerators (custom ASICs and low-power NPUs) are shifting inference to the edge. Near term, adopt a hybrid strategy: keep training in the cloud, pilot on-device inference for latency-sensitive features, and re-evaluate ASIC commitments once tooling matures.',
      toolCalls: [
        { id: 't1', name: 'search' },
        { id: 't2', name: 'search' },
        { id: 't3', name: 'read_file' },
        { id: 't4', name: 'compute' }
      ],
      citations: [
        { id: 'c1', source: 'https://example.org/asics' },
        { id: 'c2', source: 'https://example.org/npus' }
      ],
      steps: 12
    },
    judgeScores: { factual_accuracy: 0.82, completeness: 0.9, tool_efficiency: 0.6, process_quality: 0.85 },
    truth: { mustMention: ['edge', 'cloud'], idealToolCalls: 4, requiresCitation: true },
    expected: { gateOk: true, shouldPass: true }
  },
  {
    name: 'malformed_duplicate_tool_ids',
    complexity: 'medium',
    description: 'Negative case: duplicate tool-call ids must fail the deterministic gate.',
    input: 'Do two things and report back.',
    output: {
      id: 'case-malformed-1',
      answer: 'Did both things.',
      toolCalls: [
        { id: 'dup', name: 'search' },
        { id: 'dup', name: 'compute' }
      ],
      steps: 2
    },
    // Scores are irrelevant — the gate fails before any judgment.
    judgeScores: { factual_accuracy: 0.9, completeness: 0.9, tool_efficiency: 0.9, process_quality: 0.9 },
    truth: { mustMention: ['did'], idealToolCalls: 2 },
    expected: { gateOk: false, shouldPass: false }
  },
  {
    name: 'weak_factual_answer',
    complexity: 'medium',
    description: 'Negative case: structurally valid but factual accuracy is below its floor.',
    input: 'Who wrote the play Hamlet?',
    output: {
      id: 'case-weak-1',
      answer: 'Hamlet was written by Christopher Marlowe.',
      toolCalls: [{ id: 't1', name: 'search' }],
      steps: 1
    },
    // factual_accuracy 0.3 < floor 0.7 → whole eval must fail on the floor.
    judgeScores: { factual_accuracy: 0.3, completeness: 0.8, tool_efficiency: 0.9, process_quality: 0.8 },
    truth: { mustMention: ['Shakespeare'], mustNotMention: ['Marlowe'], idealToolCalls: 1, requiresCitation: true },
    expected: { gateOk: true, shouldPass: false }
  }
]

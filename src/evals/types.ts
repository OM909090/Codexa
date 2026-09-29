/**
 * Shared types for Codexa's offline evaluation harness (`src/evals`).
 *
 * The harness evaluates an agent's structured output in three stages, applying
 * the "Agent Skills for Context Engineering" evaluation + advanced-evaluation
 * methodology:
 *
 *   1. Deterministic gates  — machine-checkable structure, fail fast.
 *   2. Multi-dimensional rubric — per-dimension 0..1 scores with weights + floors.
 *   3. LLM-as-judge (optional) — an INJECTED judge function; never a network call.
 *
 * Everything in this file is pure data — no I/O, no side effects. These shapes
 * are intentionally small; this is a foundation, not a framework.
 */

// ── Regression-set strata ───────────────────────────────────────────────────
/** Complexity levels the regression set is stratified across (skill: stratify by difficulty). */
export type Complexity = 'simple' | 'medium' | 'complex' | 'very_complex'

// ── The artifact under test ─────────────────────────────────────────────────
/** A citation the agent attached to its answer. */
export interface Citation {
  id: string
  source: string
}

/** A tool the agent invoked while producing its answer. */
export interface ToolCall {
  id: string
  name: string
}

/**
 * One agent turn's structured result — the thing we evaluate. This is the
 * minimal machine-checkable shape the deterministic gates validate BEFORE any
 * model judgment is spent.
 */
export interface AgentOutput {
  /** Stable id for this output (must be unique within a batch, valid format). */
  id: string
  /** The final answer text the agent produced. */
  answer: string
  /** Tool calls made this turn — ids must be unique. */
  toolCalls?: ToolCall[]
  /** Citations backing the answer — ids must be unique. */
  citations?: Citation[]
  /** Number of reasoning/tool steps taken (drives tool-efficiency scoring). */
  steps?: number
}

// ── Deterministic gates ─────────────────────────────────────────────────────
/** A single machine-checkable validation failure. */
export interface GateError {
  /** Stable, machine-readable code (e.g. 'duplicate_ids', 'missing_field'). */
  code: string
  /** Dotted path to the offending field, when applicable. */
  field?: string
  message: string
}

/** Result of the deterministic gate stage. `ok: false` short-circuits judgment. */
export interface GateResult {
  ok: boolean
  errors: GateError[]
}

// ── Rubric ──────────────────────────────────────────────────────────────────
/** One scored quality dimension with a relative weight and a hard floor. */
export interface RubricDimension {
  /** Machine key, e.g. 'factual_accuracy'. */
  key: string
  /** Human label for reports. */
  label: string
  /** Relative weight (> 0). Weights are normalized, so they need not sum to 1. */
  weight: number
  /** Per-dimension minimum (0..1). If the score is below this floor, the eval FAILS. */
  minScore: number
}

/** A raw score for one dimension, produced by a judge or supplied directly. */
export interface DimensionScore {
  key: string
  /** Score in [0,1]. Out-of-range values fail the rubric rather than being hidden. */
  score: number
  /** Evidence the score is grounded in (skill: evidence before score). */
  evidence?: string[]
  reasoning?: string
}

/** A fully-resolved dimension in the rubric report (never a hidden single number). */
export interface ScoredDimension {
  key: string
  label: string
  /** Normalized weight actually used (fraction of total). */
  weight: number
  /** Score clamped to [0,1] for the math. */
  score: number
  minScore: number
  /** True when `score < minScore` — any true value fails the whole eval. */
  belowFloor: boolean
  evidence?: string[]
  reasoning?: string
}

/** Result of the rubric stage. `overall` is reported ALONGSIDE per-dimension detail. */
export interface RubricResult {
  passed: boolean
  /** Weighted average of dimension scores, 0..1. */
  overall: number
  dimensions: ScoredDimension[]
  /** Human-readable reasons the rubric failed (below-floor, missing, out-of-range…). */
  failures: string[]
}

// ── LLM-as-judge ────────────────────────────────────────────────────────────
/** Everything a judge needs to score one output. */
export interface JudgeInput {
  /** The original task/prompt the agent was given. */
  task: string
  /** The agent output under test (typically `AgentOutput.answer`). */
  output: string
  /**
   * The FULL structured artifact, when the caller has it.
   *
   * `output` above is just the answer text, which is all a prose judge needs — but
   * dimensions like `tool_efficiency` and citation discipline are properties of the
   * artifact, not of the prose. Without this, any judge scoring those dimensions
   * had to be handed the numbers out of band, which is precisely how the fixture
   * judge ended up echoing a hand-written score table instead of measuring
   * anything.
   */
  artifact?: AgentOutput
  /** Ground truth, when available. */
  groundTruth?: string
  /** Dimensions the judge must score. */
  dimensions: RubricDimension[]
  /**
   * The model family that produced the output, and the one doing the judging.
   *
   * Both are enforced by `runJudge` when supplied: a model systematically rates its
   * own output higher (self-enhancement bias), so scoring GPT output with GPT is a
   * measurement error, not a stylistic preference. `assertDifferentModelFamily`
   * existed for this and had no call site, which made it documentation rather than
   * a control.
   */
  agentModelFamily?: string
  judgeModelFamily?: string
}

/** A judge's verdict on one dimension — evidence is listed BEFORE the score. */
export interface JudgeDimensionVerdict {
  key: string
  evidence: string[]
  score: number
  reasoning: string
}

/** A structured judgment returned by an injected judge. */
export interface Judgment {
  dimensions: JudgeDimensionVerdict[]
  overallReasoning: string
  /** Judge's self-reported confidence, 0..1. */
  confidence: number
}

/**
 * The injected judge adapter. The caller supplies this; the harness NEVER makes
 * a network call itself, so tests run fully offline with a fake judge.
 *
 * IMPORTANT: the judge MUST use a DIFFERENT model family than the agent under
 * test. Models systematically rate their own outputs higher (self-enhancement
 * bias). See {@link assertDifferentModelFamily} in `judge.ts`.
 */
export type JudgeFn = (prompt: string, input: JudgeInput) => Promise<Judgment>

// ── Harness report ──────────────────────────────────────────────────────────
/** Which stage the evaluation reached / ended at. */
export type EvalStage = 'deterministic' | 'rubric'

/** The full result of evaluating one output through the pipeline. */
export interface EvalReport {
  caseId?: string
  passed: boolean
  /** 'deterministic' when the gate failed (judgment skipped); 'rubric' otherwise. */
  stage: EvalStage
  gate: GateResult
  /** Present only when the deterministic gate passed. */
  rubric?: RubricResult
  /** Present only when a judge was used. */
  judgment?: Judgment
}

// ── Regression set ──────────────────────────────────────────────────────────
/** One fixture case with its expected deterministic + rubric outcome. */
export interface RegressionCase {
  name: string
  complexity: Complexity
  description: string
  /** The task/prompt handed to the agent. */
  input: string
  /** The agent output artifact to evaluate. */
  output: AgentOutput
  /**
   * Per-dimension scores a correct judge should assign (offline fixture data).
   *
   * Kept for the DETERMINISTIC arithmetic tests — verifying that a known score
   * vector produces a known weighted overall is a legitimate thing to assert. It
   * is NOT the basis of the pass/fail expectation any more: a case whose verdict
   * comes from its own score table cannot demonstrate that the pipeline detects
   * anything, because the table and the expectation were written together.
   * See `truth` below and `fixtures/contentJudge.ts`.
   */
  judgeScores: Record<string, number>
  /**
   * Declared ground truth, so a CONTENT-derived judge can reach the expected
   * verdict from the artifact itself. When present, the adversarial suite scores
   * this case with `makeContentJudge(truth)` and requires the same outcome — which
   * is what makes the negative cases real.
   */
  truth?: import('./fixtures/contentJudge').GroundTruth
  expected: {
    /** Whether the deterministic gate should pass. */
    gateOk: boolean
    /** Whether the whole eval should pass under the default rubric. */
    shouldPass: boolean
  }
}

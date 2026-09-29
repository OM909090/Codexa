import type { ModelInfo } from '@shared/ipc'

/**
 * Subagent model auto-select heuristic — a PURE, deterministic pick of the
 * model tier a spawned subagent runs on. An explicit `provider.subAgentModel`
 * override wins verbatim; otherwise the tier is derived from the provider
 * registry by three dimensions from `ModelInfo`:
 *   • task type    — read/summarize roles (mapper/analyzer/reviewer/…) prefer a
 *                    cheaper/smaller-context model; edit/build roles (fixer/
 *                    engineer/builder/…) prefer a stronger/larger one.
 *   • capability   — `requiresVision` restricts the pool to `vision === true`.
 *   • context size — a large task/context body biases toward more headroom.
 * An empty/unreachable registry returns `undefined` so the caller falls back to
 * the main model (no regression).
 */

/** The lightweight per-subagent selection context threaded from the running
 *  subagent down to the model-tier callback. Deliberately minimal — no parent
 *  history, no registry — so it stays a pure description of the subtask. */
export interface SubAgentModelContext {
  /** The subagent persona, e.g. "Backend Engineer" / "Analyzer". */
  role?: string
  /** The concrete subtask text. */
  task?: string
  /** Optional extra context handed to the subagent (a spec/API snippet). */
  context?: string
  /** When true, restrict selection to vision-capable models. Usually derived
   *  from the subtask via {@link inferRequiresVision} by the caller. */
  requiresVision?: boolean
}

/** Full input to {@link selectSubAgentModel}: the subtask context plus the
 *  explicit override and the registry snapshot the caller supplies. */
export interface SubAgentModelSelectInput extends SubAgentModelContext {
  /** The explicit `provider.subAgentModel`. Non-empty → returned verbatim. */
  override?: string
  /** A snapshot of the provider's KNOWN models — read from the provider's cache
   *  by the caller, NEVER a per-spawn network probe. */
  models: ModelInfo[]
}

/** Total `task` + `context` length (chars) above which the subtask is treated
 *  as "large" and biased toward a higher-context model regardless of role. */
const LARGE_TASK_CHARS = 2_000

/**
 * Role/task keyword tokens (substring match, lower-cased). Read/summarize work
 * leans cheaper/smaller; edit/build work leans stronger/larger. Tokens are
 * prefixes where useful (e.g. `analyz` covers analyze/analyzer/analyzing) and
 * are matched against the ROLE first, then the TASK.
 */
const READ_HINTS = [
  'mapper', 'analyz', 'analys', 'review', 'research', 'summar',
  'inspect', 'audit', 'explor', 'scan', 'triage', 'classif', 'read'
]
const BUILD_HINTS = [
  'fixer', 'engineer', 'builder', 'build', 'implement', 'develop',
  'refactor', 'writer', 'author', 'architect', 'migrat', 'coder'
]

/** Keyword tokens that imply a visual subtask (so the wiring can require a
 *  vision-capable model). Conservative — avoids generic words like "image"
 *  that collide with e.g. "docker image". */
const VISION_HINTS = [
  'screenshot', 'screen shot', 'visual', 'photo', 'picture', 'diagram',
  'ocr', 'see the screen', 'look at the screen', 'on-screen', 'ui mockup', 'design mockup'
]

type SizeBias = 'small' | 'large'

/**
 * Pick the subagent model. Pure + deterministic: same input → same output.
 * Returns the model id to use, or `undefined` to signal "use the main model"
 * (empty registry, or a required capability nothing in the registry satisfies).
 */
export function selectSubAgentModel(input: SubAgentModelSelectInput): string | undefined {
  // An explicit override wins verbatim (registry ignored).
  const override = input.override
  if (typeof override === 'string' && override.trim().length > 0) return override

  const models = Array.isArray(input.models) ? input.models : []
  if (models.length === 0) return undefined // no registry → caller uses main model

  // A vision-requiring subtask restricts the pool; if nothing qualifies, fall
  // back to the main model rather than pick a model that can't do the job.
  let pool = models
  if (input.requiresVision) {
    pool = pool.filter((m) => m.vision === true)
    if (pool.length === 0) return undefined
  }

  // Size bias from role/task classification, escalated by a large body.
  return pickByContext(pool, biasFor(input))
}

/** Classify the subtask into a small- vs large-context preference. */
function biasFor(input: SubAgentModelContext): SizeBias {
  // A large task/context body needs context headroom regardless of role wording
  // (e.g. a "summarizer" handed a huge document still needs a big window).
  const size = (input.task?.length ?? 0) + (input.context?.length ?? 0)
  if (size >= LARGE_TASK_CHARS) return 'large'

  // Role is the primary signal (the explicit persona); fall back to the task.
  const roleClass = classify(input.role ?? '')
  if (roleClass) return roleClass === 'build' ? 'large' : 'small'
  const taskClass = classify(input.task ?? '')
  if (taskClass) return taskClass === 'build' ? 'large' : 'small'

  // Unclassifiable → default to the cheaper/smaller tier (don't over-provision).
  return 'small'
}

/** Match text against the keyword sets. BUILD is checked first so an ambiguous
 *  subtask errs toward the stronger model (a strong model handles read work;
 *  a weak one may fail build work). */
function classify(text: string): 'read' | 'build' | undefined {
  const t = text.toLowerCase()
  if (BUILD_HINTS.some((h) => t.includes(h))) return 'build'
  if (READ_HINTS.some((h) => t.includes(h))) return 'read'
  return undefined
}

/**
 * Deterministically pick the smallest- (bias `small`) or largest-context (bias
 * `large`) model. Models with a known `contextLength` are preferred for the
 * extremes; ties break by `id` so the choice is stable. When no model reports a
 * context length, the whole pool is ranked by id alone (still deterministic).
 */
function pickByContext(models: ModelInfo[], bias: SizeBias): string | undefined {
  const known = models.filter((m) => typeof m.contextLength === 'number' && (m.contextLength as number) > 0)
  const pool = known.length > 0 ? known : models
  const sorted = [...pool].sort((a, b) => {
    const ca = a.contextLength ?? 0
    const cb = b.contextLength ?? 0
    if (ca !== cb) return ca - cb // ascending: [0] smallest, [last] largest
    return a.id.localeCompare(b.id)
  })
  const pick = bias === 'large' ? sorted[sorted.length - 1] : sorted[0]
  return pick?.id
}

/**
 * Whether a subtask (role + task + context text) implies it needs vision. Used
 * by the composition-root wiring to derive `requiresVision` for
 * {@link selectSubAgentModel}. Conservative: a miss just means "no vision
 * requirement", so a false negative degrades to the normal size heuristic.
 */
export function inferRequiresVision(text: string): boolean {
  const t = (text ?? '').toLowerCase()
  return VISION_HINTS.some((h) => t.includes(h))
}

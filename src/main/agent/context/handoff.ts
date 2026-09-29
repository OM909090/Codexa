import { tokenService } from '../../provider/TokenService'
import { fitTextToTokens } from './volatileBudget'

/**
 * SESSION HANDOFF — the artifact that carries a conversation across a compaction
 * boundary into a fresh session.
 *
 * ── The gap this closes ──────────────────────────────────────────────────────
 * The compaction machinery already had the hard part: history fills verbatim to
 * 85% of the usable context (`COMPACT_TRIGGER_RATIO`), then compacts hard down to
 * a ~10% carryover, and a single-session channel still over the line afterwards
 * is prompted to roll into a fresh session. But the roll itself
 * (`ChatService.resetConversation`) called `memory.reset()` + `workingMemory
 * .clear()`, which DELETE the rolling digest (including its persisted copy) and
 * the todo plan. So the new session started completely blank: the agent had just
 * been told "start fresh to keep working" and then lost every trace of what it
 * had been doing, what it had decided, and what was left. In practice the owner
 * had to re-explain the task.
 *
 * This module builds the bridge. It is deliberately a PURE function over
 * already-existing state — the rolling digest (which already carries Session
 * intent / Files touched / Tools used / Decisions / Recent activity / Next
 * steps), the live `write_todos` plan, and the recent episode summaries — so it
 * costs no model call and cannot fail. There is no LLM summarizer anywhere in
 * this codebase and adding one on the compaction path would put a network round
 * trip (and a failure mode) at the exact moment the context is exhausted.
 *
 * The output is injected as the new session's digest carryover, so it lands in
 * the volatile system block under the normal digest heading and is subject to the
 * normal volatile budget — it cannot bloat the prompt, and if it ever loses the
 * budget race the model is told the digest was omitted (the existing
 * `omittedBlocks` note) rather than silently inventing continuity.
 */

/** Heading the handoff is rendered under, so the model can recognise it. */
export const HANDOFF_HEADING = '## Continuing from the previous session (context handoff)'

/**
 * Cap (tokens) on the rendered handoff. Bounded independently of the digest
 * budget because it is built ONCE at the boundary from several sources, and an
 * unbounded concatenation of digest + plan + episodes could exceed the volatile
 * budget and be dropped WHOLE — which would silently reproduce the very bug this
 * module exists to fix. Sized to fit comfortably inside the smallest scaled
 * digest budget (`DIGEST_BUDGET_BASELINE` is 2_000) with room for the framing.
 */
export const HANDOFF_TOKEN_BUDGET = 1_100

/** Max unfinished plan items carried across (the ones that still matter). */
const MAX_CARRIED_TODOS = 12
/** Max recent task summaries carried across. */
const MAX_CARRIED_EPISODES = 3

/** One finished task's deterministic summary, as recorded by EpisodeService. */
export interface HandoffEpisode {
  goal: string
  outcome: string
  summary: string
}

/** Everything the handoff is assembled from. All fields optional/empty-safe. */
export interface HandoffSources {
  /** The rolling structured digest for the scope being rolled (may be ''). */
  digest?: string
  /** The rendered `write_todos` plan block for the scope (may be ''). */
  plan?: string
  /**
   * The agent's own scratchpad (`update_notes`) for the scope. Pass it when the
   * roll moves the conversation to a NEW scope (assistant/code open a new
   * session): notes are keyed by scope, so without this the decisions the agent
   * deliberately recorded stayed behind with the old session. A roll that keeps
   * the scope (telegram/whatsapp) re-pins the notes on its own — omit it there.
   */
  notes?: string
  /** Recent episodes for the workspace, newest first (may be empty). */
  episodes?: readonly HandoffEpisode[]
  /**
   * Token budget for the rendered handoff. Defaults to {@link HANDOFF_TOKEN_BUDGET};
   * callers pass the resolved DIGEST budget, since the handoff is seeded as the new
   * session's digest and the digest has that much reserved room — a 1.1k cap cut
   * a multi-thousand-token compaction summary down to its first paragraph.
   */
  budget?: number
}

/**
 * Build the handoff text, or '' when there is genuinely nothing to carry.
 *
 * Returning '' matters: seeding an empty-but-present carryover would make a
 * brand-new conversation open with a "continuing from the previous session"
 * heading and no content, which reads as context loss rather than a fresh start.
 *
 * Section order is deliberate — WHAT WAS DONE (the digest, which already holds
 * the decisions and the artifact trail) then WHAT IS LEFT (the unfinished plan),
 * because the second is what the next turn must act on. The instruction line at
 * the end is what stops the model treating the summary as a substitute for
 * reading the real files again.
 */
export function buildSessionHandoff(sources: HandoffSources): string {
  const digest = (sources.digest ?? '').trim()
  const plan = (sources.plan ?? '').trim()
  const episodes = sources.episodes ?? []

  const sections: string[] = []

  if (digest) sections.push(`### What happened so far\n${digest}`)

  // The plan block arrives already rendered (with its own heading and `- [x]`
  // markers). Carry only the UNFINISHED lines: completed steps are history and
  // the digest already records them, whereas the open ones are the actual work.
  const openPlan = unfinishedPlanLines(plan)
  if (openPlan) sections.push(`### Still to do (carried over)\n${openPlan}`)

  const notes = (sources.notes ?? '').trim()
  if (notes) sections.push(`### Your notes (carried over)\n${notes}`)

  const recent = episodes
    .slice(0, MAX_CARRIED_EPISODES)
    .map((e) => `- ${e.outcome === 'end_turn' ? '✔' : '✘'} ${oneLine(e.goal, 90)} — ${oneLine(e.summary, 110)}`)
    .filter((l) => l.trim().length > 0)
  if (recent.length > 0) sections.push(`### Recently finished tasks\n${recent.join('\n')}`)

  if (sections.length === 0) return ''

  // The instruction is NOT a section: it must survive every truncation path.
  // A handoff the model is not told to re-verify is actively harmful — it invites
  // exactly the confident-but-stale answers the summary is supposed to prevent —
  // so it is reserved out of the budget before any content is admitted.
  const instruction =
    'This is a COMPRESSED handoff, not the transcript. The previous session hit the model context limit and ' +
    'was rolled into this one. Resume from "Still to do" rather than restarting, and before you state any ' +
    'specific from above — a path, a value, a decision, the contents of a file — RE-READ it with a tool ' +
    '(read_file / search_workspace / search_knowledge). Do not treat this summary as verification.'

  const budget =
    typeof sources.budget === 'number' && Number.isFinite(sources.budget) && sources.budget > HANDOFF_TOKEN_BUDGET
      ? Math.floor(sources.budget)
      : HANDOFF_TOKEN_BUDGET
  return renderBounded(HANDOFF_HEADING, sections, instruction, budget)
}

/**
 * Extract the not-yet-completed checklist lines from a rendered plan block.
 *
 * Matches the `- [ ]` / `- [~]` markers `WorkingMemoryService.planFor` emits and
 * drops `- [x]`. Returns '' when every step is done — a fully-completed plan is
 * not "still to do", and carrying it would make the next session look like it has
 * outstanding work when it does not.
 */
export function unfinishedPlanLines(planBlock: string): string {
  if (!planBlock.trim()) return ''
  const open = planBlock
    .split('\n')
    .filter((l) => /^\s*-\s*\[[ ~]\]/.test(l))
    .slice(0, MAX_CARRIED_TODOS)
    .map((l) => l.trim())
  return open.join('\n')
}

/** Collapse whitespace and truncate to `max` characters with an ellipsis. */
function oneLine(s: string, max: number): string {
  const one = (s ?? '').replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

/**
 * Render heading + sections + instruction within `budget` tokens.
 *
 * The heading and the instruction are RESERVED first, so they are never the thing
 * that gets cut — an earlier version budgeted them as ordinary sections and a
 * pathologically large digest pushed the instruction off the end, producing a
 * summary with no "go re-verify this" caveat, which is the worst possible output.
 *
 * Sections are then admitted in order (most important first), and the one that
 * does not fit is TRUNCATED to the remaining room rather than dropped whole, so a
 * single huge digest still contributes its opening — which is where the session
 * intent and the decisions live.
 */
function renderBounded(heading: string, sections: readonly string[], instruction: string, budget: number): string {
  const reserved = tokenService.countText(`${heading}\n\n${instruction}`)
  const bodyBudget = Math.max(0, budget - reserved)

  const kept: string[] = []
  let spent = 0
  for (const section of sections) {
    const cost = tokenService.countText(section)
    if (spent + cost <= bodyBudget) {
      kept.push(section)
      spent += cost
      continue
    }
    const room = bodyBudget - spent
    // Below ~40 tokens a fragment is noise rather than context, so stop cleanly.
    // Head AND tail survive (a summary's intent opens it, its next steps close it).
    if (room >= 40) {
      const fitted = fitTextToTokens(section, room - 6, tokenService) || truncateToTokens(section, room - 6)
      kept.push(`${fitted}\n… [truncated]`)
    }
    break
  }

  return [heading, ...kept, instruction].join('\n\n')
}

/**
 * Truncate `text` to at most `maxTokens` as measured by the token service.
 *
 * Starts from a chars-per-token estimate and then SHRINKS until the measurement
 * agrees, because the estimator is content-aware: prose is ~4 chars/token but CJK
 * is ~1, so a fixed multiplier that is safe for English overshoots by 4x on CJK
 * text — and this runs on a path whose entire job is to stay inside a budget.
 */
function truncateToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return ''
  if (tokenService.countText(text) <= maxTokens) return text
  let out = text.slice(0, Math.max(1, maxTokens * 4))
  // Bounded: each pass removes a quarter, so this converges in a few iterations.
  for (let i = 0; i < 24 && out.length > 1 && tokenService.countText(out) > maxTokens; i++) {
    out = out.slice(0, Math.floor(out.length * 0.75))
  }
  return out.trimEnd()
}

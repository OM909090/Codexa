import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { createLogger } from '@shared/logger'
import type { Episode, EpisodeOutcome } from '@shared/ipc'
import type { WorkspaceId } from '@shared/types'
import type { EpisodeDraft, EpisodePersistence, IEpisodeService, IEventBus } from '../contracts'
import { tokenService } from '../provider/TokenService'

const log = createLogger('memory:episodes')

/** Resolves the session a running task is bound to (backed by SessionService). */
type TaskSessionLookup = (taskId: string) => string | undefined

/** Token budget for the injected "past experience" block (kept small so recall
 *  stays relevant, not a growing wall of history). Bounded via TokenService. */
const EXPERIENCE_TOKEN_BUDGET = 500
/** Episodes shown in the block, at most. */
const MAX_EPISODES = 4

/**
 * Episodic + procedural memory. The Orchestrator hands each finished task here
 * ({@link record}); we assemble a deterministic {@link Episode} (no LLM), store
 * it, and emit `episode:recorded` so the knowledge domain can enrich the graph
 * off the ReAct loop. {@link experienceFor} feeds that experience back into the
 * next task's system prompt — prior successes to imitate and failures to avoid,
 * with their resolution when a later run fixed the same files/goal.
 *
 * Degrades to a safe no-op when there is no database (store === null).
 */
export class EpisodeService implements IEpisodeService {
  constructor(
    private readonly store: EpisodePersistence | null,
    private readonly bus: IEventBus,
    private readonly sessionForTask: TaskSessionLookup
  ) {
    if (!store) log.warn('no database; episodic memory disabled')
  }

  dispose(): void {
    // No timers/subscriptions to tear down — recording is driven by the
    // orchestrator's finish path, retrieval is synchronous.
  }

  // ── recording (off the ReAct loop, at task finish) ──────────────────────────
  record(draft: EpisodeDraft): void {
    if (!this.store) return
    // Only record substantive runs so recall stays signal-dense: a task that
    // used tools, touched files, hit errors, or ended abnormally. Pure-text
    // Q&A turns (no tools, clean end) are not "experience" worth replaying.
    const substantive =
      draft.toolsUsed.length > 0 ||
      draft.filesTouched.length > 0 ||
      draft.errors.length > 0 ||
      draft.outcome === 'max_steps' ||
      draft.outcome === 'error'
    if (!substantive) return
    try {
      const episode: Episode = {
        id: randomUUID(),
        sessionId: this.sessionForTask(draft.taskId),
        workspace: draft.workspace,
        scope: draft.scope || draft.workspace,
        goal: truncate(draft.goal, 200),
        startedAt: draft.startedAt,
        endedAt: Date.now(),
        outcome: draft.outcome,
        stepCount: draft.stepCount,
        toolsUsed: dedupe(draft.toolsUsed).slice(0, 24),
        filesTouched: dedupe(draft.filesTouched).slice(0, 40),
        errors: draft.errors.slice(0, 12).map((e) => ({ tool: e.tool, message: truncate(e.message, 240) })),
        summary: summarize(draft),
        createdAt: Date.now()
      }
      this.store.insert(episode)
      this.bus.emit('episode:recorded', episode)
    } catch (err) {
      log.error('record episode failed', err)
    }
  }

  recent(workspace: WorkspaceId | undefined, limit: number): Episode[] {
    if (!this.store) return []
    return this.store.recentByWorkspace(workspace, limit)
  }

  // ── procedural recall (pinned into the next task's system prompt) ────────────
  experienceFor(scope: string, workspace: WorkspaceId, goal: string): string {
    if (!this.store) return ''
    let failures: Episode[]
    let candidates: Episode[]
    try {
      failures = this.store.failuresRelevant(workspace, goal, 12)
      candidates = this.store.searchRelevant(workspace, goal, 16)
    } catch (err) {
      log.error('experienceFor query failed', err)
      return ''
    }
    if (failures.length === 0 && candidates.length === 0) return ''

    // Isolated workspaces (whatsapp/telegram) must not leak one thread's
    // experience into another — require an exact scope match there. Owner-facing
    // workspaces (assistant/code) share experience across the workspace.
    const isolated = workspace === 'whatsapp' || workspace === 'telegram'
    const scoped = (e: Episode): boolean => !isolated || e.scope === scope
    failures = failures.filter(scoped)
    candidates = candidates.filter(scoped)

    const tokens = tokenize(goal)
    const successes = candidates.filter((e) => e.outcome === 'end_turn')

    // Rank failures + successes by lexical overlap with the current goal, then
    // recency. Failures are prioritized (learning from mistakes is the point).
    const rankedFailures = rank(failures, tokens)
    const rankedSuccesses = rank(successes, tokens)

    const lines: string[] = ['## Relevant past experience', "You previously worked on similar tasks in this workspace:"]
    let used = tokenService.countText(lines.join('\n'))
    const fileSet = new Set<string>()
    let shown = 0

    const push = (line: string): boolean => {
      if (shown >= MAX_EPISODES) return false
      const cost = tokenService.countText(line)
      if (used + cost > EXPERIENCE_TOKEN_BUDGET) return false
      lines.push(line)
      used += cost
      shown += 1
      return true
    }

    for (const f of rankedFailures) {
      const resolution = findResolution(f, successes)
      const err = f.errors[0]?.message ?? 'an error'
      const pitfall = f.errors[0]?.tool ? `repeating the ${f.errors[0].tool} approach that failed` : 'the approach that failed'
      let line = `- ✘ ${truncate(f.goal, 70)} — failed (${truncate(err, 90)}); avoid ${pitfall}`
      if (resolution) line += `; resolved later by: ${truncate(resolution.summary || resolution.goal, 90)}`
      line += '.'
      if (!push(line)) break
      for (const p of f.filesTouched.slice(0, 4)) fileSet.add(p)
    }
    for (const s of rankedSuccesses) {
      const what = s.summary ? firstClause(s.summary) : `used ${s.toolsUsed.slice(0, 3).join(', ') || 'tools'}`
      if (!push(`- ✔ ${truncate(s.goal, 70)} — ${truncate(what, 90)}.`)) break
      for (const p of s.filesTouched.slice(0, 4)) fileSet.add(p)
    }

    if (shown === 0) return ''

    if (fileSet.size > 0) {
      const files = [...fileSet].map((p) => basename(p) || p).slice(0, 8)
      const fileLine = `Relevant files you've touched: ${files.join(', ')}.`
      if (used + tokenService.countText(fileLine) <= EXPERIENCE_TOKEN_BUDGET) lines.push(fileLine)
    }

    return lines.join('\n')
  }
}

/** Rank episodes by lexical overlap with the goal tokens, then recency. */
function rank(episodes: Episode[], tokens: string[]): Episode[] {
  const now = Date.now()
  return episodes
    .map((e) => {
      const hay = `${e.goal} ${e.summary} ${e.filesTouched.join(' ')}`.toLowerCase()
      const overlap = tokens.reduce((acc, t) => (hay.includes(t) ? acc + 1 : acc), 0)
      const recency = Math.max(0, 3 - (now - e.endedAt) / (1000 * 60 * 60 * 24 * 30)) // ~1mo decay
      return { e, score: overlap * 3 + recency }
    })
    .sort((a, b) => b.score - a.score)
    .map((x) => x.e)
}

/**
 * A later successful episode that plausibly resolved this failure: same
 * workspace, ended after the failure, sharing a touched file or goal token.
 */
function findResolution(failure: Episode, successes: Episode[]): Episode | undefined {
  const failFiles = new Set(failure.filesTouched)
  const failTokens = new Set(tokenize(failure.goal))
  return successes
    .filter((s) => s.endedAt > failure.endedAt)
    .sort((a, b) => a.endedAt - b.endedAt)
    .find((s) => {
      if (s.filesTouched.some((f) => failFiles.has(f))) return true
      return tokenize(s.goal).some((t) => failTokens.has(t))
    })
}

function tokenize(s: string): string[] {
  return [
    ...new Set(
      (s || '')
        .toLowerCase()
        .split(/[^a-z0-9]+/i)
        .filter((t) => t.length >= 4 && !STOP.has(t))
    )
  ]
}

const STOP = new Set(['this', 'that', 'with', 'from', 'have', 'make', 'please', 'when', 'what', 'code', 'file', 'files', 'help', 'want', 'need', 'into', 'your'])

/** Deterministic one-line summary of a finished task, no LLM. */
function summarize(d: EpisodeDraft): string {
  const parts: string[] = []
  parts.push(`${OUTCOME_VERB[d.outcome]} after ${d.stepCount} step${d.stepCount === 1 ? '' : 's'}`)
  if (d.toolsUsed.length) parts.push(`using ${dedupe(d.toolsUsed).slice(0, 5).join(', ')}`)
  if (d.filesTouched.length) {
    const files = dedupe(d.filesTouched).map((p) => basename(p) || p)
    parts.push(`touched ${files.slice(0, 4).join(', ')}${files.length > 4 ? ` +${files.length - 4} more` : ''}`)
  }
  if (d.errors.length) parts.push(`${d.errors.length} error${d.errors.length === 1 ? '' : 's'} (last: ${truncate(d.errors[d.errors.length - 1]!.message, 80)})`)
  return parts.join('; ') + '.'
}

const OUTCOME_VERB: Record<EpisodeOutcome, string> = {
  end_turn: 'Completed',
  max_steps: 'Stopped at step limit',
  cancelled: 'Cancelled',
  error: 'Failed'
}

function firstClause(s: string): string {
  const i = s.indexOf(';')
  return (i > 0 ? s.slice(0, i) : s).trim()
}

function dedupe(items: string[]): string[] {
  return [...new Set(items.filter(Boolean))]
}

function truncate(s: string, max: number): string {
  const clean = (s || '').replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

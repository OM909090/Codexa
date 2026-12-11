import {
  defaultImportance,
  defaultInterruptLevel,
  isTerminalStatus,
  type InterruptLevel,
  type LiveEventBody,
  type LiveTaskEvent
} from './events'
import type { LiveTaskView, TaskStore } from './TaskStore'

/**
 * LIVE RUNTIME — the update aggregator.
 *
 * Background tasks emit many small events; the owner should hear a few
 * meaningful developments. The aggregator is the step in between: for every task
 * of a conversation it takes the events the main assistant has NOT yet seen or
 * told (the store's seen/told watermarks), MERGES them into one development per
 * task (a question supersedes progress, a final report supersedes the findings
 * it summarizes), DEDUPES facts already told, CORRELATES the same finding
 * reported by two tasks, and SCORES the result so the narrative controller can
 * decide what — if anything — is worth saying now.
 *
 * It holds no state of its own beyond a short memory of the facts already told
 * (for novelty); the pending set is recomputed from the store on demand, so a
 * restart loses nothing (the watermarks persist).
 */

export type DevelopmentKind =
  | 'question'
  | 'failed'
  | 'completed'
  | 'blocked'
  | 'interrupted'
  | 'stalled'
  | 'finding'
  | 'waiting'
  | 'progress'
  | 'cancelled'
  | 'heartbeat'

export interface DevelopmentScores {
  /** How much it matters to the task's goal (0..1). */
  importance: number
  /** How soon the owner needs it (0..1, from the interrupt level). */
  urgency: number
  /** How much of it the owner has NOT heard yet (0..1). */
  novelty: number
  /** How sure the task is (0..1). */
  confidence: number
  /** Overlap with what the owner is talking about right now (0..1). */
  userRelevance: number
  /** How well it fits in one spoken sentence (0..1). */
  speakability: number
}

export interface Development {
  /** Stable identity of this merged unit (tasks + covered seqs). */
  key: string
  kind: DevelopmentKind
  tasks: Array<{ taskId: string; ordinal: number; title: string; seq: number }>
  /** Fact lines, verbatim from the tasks — UNTRUSTED (derived from what they read). */
  facts: string[]
  question?: { taskId: string; questionId: string; text: string; options?: string[] }
  level: InterruptLevel
  scores: DevelopmentScores
  priority: number
  at: number
}

export interface PendingResult {
  developments: Development[]
  /** Task seqs whose new events carried nothing new (already told, or only
   *  bookkeeping) — safe to mark SEEN so they are never re-evaluated. */
  settled: Array<{ taskId: string; seq: number }>
}

const LEVEL_URGENCY: Record<InterruptLevel, number> = { low: 0.2, medium: 0.5, high: 0.8, critical: 1 }
const LEVEL_RANK: Record<InterruptLevel, number> = { low: 0, medium: 1, high: 2, critical: 3 }

export function levelAtLeast(level: InterruptLevel, min: InterruptLevel): boolean {
  return LEVEL_RANK[level] >= LEVEL_RANK[min]
}

function maxLevel(a: InterruptLevel, b: InterruptLevel): InterruptLevel {
  return LEVEL_RANK[a] >= LEVEL_RANK[b] ? a : b
}

/** Events per task considered for one development (the tail wins). */
const MAX_EVENTS_PER_TASK = 400
/** Findings folded into one development. */
const MAX_FACTS = 3
/** Facts remembered per task for novelty. */
const TOLD_MEMORY = 24
/** Below this, a development is a repeat of what was already said. */
const MIN_NOVELTY = 0.25
/** Two findings this similar (token Jaccard) are the same finding. */
const SAME_FACT = 0.6

const STOP = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'has', 'have', 'had', 'its', 'but',
  'not', 'you', 'your', 'our', 'they', 'them', 'their', 'into', 'about', 'than', 'then', 'there', 'here', 'also',
  'can', 'will', 'just', 'what', 'which', 'when', 'where', 'who', 'how', 'all', 'any', 'one', 'two', 'out', 'now'
])

/**
 * Content-word set of a text (lowercased, ≥3 chars, no stop words). Unicode-aware:
 * combining marks (`\p{M}`) stay inside a word — Devanagari vowel signs and the
 * virama are marks, and splitting on them shredded every Hindi word into
 * fragments too short to count.
 */
export function contentWords(text: string): Set<string> {
  const out = new Set<string>()
  for (const w of text.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u)) {
    if (w.length >= 3 && !STOP.has(w)) out.add(w)
  }
  return out
}

/** Token Jaccard similarity (0..1). */
export function similarity(a: string, b: string): number {
  const A = contentWords(a)
  const B = contentWords(b)
  if (A.size === 0 || B.size === 0) return 0
  let inter = 0
  for (const w of A) if (B.has(w)) inter++
  return inter / (A.size + B.size - inter)
}

/** How much of `text`'s content the recent owner speech touches (0..1). */
function relevance(text: string, recent: string): number {
  if (!recent.trim()) return 0
  const A = contentWords(text)
  const R = contentWords(recent)
  if (A.size === 0 || R.size === 0) return 0
  let hit = 0
  for (const w of R) if (A.has(w)) hit++
  return Math.min(1, hit / Math.max(1, Math.min(R.size, 6)))
}

function clip(s: string, max: number): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

const SPEAKABILITY: Record<DevelopmentKind, number> = {
  question: 1,
  failed: 1,
  completed: 1,
  blocked: 1,
  interrupted: 1,
  stalled: 0.9,
  finding: 0.9,
  cancelled: 0.7,
  waiting: 0.6,
  progress: 0.5,
  heartbeat: 0.4
}

export function priorityOf(s: DevelopmentScores): number {
  return (
    0.35 * s.importance +
    0.25 * s.urgency +
    0.15 * s.novelty +
    0.1 * s.confidence +
    0.1 * s.userRelevance +
    0.05 * s.speakability
  )
}

export interface UpdateAggregatorOptions {
  /** What a running task is doing right now (the supervisor's live pulse), for
   *  status lines that must not claim progress the task is not making. */
  liveness?: (taskId: string) => string | undefined
}

export class UpdateAggregator {
  /** Facts already told per task (normalized), for novelty scoring. */
  private readonly told = new Map<string, string[]>()
  /** Developments currently being narrated — never picked twice. */
  private readonly inFlight = new Set<string>()

  constructor(
    private readonly store: TaskStore,
    private readonly opts: UpdateAggregatorOptions = {}
  ) {}

  /**
   * The developments of a conversation the owner has not heard and the main
   * assistant has not seen, merged and scored, highest priority first.
   */
  pending(conversationKey: string, ctx: { recentOwnerText?: string } = {}): PendingResult {
    const developments: Development[] = []
    const settled: Array<{ taskId: string; seq: number }> = []
    for (const view of this.store.list(conversationKey, 30)) {
      const after = Math.max(view.seenSeq, view.toldSeq)
      if (view.lastSeq <= after) continue
      const events = this.store.events(view.taskId, after, MAX_EVENTS_PER_TASK)
      if (events.length === 0) continue
      const dev = this.developmentFor(view, events, ctx.recentOwnerText ?? '')
      if (!dev) {
        settled.push({ taskId: view.taskId, seq: view.lastSeq })
        continue
      }
      if (this.inFlight.has(dev.key)) continue
      if (dev.scores.novelty < MIN_NOVELTY && dev.kind !== 'question') {
        settled.push({ taskId: view.taskId, seq: view.lastSeq })
        continue
      }
      developments.push(dev)
    }
    return { developments: correlate(developments).sort((a, b) => b.priority - a.priority), settled }
  }

  /** A narration about these developments is being generated / spoken. */
  hold(devs: readonly Development[]): void {
    for (const d of devs) this.inFlight.add(d.key)
  }

  /** The narration was abandoned (the owner spoke first) — they are pending again. */
  release(devs: readonly Development[]): void {
    for (const d of devs) this.inFlight.delete(d.key)
  }

  /** The owner heard these: advance the told watermarks and remember the facts. */
  markTold(devs: readonly Development[]): void {
    for (const d of devs) {
      this.inFlight.delete(d.key)
      for (const t of d.tasks) {
        this.store.markTold(t.taskId, t.seq)
        const list = this.told.get(t.taskId) ?? []
        list.push(...d.facts.map((f) => f.toLowerCase()))
        this.told.set(t.taskId, list.slice(-TOLD_MEMORY))
      }
    }
  }

  /** Seen but deliberately not said (the narrator judged it not worth it). */
  markSeen(items: ReadonlyArray<Development | { taskId: string; seq: number }>): void {
    for (const item of items) {
      if ('tasks' in item) {
        this.inFlight.delete(item.key)
        for (const t of item.tasks) this.store.markSeen(t.taskId, t.seq)
      } else {
        this.store.markSeen(item.taskId, item.seq)
      }
    }
  }

  /**
   * A status update for a long, quiet task (the controller decides when). It says
   * what the task is doing RIGHT NOW — from the supervisor's live pulse — and what
   * it last reported. It used to say "still working" from the last tool it ran,
   * which is how a task stuck behind a timing-out model was reported as busy.
   */
  heartbeatFor(view: LiveTaskView): Development {
    const now = this.opts.liveness?.(view.taskId)
    const lastStep = view.lastActivity
      ? `last step: ${view.lastActivity.tool}${view.lastActivity.summary ? ` — ${view.lastActivity.summary}` : ''}`
      : undefined
    const facts: string[] = []
    if (now) facts.push(`right now: ${now}`)
    if (view.lastProgress) facts.push(`last reported: ${view.lastProgress.summary}`)
    else if (lastStep) facts.push(lastStep)
    if (facts.length === 0) facts.push('no report yet')
    const scores: DevelopmentScores = {
      importance: 0.2,
      urgency: LEVEL_URGENCY.low,
      novelty: 0.5,
      confidence: 1,
      userRelevance: 0,
      speakability: SPEAKABILITY.heartbeat
    }
    return {
      key: `${view.taskId}:heartbeat:${view.lastSeq}`,
      kind: 'heartbeat',
      tasks: [{ taskId: view.taskId, ordinal: view.ordinal, title: view.title, seq: view.lastSeq }],
      facts: facts.map((f) => clip(f, 300)),
      level: 'low',
      scores,
      priority: priorityOf(scores),
      at: view.updatedAt
    }
  }

  private developmentFor(view: LiveTaskView, events: LiveTaskEvent[], recent: string): Development | null {
    const lastEvent = events[events.length - 1]
    if (!lastEvent) return null
    const lastSeq = lastEvent.seq
    const at = lastEvent.at
    const task = { taskId: view.taskId, ordinal: view.ordinal, title: view.title, seq: lastSeq }
    const of = <T extends LiveEventBody['type']>(type: T): Array<Extract<LiveTaskEvent, { type: T }>> =>
      events.filter((e): e is Extract<LiveTaskEvent, { type: T }> => e.type === type)
    const findings = of('FINDING')
    const topFindings = [...findings].sort((a, b) => b.importance - a.importance).slice(0, MAX_FACTS)

    let kind: DevelopmentKind | null = null
    let facts: string[] = []
    let level: InterruptLevel = 'low'
    let importance = 0
    let confidence = 1
    let question: Development['question']
    const consider = (e: LiveEventBody): void => {
      importance = Math.max(importance, defaultImportance(e))
      level = maxLevel(level, defaultInterruptLevel(e))
    }

    const terminal = [...events].reverse().find((e) => e.type === 'COMPLETED' || e.type === 'FAILED' || e.type === 'CANCELLED' || e.type === 'INTERRUPTED')
    const asked = of('QUESTION').filter((q) => view.pendingQuestion?.questionId === q.questionId).pop()

    if (asked && view.status === 'waiting_input') {
      kind = 'question'
      question = {
        taskId: view.taskId,
        questionId: asked.questionId,
        text: asked.question,
        ...(asked.options?.length ? { options: asked.options } : {})
      }
      facts = [asked.options?.length ? `${asked.question} (options: ${asked.options.join(' / ')})` : asked.question]
      for (const f of topFindings.slice(0, 2)) facts.push(f.summary)
      consider(asked)
    } else if (terminal && isTerminalStatus(view.status)) {
      consider(terminal)
      if (terminal.type === 'COMPLETED') {
        kind = 'completed'
        facts = [clip(terminal.report, 600)]
      } else if (terminal.type === 'FAILED') {
        kind = 'failed'
        facts = [clip(terminal.error, 400)]
      } else if (terminal.type === 'INTERRUPTED') {
        kind = 'interrupted'
        facts = [clip(terminal.reason, 200)]
      } else {
        // A cancel the voice assistant itself asked for is not news to anyone.
        const selfInflicted = /voice assistant/i.test(terminal.reason ?? '')
        if (selfInflicted) return null
        kind = 'cancelled'
        facts = [terminal.reason ? clip(terminal.reason, 200) : 'cancelled']
      }
    } else {
      const latestBlocked = of('BLOCKED').pop()
      const latestStalled = of('STALLED').pop()
      const latestProgress = of('PROGRESS').pop()
      if (latestBlocked && view.phase === 'blocked') {
        kind = 'blocked'
        facts = [clip(latestBlocked.reason, 300)]
        consider(latestBlocked)
      } else if (view.stalled && view.status === 'running' && latestStalled) {
        // Still stuck (a sign of life since would have cleared `view.stalled`). A
        // finding made before it stalled rides along rather than being lost.
        kind = 'stalled'
        facts = [view.stalled.reason]
        for (const f of topFindings.slice(0, 2)) facts.push(clip(f.summary, 300))
        consider(latestStalled)
      } else if (topFindings.length) {
        kind = 'finding'
        facts = dedupeFacts(topFindings.map((f) => clip(f.summary, 300)))
        for (const f of topFindings) consider(f)
        confidence = topFindings.reduce((n, f) => n + f.confidence, 0) / topFindings.length
      } else if (view.status === 'waiting_resource' && view.waitingFor) {
        const w = of('RESOURCE_WAITING').pop()
        if (!w) return null
        kind = 'waiting'
        facts = [`waiting for ${view.waitingFor.resource} — ${view.waitingFor.holder} is using it`]
        consider(w)
      } else if (latestProgress) {
        kind = 'progress'
        facts = [clip(latestProgress.summary, 300)]
        consider(latestProgress)
      }
    }
    if (!kind) return null

    const toldFacts = this.told.get(view.taskId) ?? []
    const novelty =
      toldFacts.length === 0
        ? 1
        : facts.reduce((n, f) => n + (1 - Math.max(0, ...toldFacts.map((t) => similarity(f, t)))), 0) / facts.length
    const scores: DevelopmentScores = {
      importance,
      urgency: LEVEL_URGENCY[level],
      novelty,
      confidence,
      userRelevance: relevance(`${view.title} ${facts.join(' ')}`, recent),
      speakability: Math.max(0, SPEAKABILITY[kind] - (facts.join(' ').length > 600 ? 0.2 : 0))
    }
    return {
      key: `${view.taskId}:${kind}:${lastSeq}`,
      kind,
      tasks: [task],
      facts,
      ...(question ? { question } : {}),
      level,
      scores,
      priority: priorityOf(scores),
      at
    }
  }
}

function dedupeFacts(facts: string[]): string[] {
  const out: string[] = []
  for (const f of facts) if (!out.some((o) => similarity(o, f) >= SAME_FACT)) out.push(f)
  return out
}

/** Merge findings two tasks reported about the same thing into one development. */
function correlate(devs: Development[]): Development[] {
  const out: Development[] = []
  for (const d of devs) {
    const twin =
      d.kind === 'finding'
        ? out.find((o) => o.kind === 'finding' && o.facts.some((a) => d.facts.some((b) => similarity(a, b) >= SAME_FACT)))
        : undefined
    if (!twin) {
      out.push(d)
      continue
    }
    twin.tasks.push(...d.tasks)
    twin.facts = dedupeFacts([...twin.facts, ...d.facts]).slice(0, MAX_FACTS)
    twin.level = maxLevel(twin.level, d.level)
    twin.scores = {
      importance: Math.max(twin.scores.importance, d.scores.importance),
      urgency: Math.max(twin.scores.urgency, d.scores.urgency),
      novelty: Math.max(twin.scores.novelty, d.scores.novelty),
      // Two tasks independently agreeing is corroboration.
      confidence: Math.min(1, Math.max(twin.scores.confidence, d.scores.confidence) + 0.1),
      userRelevance: Math.max(twin.scores.userRelevance, d.scores.userRelevance),
      speakability: Math.min(twin.scores.speakability, d.scores.speakability)
    }
    twin.priority = priorityOf(twin.scores)
    twin.key = `${twin.key}+${d.key}`
    twin.at = Math.max(twin.at, d.at)
  }
  return out
}

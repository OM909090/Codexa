import { createLogger } from '@shared/logger'
import { levelAtLeast, type Development, type UpdateAggregator } from './UpdateAggregator'
import type { LiveTaskView } from './TaskStore'

const log = createLogger('live:narrative')

/**
 * LIVE RUNTIME — the narrative controller: WHEN to speak between turns.
 *
 * The conversation belongs to the owner. The controller watches three signals —
 * is the owner speaking, is the assistant speaking, is a main-assistant turn in
 * flight — and the aggregator's pending developments, and speaks only in a
 * NATURAL GAP: nobody talking, no turn running. There is no timer on that path:
 * the moment the gap opens (the owner stops, playback drains, a turn ends) or a
 * development lands in an open gap, it is evaluated. The only timer is the
 * optional "still working" heartbeat for a long task in a long silence.
 *
 * What it will say, by interrupt level:
 *   CRITICAL — at once, cutting the assistant's OWN speech (never the owner's).
 *   HIGH / MEDIUM — at the next natural gap.
 *   LOW — never on its own: it rides along with a higher-level update, or the
 *         main assistant sees it in its TASKS block on the next turn.
 *
 * Whatever the main assistant already SAW in a turn is not narrated again (the
 * aggregator excludes it), and a narration the owner talks over is abandoned and
 * stays pending.
 */

export interface ConversationSignals {
  /** The owner is talking (renderer VAD). */
  ownerSpeaking: boolean
  /** Assistant audio is playing. */
  assistantSpeaking: boolean
  /** A main-assistant turn is running (it will see the TASKS block itself). */
  mainTurnActive: boolean
}

export type HoldReason = 'owner_speaking' | 'main_turn' | 'assistant_speaking' | 'in_flight' | 'only_low'

export type NarrationDecision =
  | { action: 'none' }
  | { action: 'hold'; reason: HoldReason }
  | { action: 'speak'; batch: Development[]; preempt: boolean }

/** Developments folded into one spoken update. */
const MAX_BATCH = 3

/** Pure decision: given the signals and what is pending, what now? */
export function decideNarration(
  signals: ConversationSignals,
  pending: readonly Development[],
  opts: { inFlight: boolean; maxBatch?: number }
): NarrationDecision {
  if (pending.length === 0) return { action: 'none' }
  if (signals.ownerSpeaking) return { action: 'hold', reason: 'owner_speaking' }
  if (opts.inFlight) return { action: 'hold', reason: 'in_flight' }
  const top = pending[0]!
  const critical = pending.filter((d) => d.level === 'critical')
  if (critical.length > 0) {
    // Cut our own speech (a reply or an older update) — never the owner's.
    return { action: 'speak', batch: critical.slice(0, opts.maxBatch ?? MAX_BATCH), preempt: signals.assistantSpeaking || signals.mainTurnActive }
  }
  if (signals.mainTurnActive) return { action: 'hold', reason: 'main_turn' }
  if (signals.assistantSpeaking) return { action: 'hold', reason: 'assistant_speaking' }
  if (!levelAtLeast(top.level, 'medium') && !pending.some((d) => levelAtLeast(d.level, 'medium'))) {
    return { action: 'hold', reason: 'only_low' }
  }
  // Highest first; low-level items ride along when there is room.
  return { action: 'speak', batch: pending.slice(0, opts.maxBatch ?? MAX_BATCH), preempt: false }
}

export interface NarrationPorts {
  /** Generate the spoken line for a batch, streaming deltas; null = stay silent. */
  narrate(batch: Development[], signal: AbortSignal, onText: (delta: string) => void): Promise<string | null>
  /** The speech output for one narration stream. */
  speech: {
    open(id: string): void
    push(id: string, delta: string): void
    close(id: string): void
    cancel(id: string): void
    /** Cut whatever the assistant is saying (critical preemption). */
    interrupt(): void
  }
  /** Record what was said in the main conversation (so its next turn knows). */
  recordSaid(text: string, batch: Development[]): void
  /** Running tasks of the conversation, for the heartbeat. */
  runningTasks(): LiveTaskView[]
  /** The owner's recent words (for relevance scoring). */
  recentOwnerText(): string
  /** Main-turn preemption: a CRITICAL update must stop a running main turn. */
  cancelMainTurn?(): void
}

export interface NarrativeOptions {
  /** A running task that has been quiet this long in an idle conversation gets a
   *  short "still working" line. 0 disables it. */
  heartbeatMs?: number
  now?: () => number
}

/** Default heartbeat: a long task in a long silence. */
const DEFAULT_HEARTBEAT_MS = 75_000

export class NarrativeController {
  private signals: ConversationSignals = { ownerSpeaking: false, assistantSpeaking: false, mainTurnActive: false }
  private inFlight: { batch: Development[]; ctl: AbortController; id: string; said: string } | null = null
  private seq = 0
  /** Last time each task was talked about (or created) — heartbeat bookkeeping. */
  private readonly lastToldAt = new Map<string, number>()
  private heartbeat: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  private readonly now: () => number
  private readonly heartbeatMs: number

  constructor(
    private readonly conversationKey: string,
    private readonly aggregator: UpdateAggregator,
    private readonly ports: NarrationPorts,
    opts: NarrativeOptions = {}
  ) {
    this.now = opts.now ?? Date.now
    this.heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
  }

  get state(): Readonly<ConversationSignals> {
    return this.signals
  }

  get narrating(): boolean {
    return this.inFlight !== null
  }

  /** Update the conversation signals; opening a gap re-evaluates at once. */
  signal(patch: Partial<ConversationSignals>): void {
    if (this.disposed) return
    const before = this.signals
    this.signals = { ...before, ...patch }
    // The owner started talking, or a main turn started: an update still being
    // generated is abandoned (it will be re-evaluated in the next gap).
    if (this.inFlight && ((patch.ownerSpeaking && !before.ownerSpeaking) || (patch.mainTurnActive && !before.mainTurnActive))) {
      this.inFlight.ctl.abort()
    }
    this.evaluate()
  }

  /**
   * Running tasks a status line may be given for. A STALLED one is left out: its
   * stall is a development of its own, and a periodic line on top of it would
   * only repeat "still stuck".
   */
  private heartbeatCandidates(): LiveTaskView[] {
    return this.ports.runningTasks().filter((t) => t.status === 'running' && !t.stalled)
  }

  /** A task event landed (store listener). */
  onTaskEvent(): void {
    this.evaluate()
  }

  /** Evaluate now: speak, hold, or arm the heartbeat. */
  evaluate(): void {
    if (this.disposed) return
    let pending: Development[]
    try {
      const result = this.aggregator.pending(this.conversationKey, { recentOwnerText: this.ports.recentOwnerText() })
      if (result.settled.length) this.aggregator.markSeen(result.settled)
      pending = result.developments
    } catch (err) {
      log.warn('could not compute pending developments', err)
      return
    }
    const decision = decideNarration(this.signals, pending, { inFlight: this.inFlight !== null })
    if (decision.action === 'speak') {
      this.clearHeartbeat()
      void this.speak(decision.batch, decision.preempt)
      return
    }
    this.armHeartbeat()
  }

  /** Stop an update that is being generated or spoken (the owner pressed Stop). */
  abortNarration(): void {
    this.inFlight?.ctl.abort()
  }

  dispose(): void {
    this.disposed = true
    this.clearHeartbeat()
    if (this.inFlight) this.inFlight.ctl.abort()
  }

  private async speak(batch: Development[], preempt: boolean): Promise<void> {
    this.aggregator.hold(batch)
    const id = `narration-${++this.seq}`
    const ctl = new AbortController()
    const flight = { batch, ctl, id, said: '' }
    this.inFlight = flight
    if (preempt) {
      // CRITICAL only. The assistant's own speech stops, and a running main turn
      // is cancelled: its reply would otherwise resume over the warning. The owner
      // hears the warning and can simply ask again.
      this.ports.speech.interrupt()
      if (this.signals.mainTurnActive) this.ports.cancelMainTurn?.()
    }
    this.ports.speech.open(id)
    let text: string | null = null
    try {
      text = await this.ports.narrate(batch, ctl.signal, (delta) => {
        flight.said += delta
        this.ports.speech.push(id, delta)
      })
    } catch (err) {
      log.warn('narration failed', err)
      text = null
    }
    if (this.inFlight === flight) this.inFlight = null
    if (ctl.signal.aborted) {
      this.ports.speech.cancel(id)
      if (flight.said.trim()) {
        // Some of it was already spoken before the owner cut in: that much was told.
        this.told(batch, flight.said.trim())
      } else {
        this.aggregator.release(batch)
      }
    } else {
      this.ports.speech.close(id)
      if (text) this.told(batch, text)
      else this.aggregator.markSeen(batch)
    }
    if (!this.disposed) this.evaluate()
  }

  private told(batch: Development[], text: string): void {
    this.aggregator.markTold(batch)
    const at = this.now()
    for (const d of batch) for (const t of d.tasks) this.lastToldAt.set(t.taskId, at)
    try {
      this.ports.recordSaid(text, batch)
    } catch (err) {
      log.warn('could not record a narration in the conversation', err)
    }
  }

  private armHeartbeat(): void {
    this.clearHeartbeat()
    if (this.heartbeatMs <= 0 || this.disposed) return
    const running = this.heartbeatCandidates()
    if (running.length === 0) return
    const now = this.now()
    const due = running.map((t) => {
      const last = Math.max(this.lastToldAt.get(t.taskId) ?? 0, t.createdAt)
      return { t, at: last + this.heartbeatMs }
    })
    const next = due.reduce((a, b) => (b.at < a.at ? b : a))
    const wait = Math.max(1_000, next.at - now)
    this.heartbeat = setTimeout(() => {
      this.heartbeat = null
      this.fireHeartbeat()
    }, wait)
    if (typeof this.heartbeat.unref === 'function') this.heartbeat.unref()
  }

  private fireHeartbeat(): void {
    if (this.disposed || this.inFlight) return
    const s = this.signals
    if (s.ownerSpeaking || s.assistantSpeaking || s.mainTurnActive) {
      this.armHeartbeat()
      return
    }
    const now = this.now()
    const stale = this.heartbeatCandidates().filter(
      (t) => now - Math.max(this.lastToldAt.get(t.taskId) ?? 0, t.createdAt) >= this.heartbeatMs
    )
    if (stale.length === 0) {
      this.armHeartbeat()
      return
    }
    // One line for all of them; each counts as told for the next interval.
    const batch = stale.slice(0, MAX_BATCH).map((t) => this.aggregator.heartbeatFor(t))
    for (const t of stale) this.lastToldAt.set(t.taskId, now)
    void this.speak(batch, false)
  }

  private clearHeartbeat(): void {
    if (this.heartbeat) clearTimeout(this.heartbeat)
    this.heartbeat = null
  }
}

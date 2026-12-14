import type { ChatMessage, WorkspaceId } from '@shared/types'
import { createLogger } from '@shared/logger'
import type { IEventBus, IMemoryService, IProviderService, ISessionService } from '../contracts'
import { NarrativeController, type ConversationSignals } from './NarrativeController'
import { narrate } from './narrator'
import { LIVE_CHARACTER } from './prompts'
import type { SpeechScheduler } from './SpeechScheduler'
import type { TaskStore } from './TaskStore'
import type { TaskSupervisor } from './TaskSupervisor'
import { UpdateAggregator } from './UpdateAggregator'

const log = createLogger('live:conversation')

export interface LiveConversationDeps {
  /** The main conversation's memory key (what delegate_task records as its tasks' conversation). */
  conversationKey: string
  workspace: WorkspaceId
  /** The main conversation's session (narrations are persisted into it). */
  sessionId?: string
  store: TaskStore
  /** `liveness` feeds status lines the running tasks' real pulse (optional for tests). */
  supervisor: Pick<TaskSupervisor, 'worldModel'> & Partial<Pick<TaskSupervisor, 'liveness'>>
  provider: IProviderService
  memory: IMemoryService
  session: Pick<ISessionService, 'append'>
  bus: IEventBus
  speech: SpeechScheduler
  /** Override the built-in character (the same persona the main assistant uses). */
  character?: string
  /** Model for narration lines (empty = the configured model). */
  narrationModel?: string
  heartbeatMs?: number
  /** Stop the running main turn (critical preemption only). */
  cancelMainTurn?: () => void
}

/** Transcript turns the narrator sees for continuity. */
const TAIL_MESSAGES = 8

/**
 * One live voice conversation's between-turn voice: the aggregator, the
 * narrative controller and the narrator, wired to the conversation's memory,
 * transcript and speech output. The voice engine holds one per active session
 * and feeds it the conversation signals (owner speaking, playback, main turn).
 */
export class LiveConversation {
  readonly controller: NarrativeController
  readonly aggregator: UpdateAggregator
  private readonly unsub: () => void
  private narrationSeq = 0

  constructor(private readonly deps: LiveConversationDeps) {
    this.aggregator = new UpdateAggregator(deps.store, { liveness: (taskId) => deps.supervisor.liveness?.(taskId) })
    this.controller = new NarrativeController(
      deps.conversationKey,
      this.aggregator,
      {
        narrate: (batch, signal, onText) => this.narrateBatch(batch, signal, onText),
        speech: {
          open: (id) => deps.speech.open(id, 'narration'),
          push: (id, delta) => deps.speech.push(id, delta),
          close: (id) => deps.speech.close(id),
          cancel: (id) => deps.speech.cancel(id),
          interrupt: () => deps.speech.interrupt()
        },
        recordSaid: (text) => this.recordSaid(text),
        runningTasks: () => deps.store.list(deps.conversationKey, 20).filter((t) => t.status === 'running'),
        recentOwnerText: () => this.recentOwnerText(),
        ...(deps.cancelMainTurn ? { cancelMainTurn: deps.cancelMainTurn } : {})
      },
      { ...(deps.heartbeatMs !== undefined ? { heartbeatMs: deps.heartbeatMs } : {}) }
    )
    // Tool-by-tool activity is bookkeeping, not news: only meaningful events
    // wake the controller (the heartbeat covers a long, quiet task).
    this.unsub = deps.store.onEvent((e) => {
      if (e.conversationKey !== deps.conversationKey || e.type === 'ACTIVITY') return
      this.controller.onTaskEvent()
    })
  }

  signal(patch: Partial<ConversationSignals>): void {
    this.controller.signal(patch)
  }

  /** The owner stopped the voice: drop an update in progress. */
  abortNarration(): void {
    this.controller.abortNarration()
  }

  dispose(): void {
    this.unsub()
    this.controller.dispose()
  }

  private async narrateBatch(
    batch: Parameters<typeof narrate>[1]['developments'],
    signal: AbortSignal,
    onText: (delta: string) => void
  ): Promise<string | null> {
    const d = this.deps
    const active = d.store.list(d.conversationKey, 20).filter((t) => t.status === 'running' || t.status === 'waiting_input' || t.status === 'waiting_resource').length
    const result = await narrate(
      d.provider,
      {
        character: d.character?.trim() || LIVE_CHARACTER,
        tail: this.tail(),
        world: d.supervisor.worldModel(d.conversationKey, { markSeen: false }),
        developments: batch,
        activeTasks: Math.max(active, new Set(batch.flatMap((b) => b.tasks.map((t) => t.taskId))).size)
      },
      signal,
      onText,
      d.narrationModel ? { model: d.narrationModel } : undefined
    )
    if (result.usage) {
      // Real spend, attributed to the conversation's session — but an auxiliary
      // call, never a conversation turn or a context reading.
      d.bus.emit('agent:event', {
        type: 'usage',
        taskId: `narration-${++this.narrationSeq}`,
        workspace: d.workspace,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        ...(result.usage.estimated ? { estimated: true } : {}),
        ...(result.usage.costUsd ? { costUsd: result.usage.costUsd } : {}),
        ...(result.usage.model ? { model: result.usage.model } : {}),
        ...(result.usage.cachedTokens ? { cachedTokens: result.usage.cachedTokens } : {}),
        purpose: 'narration',
        ...(d.sessionId ? { sessionId: d.sessionId } : {})
      })
    }
    if (result.error && result.error !== 'aborted') log.warn('narration line failed', { error: result.error })
    return result.text
  }

  /** What the assistant said between turns becomes part of the conversation. */
  private recordSaid(text: string): void {
    const d = this.deps
    const msg: ChatMessage = { role: 'assistant', content: text }
    const ref = d.sessionId ? d.session.append(d.sessionId, msg, 'voice-narration') : undefined
    d.memory.remember(d.conversationKey, msg, ref || undefined)
    d.bus.emit('live:narration', {
      conversationKey: d.conversationKey,
      workspace: d.workspace,
      ...(d.sessionId ? { sessionId: d.sessionId } : {}),
      text,
      at: Date.now()
    })
  }

  private tail(): Array<{ role: 'owner' | 'assistant'; text: string }> {
    const out: Array<{ role: 'owner' | 'assistant'; text: string }> = []
    for (const m of this.deps.memory.recall(this.deps.conversationKey).slice(-TAIL_MESSAGES * 2)) {
      if ((m.role !== 'user' && m.role !== 'assistant') || !m.content?.trim() || m.toolResults?.length) continue
      out.push({ role: m.role === 'user' ? 'owner' : 'assistant', text: m.content.trim().slice(0, 600) })
    }
    return out.slice(-TAIL_MESSAGES)
  }

  private recentOwnerText(): string {
    return this.tail()
      .filter((t) => t.role === 'owner')
      .slice(-2)
      .map((t) => t.text)
      .join(' ')
  }
}

import type { AgentEvent, WorkspaceId } from '@shared/types'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'

const log = createLogger('calls:agent-turn')

/** The bus the orchestrator emits its run events onto. */
export interface AgentEventBus {
  /** Returns an unsubscribe fn, so a finished turn leaves no listener behind. */
  on(event: string, handler: (payload: unknown) => void): () => void
}

/** How a call runs a turn through the desktop agent runtime. */
export interface AgentTurnRunner {
  chat: {
    start(
      workspace: WorkspaceId,
      text: string,
      opts?: { voice: true; hidden: true; taskId: string }
    ): Promise<{ taskId: string }>
    cancel(taskId: string): void
  }
  bus: AgentEventBus
}

/**
 * A voice turn as an agent run, with the reply collected rather than invented.
 *
 * WHY THIS EXISTS. The gateway can speak and hear, but it had no way to reach
 * the agent: `Orchestrator.run` is event-emitting and returns void, so there is
 * no text→text promise anywhere in this codebase to await. Rather than invent a
 * second path into the model, this subscribes to the SAME `agent:event` stream
 * the renderer consumes, buffers that run's `text_delta` chunks, and resolves on
 * its `done`.
 *
 * The reply is therefore exactly what a chat turn would have said — same
 * prompt, same tools, same history — and an aborted turn (barge-in, hang-up)
 * resolves empty rather than leaving the speaker holding a half sentence.
 */
export class CallAgentTurn {
  constructor(private readonly deps: AgentTurnRunner) {}

  /**
   * Run one spoken turn and return the assistant's final text.
   *
   * @param taskId A unique run id, so the buffered deltas are unambiguously
   *   this turn's. `ChatStartOptions.taskId` is honoured for the first event, so
   *   nothing can be attributed to the wrong call.
   */
  async run(
    workspace: WorkspaceId,
    text: string,
    taskId: string,
    signal: AbortSignal
  ): Promise<string> {
    let buffer = ''
    let settle: (() => void) | null = null
    const finished = new Promise<void>((resolve) => {
      settle = resolve
    })

    const onEvent = (payload: unknown): void => {
      const ev = payload as AgentEvent | undefined
      if (!ev || !('taskId' in ev) || ev.taskId !== taskId) return
      if (ev.type === 'text_delta') buffer += ev.text
      // `done` ends the run; `error` is the run saying it failed, which still
      // releases this waiter — the caller speaks an apology rather than hanging.
      if (ev.type === 'done' || ev.type === 'error') settle?.()
    }

    // The bus hands back the unsubscribe, so a finished call leaves nothing
    // subscribed. A long-lived gateway that leaked one listener per turn would
    // eventually walk every call's deltas.
    const off = this.deps.bus.on('agent:event', onEvent)

    const abort = (): void => this.deps.chat.cancel(taskId)
    // Barge-in and hang-up both cancel mid-generation, so the aborted stream
    // still reaches its `done` and the waiter is released here too.
    signal.addEventListener('abort', abort, { once: true })

    try {
      await this.deps.chat.start(workspace, text, { voice: true, hidden: true, taskId })
      // A model that streams nothing still ends in `done`; a chunk is only ever
      // appended to a reply that actually arrived.
      await (signal.aborted ? Promise.resolve() : finished)
    } catch (err) {
      swallow(err, 'calls.agent_turn_start_failed', { taskId })
    } finally {
      signal.removeEventListener('abort', abort)
      off()
    }

    return signal.aborted ? '' : buffer.trim()
  }

  /** Fire-and-forget shutdown path used when a call ends. */
  dispose(taskId: string): void {
    try {
      this.deps.chat.cancel(taskId)
    } catch (err) {
      log.warn('cancelling a call turn failed:', err)
    }
  }
}

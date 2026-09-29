import { describe, expect, it } from 'vitest'
import { ChatService } from '../main/chat/ChatService'
import { SessionService } from '../main/chat/SessionService'
import { EventBus } from '../main/core/EventBus'
import { MemoryService } from '../main/memory/MemoryService'
import type { IOrchestrator, RunOptions } from '../main/contracts'

/**
 * `isSuperseded` semantics — the predicate that decides whether a stopped run may
 * write its closing tool-seal turn.
 *
 * THE BUG THIS LOCKS DOWN. `isSuperseded` used to be derived as
 * `activeTaskByKey.get(key) !== taskId`, and `cancel()` clears that map
 * synchronously. So a plain user **Stop** made the predicate return `true` even
 * though nothing had superseded the run — and the orchestrator then SKIPPED the
 * seal on the one path with no `quiesce` protection.
 *
 * Consequence: durable memory + the transcript ended on a dangling `tool_use`,
 * which `repairToolPairs` DELETES on read. The model therefore had no record it
 * had called the tool, so on the next message it re-ran it and reported it as a
 * first attempt — a duplicated commit, a duplicated outbound message, a re-run
 * destructive command.
 *
 * The distinction that has to hold:
 *   • user Stop            → NOT superseded → the run seals the truth.
 *   • a newer prompt       → superseded     → the seal is suppressed (it would
 *                            otherwise land after the new user message).
 *   • resetConversation    → superseded     → memory is being wiped underneath it.
 */

/** Captures the `isSuperseded` predicate the orchestrator was handed, so the test
 *  can evaluate it at the exact moment the real seal would run. */
function harness(): {
  chat: ChatService
  /** Resolve the run for `taskId`, mimicking the orchestrator finishing. */
  finish: (taskId: string) => void
  /** Evaluate the predicate the run for `taskId` was given. */
  isSuperseded: (taskId: string) => boolean
  taskIds: string[]
} {
  const bus = new EventBus()
  const sessions = new SessionService(null, bus, null)
  const memory = new MemoryService(null)
  const predicates = new Map<string, () => boolean>()
  const resolvers = new Map<string, () => void>()
  const taskIds: string[] = []

  const orchestrator: IOrchestrator = {
    run: (opts: RunOptions) => {
      taskIds.push(opts.taskId)
      predicates.set(opts.taskId, () => opts.isSuperseded?.() ?? false)
      // Stay pending so the task is genuinely "unwinding" for the whole test —
      // this is the window in which the seal decision is actually made.
      return new Promise<void>((resolve) => resolvers.set(opts.taskId, resolve))
    }
  }

  return {
    chat: new ChatService(orchestrator, memory, sessions, bus),
    finish: (taskId) => resolvers.get(taskId)?.(),
    isSuperseded: (taskId) => predicates.get(taskId)?.() ?? false,
    taskIds
  }
}

describe('ChatService — cancel vs supersede (tool-seal correctness)', () => {
  it('a plain user Stop is NOT superseded, so the run still seals its tool trail', async () => {
    const h = harness()
    const { taskId } = await h.chat.start('code', 'do the thing')

    // The user presses Stop. Nothing has taken the conversation over.
    h.chat.cancel(taskId)

    // This is the assertion that matters: the run is free to write the truthful
    // "this tool already ran" seal into durable history.
    expect(h.isSuperseded(taskId)).toBe(false)
  })

  it('a newer prompt DOES supersede the previous run, so its seal is suppressed', async () => {
    const h = harness()
    const first = (await h.chat.start('code', 'first')).taskId

    // A second prompt on the SAME conversation takes over. `start` cancels and
    // quiesces the first run; because the orchestrator promise stays pending,
    // quiesce falls through on its bounded timeout — which is exactly the race
    // `isSuperseded` is the backstop for.
    const second = h.chat.start('code', 'second')
    // `start` awaits attachment validation before it claims the conversation, so
    // give it a tick to reach the takeover.
    await new Promise((r) => setTimeout(r, 10))

    // Evaluated while the first run is still unwinding.
    expect(h.isSuperseded(first)).toBe(true)

    h.finish(first)
    await second
    expect(h.isSuperseded(h.taskIds[1]!)).toBe(false)
  }, 10_000)

  it('resetConversation supersedes the in-flight run (its memory is being wiped)', async () => {
    const h = harness()
    const { taskId } = await h.chat.start('code', 'work')

    h.chat.resetConversation('code')

    // A seal here would be appended into the freshly-reset context.
    expect(h.isSuperseded(taskId)).toBe(true)
  })

  it('does not mark a DIFFERENT conversation superseded', async () => {
    const h = harness()
    const code = (await h.chat.start('code', 'a')).taskId
    const assistant = (await h.chat.start('assistant', 'b')).taskId

    h.chat.resetConversation('code')

    expect(h.isSuperseded(code)).toBe(true)
    expect(h.isSuperseded(assistant)).toBe(false)
  })

  it('reports a run as active while it is still unwinding after a cancel', async () => {
    const h = harness()
    const { taskId } = await h.chat.start('code', 'work')
    expect(h.chat.isTaskActive(taskId)).toBe(true)

    // Cancel trips the signal but the run has not finished unwinding yet — a
    // revert must still refuse during this window.
    h.chat.cancel(taskId)
    expect(h.chat.isTaskActive(taskId)).toBe(true)

    h.finish(taskId)
    await new Promise((r) => setTimeout(r, 0))
    expect(h.chat.isTaskActive(taskId)).toBe(false)
  })

  it('a Stop-then-resend still WAITS for the cancelled run to unwind', async () => {
    const h = harness()
    const first = (await h.chat.start('code', 'first')).taskId

    // Stop clears `activeTaskByKey`, which is what used to make the resend below
    // skip `quiesce` entirely and append its user message while the cancelled run
    // was still writing its closing turns.
    h.chat.cancel(first)

    let resendSettled = false
    const resend = h.chat.start('code', 'second').then((r) => {
      resendSettled = true
      return r
    })

    // Still blocked on the previous run unwinding (via `lastTaskByKey`).
    await new Promise((r) => setTimeout(r, 20))
    expect(resendSettled).toBe(false)

    h.finish(first)
    await resend
    expect(resendSettled).toBe(true)
  }, 10_000)
})

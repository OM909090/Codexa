import { describe, expect, it } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { SessionService } from '../main/chat/SessionService'
import type { TimelineTask } from '../renderer/main/lib/restoreTimeline'
import { mergeRestoredWithLive, restoredOnlyState } from '../renderer/main/lib/sessionStreamCache'

/**
 * Conversation revert has two halves: the backend truncates the durable
 * transcript, and the renderer replaces its live timeline with that truncated
 * prefix. The merge path is still correct for RESTORE (it keeps in-flight
 * tokens), but applying it to a REVERT resurrects the just-reverted prompt —
 * which looked to the owner like the button did nothing at all.
 */
describe('conversation revert refresh', () => {
  it('marks the emitted history as a revert and keeps only the surviving prefix', () => {
    const bus = new EventBus()
    const sessions = new SessionService(null, bus, null)
    const sid = sessions.create('assistant').sessionId
    sessions.append(sid, { role: 'user', content: 'keep me' } as never)
    sessions.append(sid, { role: 'assistant', content: 'kept reply' } as never)
    sessions.append(sid, { role: 'user', content: 'revert me' } as never)
    sessions.append(sid, { role: 'assistant', content: 'reverted reply' } as never)

    const seen: Array<[string, unknown[], unknown?]> = []
    bus.on('session:history', (...args) => seen.push(args as [string, unknown[], unknown?]))
    const surviving = sessions.truncateAfter(sid, 2)

    expect(surviving.map((m) => m.content)).toEqual(['keep me', 'kept reply'])
    expect(sessions.messages(sid).map((m) => m.content)).toEqual(['keep me', 'kept reply'])
    expect(seen.at(-1)?.[0]).toBe(sid)
    expect(seen.at(-1)?.[2]).toBe('revert')
  })

  it('drops the reverted live task instead of re-appending it like a restore', () => {
    const task = (taskId: string, userText: string): TimelineTask => ({
      taskId,
      workspace: 'assistant',
      title: userText,
      userText,
      status: 'done',
      items: [],
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      toolCount: 0
    })
    const reverted = task('old-task', 'revert me')
    const live = { tasks: [reverted], nextSeq: 9, droppedTurns: 0 }

    // The old behaviour: a normal restore merge keeps an unmatched live turn.
    expect(mergeRestoredWithLive([], live).tasks.map((t) => t.taskId)).toEqual(['old-task'])

    // The revert path: authoritative prefix wins, while ids stay monotonic.
    const next = restoredOnlyState([], live.nextSeq)
    expect(next.tasks).toEqual([])
    expect(next.nextSeq).toBe(9)
  })
})

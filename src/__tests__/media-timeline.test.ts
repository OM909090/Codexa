/**
 * The media bubbles an agent POSTS into a conversation, and the two transcript
 * properties they depend on.
 *
 *   1. The media is REBUILT from the persisted tool result, so a picture the
 *      agent posted is still there after a restart (the bytes stay on disk; the
 *      result carries the path).
 *   2. The restored task keeps the REAL agent run id, so the per-generation
 *      file REVERT — which is keyed by exactly that id — still matches a
 *      restored row. The rebuilt task used to carry a synthetic id (`r1`, …),
 *      so after a restart the Revert control was simply gone.
 *   3. The conversation revert's prompt ordinal is offset by the prompts the
 *      trimmed timeline dropped — the backend counts prompts across the WHOLE
 *      transcript, so without the offset the two indexes drift and reverting
 *      the oldest visible prompt truncated the session from its first prompt.
 */
import { describe, it, expect } from 'vitest'
import type { SessionMessage } from '../shared/ipc'
import { buildRestored, userTurnIndices, type TimelineTask } from '../renderer/main/lib/restoreTimeline'

const media = [
  {
    id: 'm_1',
    kind: 'image' as const,
    path: '/home/om/.codexa/workspaces/assistant/media/shot-abc.png',
    mime: 'image/png',
    name: 'shot-abc.png',
    size: 1234,
    source: 'remote' as const,
    url: 'https://example.com/shot.png'
  }
]

function task(over: Partial<TimelineTask>): TimelineTask {
  return {
    taskId: 't',
    workspace: 'assistant',
    title: 'Task',
    status: 'done',
    items: [],
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    toolCount: 0,
    ...over
  }
}

describe('buildRestored — media bubbles', () => {
  it('rebuilds the media bubble from the persisted tool result', () => {
    const messages: SessionMessage[] = [
      { role: 'user', content: 'show me the picture' },
      { role: 'assistant', content: 'Here it is.', toolUses: [{ id: 't1', name: 'post_media', input: {} }] },
      { role: 'user', content: '', toolResults: [{ toolUseId: 't1', content: 'Posted image.', media }] }
    ]
    const tasks = buildRestored(messages, 'assistant', () => 'r1')
    expect(tasks).toHaveLength(1)
    const mediaItems = tasks[0]!.items.filter((i) => i.kind === 'media')
    expect(mediaItems).toHaveLength(1)
    expect(mediaItems[0]!.kind === 'media' && mediaItems[0]!.media[0]!.path).toBe(media[0]!.path)
  })

  it('merges consecutive posts across the hidden post_media tool rows into one deck', () => {
    const second = [
      {
        id: 'm_2',
        kind: 'image' as const,
        path: '/home/om/.codexa/workspaces/assistant/media/shot-def.png',
        mime: 'image/png',
        name: 'shot-def.png',
        size: 2048,
        source: 'remote' as const,
        url: 'https://example.com/shot2.png'
      }
    ]
    const messages: SessionMessage[] = [
      { role: 'user', content: 'show me both' },
      { role: 'assistant', content: 'Posting.', toolUses: [{ id: 't1', name: 'post_media', input: {} }, { id: 't2', name: 'post_media', input: {} }] },
      { role: 'user', content: '', toolResults: [{ toolUseId: 't1', content: 'Posted.', media: [media[0]!] }] },
      { role: 'user', content: '', toolResults: [{ toolUseId: 't2', content: 'Posted.', media: second }] }
    ]
    const tasks = buildRestored(messages, 'assistant', () => 'r1')
    const mediaItems = tasks[0]!.items.filter((i) => i.kind === 'media')
    // One deck, two pictures — not two stacked single-image decks.
    expect(mediaItems).toHaveLength(1)
    expect(mediaItems[0]!.kind === 'media' && mediaItems[0]!.media.map((m) => m.name)).toEqual([
      'shot-abc.png',
      'shot-def.png'
    ])
  })

  it('keeps the real agent run id on the restored task', () => {
    const messages: SessionMessage[] = [
      { role: 'user', content: 'do a thing' },
      { role: 'assistant', content: 'Doing it.', toolUses: [{ id: 't1', name: 'write_file', input: {} }], taskId: 'task-42' }
    ]
    const tasks = buildRestored(messages, 'assistant', () => 'r1')
    // The revert state is keyed by the generation id (=== the agent task id),
    // so a synthetic id here would hide the Revert control forever.
    expect(tasks[0]!.taskId).toBe('task-42')
  })
})

describe('userTurnIndices', () => {
  it('numbers the prompts from zero when nothing was dropped', () => {
    const tasks = [task({ userText: 'a' }), task({ userText: 'b' })]
    expect(userTurnIndices(tasks, 0)).toEqual([0, 1])
  })

  it('offsets by the prompts the trimmed timeline dropped', () => {
    const tasks = [task({ userText: 'a' }), task({ userText: 'b' })]
    // 10 prompts fell off the top: the backend's ordinal for the first
    // VISIBLE prompt is 10, not 0 — without the offset it would revert the
    // session from its first prompt.
    expect(userTurnIndices(tasks, 10)).toEqual([10, 11])
  })

  it('does not advance for a task with no user message', () => {
    const tasks = [task({ userText: 'a' }), task({}), task({ userText: 'b' })]
    expect(userTurnIndices(tasks, 0)).toEqual([0, -1, 1])
  })

  it('counts a task that carries only images as a prompt', () => {
    const tasks = [task({ userImages: ['data:image/png;base64,AAA'] }), task({ userText: 'b' })]
    expect(userTurnIndices(tasks, 0)).toEqual([0, 1])
  })
})

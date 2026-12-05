import { useCallback, useState } from 'react'

/**
 * Per-agent-turn thumbs up/down feedback, stored locally.
 *
 * WHY LOCAL-ONLY: there is no feedback IPC, storage, or DB column anywhere
 * in the app — no `feedback` channel in `src/shared/ipc.ts`, no feedback
 * table, and no backend endpoint that would accept a rating. Adding one
 * would need a new IPC channel + main handler + persistence, which is out
 * of scope for this batch. So ratings live in localStorage, the same way the
 * app already persists session pin/archive/rename (`lib/sessionMeta.ts`).
 *
 * Keyed by `sessionId:taskId` (falling back to bare `taskId` when the caller
 * does not know the session, e.g. subagent drill-ins) so the same run id in
 * two sessions cannot collide. A rating is a nicety, never fatal: a corrupt
 * or full store just reads as "no feedback yet".
 *
 * Consequence to be honest about: feedback does not sync to another window
 * or device, and nothing in the backend ever sees it — it is a local signal
 * for the owner, not training data for the agent.
 */

export const MESSAGE_FEEDBACK_KEY = 'cdx.message.feedback.v1'

export type FeedbackValue = 'up' | 'down'

export type MessageFeedback = Record<string, FeedbackValue>

export function feedbackKey(sessionId: string | null | undefined, taskId: string): string {
  return sessionId ? `${sessionId}:${taskId}` : taskId
}

export function loadMessageFeedback(): MessageFeedback {
  try {
    const raw = localStorage.getItem(MESSAGE_FEEDBACK_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: MessageFeedback = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v === 'up' || v === 'down') out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

export function saveMessageFeedback(feedback: MessageFeedback): void {
  try {
    localStorage.setItem(MESSAGE_FEEDBACK_KEY, JSON.stringify(feedback))
  } catch {
    // Storage full / unavailable: feedback is a nicety, never fatal.
  }
}

/**
 * Owns the feedback map for one transcript. The key is scoped to the shown
 * session so a rating follows the turn it was given on.
 */
export function useMessageFeedback(sessionId: string | null | undefined): [
  MessageFeedback,
  (taskId: string, value: FeedbackValue) => void
] {
  const [feedback, setFeedback] = useState<MessageFeedback>(loadMessageFeedback)
  const toggle = useCallback(
    (taskId: string, value: FeedbackValue) => {
      const key = feedbackKey(sessionId, taskId)
      setFeedback((prev) => {
        const next: MessageFeedback = { ...prev }
        // Tapping the same thumb again clears the rating.
        if (next[key] === value) delete next[key]
        else next[key] = value
        saveMessageFeedback(next)
        return next
      })
    },
    [sessionId]
  )
  return [feedback, toggle]
}

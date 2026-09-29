import { createLogger } from '@shared/logger'
import type { AskAnswer, AskRequest, AskResponse } from '@shared/ipc'
import type { IAskService, IEventBus } from '../contracts'

const log = createLogger('chat:ask')

/**
 * How long a question batch waits for the owner before auto-resolving to the
 * recommended options. Generous — the agent deliberately chose to ask — but
 * bounded so an unanswered prompt can never hang the agent's turn forever.
 */
const ASK_TIMEOUT_MS = 5 * 60_000

/**
 * Backs the `ask_questions` tool (the agent→owner interactive form).
 *
 * `ask()` emits `ask:request` on the bus (the RendererFanout forwards it to the
 * UI) and parks a Promise keyed by the request id; the renderer's answers arrive
 * via `respond()`, which resolves it. If the owner never answers within
 * {@link ASK_TIMEOUT_MS}, or the task is cancelled, the batch AUTO-RESOLVES to
 * the RECOMMENDED options (falling back to the first option) so the agent never
 * hangs — and `ask:resolved` tells the UI to dismiss the now-stale form.
 *
 * Mirrors {@link ApprovalService}'s request/respond round-trip.
 */
export class AskService implements IAskService {
  private readonly pending = new Map<string, { resolve: (r: AskResponse) => void; cleanup: () => void }>()

  constructor(private readonly bus: IEventBus) {}

  ask(req: AskRequest, signal?: AbortSignal): Promise<AskResponse> {
    // Nothing to ask → return an empty response rather than parking forever.
    if (!req.questions || req.questions.length === 0) {
      return Promise.resolve({ id: req.id, answers: [], auto: true })
    }
    // Already cancelled before we prompt → auto-pick immediately, no form shown.
    if (signal?.aborted) {
      return Promise.resolve({ id: req.id, answers: autoAnswers(req), auto: true })
    }
    return new Promise<AskResponse>((resolve) => {
      let settled = false
      let onAbort: (() => void) | undefined
      const cleanup = (): void => {
        if (timer) clearTimeout(timer)
        if (onAbort && signal) signal.removeEventListener('abort', onAbort)
      }
      const settle = (res: AskResponse, viaUser: boolean): void => {
        if (settled) return
        settled = true
        this.pending.delete(req.id)
        cleanup()
        // When the owner did NOT submit (timeout / cancel auto-pick), tell the UI
        // to dismiss the form. A normal submit already removed it locally.
        if (!viaUser) this.bus.emit('ask:resolved', req.id)
        resolve(res)
      }
      this.pending.set(req.id, { resolve: (r: AskResponse) => settle(r, true), cleanup })
      // Auto-pick the recommended options if the owner never answers.
      const timer = setTimeout(() => settle({ id: req.id, answers: autoAnswers(req), auto: true }, false), ASK_TIMEOUT_MS)
      // Cancelled mid-wait → auto-pick so the agent's tool call unblocks instead
      // of hanging until the timeout.
      if (signal) {
        onAbort = (): void => settle({ id: req.id, answers: autoAnswers(req), auto: true }, false)
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.bus.emit('ask:request', req)
    })
  }

  respond(id: string, answers: AskAnswer[]): void {
    const entry = this.pending.get(id)
    if (!entry) {
      log.warn('no pending ask for', id)
      return
    }
    this.pending.delete(id)
    entry.cleanup()
    entry.resolve({ id, answers: Array.isArray(answers) ? answers : [] })
  }
}

/**
 * The recommended-by-default answer for a batch: each question resolves to its
 * `recommended` option(s), falling back to the first option (or empty for a
 * free-text question with no options). This is what an unanswered/cancelled
 * batch returns, so "auto-choose the recommended ones" is the safe default.
 * Exported so the tool + tests can assert the auto behaviour.
 */
export function autoAnswers(req: AskRequest): AskAnswer[] {
  return req.questions.map((q) => {
    const recommended = q.options.filter((o) => o.recommended).map((o) => o.value)
    if (recommended.length > 0) return { id: q.id, values: q.multi ? recommended : [recommended[0]!] }
    const first = q.options[0]
    return { id: q.id, values: first ? [first.value] : [] }
  })
}

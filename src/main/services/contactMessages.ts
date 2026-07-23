import type { AgentEvent } from '@shared/types'

/**
 * Contact-facing messages for the external chat bridges (Telegram / WhatsApp).
 *
 * WHY: the agent's raw `error` messages and abnormal-stop details are written
 * for the OPERATOR (the person running Codexa) — e.g. "No model selected —
 * choose one in Settings (Provider ▸ Model)". Those must NOT be relayed verbatim
 * to an EXTERNAL contact messaging the bot: they leak internal setup and are
 * useless to that person. The bridges therefore send these generic, friendly
 * substitutes to the remote contact, while the real actionable text still
 * surfaces on the operator's own surfaces (the in-app timeline + toast, and the
 * classified degradation report).
 */

/** The terminal reason carried on a `done` agent event. */
export type DoneReason = Extract<AgentEvent, { type: 'done' }>['reason']

/**
 * Generic message a remote contact receives when a turn ERRORS (no key, no
 * model, provider failure, …). Deliberately non-technical and non-leaking.
 */
export const CONTACT_ERROR_MESSAGE =
  "⚠ Sorry, I'm temporarily unavailable right now. Please try again in a little while."

/**
 * Short, non-technical message a remote contact receives when a turn STOPS
 * abnormally with no streamed reply. Returns `null` for normal completion and
 * user cancellation (the contact should get nothing extra in those cases).
 */
export function contactStopNotice(reason: DoneReason): string | null {
  switch (reason) {
    case 'end_turn':
    case 'cancelled':
      return null
    case 'rate_limited':
      return "I'm a bit overloaded right now — please try again in a moment."
    case 'context_exhausted':
      return 'That conversation got too long for me to continue. Could we start a fresh one?'
    case 'max_steps':
      return "I couldn't finish that in one go — could you rephrase it or break it into steps?"
    case 'tool_failure':
    case 'model_error':
    case 'crashed':
    case 'error':
    default:
      return "Sorry, I couldn't complete that just now. Please try again."
  }
}

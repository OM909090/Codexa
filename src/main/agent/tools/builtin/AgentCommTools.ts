import { isWorkspaceId, type WorkspaceId } from '@shared/types'
import type { IAgentCommService, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'

/** Targets a relay may address. WhatsApp/Telegram are reachable as GATEWAY
 *  agents (they resolve a contact + deliver with their own tools). */
const RELAY_TARGETS: WorkspaceId[] = ['assistant', 'code', 'studio', 'whatsapp', 'telegram']

/**
 * `message_agent` — the owner-facing edge of the agent network. Lets the
 * assistant/code/telegram agent hand a task to a NEIGHBOUR workspace agent and
 * get its response, without the owner leaving their current workspace.
 *
 * The canonical flow the owner asked for:
 *   owner → assistant: "tell John on WhatsApp I'll be late"
 *   assistant → message_agent(to:"whatsapp", message:"Send to John: I'll be late")
 *   → the WhatsApp GATEWAY agent wakes, resolves "John" (whatsapp_find_contact),
 *     delivers it (whatsapp_send_message), and replies "Sent to John."
 *   → this tool returns IMMEDIATELY (one-shot send); that confirmation (and the
 *     contact's later reply) are routed back to the caller ASYNCHRONOUSLY as
 *     separate messages when the target finishes — the caller never blocks.
 *
 * INITIATION is restricted to the owner's own trusted workspaces
 * (assistant/code/telegram) — a WhatsApp contact's agent can be a relay TARGET
 * but never an initiator, so a contact can't drive the owner's network.
 */
export function createAgentCommTools(comm: IAgentCommService): Tool[] {
  const messageAgent: Tool = {
    name: 'message_agent',
    description:
      'Hand a task to ANOTHER workspace agent — a ONE-SHOT SEND. Use this to reach across workspaces — ' +
      'e.g. ask the "whatsapp" agent to message a contact (give it the person + what to say; it resolves + ' +
      'sends), ask the "telegram" agent to message a Telegram chat, ask the "code" agent to do an ' +
      'engineering subtask, or ask the "studio" agent to make a video. You do NOT wait for it: this returns ' +
      'IMMEDIATELY once the task is handed off, and the target agent — WHEN IT FINISHES — replies back to you ' +
      'as a separate message (you are woken with its result). Do NOT call it again to "check"; just continue ' +
      'your own work. For a specific WhatsApp contact you may pass their JID (or Telegram chat id) as ' +
      '`conversationId`; otherwise the target agent resolves the recipient itself.',
    // Owner-trusted initiators only. A whatsapp contact's agent is a TARGET, not
    // an initiator (guarded again in the service).
    workspaces: ['assistant', 'code', 'studio', 'telegram'],
    destructive: true,
    // The target may run its own tools (search, send, etc.) — exempt from the 30s cap.
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          enum: RELAY_TARGETS,
          description: 'The workspace agent to hand the task to (assistant, code, studio, whatsapp, or telegram). Use "studio" to have the Content Studio produce a video.'
        },
        message: {
          type: 'string',
          description: 'The task/instruction for the target agent (what you want it to do, in plain language).'
        },
        conversationId: {
          type: 'string',
          description: 'Optional specific recipient for a channel target: a WhatsApp JID or Telegram chat id. Omit to let the target agent resolve the recipient.'
        }
      },
      required: ['to', 'message']
    },
    approvalReason(input): string | undefined {
      const to = String(input.to ?? '')
      const conv = typeof input.conversationId === 'string' && input.conversationId.trim() ? ` (${input.conversationId.trim()})` : ''
      return `Relays a task to the ${to} agent${conv} — it may send messages or run tools on your behalf.`
    },
    async run(input, signal): Promise<ToolResult> {
      const fromWorkspace: WorkspaceId = isWorkspaceId(input.__workspace) ? input.__workspace : 'assistant'
      const fromTaskId = typeof input.__taskId === 'string' ? input.__taskId : ''
      const toRaw = String(input.to ?? '').trim()
      const message = String(input.message ?? '').trim()
      if (!isWorkspaceId(toRaw) || !RELAY_TARGETS.includes(toRaw)) {
        return { text: `Invalid target. Use one of: ${RELAY_TARGETS.join(', ')}.`, isError: true }
      }
      if (!message) return { text: 'Provide a `message` describing what the target agent should do.', isError: true }
      const conversationId = typeof input.conversationId === 'string' && input.conversationId.trim() ? input.conversationId.trim() : undefined

      const result = await comm.relay(
        {
          fromWorkspace,
          fromTaskId,
          toWorkspace: toRaw,
          ...(conversationId ? { toConversation: conversationId } : {}),
          intent: message
        },
        signal
      )

      // Fire-and-forget: a successful hand-off returns 'sent' immediately. The
      // target's reply arrives later as a separate message (do NOT wait/re-check).
      if (result.status === 'sent') {
        return {
          text:
            result.response ??
            `Handed the task to the ${toRaw} agent. It will reply back to you when it finishes — you don't need to wait; continue your work.`
        }
      }
      // Retained for a synchronous caller (if any still awaits a full reply).
      if (result.status === 'responded') {
        return { text: `${toRaw} agent replied:\n${result.response ?? '(no reply text)'}` }
      }
      const reason =
        result.status === 'timeout' ? 'timed out'
        : result.status === 'declined' ? 'was declined'
        : 'failed'
      return { text: `Relay to ${toRaw} ${reason}: ${result.error ?? 'unknown error'}`, isError: true }
    }
  }

  return [messageAgent]
}

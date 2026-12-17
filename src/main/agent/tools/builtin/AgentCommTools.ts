import { isWorkspaceId, type WorkspaceId } from '@shared/types'
import type { IAgentCommService, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'

/** Targets a relay may address. WhatsApp/Telegram are reachable as GATEWAY
 *  agents (they resolve a contact + deliver with their own tools). */
const RELAY_TARGETS: WorkspaceId[] = ['assistant', 'code', 'whatsapp', 'telegram']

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
      'Hand a task to ANOTHER workspace agent — ONE-SHOT SEND: returns IMMEDIATELY; the target ' +
      'replies later as a separate message (you are woken with its result). Never re-call to "check" — ' +
      'continue your own work. E.g. ask "whatsapp" to message a contact (name + what to say), ' +
      '"telegram" to message a chat, "code" for engineering, "assistant" to research. Address an EXACT ' +
      'real session with `toSession` (reuse the same id across relays to continue that session); create a ' +
      'fresh session with `newProject: true` and reuse the id returned in the acknowledgement. Optional ' +
      '`conversationId` = specific WhatsApp JID / Telegram chat id; otherwise the target resolves it. ' +
      'Call list_workspace_sessions first when you need an existing session id.',
    // Owner-trusted initiators only. A whatsapp contact's agent is a TARGET, not
    // an initiator (guarded again in the service).
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: true,
    // The target may run its own tools (search, send, etc.) — exempt from the 30s cap.
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          enum: RELAY_TARGETS,
          description: 'The workspace agent to hand the task to (assistant, code, whatsapp, or telegram).'
        },
        message: {
          type: 'string',
          description: 'The task/instruction for the target agent (what you want it to do, in plain language).'
        },
        conversationId: {
          type: 'string',
          description: 'Optional specific recipient for a channel target: a WhatsApp JID or Telegram chat id. Omit to let the target agent resolve the recipient.'
        },
        toSession: {
          type: 'string',
          description:
            'Optional EXACT session id ("ws:<workspace>-<uuid>") owned by `to`: a real assistant/code/telegram session, or a WhatsApp MASTER session (ws:whatsapp-… bound to wa-master:…). The relay runs in that exact session; reuse the same id for follow-ups. Pass newProject: true instead to create a fresh one.'
        },
        newProject: {
          type: 'boolean',
          description:
            'Start a FRESH real target session (assistant/code, or a new WhatsApp master session) instead of reusing/creating the default. The acknowledgement returns its sessionId — pass that as toSession next time to continue it.'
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
      // The conversation THIS agent is in (the orchestrator injects it). Threaded
      // so the target's later reply is reported back INTO this same conversation
      // — e.g. a WhatsApp contact's reply reaches the exact Telegram chat that
      // asked, and stays in its session, instead of a generic relay lane where
      // the send tool can't resolve a recipient and the owner never sees it.
      const fromConversation = typeof input.__conversationId === 'string' && input.__conversationId.trim() ? input.__conversationId.trim() : undefined
      const fromSession = typeof input.__sessionId === 'string' && input.__sessionId.trim() ? input.__sessionId.trim() : undefined
      const toRaw = String(input.to ?? '').trim()
      const message = String(input.message ?? '').trim()
      if (!isWorkspaceId(toRaw) || !RELAY_TARGETS.includes(toRaw)) {
        return { text: `Invalid target. Use one of: ${RELAY_TARGETS.join(', ')}.`, isError: true }
      }
      if (!message) return { text: 'Provide a `message` describing what the target agent should do.', isError: true }
      const conversationId = typeof input.conversationId === 'string' && input.conversationId.trim() ? input.conversationId.trim() : undefined
      const toSession = typeof input.toSession === 'string' && input.toSession.trim() ? input.toSession.trim() : undefined
      const newProject = input.newProject === true

      const result = await comm.relay(
        {
          fromWorkspace,
          fromTaskId,
          ...(fromConversation ? { fromConversation } : {}),
          ...(fromSession ? { fromSession } : {}),
          toWorkspace: toRaw,
          ...(conversationId ? { toConversation: conversationId } : {}),
          ...(toSession ? { toSession } : {}),
          ...(newProject ? { newProject: true } : {}),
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

  const listSessions: Tool = {
    name: 'list_workspace_sessions',
    description:
      'List the REAL sessions of another workspace BEFORE using message_agent: returns exact session ids ' +
      '("ws:<workspace>-<uuid>"), titles, message counts and update times. Pass the chosen id as `toSession` ' +
      'on message_agent to continue that exact session (reuse the id on later relays instead of creating new ' +
      'sessions). For whatsapp only MASTER sessions are listed — contact chats are addressed by conversationId (JID).',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', enum: RELAY_TARGETS, description: 'Workspace whose sessions to list.' },
        query: { type: 'string', description: 'Optional filter on session title or id.' },
        limit: { type: 'number', description: 'Maximum sessions to return (default 20, max 50).' }
      },
      required: ['workspace']
    },
    async run(input): Promise<ToolResult> {
      const ws = String(input.workspace ?? '').trim()
      if (!isWorkspaceId(ws) || !RELAY_TARGETS.includes(ws)) {
        return { text: `Invalid workspace. Use one of: ${RELAY_TARGETS.join(', ')}.`, isError: true }
      }
      if (typeof comm.listWorkspaceSessions !== 'function') {
        return { text: 'Session discovery is not available in this build.', isError: true }
      }
      const limit = Math.max(1, Math.min(50, Math.floor(typeof input.limit === 'number' && Number.isFinite(input.limit) ? input.limit : 20)))
      const query = String(input.query ?? '').trim().toLowerCase()
      const all = await comm.listWorkspaceSessions(ws as WorkspaceId, query ? 50 : limit)
      const rows = (query ? all.filter((s) => s.id.toLowerCase().includes(query) || s.title.toLowerCase().includes(query)) : all).slice(0, limit)
      if (rows.length === 0) {
        return { text: `No ${ws} sessions found${query ? ` matching "${query}"` : ''}.${ws === 'whatsapp' ? ' WhatsApp contact chats use conversationId (a JID); only master sessions are addressable by session id.' : ''}` }
      }
      return {
        text:
          `${ws} sessions (${rows.length} of ${all.length}):\n` +
          rows
            .map(
              (s) =>
                `- ${s.id} — ${s.title}${s.master ? ' [master]' : ''}${s.active ? ' [active]' : ''} · ` +
                `${s.messageCount} message(s) · updated ${new Date(s.updatedAt).toISOString()}`
            )
            .join('\n') +
          '\nPass an id as message_agent.toSession to continue exactly that session.'
      }
    }
  }

  return [messageAgent, listSessions]
}

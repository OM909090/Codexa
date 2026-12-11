/**
 * WhatsApp capability dispatch — the enforced boundary between the agent and
 * the WhatsApp surface. Three fail-closed layers, checked before any tool runs:
 *
 *  1. A global denylist: prefix families a contact must never be able to induce
 *     (orchestration, desktop control, file export, deletion, …).
 *  2. Conversation scope:
 *       • the MASTER console may not message or react directly — it assigns the
 *         task to the chat's worker, which writes from its own history;
 *       • a chat's WORKER may not reach other contacts (no contact search, no
 *         status posts) and may not use the master's control tools;
 *       • `wa_master_*` tools run only in the master console.
 *  3. Target scope: a worker's scoped read tools must name its own chat. The
 *     builtin send tools resolve `to` (a name, number or JID) inside their own
 *     run(), where the resolved JID is compared to the chat — see MessagingTools.
 *
 * Pure: no I/O and no state. The table is pinned by tests.
 */
import { WA_MASTER_CONVERSATION_ID } from '@shared/waMaster'
import { normalizeJid } from '../../services/waJid'

export interface DispatchDecision {
  ok: boolean
  /** Short reason shown to the model when refused (single line, no secrets). */
  reason?: string
}

/**
 * Prefix families a third-party-driven WhatsApp turn must never invoke. One line each:
 *   swarm_*          multi-agent fan-out on the owner's machine on a contact's say-so.
 *   message_agent    inter-agent dispatch, hands a contact the command of other agents.
 *   schedule_*       unattended future work a contact could flood.
 *   relay_*          same family as message_agent (older alias).
 *   desktop_*, computer_use_*, cua_*, mcp__cua*, mcp__desktop*  drive the owner's GUI.
 *   send_file        leaks arbitrary local files; delivery goes through the master relay.
 *   export_*, delete_*, unlink_*, forget, share_screen  destructive or exfiltrating.
 */
const WHATSAPP_DENY_PREFIXES = [
  'swarm_',
  'message_agent',
  'message-agent',
  'schedule_',
  'relay_',
  'desktop_',
  'computer_use_',
  'cua_',
  'mcp__cua',
  'mcp__desktop',
  'send_file',
  'export_',
  'delete_',
  'unlink_',
  'forget',
  'share_screen',
  'write_file',
  'edit_file',
  'edit_many',
  'run_command',
  'check_command',
  'terminate_command',
  'render_document',
  'publish_shared_note',
  'restart_codexa',
  'install_mcp_server',
  'register_mcp_server',
  'install_marketplace_skill',
  'install_skill_repo',
  'launch_collaborative_team'
]

/** Exact tool names denied even under an allow prefix (finer-grained). */
const WHATSAPP_DENY_EXACT = new Set<string>([])

/** The master console's control surface. Only the master console may run these. */
export const MASTER_TOOL_PREFIX = 'wa_master_'

/** The master console never messages a contact itself: it assigns the chat's worker. */
const MASTER_CONSOLE_DENY_PREFIXES = ['whatsapp_send_', 'whatsapp_react']

/** Families withheld in EVERY WhatsApp conversation (workers, relay, and master console alike). */
const WHATSAPP_GLOBALLY_WITHHELD_PREFIXES = ['swarm_', 'send_file', 'delete_']

/**
 * Tools a chat's worker may never use: they enumerate or reach other contacts.
 * `mcp__whatsapp__download_media` fetches by message id, and the Go side resolves
 * that id without its chat, so a worker could fetch another chat's file. The
 * builtin `whatsapp_get_media` is the sanctioned path, and it checks the chat.
 */
const WORKER_CROSS_CHAT_TOOLS = new Set<string>([
  'whatsapp_find_contact',
  'whatsapp_send_status',
  'mcp__whatsapp__search_contacts',
  'mcp__whatsapp__list_chats',
  'mcp__whatsapp__get_direct_chat_by_contact',
  'mcp__whatsapp__get_last_interaction',
  'mcp__whatsapp__get_message_context',
  'mcp__whatsapp__download_media'
])

/** Builtin tools that default to the current chat when no target is named. */
const WORKER_TARGET_DEFAULTS_TO_CHAT = new Set<string>(['whatsapp_group_info'])

/** Input fields that name a chat. For a worker, each present value must be its own chat. */
const WORKER_CHAT_TARGET_FIELDS: Readonly<Record<string, readonly string[]>> = {
  whatsapp_group_info: ['to'],
  mcp__whatsapp__list_messages: ['chat_jid'],
  mcp__whatsapp__get_chat: ['chat_jid', 'jid'],
  mcp__whatsapp__get_contact_chats: ['jid']
}

/** Is this conversation key one WhatsApp chat (a DM or group JID)? */
export function isChatConversation(conversationId: string | undefined | null): boolean {
  const c = (conversationId ?? '').trim()
  return c.includes('@') && c !== WA_MASTER_CONVERSATION_ID
}

/**
 * May `toolName` run in this WhatsApp conversation with these inputs?
 * Only the `whatsapp` workspace is governed here; owner workspaces keep their
 * own approval model.
 */
export function dispatchDecision(
  toolName: string,
  workspace: string,
  conversationId: string = '',
  input: Record<string, unknown> = {}
): DispatchDecision {
  if (workspace !== 'whatsapp') return { ok: true }
  const name = toolName.trim().toLowerCase()
  if (!name) return { ok: false, reason: 'empty tool name refused' }
  const refuse = (reason: string): DispatchDecision => ({ ok: false, reason })
  const conv = (conversationId ?? '').trim()
  const isMaster = conv === WA_MASTER_CONVERSATION_ID
  const withheld = `tool ${name} is withheld from the WhatsApp surface (owner-only).`
  for (const prefix of WHATSAPP_GLOBALLY_WITHHELD_PREFIXES) {
    if (name === prefix || name.startsWith(prefix)) return refuse(withheld)
  }
  if (isMaster) {
    for (const prefix of MASTER_CONSOLE_DENY_PREFIXES) {
      if (name.startsWith(prefix)) {
        return refuse(
          'the master console does not message contacts directly: assign the task to that chat\u2019s worker (wa_master_assign_task).'
        )
      }
    }
    return { ok: true }
  }
  if (name.startsWith(MASTER_TOOL_PREFIX)) {
    return refuse(`tool ${name} runs only in the WhatsApp master console.`)
  }
  if (WHATSAPP_DENY_EXACT.has(name)) return refuse(withheld)
  for (const prefix of WHATSAPP_DENY_PREFIXES) {
    if (name === prefix || name.startsWith(prefix)) return refuse(withheld)
  }
  if (isChatConversation(conv)) {
    if (WORKER_CROSS_CHAT_TOOLS.has(name)) {
      return refuse(`tool ${name} can reach other contacts, so this chat's worker may not use it.`)
    }
    const fields = WORKER_CHAT_TARGET_FIELDS[name] ?? []
    for (const field of fields) {
      const raw = input[field]
      if (typeof raw !== 'string' || raw.trim() === '') continue
      if (normalizeJid(raw.trim()) !== normalizeJid(conv)) {
        return refuse(`this chat's worker may only act in its own chat (${field} names another chat).`)
      }
    }
    // Fail closed: an MCP read with no chat named would return every chat's data.
    // The builtin group-info tool defaults to the current chat, so it is exempt.
    if (fields.length > 0 && !WORKER_TARGET_DEFAULTS_TO_CHAT.has(name)) {
      const named = fields.some((f) => {
        const v = input[f]
        return typeof v === 'string' && v.trim() !== ''
      })
      if (!named) return refuse(`name this chat (its own JID) to use ${name}; without a chat it would reach every chat.`)
    }
  }
  return { ok: true }
}

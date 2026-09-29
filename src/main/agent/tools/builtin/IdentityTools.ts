import type { IIdentityService, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'
import { normalizeJid } from '../../../services/waJid'

/** The WhatsApp turn a tool call belongs to (see WhatsAppBridge.currentTurn). */
export interface IdentityToolsOptions {
  currentTurn?: (chatJid: string) => { senderJid: string; senderName: string; isOwner: boolean; isGroup: boolean } | undefined
}

/**
 * The profile scope a WhatsApp fact belongs to. Memory is PER PERSON, not per
 * chat: in a group, what the agent learns about a participant is stored under
 * that participant's own scope (`whatsapp#<their jid>` — the same key as their
 * direct chat), so Rahul is recognised in his DM and in every group alike, and
 * two participants never share one profile. `about: "chat"` describes the group
 * itself instead.
 */
function personScope(
  input: Record<string, unknown>,
  about: 'sender' | 'chat',
  opts: IdentityToolsOptions
): { scope?: string; label?: string; error?: string } {
  const threadScope = String(input.__scope ?? '')
  const chat = String(input.__conversationId ?? '')
  const isGroup = chat.endsWith('@g.us')
  if (String(input.__workspace ?? '') !== 'whatsapp' || !isGroup || about === 'chat') return { scope: threadScope }
  const turn = opts.currentTurn?.(chat)
  if (!turn || !turn.senderJid) return { scope: threadScope, label: 'this group' }
  if (turn.isOwner) {
    return { error: 'That message is from your OWNER — his profile is not editable from WhatsApp. Use about:"chat" to note something about this group.' }
  }
  return { scope: `whatsapp#${normalizeJid(turn.senderJid)}`, label: turn.senderName || 'this participant' }
}

/**
 * Tools that let the agent persist who it's working for and who it's talking
 * to. The conversation scope is injected by the orchestrator as `__scope`, so
 * the model never has to know the underlying JID/chat id — it just records
 * facts as it learns them, and they survive restarts via the IdentityService.
 */
/** Hard cap on a single durable memory note (pinned into every future prompt). */
const MAX_NOTE_CHARS = 2_000

export function createIdentityTools(identity: IIdentityService, opts: IdentityToolsOptions = {}): Tool[] {
  const rememberContact: Tool = {
    name: 'remember_contact',
    description:
      'Save who a PERSON is — their name, what to call them, their relationship to your owner, or notes — so you ' +
      'recognise them next time, in their direct chat AND in every group. In a direct chat it is the contact; in a ' +
      'GROUP it is the SENDER of the message you are answering (pass about:"chat" to describe the group itself). ' +
      'WHEN: the moment you learn any of that (they tell you, or it is obvious from the chat). Never for your ' +
      'owner. Only the fields you pass are updated. RETURNS: confirmation of what is now known.',
    // The external contact surface only (WhatsApp). Telegram is the owner's own
    // channel, so contacts aren't tracked there — the owner uses remember /
    // remember_owner instead.
    workspaces: ['whatsapp'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: "The person's name." },
        callThem: { type: 'string', description: 'What they want to be called.' },
        relation: { type: 'string', description: "Their relationship to your owner (e.g. 'brother', 'client')." },
        notes: { type: 'string', description: 'Anything else worth remembering about them.' },
        about: {
          type: 'string',
          enum: ['sender', 'chat'],
          description: 'Groups only: "sender" (default) = the person who wrote the message; "chat" = the group itself.'
        }
      }
    },
    async run(input): Promise<ToolResult> {
      const about = input.about === 'chat' ? 'chat' : 'sender'
      const target = personScope(input, about, opts)
      if (target.error) return { text: target.error, isError: true }
      const scope = target.scope ?? ''
      if (!scope || !scope.includes('#')) {
        return { text: 'No conversation scope — this tool only works inside a WhatsApp/Telegram thread.', isError: true }
      }
      const fields = {
        name: opt(input.name),
        callThem: opt(input.callThem),
        relation: opt(input.relation),
        notes: opt(input.notes)
      }
      // Reject a no-op call (every field empty/missing) so the model gets a
      // clear error instead of a misleading "Saved" that persisted nothing.
      if (!fields.name && !fields.callThem && !fields.relation && !fields.notes) {
        return { text: 'Nothing to save — provide at least one of name, callThem, relation, or notes.', isError: true }
      }
      const p = identity.updateProfile(scope, fields)
      const known = [p.name && `name ${p.name}`, p.relation && `relation ${p.relation}`, p.callThem && `call them ${p.callThem}`]
        .filter(Boolean)
        .join(', ')
      const who = target.label ?? 'this person'
      return { text: `Saved. I'll remember ${who}${known ? ` (${known})` : ''}.` }
    }
  }

  const rememberOwner: Tool = {
    name: 'remember_owner',
    description:
      'Save a stable fact about your OWNER (the person you work for): their name, what they want to be ' +
      'called, or a lasting preference. WHEN: the owner tells you their identity or a durable preference. ' +
      'This is the OWNER profile — distinct from remember_contact (someone you are chatting with) and from ' +
      'remember (any other fact). Shared across every workspace; only the fields you pass are updated. ' +
      'RETURNS: confirmation.',
    // Owner surfaces only (assistant/code/telegram — all driven by the owner).
    // The owner identity is cross-workspace and durable, so the EXTERNAL
    // whatsapp surface is deliberately excluded: an untrusted contact must not
    // be able to overwrite who the assistant thinks it works for (spoofing).
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: "Your owner's name." },
        callMe: { type: 'string', description: 'What your owner wants to be called.' },
        about: { type: 'string', description: 'A lasting fact or preference about your owner.' }
      }
    },
    async run(input): Promise<ToolResult> {
      const owner = { name: opt(input.name), callMe: opt(input.callMe), about: opt(input.about) }
      if (!owner.name && !owner.callMe && !owner.about) {
        return { text: 'Nothing to save — provide at least one of name, callMe, or about.', isError: true }
      }
      identity.setOwner(owner)
      return { text: 'Saved — I will remember that about you.' }
    }
  }

  const remember: Tool = {
    name: 'remember',
    description:
      'Durably remember an arbitrary piece of information for the long term — a fact, a command, a ' +
      'credential/secret, an instruction, or anything the user flags as important or says to "remember". ' +
      'WHEN: keeping something worth recalling that is NOT specifically the owner\u2019s identity (use ' +
      'remember_owner) or a chat contact\u2019s identity (use remember_contact). Global by default (recalled ' +
      'in all future conversations) unless `scopeToThisChat` is set. RETURNS: confirmation.',
    workspaces: 'all',
    // Durable, cross-session memory — pinned into EVERY future system prompt
    // via identity.contextFor(). A prompt-injected model (e.g. instructed by
    // scraped web content) could otherwise call this to silently persist a
    // malicious instruction/credential with zero user visibility. Gating it
    // behind approval (like a file write) gives the user a chance to catch
    // memory-poisoning attempts under `confirm-destructive`/`confirm-all`.
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        note: { type: 'string', description: 'The exact information to remember.' },
        label: { type: 'string', description: "Optional short tag, e.g. 'command', 'secret', 'preference'." },
        scopeToThisChat: {
          type: 'boolean',
          description: 'If true, remember it only for the current conversation instead of globally.'
        },
        aboutSender: {
          type: 'boolean',
          description:
            'WhatsApp groups: true = this fact is about the PERSON who wrote the message (kept with their own ' +
            'profile, recalled in their DM and every group); false/omitted = about this group.'
        }
      },
      required: ['note']
    },
    async run(input): Promise<ToolResult> {
      const note = opt(input.note)
      if (!note) return { text: 'Nothing to remember — provide the information in `note`.', isError: true }
      // Durable memories are pinned into EVERY future system prompt, so an
      // unbounded note bloats context/token cost forever and is a prime
      // memory-poisoning vector. Cap it (mirrors the say/artifact caps).
      if (note.length > MAX_NOTE_CHARS) {
        return { text: `That note is too long (max ${MAX_NOTE_CHARS} chars). Store a concise summary instead.`, isError: true }
      }
      const threadScope = String(input.__scope ?? '')
      // Only the EXTERNAL whatsapp surface (a different person) is forced to
      // conversation scope: an untrusted contact must not write GLOBAL memories
      // that then surface in the owner's (or other contacts') conversations
      // (memory poisoning). The owner surfaces (assistant/code/telegram) may
      // write global memories, honoring `scopeToThisChat` when the owner sets it.
      const isContactThread = String(input.__workspace ?? '') === 'whatsapp'
      let personalScope: string | undefined
      if (isContactThread && input.aboutSender === true) {
        const target = personScope(input, 'sender', opts)
        if (target.error) return { text: target.error, isError: true }
        personalScope = target.scope
      }
      const scope = isContactThread
        ? personalScope || threadScope || undefined
        : input.scopeToThisChat === true
          ? threadScope || undefined
          : undefined
      const saved = identity.addMemory(note, { label: opt(input.label), scope })
      return { text: `Got it — I'll remember that${saved.label ? ` (${saved.label})` : ''}${scope ? ' for this conversation' : ''}.` }
    }
  }

  const forget: Tool = {
    name: 'forget',
    description:
      'Delete a previously remembered item (saved via `remember`) when the user asks you to forget it. ' +
      'WHEN: the user says to forget or drop something. Pass a fragment of the remembered text (or its id) ' +
      'to match. RETURNS: how many items were removed.',
    // Owner surfaces only (assistant/code/telegram). The external whatsapp
    // surface is excluded so an untrusted contact can't wipe the owner's data.
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: { match: { type: 'string', description: 'Text fragment (or id) of the memory to forget.' } },
      required: ['match']
    },
    async run(input): Promise<ToolResult> {
      const match = opt(input.match)
      if (!match) return { text: 'Provide a fragment of what to forget.', isError: true }
      const removed = identity.forgetMemory(match)
      return { text: removed > 0 ? `Forgotten (${removed} item${removed > 1 ? 's' : ''}).` : 'Nothing matched that.' }
    }
  }

  return [rememberContact, rememberOwner, remember, forget]
}

function opt(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

import type { IIdentityService, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'

/**
 * Tools that let the agent persist who it's working for and who it's talking
 * to. The conversation scope is injected by the orchestrator as `__scope`, so
 * the model never has to know the underlying JID/chat id — it just records
 * facts as it learns them, and they survive restarts via the IdentityService.
 */
/** Hard cap on a single durable memory note (pinned into every future prompt). */
const MAX_NOTE_CHARS = 2_000

export function createIdentityTools(identity: IIdentityService): Tool[] {
  const rememberContact: Tool = {
    name: 'remember_contact',
    description:
      'Save what you have learned about the person in THIS conversation (their ' +
      'name, what to call them, their relationship to your owner, or any notes). ' +
      'Call this as soon as you learn any of it so you recognise them next time. ' +
      'Only the fields you pass are updated.',
    // Isolated, per-person threads only.
    workspaces: ['whatsapp', 'telegram'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: "The person's name." },
        callThem: { type: 'string', description: 'What they want to be called.' },
        relation: { type: 'string', description: "Their relationship to your owner (e.g. 'brother', 'client')." },
        notes: { type: 'string', description: 'Anything else worth remembering about them.' }
      }
    },
    async run(input): Promise<ToolResult> {
      const scope = String(input.__scope ?? '')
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
      return { text: `Saved. I'll remember this person${known ? ` (${known})` : ''}.` }
    }
  }

  const rememberOwner: Tool = {
    name: 'remember_owner',
    description:
      'Save a stable fact about your OWNER (the person you work for): their name, ' +
      'what they want to be called, or a lasting preference. Shared across every ' +
      'workspace. Only the fields you pass are updated.',
    // Owner-workspaces only: the owner identity is cross-workspace and durable,
    // so an untrusted WhatsApp/Telegram contact must not be able to overwrite
    // who the assistant thinks it works for (identity spoofing).
    workspaces: ['assistant', 'code'],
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
      'Durably remember ANY important information for the long term — a fact, a ' +
      'command, a credential/secret, an instruction, or anything the user flags as ' +
      'important or says to "remember". Works in every workspace; by default the ' +
      'memory is global and recalled in all future conversations. Use this whenever ' +
      'the user shares something worth keeping or explicitly asks you to remember it.',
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
      // An isolated per-person thread (whatsapp/telegram) is marked by a '#' in
      // the scope. FORCE such memories to conversation scope: an untrusted
      // contact must not be able to write GLOBAL memories that then surface in
      // the owner's (or other contacts') conversations — memory poisoning.
      const isIsolatedThread = threadScope.includes('#')
      const scope = isIsolatedThread
        ? threadScope || undefined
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
      'Delete a previously remembered item when the user asks you to forget it. ' +
      'Pass a fragment of the remembered text (or its id) to match.',
    // Owner-workspaces only: deleting durable memories from an untrusted remote
    // thread would let a contact wipe the owner's data.
    workspaces: ['assistant', 'code'],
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

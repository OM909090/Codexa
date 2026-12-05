/**
 * Pure JID helpers for the WhatsApp view (Item 8 — creative UI).
 *
 * The per-chat Memory panel labels a chat's memory scope from its JID alone:
 * a group JID (`@g.us`) is "per group", anything else is "per user". No
 * renderer state is involved, so this lives in a React-free module the node
 * test suite can import directly (the view itself cannot be imported under
 * vitest's node environment).
 */

/** True for a group-chat JID (`<id>@g.us`); false for DMs, LIDs and others. */
export function isGroupJid(jid: string): boolean {
  return jid.endsWith('@g.us')
}

/** The memory-scope label the Memory panel shows for a chat. */
export type WaMemoryScope = 'per user' | 'per group'

export function waScopeLabel(jid: string): WaMemoryScope {
  return isGroupJid(jid) ? 'per group' : 'per user'
}

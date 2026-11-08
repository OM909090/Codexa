import { isOwnerWorkspace, type WorkspaceId } from '@shared/types'

/**
 * UNIFIED KNOWLEDGE SCOPE RESOLVER — one definition for every store.
 *
 * Three logical knowledge domains, four workspace integrations:
 *   • KG_OWNER                    — assistant + code + telegram (one logical graph)
 *   • KG_WHATSAPP_PERSON/<jid>    — one independent scope per contact
 *   • KG_WHATSAPP_GROUP/<groupId> — one independent scope per group
 *
 * The owner graph and WhatsApp graphs never merge. Cross-domain sharing happens
 * only through an explicit, provenance-preserving shared projection — never a
 * silent copy.
 *
 * API SURFACE (deliberately retained — do not prune):
 *   • `permittedScopes`  — production: scope resolution for library/graph reads.
 *   • `sqlScopesFor`     — pure scope algebra mapping a logical scope to the SQL
 *                          scope/prefix values the graph and memory-book index use.
 *                          No production caller yet; retained as the specification
 *                          of the shared-projection SQL mapping (test-pinned), used
 *                          when the proxy's shared projection is the SQLite-backed
 *                          `shared-proxy` scope. Not dead code — a documented
 *                          contract used by the isolation test corpus.
 *   • `provenancePath`   — human-readable source id renderer used by diagnostics
 *                          and test pins; no renderer-facing consumer yet.
 */

export const OWNER_GRAPH = 'KG_OWNER'
/**
 * Curated, owner-published projection the WhatsApp proxy may READ (never write).
 * Owner workspaces publish notes into this scope via the `publish_shared_note`
 * tool; the proxy's read path resolves against this scope alone, never KG_OWNER,
 * never another contact's scope.
 */
export const SHARED_PROXY = 'KG_SHARED_PROXY'

export function personScope(contactId: string): string {
  return `KG_WHATSAPP_PERSON/${contactId}`
}

export function groupScope(groupId: string): string {
  return `KG_WHATSAPP_GROUP/${groupId}`
}

/**
 * Which logical scopes a caller may read. Fail-closed on unknown input.
 *
 * The `whatsapp` proxy surface reads ITS OWN scope plus the owner-published
 * shared projection — nothing else. Owner workspaces read OWNER_GRAPH plus the
 * shared projection (so owner agents can see what they published).
 */
export function permittedScopes(opts: {
  workspace?: WorkspaceId | string
  contactId?: string
  groupId?: string
}): string[] {
  const ws = typeof opts.workspace === 'string' ? opts.workspace : ''
  if (opts.groupId) return [groupScope(opts.groupId), SHARED_PROXY]
  if (opts.contactId) return [personScope(opts.contactId), SHARED_PROXY]
  if (isOwnerWorkspace(ws)) return [OWNER_GRAPH, SHARED_PROXY]
  // External contact surface: exact per-thread scope when resolvable, else none.
  if (ws === 'whatsapp' && opts.contactId) return [personScope(opts.contactId), SHARED_PROXY]
  return []
}

/** SQL scope values backing a logical scope (node `scope` column values). */
export function sqlScopesFor(logicalScope: string): { scopes: string[]; prefixes: string[] } {
  if (logicalScope === OWNER_GRAPH) {
    return { scopes: ['global', 'assistant', 'code', 'telegram'], prefixes: ['whatsapp#'] }
  }
  if (logicalScope === SHARED_PROXY) {
    return { scopes: ['shared-proxy'], prefixes: [] }
  }
  const person = /^KG_WHATSAPP_PERSON\/(.+)$/.exec(logicalScope)
  if (person?.[1]) return { scopes: [`whatsapp#${person[1]}`], prefixes: [] }
  const group = /^KG_WHATSAPP_GROUP\/(.+)$/.exec(logicalScope)
  if (group?.[1]) return { scopes: [`whatsapp#${group[1]}`], prefixes: [] }
  return { scopes: [], prefixes: [] }
}

/** Human-readable provenance path for a source record. */
export function provenancePath(src: {
  workspace: string
  sessionId?: string
  conversationId?: string
  contactId?: string
  groupId?: string
  messageId?: string | number
}): string {
  const msg = src.messageId !== undefined ? `/message:${src.messageId}` : ''
  if (src.groupId) return `whatsapp/group:${src.groupId}/session:${src.sessionId ?? '?'}${msg}`
  if (src.contactId) return `whatsapp/person:${src.contactId}/session:${src.sessionId ?? '?'}${msg}`
  if (src.workspace === 'telegram') {
    return `owner/telegram/chat:${src.conversationId ?? '?'
      }/session:${src.sessionId ?? '?'}${msg}`
  }
  return `owner/${src.workspace}/session:${src.sessionId ?? '?'}${msg}`
}

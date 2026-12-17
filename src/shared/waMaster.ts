/**
 * WhatsApp MASTER–WORKER model, shared by the main process and the renderer.
 *
 * One persistent WhatsApp Master Agent controls one persistent Personal Worker
 * per WhatsApp chat (a DM contact or a group). Every other Codexa workspace
 * reaches WhatsApp only through the master's relay gateway. These are the
 * durable shapes of that system (rows in `wa_workers`, `wa_instructions`,
 * `wa_worker_tasks`, `wa_relays`, `wa_master_events`) plus the few pure
 * helpers both sides need. No I/O here.
 */

/** The legacy/default master conversation prefix. A master session's
 *  conversation id is `wa-master:<sessionId>`; the bare `wa-master` is the
 *  migrated default master session. Never a WhatsApp JID, so it can never be
 *  routed to a contact and no contact turn can ever land in it. */
export const WA_MASTER_CONVERSATION_ID = 'wa-master'

/** Conversation id for one real master session in the `whatsapp` workspace. */
export function waMasterConversationId(sessionId: string): string {
  return `${WA_MASTER_CONVERSATION_ID}:${sessionId}`
}

/** True for the legacy `wa-master` conversation and any `wa-master:<session>`
 *  master-session conversation. */
export function isMasterConversation(conversationId: string | undefined | null): boolean {
  const c = (conversationId ?? '').trim()
  return c === WA_MASTER_CONVERSATION_ID || c.startsWith(`${WA_MASTER_CONVERSATION_ID}:`)
}

/** The session id encoded in a scoped master conversation id, or undefined. */
export function waMasterSessionIdFromConversation(conversationId: string | undefined | null): string | undefined {
  const c = (conversationId ?? '').trim()
  if (!c.startsWith(`${WA_MASTER_CONVERSATION_ID}:`)) return undefined
  const rest = c.slice(WA_MASTER_CONVERSATION_ID.length + 1).trim()
  return rest || undefined
}

/** True when a memory/tool scope key (`<workspace>#<conversationId>`) names a
 *  WhatsApp master conversation (legacy `wa-master` or `wa-master:<sid>`). */
export function isMasterScopeKey(scopeKey: string | undefined | null): boolean {
  const s = (scopeKey ?? '').trim()
  if (!s) return false
  const hash = s.indexOf('#')
  return hash >= 0 && isMasterConversation(s.slice(hash + 1))
}

export interface OwnerPrivilegeInput {
  __workspace?: unknown
  __conversationId?: unknown
  __scope?: unknown
  __ownerRelay?: unknown
}

/**
 * Canonical owner-privilege check for tool inputs (especially on the `whatsapp`
 * surface). Returns `true` when the turn is explicitly owner-relayed, runs in
 * the WhatsApp Master conversation (`wa-master`), or targets a `#wa-master`
 * scope.
 */
export function isOwnerPrivilegedInput(input: OwnerPrivilegeInput | null | undefined): boolean {
  if (!input) return false
  if (input.__ownerRelay === true) return true
  const convId = typeof input.__conversationId === 'string' ? input.__conversationId : undefined
  if (isMasterConversation(convId)) return true
  const scope = typeof input.__scope === 'string' ? input.__scope.trim() : ''
  return isMasterScopeKey(scope)
}

export type WaWorkerStatus =
  | 'initializing'
  | 'hydrating'
  | 'ready'
  | 'processing'
  | 'waiting_approval'
  | 'paused'
  | 'degraded'
  | 'failed'
  | 'recovering'

export const WA_WORKER_STATUSES: readonly WaWorkerStatus[] = [
  'initializing',
  'hydrating',
  'ready',
  'processing',
  'waiting_approval',
  'paused',
  'degraded',
  'failed',
  'recovering'
]

export type WaWorkerKind = 'dm' | 'group'

/** What the worker decided on its last turn. */
export type WaWorkerDecision = 'replied' | 'silent' | 'held' | 'error' | 'skipped'

export interface WaWorker {
  /** Stable id derived from the JID — identical across restarts. */
  id: string
  /** Canonical chat JID the worker serves (contact DM or group). */
  jid: string
  kind: WaWorkerKind
  displayName: string
  status: WaWorkerStatus
  /** Short human reason for the current status ('' when none). */
  statusDetail: string
  paused: boolean
  createdAt: number
  updatedAt: number
  lastActiveAt?: number
  lastInboundAt?: number
  /** Clipped text of the last processed inbound message. */
  lastInboundText?: string
  lastOutboundAt?: number
  /** Clipped text of the last reply the worker delivered. */
  lastResponse?: string
  lastDecision?: WaWorkerDecision
  /** Messages in the complete archive for this chat at the last hydration. */
  historyMessages: number
  hydratedAt?: number
  turns: number
  errorCount: number
  consecutiveErrors: number
  lastError?: string
  lastErrorAt?: number
  /** Agent task id of the turn in flight, if any. */
  currentTaskId?: string
  /** Global instruction version the worker applied on its last turn. */
  globalVersionSeen: number
  /** Open (pending/running/awaiting approval) master tasks — computed. */
  pendingTasks?: number
}

export type WaInstructionScope = 'global' | 'worker'

/**
 * One immutable change to the instruction set. `add` rows are directives; a
 * `revoke` row retires an earlier `add` (by `targetId`). Versions are a strict
 * sequence per scope (global, or one worker), so the full history is auditable
 * and a global change can never overwrite a worker-specific one.
 */
export interface WaInstruction {
  id: string
  scope: WaInstructionScope
  workerJid?: string
  version: number
  action: 'add' | 'revoke'
  targetId?: string
  text: string
  author: 'owner' | 'master'
  /** Where it came from: 'ui', 'master-chat', a workspace id, … */
  origin: string
  createdAt: number
  /** For `add` rows: still in force (not revoked). */
  active?: boolean
}

export type WaTaskStatus = 'pending' | 'running' | 'awaiting_approval' | 'completed' | 'failed' | 'cancelled'
export type WaTaskKind = 'message' | 'follow_up' | 'held_reply' | 'relay' | 'report' | 'custom'

export interface WaWorkerTask {
  id: string
  workerJid: string
  relayId?: string
  kind: WaTaskKind
  /** What the worker must do (or, for a held reply, the message it answers). */
  instruction: string
  status: WaTaskStatus
  priority: 'low' | 'normal' | 'high'
  origin: string
  createdAt: number
  updatedAt: number
  startedAt?: number
  finishedAt?: number
  /** Worker report, or (held reply) the drafted text awaiting approval. */
  result?: string
  error?: string
  agentTaskId?: string
  /** Why it needs the owner's approval, when it does. */
  approvalReason?: string
}

export type WaRelayStatus =
  | 'created'
  | 'accepted'
  | 'routed'
  | 'assigned'
  | 'processing'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled'

export const WA_RELAY_TERMINAL: readonly WaRelayStatus[] = ['completed', 'failed', 'cancelled']

export type WaRelayTaskType = 'message' | 'deliver_media' | 'query'

export interface WaRelaySend {
  jid: string
  /** Hash of the normalized text/file — the duplicate-send guard. */
  hash: string
  at: number
}

/** Typed, persistent envelope for one workspace → WhatsApp request. */
export interface WaRelay {
  id: string
  idempotencyKey: string
  fromWorkspace: string
  fromSession?: string
  fromTaskId?: string
  requestedBy: string
  recipientJid?: string
  recipientName?: string
  taskType: WaRelayTaskType
  instruction: string
  context: string
  files: Array<{ name: string; path?: string }>
  priority: 'low' | 'normal' | 'high'
  requiresApproval: boolean
  approvalReason?: string
  status: WaRelayStatus
  /** Worker the master assigned (its id), when routed to one. */
  workerId?: string
  /** 'worker' when assigned to a contact's worker, 'master' when the master handles it. */
  route?: 'worker' | 'master'
  agentTaskId?: string
  commId?: string
  /** Master session this relay was addressed to (whatsapp only); absent ⇒ the
   *  gateway's stable per-origin relay master session. */
  targetSessionId?: string
  createdAt: number
  updatedAt: number
  result?: string
  error?: string
  /** Runtime-only artifact paths produced by this relay's turn (not persisted). */
  artifacts?: string[]
  sends: WaRelaySend[]
}

export type WaMasterEventKind =
  | 'worker_created'
  | 'worker_hydrated'
  | 'message_received'
  | 'context_retrieved'
  | 'response_generated'
  | 'response_silent'
  | 'message_sent'
  | 'approval_requested'
  | 'approval_resolved'
  | 'task_assigned'
  | 'task_completed'
  | 'task_failed'
  | 'task_cancelled'
  | 'instruction_added'
  | 'instruction_revoked'
  | 'worker_paused'
  | 'worker_resumed'
  | 'worker_restarted'
  | 'worker_failed'
  | 'worker_recovered'
  | 'relay_received'
  | 'relay_routed'
  | 'relay_completed'
  | 'relay_failed'
  | 'relay_duplicate'
  | 'send_duplicate_blocked'
  | 'connection'

export interface WaMasterEvent {
  id: number
  at: number
  kind: WaMasterEventKind
  workerJid?: string
  relayId?: string
  taskId?: string
  detail: string
}

export interface WaMasterOverview {
  connection: { status: string; health?: string; healthDetail?: string; lastHeartbeatAt?: number }
  contacts: number
  groups: number
  workers: {
    total: number
    ready: number
    processing: number
    paused: number
    failed: number
    degraded: number
    waitingApproval: number
  }
  pendingTasks: number
  pendingApprovals: number
  openRelays: number
  messagesProcessed: number
  globalInstructionVersion: number
  lastActivityAt?: number
}

export interface WaMasterSnapshot {
  overview: WaMasterOverview
  workers: WaWorker[]
  globalInstructions: WaInstruction[]
  relays: WaRelay[]
  approvals: WaWorkerTask[]
  events: WaMasterEvent[]
}

export interface WaWorkerDetail {
  worker: WaWorker
  /** Every instruction change for this worker (adds + revokes), newest first. */
  instructions: WaInstruction[]
  /** Exactly the directive block the worker's next turn will receive. */
  effectiveDirectives: string
  tasks: WaWorkerTask[]
  events: WaMasterEvent[]
}

/** One hit from a WhatsApp archive search (master: any chat; worker: its own). */
export interface WaArchiveHit {
  chatJid: string
  chatName?: string
  id: string
  timestamp: number
  author: 'owner' | 'agent' | 'contact'
  sender: string
  content: string
  mediaType?: string
  filename?: string
}

/**
 * May the composer offer the @Codexa (agent tag) mention in this chat? Only in
 * GROUPS — a 1:1 chat has no one to summon the agent in front of, and the
 * group mention handler must never fire there. Mirrors the backend rule in
 * `WhatsAppBridge` (UI hiding alone is not the enforcement).
 */
export function canMentionAgent(chatJid: string | undefined | null, kind?: 'dm' | 'group'): boolean {
  const jid = (chatJid ?? '').trim().toLowerCase()
  if (!jid.endsWith('@g.us')) return false
  return kind === undefined || kind === 'group'
}

export interface MentionSuggestion {
  /** Text inserted for the mention (without trailing space). */
  insert: string
  label: string
  hint: string
}

/**
 * Suggestions for an `@` being typed in the owner's desktop composer. Returns
 * [] for any non-group chat, and when the typed fragment does not prefix the
 * agent tag.
 */
export function agentMentionSuggestions(
  chatJid: string | undefined | null,
  kind: 'dm' | 'group' | undefined,
  agentTag: string,
  fragment: string
): MentionSuggestion[] {
  if (!canMentionAgent(chatJid, kind)) return []
  const tag = (agentTag ?? '').trim().replace(/^@+/, '')
  if (!tag) return []
  const f = (fragment ?? '').replace(/^@+/, '').toLowerCase()
  if (f && !tag.toLowerCase().startsWith(f) && !'codexa'.startsWith(f)) return []
  return [{ insert: `@${tag}`, label: 'Codexa', hint: `Summon the agent in this group (@${tag})` }]
}

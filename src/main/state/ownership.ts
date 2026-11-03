import { isWorkspaceId, sessionIdFromScopeKey, type WorkspaceId } from '@shared/types'

/**
 * SOURCE-OF-TRUTH OWNERSHIP TABLE (probe 4).
 *
 * ONE record per datum: who OWNS it (the single writer that defines it), who
 * else may write, who may read, and which isolation boundary it lives behind.
 * Anything not in this table has no declared owner — that absence is itself a
 * finding (add the row, don't assume).
 *
 * WHY A TABLE INSTEAD OF COMMENTS: comments drift; this is importable, its
 * predicates are unit-tested, and the write seams (`MemoryService.adoptWindow`,
 * `ChatService.adoptConversation`, the Orchestrator's run scope) enforce it.
 * Multiple writers to the same datum without a declared owner is how context,
 * memory, graph and embeddings silently diverge — the table makes the owner
 * explicit so a second writer is a visible violation, not a quiet drift.
 */
export type DatumKind =
  | 'memory-window'
  | 'memory-digest'
  | 'memory-watermark'
  | 'working-plan'
  | 'working-notes'
  | 'episode'
  | 'recipe'
  | 'knowledge-node'
  | 'session-transcript'
  | 'conversation-binding'
  | 'context-ledger'

export interface DatumOwnership {
  /** The single service that defines this datum. All observers read from it. */
  owner: string
  /** Services allowed to write (owner always implied). Anyone else = violation. */
  writers: readonly string[]
  /** Who may read. `owner-surfaces` = assistant/code/telegram (the owner). */
  readers: readonly string[]
  /** The boundary writes must not cross. */
  isolation: 'conversation-scope' | 'workspace' | 'owner-surfaces' | 'global-read-owner-write'
}

/**
 * The single source of truth per datum. Read it as "for datum X, service Y is
 * authoritative; nobody else writes without going through Y".
 */
export const singleSourceOfTruth: Readonly<Record<DatumKind, DatumOwnership>> = {
  // The live per-conversation message window. Owned by MemoryService; the
  // Orchestrator appends turns THROUGH it (remember), ChatService re-seeds it
  // through adoptWindow on restore. Never written directly by tools.
  'memory-window': {
    owner: 'MemoryService',
    writers: ['Orchestrator', 'ChatService'],
    readers: ['Orchestrator', 'ContextAssembler'],
    isolation: 'conversation-scope'
  },
  // The compacted summary of folded turns. Owned by MemoryService (digest +
  // applyLlmDigest); the compaction summarizer proposes, MemoryService disposes.
  'memory-digest': {
    owner: 'MemoryService',
    writers: ['MemoryService'],
    readers: ['Orchestrator', 'ContextAssembler'],
    isolation: 'conversation-scope'
  },
  // The newest transcript row folded into the digest. Owned by MemoryService;
  // ChatService reads it to replay only post-watermark rows on re-adoption.
  'memory-watermark': {
    owner: 'MemoryService',
    writers: ['MemoryService'],
    readers: ['ChatService'],
    isolation: 'conversation-scope'
  },
  // The agent's current plan (write_todos). Owned by WorkingMemoryService;
  // written via tools, read by ContextAssembler. One row per scope.
  'working-plan': {
    owner: 'WorkingMemoryService',
    writers: ['WorkingMemoryService'],
    readers: ['ContextAssembler', 'Orchestrator'],
    isolation: 'conversation-scope'
  },
  // The agent's durable notes (update_notes). SEPARATE table from the plan so
  // clearing an emptied plan never wipes notes. Same ownership.
  'working-notes': {
    owner: 'WorkingMemoryService',
    writers: ['WorkingMemoryService'],
    readers: ['ContextAssembler', 'Orchestrator'],
    isolation: 'conversation-scope'
  },
  // One row per completed task (goal/outcome/tools/errors). Owned by
  // EpisodeService, recorded off the ReAct loop; the knowledge graph must NOT
  // mirror it (that duplication was removed — experience lives here only).
  episode: {
    owner: 'EpisodeService',
    writers: ['Orchestrator'],
    readers: ['ContextAssembler', 'KnowledgeService'],
    isolation: 'conversation-scope'
  },
  // Named reusable procedures. Owned by RecipeService; surfaced to the agent
  // through ContextAssembler, never written by it.
  recipe: {
    owner: 'RecipeService',
    writers: ['RecipeService'],
    readers: ['ContextAssembler'],
    isolation: 'workspace'
  },
  // Graph entities. Owned by KnowledgeService (extractor proposes, service
  // disposes); verification is owner-only (a contact must not refute facts).
  'knowledge-node': {
    owner: 'KnowledgeService',
    writers: ['KnowledgeService'],
    readers: ['owner-surfaces'],
    isolation: 'owner-surfaces'
  },
  // The durable per-session message rows. Owned by SessionService; ChatService
  // appends THROUGH it. The transcript is the restore authority — the live
  // window is re-derived from it, never the reverse.
  'session-transcript': {
    owner: 'SessionService',
    writers: ['ChatService'],
    readers: ['ChatService', 'MemoryService'],
    isolation: 'workspace'
  },
  // conversation_key → session_id mapping. Owned by SessionService
  // (conversation_sessions table); ChatService binds THROUGH it with
  // bindConversationResilient recovery. A binding that names a session from
  // another workspace is refused (crossWorkspaceIsolation).
  'conversation-binding': {
    owner: 'SessionService',
    writers: ['ChatService'],
    readers: ['ChatService'],
    isolation: 'workspace'
  },
  // Calibration + peak + compaction readings per scope. Owned by ContextLedger;
  // persisted via ContextStateRepository. The gauge reads the ledger, never its
  // own estimate.
  'context-ledger': {
    owner: 'ContextLedger',
    writers: ['Orchestrator'],
    readers: ['renderer-context-gauge'],
    isolation: 'conversation-scope'
  }
}

/**
 * The workspace that OWNS a conversation scope key (`assistant`,
 * `code#<session>`, `whatsapp#<jid>` → its workspace). `undefined` for a key
 * that names no known workspace — UNKNOWN, never denied by itself: unknown
 * scopes stay dormant (no widening to a default surface) and any CROSS-scope
 * move involving one is refused.
 */
export function scopeOwnerWorkspace(scope: string): WorkspaceId | undefined {
  if (!scope || typeof scope !== 'string') return undefined
  const head = scope.includes('#') ? scope.slice(0, scope.indexOf('#')) : scope
  const w = (head ?? '').trim()
  return isWorkspaceId(w) ? w : undefined
}

/**
 * CROSS-WORKSPACE ISOLATION gate (probe 4): may state flow from `fromScope` to
 * `toScope` (adoption, re-seed, restore)?
 *
 *   • same owner workspace → true (one conversation evolving);
 *   • different known owners → FALSE (a code transcript must never rehydrate an
 *     assistant window — that is the leak this gate exists to stop);
 *   • either side unknown → FALSE (fail closed: an unparseable scope never
 *     widens into a real conversation; the caller falls back to a fresh scope).
 *
 * Fail-LOUD at the seams: callers log + count the refusal so a refused
 * adoption reads as a number in diagnostics, not as silence.
 */
export function crossWorkspaceIsolation(fromScope: string, toScope: string): boolean {
  const from = scopeOwnerWorkspace(fromScope)
  const to = scopeOwnerWorkspace(toScope)
  if (!from || !to) return false
  return from === to
}

/**
 * ADOPTION gate: may session `sessionId` (owned by `sessionWorkspace`) be
 * adopted into conversation scope `key` (owned by `keyWorkspace`)?
 * Same rule as above, stated for the session→scope direction ChatService owns:
 * the transcript's workspace must equal the conversation's workspace, and both
 * must be known. A stale binding (session deleted, workspace retired, binding
 * from another workspace) fails → the caller starts a FRESH session instead of
 * rehydrating the wrong conversation's transcript into a live window.
 */
export function adoptionPreservesIsolation(
  sessionWorkspace: WorkspaceId | undefined,
  keyWorkspace: WorkspaceId | undefined
): boolean {
  if (!sessionWorkspace || !keyWorkspace) return false
  if (!isWorkspaceId(sessionWorkspace) || !isWorkspaceId(keyWorkspace)) return false
  return sessionWorkspace === keyWorkspace
}

/**
 * RELATIONSHIP preservation check (probe 4): the session → transcript → window
 * chain is intact only when the scope key's embedded session agrees with the
 * session being adopted. A key that embeds NO session has nothing to contradict,
 * so it passes.
 *
 * WHY THIS DELEGATES INSTEAD OF COMPARING THE RAW TAIL: the previous form did
 * `key.slice(hash + 1) === adoptedSessionId`, which is wrong for every CHANNEL
 * key. A WhatsApp conversation is `whatsapp#<jid>`
 * (`whatsapp#15551230000@s.whatsapp.net`) and Telegram is `telegram#<chatId>` —
 * neither tail is a session id, so the comparison could never match and
 * {@link MemoryService.adoptWindow} refused EVERY seed of the conversation's own
 * history. The live log showed the damage directly: 1646
 * `adoption_seed_refused` warnings plus 26 scope/session drift warnings on
 * `whatsapp#…@lid`, `whatsapp#relay` and `telegram#…`. The per-user agent window
 * was therefore rebuilt empty on every turn, which is why the WhatsApp agent
 * appeared to forget who it was talking to and what had been shared.
 *
 * {@link sessionIdFromScopeKey} is the ONE derivation for this (it returns
 * `undefined` for exactly those channel keys, and a legacy-alias-resolved id for
 * a session-scoped key), so the gate can no longer disagree with the attribution
 * the rest of the app uses.
 *
 * Real isolation is unchanged: a session-scoped key (`assistant#ws:assistant-…`)
 * naming session A while the transcript belongs to session B is still refused.
 */
export function relationshipsPreserved(scopeKey: string, adoptedSessionId: string): boolean {
  if (!scopeKey || !adoptedSessionId) return true
  const embedded = sessionIdFromScopeKey(scopeKey)
  // No embedded session (bare workspace key, or a channel key like
  // `whatsapp#<jid>`): nothing to contradict.
  if (!embedded) return true
  return embedded === adoptedSessionId
}

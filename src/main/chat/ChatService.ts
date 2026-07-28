import crypto from 'node:crypto'
import { createLogger } from '@shared/logger'
import { makeSessionId, parseSessionWorkspace, type WorkspaceId } from '@shared/types'
import type { SessionMessage, ChatAttachment } from '@shared/ipc'
import { prepareChatAttachments } from './AttachmentGateway'
import { withCorrelation } from '../core/correlation'
import type {
  IChatService,
  IEventBus,
  IMemoryService,
  IOrchestrator,
  ISessionService,
  IWorkingMemoryService
} from '../contracts'

const log = createLogger('chat:service')

/**
 * Entry point for user-initiated agent turns. Owns per-task AbortControllers
 * and the active session per *conversation* (a workspace, or a
 * `workspace#conversationId` for isolated Telegram chats), then hands the work
 * to the orchestrator. Memory is scoped to the same conversation key so chats
 * don't bleed context into each other.
 *
 * Runs are fire-and-forget: `start()` resolves with the `taskId` once the turn
 * is dispatched. Restoring an old session (via `session:history`) adopts it as
 * the active session for its workspace and rehydrates short-term memory.
 */
export class ChatService implements IChatService {
  private readonly tasks = new Map<string, AbortController>()
  private readonly workspaceTasks = new Map<WorkspaceId, Set<string>>()
  /** conversation key → current sessionId. */
  private readonly sessionByKey = new Map<string, string>()
  /** conversation key → in-flight taskId (single-flight per conversation). */
  private readonly activeTaskByKey = new Map<string, string>()

  constructor(
    private readonly orchestrator: IOrchestrator,
    private readonly memory: IMemoryService,
    private readonly session: ISessionService,
    private readonly bus: IEventBus,
    /** Bounded knowledge-graph backfill, injected by the composition root. Used
     *  to map a channel's old transcript into the graph BEFORE a `/new` wipes it
     *  (so a fresh Telegram conversation never loses what the agent learned).
     *  Optional so tests/other callers work without a knowledge service. */
    private readonly reindexKnowledge?: () => Promise<unknown>,
    /** Tier-1 working memory — cleared alongside the rolling digest on a genuine
     *  conversation reset so a fresh conversation doesn't inherit the previous
     *  task's checklist. Optional so tests/other callers work without it. */
    private readonly workingMemory?: IWorkingMemoryService
  ) {
    log.debug('chat service ready')
    // When a session is restored, adopt it as the active session for its
    // workspace and reseed short-term memory from its transcript.
    this.bus.on('session:history', (sessionId, messages) => {
      this.adoptRestored(sessionId as string, messages as SessionMessage[])
    })
    // When a NEW session is created (e.g. the user clicks "New Task"), adopt it
    // as the active session for its workspace and clear that workspace's live
    // memory — otherwise the next message would keep appending to the PREVIOUS
    // conversation (memory + transcript bleed) and the per-session usage meter
    // would read 0 forever while tokens accrued to the old session.
    this.bus.on('session:created', (sessionId) => {
      this.onSessionCreated(sessionId as string)
    })
    // When a session is deleted, forget any conversation→session mapping that
    // pointed at it. The deleted session's DB row (and its cascade-deleted
    // conversation binding) is gone, so a stale cache entry here would make the
    // next turn for that conversation bind to a missing session row and throw
    // `FOREIGN KEY constraint failed`. Dropping the entry lets the next turn
    // resolve/create a fresh session cleanly (the intended post-delete state).
    this.bus.on('session:deleted', (sessionId) => {
      this.onSessionDeleted(sessionId as string)
    })
  }

  async start(
    workspace: WorkspaceId,
    text: string,
    opts?: { conversationId?: string; voice?: boolean; island?: boolean; attachments?: ChatAttachment[]; hidden?: boolean }
  ): Promise<{ taskId: string }> {
    const conversationId = opts?.conversationId
    const key = conversationId ? `${workspace}#${conversationId}` : workspace
    // Validate all untrusted attachment shapes before cancelling an active turn
    // or creating session state. Invalid input must have zero side effects.
    const preparedAttachments = await prepareChatAttachments(opts?.attachments ?? [])

    // Single-flight per conversation: a new prompt supersedes any in-flight
    // task for the same conversation so two agent loops never run concurrently.
    // Concurrent loops caused "double working" and let one task's completion
    // hide the shared embedded browser out from under the other's tool calls.
    const inFlight = this.activeTaskByKey.get(key)
    if (inFlight) this.cancel(inFlight)

    let sessionId = this.sessionByKey.get(key)
    // Voice runs in ONE permanent, resumable conversation (assistant#voice) with
    // a fixed session id — so the spoken assistant has a single continuous brain
    // that never spawns throwaway sessions and never forgets across restarts.
    if (!sessionId && workspace === 'assistant' && conversationId === 'voice') {
      const voiceId = makeSessionId('assistant', 'voice')
      this.session.ensure(voiceId, 'assistant')
      this.adoptConversation(key, voiceId, 'assistant')
      sessionId = voiceId
    }
    if (!sessionId) {
      // First prefer an exact durable conversation binding. This is essential
      // for WhatsApp: one JID owns one session, and that ownership must survive
      // rebuilding all in-memory services after a restart.
      const bound = this.session.sessionForConversation(key)
      if (bound) {
        this.adoptConversation(key, bound, workspace)
        sessionId = bound
      } else if (!conversationId) {
        // Backward-compatible recovery for sessions created before durable
        // bindings existed. Bare workspaces resume their most recently-active
        // persisted session instead of silently creating a new conversation.
        const latest = this.session.latestForWorkspace(workspace)
        if (latest) {
          this.adoptConversation(key, latest, workspace)
          sessionId = latest
        }
      }
      if (!sessionId) {
        sessionId = this.session.create(workspace).sessionId
        this.sessionByKey.set(key, sessionId)
      }
    }
    // Bind the conversation to its session — self-healing. If the session row
    // was deleted out from under us (stale cache after a delete, an orphaned
    // binding, or manual DB surgery), the FK insert into conversation_sessions
    // throws; instead of failing the whole turn (which is what silently killed
    // the telegram/whatsapp bridges — every inbound message hit the same dead
    // id), recover by starting a fresh session for this conversation.
    sessionId = this.bindConversationResilient(key, sessionId, workspace)

    // Fold gateway-validated user attachments into the turn: text-like files
    // are inlined into the prompt and images ride as provider-neutral vision
    // blocks. Unsupported binaries were rejected above before session mutation.
    const { images, textFiles } = preparedAttachments
    let content = text
    for (const f of textFiles) {
      content += `\n\n[Attached file: ${f.name}]\n\`\`\`\n${f.text}\n\`\`\``
    }
    if (!content.trim() && (images.length > 0 || textFiles.length > 0)) {
      content = '(see attached file/image)'
    }

    const userMessage = images.length > 0 ? { role: 'user' as const, content, images } : { role: 'user' as const, content }
    const hidden = opts?.hidden === true
    if (!hidden) {
      this.memory.remember(key, userMessage)
      this.session.append(sessionId, userMessage)
    }

    const taskId = crypto.randomUUID()
    this.session.bindTask(taskId, sessionId)
    const controller = new AbortController()
    this.tasks.set(taskId, controller)
    this.activeTaskByKey.set(key, taskId)
    this.trackWorkspaceTask(workspace, taskId)

    // The turn's correlation scope. Everything the orchestrator reaches —
    // provider, tools, memory, knowledge, sub-agents — runs inside this async
    // context, so every structured log line it produces carries `task=` + `ws=`
    // without a single service having to accept an id parameter. With up to four
    // sub-agents and three channels interleaving on the same services, this is
    // what makes a deep failure attributable to the turn that caused it.
    void withCorrelation({ taskId, workspace }, () =>
      this.orchestrator.run({
        taskId,
        workspace,
        prompt: content,
        signal: controller.signal,
        memoryKey: key,
        voice: opts?.voice ?? false,
        island: opts?.island ?? false,
        ephemeralPrompt: hidden
      })
    )
      .catch((err: unknown) => {
        log.error('orchestrator run failed', taskId, err)
        if (!controller.signal.aborted) {
          this.bus.emit('agent:event', { type: 'error', taskId, workspace, message: errMsg(err) })
          this.bus.emit('agent:event', { type: 'done', taskId, workspace, reason: 'error' })
        }
      })
      .finally(() => {
        this.tasks.delete(taskId)
        this.workspaceTasks.get(workspace)?.delete(taskId)
        if (this.activeTaskByKey.get(key) === taskId) this.activeTaskByKey.delete(key)
      })

    return { taskId }
  }

  cancel(taskId: string): void {
    const controller = this.tasks.get(taskId)
    if (!controller) return
    controller.abort()
    this.tasks.delete(taskId)
    for (const set of this.workspaceTasks.values()) set.delete(taskId)
    // Clear the single-flight mapping synchronously too. The run's `.finally`
    // clears it eventually, but a `start()` that supersedes this task races
    // against that async cleanup — dropping it here ensures the conversation is
    // immediately free for the next prompt.
    for (const [key, id] of this.activeTaskByKey) {
      if (id === taskId) this.activeTaskByKey.delete(key)
    }
  }

  cancelWorkspace(workspace: WorkspaceId): void {
    const set = this.workspaceTasks.get(workspace)
    if (!set || set.size === 0) return
    for (const taskId of [...set]) {
      this.tasks.get(taskId)?.abort()
      this.tasks.delete(taskId)
    }
    set.clear()
  }

  resetConversation(workspace: WorkspaceId, conversationId?: string, opts?: { fresh?: boolean }): string {
    const key = conversationId ? `${workspace}#${conversationId}` : workspace
    // Cancel any in-flight turn for this conversation so a superseded loop
    // can't keep streaming into the freshly-reset context.
    const inFlight = this.activeTaskByKey.get(key)
    if (inFlight) this.cancel(inFlight)

    // Telegram + WhatsApp are single-session channels: telegram is ONE bridge
    // conversation, whatsapp is ONE session per contact. A reset must NOT spawn
    // a new session (that would fragment the channel + clutter the sidebar) —
    // it REUSES the existing session and only rolls its context.
    if (workspace === 'telegram' || workspace === 'whatsapp') {
      // Resolve the current single session: in-memory cache → durable binding →
      // (first-ever reset before any message) create the one session now.
      let sessionId = this.sessionByKey.get(key) ?? this.session.sessionForConversation(key)
      if (!sessionId) sessionId = this.session.create(workspace).sessionId
      this.sessionByKey.set(key, sessionId)
      this.session.bindConversation(key, sessionId, workspace)
      // Always drop the live window + rolling digest so the agent's working
      // context is genuinely fresh.
      this.memory.reset(key)
      this.workingMemory?.clear(key)
      // Owner-initiated `/new` (fresh): map the old transcript into the
      // knowledge graph, THEN wipe the transcript so the reused session starts
      // clean end-to-end. Automatic resets (e.g. WhatsApp quarantine) skip the
      // wipe — a contact's message history is preserved.
      if (opts?.fresh) void this.mapThenClearTranscript(sessionId)
      log.info('reset conversation (reused session)', { workspace, key, sessionId, fresh: opts?.fresh === true })
      return sessionId
    }

    // assistant / code are multi-session: a reset opens a genuinely NEW session
    // (the previous one stays persisted + listed), matching the "New Task" model.
    const { sessionId } = this.session.create(workspace)
    this.sessionByKey.set(key, sessionId)
    this.session.bindConversation(key, sessionId, workspace)
    this.memory.reset(key)
    this.workingMemory?.clear(key)
    log.info('reset conversation (new session)', { workspace, key, sessionId })
    return sessionId
  }

  /**
   * Map a channel's old transcript into the knowledge graph, then wipe the
   * transcript so a REUSED single-session channel rolls to a clean conversation
   * without losing what the agent learned (Telegram `/new`). Best-effort +
   * fire-and-forget: a graph hiccup must never block the reset. Emits an empty
   * `session:history` so any open UI + the live memory window reflect the fresh
   * (empty) transcript in lockstep.
   */
  private async mapThenClearTranscript(sessionId: string): Promise<void> {
    try {
      await this.reindexKnowledge?.()
    } catch (err) {
      log.warn('reset: knowledge map before clear failed', errMsg(err))
    }
    try {
      this.session.clearTranscript(sessionId)
      this.bus.emit('session:history', sessionId, [])
    } catch (err) {
      log.warn('reset: clear transcript failed', errMsg(err))
    }
  }

  clearSessionMemory(workspace: WorkspaceId): void {
    // Clear the bare-workspace live window AND any isolated conversation keys
    // under it (`workspace#<conversationId>`) — a WhatsApp/Telegram workspace
    // holds one memory window per contact/chat, and clearing only the bare key
    // would silently leave those per-conversation windows intact.
    this.memory.clear(workspace)
    const prefix = `${workspace}#`
    const cleared: string[] = [workspace]
    for (const key of this.sessionByKey.keys()) {
      if (key.startsWith(prefix)) {
        this.memory.clear(key)
        cleared.push(key)
      }
    }
    // Drop the cached key→session bindings for everything just cleared.
    //
    // This is called from `onBeforeSwitch` to RECLAIM the window of a workspace
    // being switched away from — it is not a "forget this conversation" command.
    // But `start()` only rehydrates the window inside `adoptConversation`, which
    // it reaches only when `sessionByKey` has no entry for the key. Leaving the
    // binding in place meant the next turn took the cached-session branch with an
    // EMPTY window: switching away and back amnesiaed the conversation while its
    // transcript sat on disk. Forgetting the cache makes the next `start()` fall
    // through to the durable `sessionForConversation` binding, which re-adopts the
    // SAME session and replays its messages — so the window is reclaimed now and
    // rebuilt on demand, which is what the caller actually wanted.
    for (const key of cleared) this.sessionByKey.delete(key)
  }

  /**
   * Ensure the single permanent voice session exists and OPEN it in the
   * frontend so island voice reuses + displays ONE session. Without this, the
   * backend ran voice turns against `assistant#voice` while the assistant page
   * still showed a fresh/blank session — the conversation happened in the
   * background, the nav never updated, and the user had to manually open the
   * voice session first. Entering island voice mode now opens it automatically:
   * `session.restore()` emits `session:history`, which the Dashboard adopts
   * (active session + rebuilt timeline + nav refresh) and which reseeds this
   * conversation's live memory from the persisted transcript.
   */
  openVoiceSession(): void {
    const key = 'assistant#voice'
    const voiceId = makeSessionId('assistant', 'voice')
    this.session.ensure(voiceId, 'assistant')
    this.sessionByKey.set(key, voiceId)
    this.session.bindConversation(key, voiceId, 'assistant')
    void this.session.restore(voiceId)
  }

  /** Hydrate one logical conversation without broadcasting `session:history`.
   * Channel conversations resume in the backend without unexpectedly replacing
   * the desktop renderer's currently-open transcript. */
  private adoptConversation(key: string, sessionId: string, workspace: WorkspaceId): void {
    this.session.ensure(sessionId, workspace)
    this.sessionByKey.set(key, sessionId)
    // Preserve the durable digest while replacing only the live window. Calling
    // reset() here used to erase the voice session's compacted older context on
    // every restart.
    this.memory.clear(key)
    for (const m of this.session.messages(sessionId)) {
      this.memory.remember(key, {
        role: m.role,
        content: m.content,
        ...(m.images && m.images.length > 0 ? { images: m.images } : {}),
        ...(m.reasoning ? { reasoning: m.reasoning } : {}),
        ...(m.toolUses && m.toolUses.length > 0 ? { toolUses: m.toolUses } : {}),
        ...(m.toolResults && m.toolResults.length > 0 ? { toolResults: m.toolResults } : {})
      })
    }
  }

  private adoptRestored(sessionId: string, messages: SessionMessage[]): void {
    const workspace = parseSessionWorkspace(sessionId)
    // assistant/code key by the bare workspace id; telegram is a single-owner
    // bridge that also uses the bare 'telegram' key (one continuing session).
    // WhatsApp keys by `workspace#<jid>` (per-contact) and can't be recovered
    // from the session id — reseeding it under the bare key would mis-place the
    // history, so leave it untouched.
    if (workspace !== 'assistant' && workspace !== 'code' && workspace !== 'telegram') return
    // The permanent voice session ('ws:assistant-voice') is keyed by its
    // conversation ('assistant#voice') so a manual open and island voice turns
    // share ONE session + memory mapping. Keying it under the bare 'assistant'
    // key would drift from the voice turns' 'assistant#voice' key — the root of
    // the "voice session isn't reused / doesn't update in the UI" bug.
    const key = sessionId === makeSessionId('assistant', 'voice') ? 'assistant#voice' : workspace
    this.sessionByKey.set(key, sessionId)
    this.session.bindConversation(key, sessionId, workspace)
    this.memory.clear(key)
    for (const m of messages) {
      // Rehydrate the FULL trail: assistant turns carry the tool_use blocks they
      // requested, and tool_result turns carry the compact results (from the
      // persisted `meta`). This restores the agent's ACTIONS + OUTCOMES — not
      // just narration — so a short "continue" after a restart resumes exactly
      // where it left off instead of behaving like a fresh session. Rows without
      // meta load as plain text (back-compat).
      this.memory.remember(key, {
        role: m.role,
        content: m.content,
        ...(m.images && m.images.length > 0 ? { images: m.images } : {}),
        ...(m.reasoning ? { reasoning: m.reasoning } : {}),
        ...(m.toolUses && m.toolUses.length > 0 ? { toolUses: m.toolUses } : {}),
        ...(m.toolResults && m.toolResults.length > 0 ? { toolResults: m.toolResults } : {})
      })
    }
    log.debug('adopted restored session', sessionId, `(${messages.length} msgs)`)
  }

  /**
   * A brand-new session was created for a workspace. For the non-isolated,
   * bare-keyed workspaces (assistant/code/studio, plus the single-owner telegram
   * bridge) this rebinds the active session and clears the live window so the
   * next turn starts a genuinely fresh conversation. The internal `create()`
   * inside {@link start} sets the mapping itself afterward, so this is a no-op
   * there (guarded by the identity check). WhatsApp is excluded — it is keyed
   * per-contact (`workspace#<jid>`), so resetting the bare key would be wrong.
   */
  private onSessionCreated(sessionId: string): void {
    const workspace = parseSessionWorkspace(sessionId)
    if (workspace !== 'assistant' && workspace !== 'code' && workspace !== 'telegram' && workspace !== 'studio') return
    if (this.sessionByKey.get(workspace) === sessionId) return
    this.sessionByKey.set(workspace, sessionId)
    // A genuinely fresh session starts from a clean slate: drop the live window
    // AND the rolling digest so the previous conversation's gist can't bleed
    // into the new one (the digest is otherwise preserved across clears). The
    // current-plan working memory shares the digest's lifecycle — clear it too.
    this.memory.reset(workspace)
    this.workingMemory?.clear(workspace)
    log.debug('adopted new session', sessionId)
  }

  /**
   * A session was permanently deleted. Drop every conversation→session cache
   * entry that pointed at it (there can be more than one, e.g. a bare workspace
   * key and its voice conversation key) plus any in-flight task tracking, so the
   * NEXT turn for those conversations resolves/creates a fresh session instead
   * of binding to the now-missing session row (FK failure). The live memory
   * window is cleared too — its context belonged to the deleted session.
   */
  private onSessionDeleted(sessionId: string): void {
    for (const [key, sid] of [...this.sessionByKey]) {
      if (sid !== sessionId) continue
      this.sessionByKey.delete(key)
      this.memory.clear(key)
      const inFlight = this.activeTaskByKey.get(key)
      if (inFlight) this.cancel(inFlight)
    }
  }

  /**
   * Bind a conversation to its session, healing a stale/missing session row. The
   * FK `conversation_sessions.session_id → sessions(id)` throws if the target
   * session no longer exists; rather than let that abort the turn (silently
   * breaking a channel bridge on every message), forget the dead mapping and
   * create a fresh session for this conversation. Returns the id actually bound.
   */
  private bindConversationResilient(key: string, sessionId: string, workspace: WorkspaceId): string {
    try {
      this.session.bindConversation(key, sessionId, workspace)
      return sessionId
    } catch (err) {
      log.warn('bindConversation failed (stale/missing session) — starting fresh', key, errMsg(err))
      this.sessionByKey.delete(key)
      const fresh = this.session.create(workspace).sessionId
      this.sessionByKey.set(key, fresh)
      this.session.bindConversation(key, fresh, workspace)
      return fresh
    }
  }

  private trackWorkspaceTask(workspace: WorkspaceId, taskId: string): void {
    let set = this.workspaceTasks.get(workspace)
    if (!set) {
      set = new Set<string>()
      this.workspaceTasks.set(workspace, set)
    }
    set.add(taskId)
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

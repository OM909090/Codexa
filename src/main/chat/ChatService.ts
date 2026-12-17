import crypto from 'node:crypto'
import { createLogger, logEvent } from '@shared/logger'
import { MULTI_SESSION_WORKSPACES, parseSessionWorkspace, sessionIdForScopeKey, type ChatMessage, type WorkspaceId } from '@shared/types'
import type { SessionMessage } from '@shared/ipc'
import { prepareChatAttachments } from './AttachmentGateway'
import { withCorrelation } from '../core/correlation'
import { adoptionPreservesIsolation, relationshipsPreserved } from '../state/ownership'
import { buildSessionHandoff } from '../agent/context/handoff'
import { buildMigrationDigest } from './migrationDigest'
import type {
  ChatStartOptions,
  ChatStartResult,
  IChatService,
  IEventBus,
  IMemoryService,
  IOrchestrator,
  ISessionService,
  IWorkingMemoryService
} from '../contracts'

const log = createLogger('chat:service')

/**
 * How long a new prompt waits for the turn it supersedes to unwind.
 *
 * Short by design. A `longRunning` tool may not observe the abort promptly, and
 * the user's next message must not be blocked behind it — `isSuperseded` in
 * RunOptions is the backstop for the late-writer case.
 */
const QUIESCE_TIMEOUT_MS = 2_000

/**
 * How long a cancelled run may take to finish unwinding before the UI is told
 * it is over anyway.
 *
 * A Stop trips the AbortSignal and the run normally emits `done` within a
 * second. Something that ignores the signal (a tool blocked on I/O, a hung
 * warm-up) used to leave the task showing "working" forever with no way to
 * clear it. After this long a synthetic `done: cancelled` is emitted. The run
 * itself is still tracked until it really settles.
 */
const CANCEL_WATCHDOG_MS = 10_000

/**
 * How long the model may take to write a migrated session's handover.
 *
 * The owner is waiting on the Migrate button, so the call is bounded: past
 * this deadline the deterministic digest is used instead. A migration must
 * never hang, and it must never fail outright.
 */
const MIGRATION_SUMMARY_TIMEOUT_MS = 45_000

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
  /**
   * conversation key → tail of the queue of `start()` calls for it.
   *
   * `start()` awaits (attachment prep, then waiting out a superseded run) before
   * it claims the conversation. Two prompts arriving close together could both
   * pass the in-flight check during those awaits and then BOTH run, the exact
   * double loop the single-flight rule exists to prevent. Queuing them in call
   * order lets each one see its predecessor's claim, so the later prompt
   * supersedes the earlier one as intended.
   */
  private readonly startQueue = new Map<string, Promise<void>>()
  /**
   * Unified per-task lifecycle state machine (`running` → `cancelling` →
   * `done_emitted` → `settled`) keyed by `taskId`. Replaces separate
   * `taskMeta` / `doneEmitted` structures so EventBus `done`, `.catch()`,
   * synchronous throws, and the cancel watchdog can never drift or emit
   * duplicate/missing terminal `done` events.
   */
  private readonly taskStates = new Map<
    string,
    {
      phase: 'running' | 'cancelling' | 'done_emitted' | 'settled'
      workspace: WorkspaceId
      stamp: { sessionId?: string }
      updatedAt: number
    }
  >()
  private readonly watchdogTimers = new Map<string, NodeJS.Timeout>()
  private readonly busUnsubscribers: Array<() => void> = []
  private static readonly DONE_EMITTED_MAX = 500
  private static readonly TASK_STATE_MAX = ChatService.DONE_EMITTED_MAX
  private static readonly TASK_STATE_TTL_MS = 10 * 60_000
  /**
   * Multi-session workspaces whose open session was just deleted. Their next
   * prompt starts a FRESH session. The fallback to the most recent session is
   * for resuming after a restart; after a delete it put the new message into an
   * unrelated older conversation, with that conversation's context.
   */
  private readonly freshSessionNext = new Set<WorkspaceId>()
  /** conversation key → current sessionId. */
  private readonly sessionByKey = new Map<string, string>()
  /** conversation key → in-flight taskId (single-flight per conversation). */
  private readonly activeTaskByKey = new Map<string, string>()
  /**
   * conversation key → the most recent taskId, whether still running OR still
   * unwinding after a cancel.
   *
   * Needed because `cancel()` clears {@link activeTaskByKey} synchronously, so a
   * user Stop followed immediately by a new prompt found NO in-flight task and
   * therefore skipped `quiesce` entirely — appending the new user message while
   * the cancelled run was still writing its closing turns. That is precisely the
   * ordering corruption `quiesce` exists to prevent.
   */
  private readonly lastTaskByKey = new Map<string, string>()
  /**
   * Tasks whose conversation has MOVED ON — a newer prompt claimed it, or it was
   * reset. Their closing tool-seal turn must be suppressed, because appending it
   * now would land AFTER the new user message (or inside a freshly-wiped
   * context) and `repairToolPairs` would then strip the whole pair.
   *
   * CRITICALLY this is NOT the same as "cancelled". `isSuperseded` used to be
   * derived as `activeTaskByKey.get(key) !== taskId`, and since `cancel()` clears
   * that map, a plain user Stop looked superseded too — so the seal was skipped
   * on the one path that has no `quiesce` protection. Durable history then ended
   * on a dangling `tool_use`, which the wire layer DELETES, so the model had no
   * record it had run the tool and re-ran it: a duplicated commit, a duplicated
   * outbound message, a re-run destructive command, each reported as a first
   * attempt. A user Stop must still seal the truth.
   */
  private readonly superseded = new Set<string>()
  /**
   * taskId → a promise that settles when the run has fully unwound (including the
   * history writes it makes on the way out). This is what makes the documented
   * single-flight guarantee real: `cancel()` only trips the signal, so without
   * something to await, a superseding prompt interleaves its history writes with
   * the run it just cancelled. Cleared in the run's own `finally`.
   */
  private readonly settling = new Map<string, Promise<void>>()
  /**
   * The conversation key currently being ROLLED with a carryover, or null.
   *
   * Set only for the duration of the `session.create()` call inside
   * `resetConversation`, because that call emits `session:created` synchronously
   * and this service's own listener reacts by wiping the workspace's memory and
   * todo plan — correct for a genuinely new session, wrong for a roll whose whole
   * purpose is to carry that state forward.
   */
  private rollingOver: string | null = null

  /**
   * Workspaces where the owner can hold SEVERAL sessions at once, so a
   * conversation must be scoped to its SESSION rather than to the workspace.
   *
   * WHY THIS EXISTS: every desktop send arrives without a `conversationId`, so the
   * key collapsed to the bare workspace id — one single-flight slot, one memory
   * window and one orchestrator scope for ALL of a workspace's sessions. Starting
   * a second session and prompting it therefore SUPERSEDED, cancelled and quiesced
   * the run in the first one (and its prompt landed in the first session's memory
   * window). Scoping the key by session id gives each session its own slot, so
   * concurrent sessions in one workspace run independently.
   *
   * The single-session channels are deliberately excluded: `telegram` is one
   * continuing bridge conversation and `whatsapp` is keyed per contact
   * (`whatsapp#<jid>`) by its bridge — re-keying either by session id would split
   * a channel's continuity between the device and the desktop view.
   *
   * The set itself now lives in `@shared/types` because the event mirror and the
   * renderer's timeline reducer have to agree with this exact membership; this
   * alias keeps the existing call sites in this file reading unchanged.
   */
  private static readonly MULTI_SESSION_WORKSPACES = MULTI_SESSION_WORKSPACES

  /** The conversation key for a session-scoped conversation. One definition so
   *  `start`, the reset path and both session listeners can never drift apart. */
  private sessionScopeKey(workspace: WorkspaceId, sessionId: string): string {
    return `${workspace}#${sessionId}`
  }

  /**
   * The conversation key for a KNOWN session on a given workspace.
   *
   * Session-scoped only for the multi-session workspaces, and only when the
   * session service can report a workspace's active session — otherwise `start`
   * could not resolve the same key later and the two would drift (a handoff seeded
   * under one key and read under another). Single-session channels keep their
   * established keys.
   */
  private scopeKeyFor(workspace: WorkspaceId, sessionId: string): string {
    if (!ChatService.MULTI_SESSION_WORKSPACES.has(workspace)) return workspace
    if (typeof this.session.activeFor !== 'function') return workspace
    return this.sessionScopeKey(workspace, sessionId)
  }

  /**
   * The conversation key as it stands RIGHT NOW, without creating anything — used
   * by the reset path so it acts on the conversation the user is looking at. Falls
   * back to the bare workspace key when the workspace has no session yet.
   */
  private currentKeyFor(workspace: WorkspaceId, conversationId?: string): string {
    if (conversationId) return `${workspace}#${conversationId}`
    if (!ChatService.MULTI_SESSION_WORKSPACES.has(workspace)) return workspace
    // Best-effort: a partially-implemented session/store double (or a store that
    // predates these lookups) must degrade to the bare workspace key rather than
    // throwing out of a reset the user asked for.
    let current: string | undefined
    try {
      current = this.session.activeFor?.(workspace) ?? this.session.latestForWorkspace(workspace)
    } catch (err) {
      log.debug('currentKeyFor: session lookup failed; using the bare workspace key', errMsg(err))
      current = undefined
    }
    return current ? this.scopeKeyFor(workspace, current) : workspace
  }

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
    private readonly workingMemory?: IWorkingMemoryService,
    /**
     * The LIVE shared project root. Read ONCE per turn and pinned into the turn's
     * correlation scope, so every tool call inside one agent run resolves against
     * the same root even if the owner opens a different folder mid-run. Optional —
     * absent ⇒ the tools keep reading the live holder per call (prior behaviour).
     */
    private readonly getProjectRoot?: () => string,
    /**
     * The MODEL-WRITTEN handover for a migrated session (see `migrate`).
     * Injected — the provider lives in the composition root — and optional:
     * without it the migration falls back to the deterministic digest.
     */
    private readonly summarizeMigration?: (
      input: { title: string; messages: ChatMessage[] },
      signal: AbortSignal
    ) => Promise<{ ok: true; summary: string; model?: string } | { ok: false; reason: string }>
  ) {
    log.debug('chat service ready')
    // When a session is restored, adopt it as the active session for its
    // workspace and reseed short-term memory from its transcript.
    this.busUnsubscribers.push(
      this.bus.on('session:history', (sessionId, messages) => {
        this.adoptRestored(sessionId, messages)
      }),
      // When a NEW session is created (e.g. the user clicks "New Task"), adopt it
      // as the active session for its workspace and clear that workspace's live
      // memory — otherwise the next message would keep appending to the PREVIOUS
      // conversation (memory + transcript bleed) and the per-session usage meter
      // would read 0 forever while tokens accrued to the old session.
      this.bus.on('session:created', (sessionId) => {
        this.onSessionCreated(sessionId)
      }),
      // When a session is deleted, forget any conversation→session mapping that
      // pointed at it. The deleted session's DB row (and its cascade-deleted
      // conversation binding) is gone, so a stale cache entry here would make the
      // next turn for that conversation bind to a missing session row and throw
      // `FOREIGN KEY constraint failed`. Dropping the entry lets the next turn
      // resolve/create a fresh session cleanly (the intended post-delete state).
      this.bus.on('session:deleted', (sessionId) => {
        this.onSessionDeleted(sessionId)
      }),
      // Track terminal `done` delivery in the per-task state machine so neither
      // the cancel watchdog nor the error/throw path ever emits a duplicate.
      this.bus.on('agent:event', (ev) => {
        const e = ev as { type?: unknown; taskId?: unknown }
        if (e.type === 'done' && typeof e.taskId === 'string') {
          this.markTaskDone(e.taskId)
        }
      })
    )
  }

  private pruneTaskStates(now: number): void {
    for (const [id, st] of this.taskStates) {
      if (st.phase === 'settled' && now - st.updatedAt > ChatService.TASK_STATE_TTL_MS) {
        this.taskStates.delete(id)
      }
    }
    while (this.taskStates.size >= ChatService.TASK_STATE_MAX) {
      let evicted = false
      for (const [id, st] of this.taskStates) {
        if (st.phase === 'settled' || st.phase === 'done_emitted') {
          this.taskStates.delete(id)
          evicted = true
          break
        }
      }
      if (!evicted) break
    }
  }

  private markTaskDone(taskId: string): void {
    const st = this.taskStates.get(taskId)
    if (!st) return
    st.phase = 'done_emitted'
    st.updatedAt = Date.now()
  }

  /** Atomically transition `taskId` to `done_emitted` and emit `done` at most once. */
  private emitTerminalDoneOnce(taskId: string, reason: 'cancelled' | 'error'): boolean {
    const st = this.taskStates.get(taskId)
    if (!st || st.phase === 'done_emitted' || st.phase === 'settled') return false
    st.phase = 'done_emitted'
    st.updatedAt = Date.now()
    this.bus.emit('agent:event', {
      type: 'done',
      taskId,
      workspace: st.workspace,
      reason,
      ...st.stamp
    })
    return true
  }

  /** Unsubscribe EventBus listeners and release watchdog timers/state. */
  dispose(): void {
    for (const unsub of this.busUnsubscribers) {
      try {
        unsub()
      } catch (err) {
        log.debug('ChatService.dispose unsub failed', errMsg(err))
      }
    }
    this.busUnsubscribers.length = 0
    for (const timer of this.watchdogTimers.values()) clearTimeout(timer)
    this.watchdogTimers.clear()
    this.taskStates.clear()
  }

  /**
   * Attach the multimodal asset pipeline (§9, E4/E8). Called by the composition
   * root after the service exists. Absent ⇒ attachments are not registered
   * (prior behaviour). The hook receives each validated attachment with its
   * turn scope; it must never throw (the caller guards anyway).
   */
  attachMultimodal(
    hook?: ((att: import('@shared/ipc').ChatAttachment, scope: { workspace: WorkspaceId; conversationId?: string }) => void) | null
  ): void {
    if (hook) this.multimodalHook = hook
  }
  private multimodalHook?: ((att: import('@shared/ipc').ChatAttachment, scope: { workspace: WorkspaceId; conversationId?: string }) => void) | null

  /** Join the queue of `start()` calls for `key` (see {@link startQueue}). */
  private enterStartQueue(key: string): { ready: Promise<void>; release: () => void } {
    const prev = this.startQueue.get(key) ?? Promise.resolve()
    let release!: () => void
    const mine = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => mine)
    this.startQueue.set(key, tail)
    void tail.then(() => {
      if (this.startQueue.get(key) === tail) this.startQueue.delete(key)
    })
    return { ready: prev, release }
  }

  async start(
    workspace: WorkspaceId,
    text: string,
    opts?: ChatStartOptions
  ): Promise<ChatStartResult> {
    const conversationId = opts?.conversationId
    // ── Stable, session-scoped conversation key ──────────────────────────────
    // On a multi-session workspace the conversation is scoped to its SESSION, so a
    // prompt in one session never supersedes/cancels the run in another. The
    // session must therefore be resolved BEFORE the key is derived: deriving it
    // from the active session alone made the FIRST turn key on the bare workspace
    // (no session existed yet) and every later turn key on the session, so two
    // turns of the SAME conversation landed in different single-flight slots and a
    // resend could no longer take over its predecessor.
    let resolvedSessionId: string | undefined
    if (opts?.sessionId) {
      resolvedSessionId = opts.sessionId
    } else if (!conversationId && ChatService.MULTI_SESSION_WORKSPACES.has(workspace) && typeof this.session.activeFor === 'function') {
      const active = this.session.activeFor(workspace)
      if (active) resolvedSessionId = active
      // The open session was deleted: this prompt starts a new conversation
      // rather than continuing whichever older session happens to be latest.
      else if (this.freshSessionNext.has(workspace)) resolvedSessionId = this.session.create(workspace).sessionId
      else resolvedSessionId = this.session.latestForWorkspace(workspace) ?? this.session.create(workspace).sessionId
      this.freshSessionNext.delete(workspace)
    }
    // Resolve ownership before taking the queue slot so a replacement has
    // the same session id in its queue, memory scope and renderer events.
    if (resolvedSessionId) resolvedSessionId = this.ownedSession(resolvedSessionId, workspace)
    // Key derivation:
    //  • an explicit conversationId (WhatsApp JID, `wa-master:<sid>`, …) is the
    //    conversation address verbatim;
    //  • an EXPLICIT sessionId with no conversationId targets THAT session: use
    //    its durable conversation binding when it has one (the binding preserves
    //    the channel's conversation tail for tools/events), else a session-scoped
    //    key for every workspace (not only assistant/code);
    //  • otherwise keep the existing multi-session / bare-workspace rules.
    let boundKey: string | undefined
    if (opts?.sessionId && resolvedSessionId) {
      try {
        boundKey = this.session.conversationForSession?.(resolvedSessionId)
      } catch {
        boundKey = undefined
      }
    }
    const key = conversationId
      ? `${workspace}#${conversationId}`
      : resolvedSessionId
        ? opts?.sessionId
          ? boundKey && boundKey.startsWith(`${workspace}#`)
            ? boundKey
            : `${workspace}#${resolvedSessionId}`
          : this.scopeKeyFor(workspace, resolvedSessionId)
        : workspace
    // Take a place in this conversation's start queue NOW, in call order, before
    // any await (see `startQueue`). Attachment prep runs meanwhile; it has no
    // side effects on the conversation. The no-op catch only stops a fast
    // rejection being reported as unhandled while we wait our turn; the await
    // below still throws it.
    const gate = this.enterStartQueue(key)
    const attachmentsReady = prepareChatAttachments(opts?.attachments ?? [])
    attachmentsReady.catch(() => undefined)
    // §9 ASSET REGISTRATION (E4/E8): register each validated attachment with
    // its turn scope. Fire-and-forget — registration never blocks or breaks
    // the turn. The raw `opts.attachments` (not the prepared form) carry the
    // original name/mime/dataUrl needed for hashing.
    if (this.multimodalHook && (opts?.attachments ?? []).length > 0) {
      const hook = this.multimodalHook
      const atts = opts?.attachments ?? []
      const scope = { workspace, ...(conversationId ? { conversationId } : {}) }
      for (const att of atts) {
        try {
          hook(att, scope)
        } catch {
          // Swallowed — asset registration must not break the turn.
        }
      }
    }
    try {
      await gate.ready
      return await this.startQueued(workspace, text, key, resolvedSessionId, await attachmentsReady, opts)
    } finally {
      gate.release()
    }
  }

  /**
   * The body of {@link start}, run once this prompt is at the head of its
   * conversation's start queue. Everything up to the claim below
   * (`activeTaskByKey.set`) happens before the next queued prompt may look at
   * the conversation.
   */
  private async startQueued(
    workspace: WorkspaceId,
    text: string,
    key: string,
    resolvedSessionId: string | undefined,
    preparedAttachments: Awaited<ReturnType<typeof prepareChatAttachments>>,
    opts?: ChatStartOptions
  ): Promise<ChatStartResult> {
    const conversationId = opts?.conversationId

    // Single-flight per conversation: a new prompt supersedes any in-flight
    // task for the same conversation so two agent loops never run concurrently.
    // Concurrent loops caused "double working" and let one task's completion
    // hide the shared embedded browser out from under the other's tool calls.
    // Take over from the previous turn on this conversation — whether it is still
    // RUNNING or merely still UNWINDING from a user Stop. `lastTaskByKey` is the
    // fallback because `cancel()` clears `activeTaskByKey` immediately, so a
    // Stop-then-resend used to bypass the wait below entirely.
    const inFlight = this.activeTaskByKey.get(key) ?? this.lastTaskByKey.get(key)
    if (inFlight && this.settling.has(inFlight)) {
      // Mark it superseded BEFORE cancelling, so the run's own seal (which fires
      // in a `finally`, i.e. a microtask after the abort) sees the takeover and
      // suppresses itself rather than appending after the new user message.
      this.markSuperseded(inFlight)
      this.cancel(inFlight)
      // WAIT for it to unwind before touching this conversation's history. The
      // superseded run still appends its closing turns on the way out, and
      // appending the new user message first dropped it into the middle of the old
      // turn's tool_use/tool_result sequence — which `repairToolPairs` then
      // discards, losing the tool trail and leaving the transcript out of order.
      //
      // NOT for a live voice turn. There the new utterance supersedes a turn that
      // has not spoken yet (the owner kept talking), and waiting up to the quiesce
      // bound would be dead air before every correction. It is safe to skip: an
      // aborted run persists nothing after the abort (every write is gated on the
      // signal) and its seal is suppressed by `isSuperseded` — the only closing
      // writes the quiesce exists to order.
      if (opts?.live !== 'main') await this.quiesce(inFlight)
    }

    // `resolvedSessionId` is set when the key already NAMES a session (the
    // multi-session path), so the resolution chain below — which would otherwise
    // fall back to `latestForWorkspace` and could pick a DIFFERENT session than the
    // key refers to — is skipped entirely.
    let sessionId = this.sessionByKey.get(key)
    if (sessionId && opts?.sessionId && resolvedSessionId && sessionId !== resolvedSessionId) {
      // An explicit sessionId is authoritative for this turn: never silently
      // continue whichever session the conversation key happened to cache.
      sessionId = this.adoptConversation(key, resolvedSessionId, workspace)
    }
    if (!sessionId && resolvedSessionId) {
      // ADOPT it: the resolution chain below is skipped on this path, and adoption
      // is what REHYDRATES the persisted transcript into this conversation's live
      // memory window. Without it a resumed session (after a restart, or when the
      // key is seen for the first time this process) started with an EMPTY window
      // even though its history was on disk — the agent had no record of the
      // conversation it was continuing.
      sessionId = this.adoptConversation(key, resolvedSessionId, workspace)
    }
    if (!sessionId) {
      // First prefer an exact durable conversation binding. This is essential
      // for WhatsApp: one JID owns one session, and that ownership must survive
      // rebuilding all in-memory services after a restart.
      const bound = this.session.sessionForConversation(key)
      if (bound) {
        sessionId = this.adoptConversation(key, bound, workspace)
      } else if (!conversationId) {
        // Backward-compatible recovery for sessions created before durable
        // bindings existed. Bare workspaces resume their most recently-active
        // persisted session instead of silently creating a new conversation.
        const latest = this.session.latestForWorkspace(workspace)
        if (latest) {
          sessionId = this.adoptConversation(key, latest, workspace)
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
    const { images, textFiles, imagePaths } = preparedAttachments
    let content = text
    for (const f of textFiles) {
      content += `\n\n[Attached file: ${f.name}]\n\`\`\`\n${f.text}\n\`\`\``
    }
    // Give the agent the image's PATH, not just its pixels. Without this an
    // uploaded image arrived as vision content only, so the agent could describe it
    // but could not act on the file — it had nothing to pass to a path-taking tool
    // and could not answer "where is the image I just sent".
    if (imagePaths.length > 0) {
      const list = imagePaths.map((p) => `- ${p}`).join('\n')
      content +=
        `\n\n[Uploaded image${imagePaths.length === 1 ? '' : 's'} saved on disk — use ${imagePaths.length === 1 ? 'this path' : 'these paths'} ` +
        `when a tool needs a file (read_file, video_import, image editing, …):]\n${list}`
    }
    if (!content.trim() && (images.length > 0 || textFiles.length > 0)) {
      content = '(see attached file/image)'
    }

    // LIVE VOICE: the owner talked over a reply that was still being generated.
    // The superseded run persists nothing after its abort, so without this the
    // conversation would hold the owner's interruption with no trace of what the
    // assistant had already said aloud — and the model would say it again.
    const cutReply = opts?.interruptedReply?.trim()
    if (cutReply) {
      const cut: ChatMessage = { role: 'assistant', content: `${cutReply} … (the owner cut in here)` }
      const cutRef = this.session.append(sessionId, cut, 'voice-interrupted')
      this.memory.remember(key, cut, cutRef || undefined)
    }

    const displayBody = opts?.displayText?.trim() ? opts.displayText.trim() : content
    const userMessage = images.length > 0 ? { role: 'user' as const, content: displayBody, images } : { role: 'user' as const, content: displayBody }
    const hidden = opts?.hidden === true
    if (!hidden) {
      // Persist FIRST so the live-window entry carries its durable row id — the
      // anchor a later compaction records as its watermark.
      const sourceTag = opts?.source ?? (opts?.island ? 'voice-island' : undefined)
      const ref = this.session.append(sessionId, userMessage, sourceTag)
      this.memory.remember(key, userMessage, ref || undefined)
    }

    // A caller may name the task (the live voice engine does, so it can match the
    // run's first streamed words to its turn with no window where they are lost).
    const taskId = opts?.taskId && !this.tasks.has(opts.taskId) ? opts.taskId : crypto.randomUUID()
    this.session.bindTask(taskId, sessionId)
    // Session stamp for the events THIS service emits directly (the opening
    // `user_message` and the terminal `error`/`done` on the throw path). Derived
    // from the same scope-key helper the orchestrator uses, so the two emitters
    // can never disagree about which session a task belongs to.
    const eventSessionId = sessionIdForScopeKey(key)
    const stamp = eventSessionId ? { sessionId: eventSessionId } : {}
    const now = Date.now()
    this.pruneTaskStates(now)
    this.taskStates.set(taskId, { phase: 'running', workspace, stamp, updatedAt: now })
    // Surface the opening user message (exact text + any uploaded images) to the
    // timeline as a REAL message before the run emits `started`, so the prompt and
    // its images render together instead of the image being lost / the prompt
    // collapsing to a title. Hidden/ephemeral turns carry no visible user message.
    if (!hidden) {
      this.bus.emit('agent:event', {
        type: 'user_message',
        taskId,
        workspace,
        text: opts?.displayText ?? text,
        ...stamp,
        ...(opts?.source ? { source: opts.source } : {}),
        ...(images.length > 0 ? { images } : {})
      })
    }
    // Island (hands-free voice) turns are tagged so the transcript can show which
    // stretch of a conversation was spoken. Hidden cues (e.g. the spoken welcome)
    // are not persisted, so they carry no marker.
    if (opts?.island && !hidden) this.session.markVoiceIslandTask?.(taskId)
    const controller = new AbortController()
    this.tasks.set(taskId, controller)
    this.activeTaskByKey.set(key, taskId)
    this.lastTaskByKey.set(key, taskId)
    this.trackWorkspaceTask(workspace, taskId)

    // The turn's correlation scope. Everything the orchestrator reaches —
    // provider, tools, memory, knowledge, sub-agents — runs inside this async
    // context, so every structured log line it produces carries `task=` + `ws=`
    // without a single service having to accept an id parameter. With up to four
    // sub-agents and three channels interleaving on the same services, this is
    // what makes a deep failure attributable to the turn that caused it.
    // Snapshot the project root for the WHOLE run. `project:open` mutates the
    // shared holder at any time and the builtin tools re-resolve their root on
    // every call, so without this a folder switch mid-run silently re-targeted the
    // next tool call — no error, because the old root stays granted. Pinned here
    // (rather than inside a tool) so every tool, subagent and shell command in the
    // turn agrees; the switch then applies from the next turn onward.
    const pinnedRoot = this.getProjectRoot?.()
    let runPromise: Promise<void>
    try {
      runPromise = Promise.resolve(
        withCorrelation({ taskId, workspace, ...(pinnedRoot ? { projectRoot: pinnedRoot } : {}) }, () =>
          this.orchestrator.run({
            taskId,
            workspace,
            prompt: content,
            // Clean text for titles/goals — the model still gets the full prompt
            // (with style/relay steering), but titles, episode goals and triviality
            // checks use the raw user text so internal blocks never leak into the UI.
            ...(displayBody.trim() ? { displayPrompt: displayBody } : {}),
            signal: controller.signal,
            memoryKey: key,
            sessionId,
            voice: opts?.voice ?? false,
            island: opts?.island ?? false,
            ephemeralPrompt: hidden,
            // The live voice session's MAIN assistant: the orchestrator composes its
            // character + capability-true prompt + TASKS block and its tool policy.
            ...(opts?.live === 'main' ? { live: { role: 'main' as const } } : {}),
            // True once another prompt has CLAIMED this conversation (or it was
            // reset). The orchestrator uses it to suppress its closing tool-seal
            // turn, which would otherwise be appended AFTER the superseding user
            // message. Read from an explicit set, NOT inferred from the absence of an
            // `activeTaskByKey` entry — `cancel()` clears that map, so the inferred
            // form reported a plain user Stop as "superseded" and skipped the seal
            // that keeps the model from repeating a side effect it already performed.
            isSuperseded: () => this.superseded.has(taskId),
            ...(opts?.ownerRelay ? { ownerRelay: true } : {}),
            ...(workspace === 'code' && opts?.mode === 'collaborative' ? { mode: 'collaborative' as const } : {})
          })
        )
      )
    } catch (syncErr) {
      runPromise = Promise.reject(syncErr)
    }
    const settled = runPromise
      .catch((err: unknown) => {
        log.error('orchestrator run failed', taskId, err)
        if (!controller.signal.aborted) {
          this.bus.emit('agent:event', { type: 'error', taskId, workspace, message: errMsg(err), ...stamp })
        }
        this.emitTerminalDoneOnce(taskId, controller.signal.aborted ? 'cancelled' : 'error')
      })
      .finally(() => {
        const watchdog = this.watchdogTimers.get(taskId)
        if (watchdog) {
          clearTimeout(watchdog)
          this.watchdogTimers.delete(taskId)
        }
        const st = this.taskStates.get(taskId)
        if (st) {
          st.phase = 'settled'
          st.updatedAt = Date.now()
        }
        this.taskStates.delete(taskId)
        this.tasks.delete(taskId)
        this.workspaceTasks.get(workspace)?.delete(taskId)
        if (this.activeTaskByKey.get(key) === taskId) this.activeTaskByKey.delete(key)
        // Only clear the "last task" pointer if it still names THIS run — a
        // superseding prompt has already replaced it, and clearing it then would
        // strand the newer run without a quiesce target.
        if (this.lastTaskByKey.get(key) === taskId) this.lastTaskByKey.delete(key)
        this.superseded.delete(taskId)
        this.settling.delete(taskId)
      })
    // Retained so a superseding `start()` can WAIT for this run to unwind before
    // it appends the next user message (see `quiesce`). Without it the two runs'
    // history writes interleave.
    this.settling.set(taskId, settled)

    return { taskId, conversationKey: key, sessionId }
  }

  /**
   * Wait (briefly) for a cancelled task to finish unwinding.
   *
   * `cancel()` only trips the AbortSignal; the run then unwinds asynchronously and
   * writes its final history entries on the way out. A superseding prompt that
   * does not wait races those writes, so the new user message can land in the
   * middle of the previous turn's tool sequence.
   *
   * Bounded on purpose: a `longRunning` tool (`run_command`, a browser step) may
   * not observe the abort for a while, and the user's new prompt must not be held
   * hostage to it. On timeout we proceed — `RunOptions.isSuperseded` is the
   * backstop that keeps the late writer from corrupting the order.
   */
  private async quiesce(taskId: string, timeoutMs = QUIESCE_TIMEOUT_MS): Promise<void> {
    const pending = this.settling.get(taskId)
    if (!pending) return
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  cancel(taskId: string): void {
    const controller = this.tasks.get(taskId)
    if (!controller) return
    const st = this.taskStates.get(taskId)
    if (st && st.phase === 'running') {
      st.phase = 'cancelling'
      st.updatedAt = Date.now()
    }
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
    this.armCancelWatchdog(taskId)
  }

  cancelWorkspace(workspace: WorkspaceId): void {
    const set = this.workspaceTasks.get(workspace)
    if (!set || set.size === 0) return
    // Through `cancel()`, so every task also frees its conversation slot and
    // gets the watchdog. The inline abort this replaced left `activeTaskByKey`
    // pointing at the stopped task.
    for (const taskId of [...set]) this.cancel(taskId)
    set.clear()
  }

  /**
   * If a cancelled run has not delivered its `done` within
   * {@link CANCEL_WATCHDOG_MS}, end it for the UI with a synthetic
   * `done: cancelled`. The run itself stays tracked (`isTaskActive`) until it
   * really settles.
   */
  private armCancelWatchdog(taskId: string): void {
    const prev = this.watchdogTimers.get(taskId)
    if (prev) clearTimeout(prev)
    const timer = setTimeout(() => {
      this.watchdogTimers.delete(taskId)
      const st = this.taskStates.get(taskId)
      if (!st || st.phase !== 'cancelling' || !this.settling.has(taskId)) return
      log.warn('cancelled task did not finish unwinding; ending it for the UI', taskId)
      this.emitTerminalDoneOnce(taskId, 'cancelled')
    }, CANCEL_WATCHDOG_MS)
    // Never keep the process alive just to deliver this.
    if (typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()
    this.watchdogTimers.set(taskId, timer)
  }

  /**
   * Is this run still in flight? True from `start()` until the orchestrator's
   * promise settles (the `.finally` that clears `tasks` and `settling`), so it
   * stays true through the unwind after a cancel — which is exactly the window a
   * revert must not act in.
   */
  isTaskActive(taskId: string): boolean {
    return this.tasks.has(taskId) || this.settling.has(taskId)
  }

  /** Is any task currently active/settling in `sessionId`? */
  isSessionActive(sessionId: string): boolean {
    for (const [key, taskId] of this.activeTaskByKey) {
      if (this.sessionByKey.get(key) === sessionId || key.endsWith(`#${sessionId}`)) {
        if (this.isTaskActive(taskId)) return true
      }
    }
    return false
  }

  /** Return every conversation currently running an in-flight task across all workspaces. */
  getActiveConversations(): Array<{ workspace: WorkspaceId; sessionId: string; key: string; taskId: string }> {
    const result: Array<{ workspace: WorkspaceId; sessionId: string; key: string; taskId: string }> = []
    for (const [key, taskId] of this.activeTaskByKey) {
      if (!this.isTaskActive(taskId)) continue
      const st = this.taskStates.get(taskId)
      const rawWs = st?.workspace ?? (key.split('#')[0] as WorkspaceId)
      const sessionId =
        st?.stamp?.sessionId ??
        this.sessionByKey.get(key) ??
        this.session.activeFor?.(rawWs) ??
        this.session.latestForWorkspace(rawWs)
      if (sessionId && rawWs) {
        result.push({ workspace: rawWs, sessionId, key, taskId })
      }
    }
    return result
  }

  /**
   * Rehydrate a conversation scope's live window from its session transcript
   * without activating the session on the workspace.
   */
  rehydrateScope(key: string, sessionId: string): void {
    const ws = parseSessionWorkspace(sessionId) ?? 'code'
    this.session.ensure(sessionId, ws, false)
    this.sessionByKey.set(key, sessionId)
    this.rehydrateWindow(key, sessionId, this.session.messages(sessionId))
  }

  /** Does the conversation `key` have a run that has not finished unwinding? */
  private hasRunInFlight(key: string): boolean {
    const taskId = this.activeTaskByKey.get(key) ?? this.lastTaskByKey.get(key)
    return taskId !== undefined && this.settling.has(taskId)
  }

  /**
   * Declare that `taskId`'s conversation has moved on, so the run must NOT append
   * its closing tool-seal turn (see {@link superseded}). Used when a newer prompt
   * takes the conversation over and when it is reset — both replace the history
   * the seal would be writing into. A plain user Stop deliberately does NOT call
   * this: there the seal is the only record that a tool already ran.
   */
  private markSuperseded(taskId: string): void {
    this.superseded.add(taskId)
  }

  resetConversation(workspace: WorkspaceId, conversationId?: string, opts?: { fresh?: boolean }): string {
    // Same session-scoped key derivation as `start`, so a reset cancels and wipes
    // the conversation the user is actually looking at rather than a shared
    // workspace-wide scope that no turn uses any more.
    const key = this.currentKeyFor(workspace, conversationId)
    // Cancel any in-flight turn for this conversation so a superseded loop
    // can't keep streaming into the freshly-reset context. Marked superseded too:
    // the reset WIPES this conversation's memory right below, so a closing seal
    // turn would land inside the fresh context and corrupt it.
    const inFlight = this.activeTaskByKey.get(key) ?? this.lastTaskByKey.get(key)
    if (inFlight && this.settling.has(inFlight)) {
      this.markSuperseded(inFlight)
      this.cancel(inFlight)
    }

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
      // Build the handoff BEFORE the wipe (it reads the digest + plan we are about
      // to delete). Skipped for an owner-initiated `/new`, which means "forget it".
      const handoff = opts?.fresh ? '' : this.captureHandoff(key, false)
      // Always drop the live window + rolling digest so the agent's working
      // context is genuinely fresh.
      this.memory.reset(key)
      // Fresh scope in every sense: drop the orchestrator's per-conversation
      // runtime (input high-water, tool-group runs, retained frames) and the
      // cached compaction report, so the reused session's meter starts at 0%
      // and its compaction dropdown doesn't show the previous session's cycle.
      this.orchestrator.forgetScope?.(key)
      this.memory.clearCompactionReport?.(workspace)
      // The PLAN is what is still to do, so a context roll must not delete it —
      // only an explicit `/new` should. Carrying it means the agent resumes its
      // checklist instead of re-planning from nothing.
      if (opts?.fresh) this.workingMemory?.clear(key)
      this.seedHandoff(key, handoff)
      // Owner-initiated `/new` (fresh): map the old transcript into the
      // knowledge graph, THEN wipe the transcript so the reused session starts
      // clean end-to-end. Automatic resets (e.g. WhatsApp quarantine) skip the
      // wipe — a contact's message history is preserved.
      if (opts?.fresh) void this.mapThenClearTranscript(sessionId)
      log.info('reset conversation (reused session)', {
        workspace,
        key,
        sessionId,
        fresh: opts?.fresh === true,
        carriedOver: handoff.length > 0
      })
      return sessionId
    }

    // assistant / code are multi-session: a reset opens a genuinely NEW session
    // (the previous one stays persisted + listed), matching the "New Task" model.
    //
    // Capture the handoff BEFORE `memory.reset` deletes the digest. This is the
    // path the compaction prompt leads to: the Orchestrator warns that the session
    // is near the model's window even after compacting, and the roll used to throw
    // away the digest AND the plan — so the agent was told to start fresh to keep
    // working, and then lost every trace of what it had been doing. `fresh: true`
    // (an explicit `/new`) still wipes, because that request means "forget it".
    // The NEW session gets a new scope, so the agent's notes (keyed by scope) are
    // carried in the handoff — they would not follow on their own.
    const handoff = opts?.fresh ? '' : this.captureHandoff(key, true)
    // `session.create` emits `session:created` SYNCHRONOUSLY, and this service's
    // own listener wipes the workspace's memory + plan on the assumption that a
    // new session means a clean slate. During a carryover roll that assumption is
    // wrong, so announce the roll for the duration of the call. `finally` so an
    // insert failure can never leave the guard latched and permanently suppress
    // the wipe for genuinely-new sessions.
    let sessionId: string
    this.rollingOver = handoff ? key : null
    try {
      sessionId = this.session.create(workspace).sessionId
    } finally {
      this.rollingOver = null
    }
    // On a multi-session workspace the NEW session owns its OWN conversation key,
    // so the roll spans TWO scopes: the conversation being rolled AWAY (`key`) and
    // the one the next turn will use (`newKey`). Both are cleaned — the old one
    // because the roll is what discards it (the guarantee a reset has always made:
    // the verbatim window is not carried), the new one because it must not inherit
    // an input high-water that would force an instant compaction. When the two keys
    // are the same (the single-key workspaces) this reduces to the previous
    // single-scope behaviour.
    const newKey = this.scopeKeyFor(workspace, sessionId)
    const scopes = newKey === key ? [key] : [key, newKey]
    this.sessionByKey.set(newKey, sessionId)
    this.session.bindConversation(newKey, sessionId, workspace)
    for (const scope of scopes) {
      this.memory.reset(scope)
      this.orchestrator.forgetScope?.(scope)
      // An explicit `/new` means "forget it", so the checklist goes too.
      if (opts?.fresh) this.workingMemory?.clear(scope)
    }
    this.memory.clearCompactionReport?.(workspace)
    // Seed the carryover into the scope the NEXT turn will read (see `scopeKeyFor`
    // / `start`), which on a multi-session workspace is the new session's key.
    this.seedHandoff(newKey, handoff)
    log.info('reset conversation (new session)', {
      workspace,
      key: newKey,
      sessionId,
      fresh: opts?.fresh === true,
      carriedOver: handoff.length > 0
    })
    return sessionId
  }

  /**
   * Revert a conversation to just before the user's `userTurnIndex`-th prompt.
   *
   * Removes that prompt and everything after it from BOTH the persisted
   * transcript and the live LLM memory window — so the model genuinely forgets
   * what it did for the reverted prompt — cancels any in-flight turn for the
   * conversation, and returns the reverted prompt text (the caller drops it back
   * into the composer). `{ text: '' }` when the turn can't be resolved, so the UI
   * no-ops safely.
   *
   * `userTurnIndex` is the ordinal among REAL user prompts (a tool-result turn is
   * also role 'user' but is not a prompt), which is exactly what the timeline
   * counts, so the UI can pass a task's position without knowing raw message ids.
   */
  revertTo(workspace: WorkspaceId, conversationId: string | undefined, userTurnIndex: number): { text: string } {
    // Session-scoped, exactly like `start`/`resetConversation`. A bare-workspace
    // key here (the old `conversationId ? … : workspace`) meant that on a
    // multi-session workspace — where the desktop send carries no conversationId —
    // revert cleared/rebuilt a phantom workspace-level memory scope nobody reads,
    // while the session the user was actually looking at kept the context they
    // tried to forget. `currentKeyFor` resolves the same session key the run uses.
    const key = this.currentKeyFor(workspace, conversationId)
    // Cancel + supersede any in-flight turn: truncating under a running loop would
    // let its closing writes land in the freshly-truncated transcript.
    const inFlight = this.activeTaskByKey.get(key) ?? this.lastTaskByKey.get(key)
    if (inFlight && this.settling.has(inFlight)) {
      this.markSuperseded(inFlight)
      this.cancel(inFlight)
    }

    const sessionId = this.sessionByKey.get(key) ?? this.session.sessionForConversation(key)
    const idx = Math.floor(userTurnIndex)
    if (!sessionId || typeof this.session.truncateAfter !== 'function' || !Number.isFinite(idx) || idx < 0) {
      return { text: '' }
    }

    const msgs = this.session.messages(sessionId)
    // Map the user-turn ordinal to a transcript index: the Nth message that is a
    // real user prompt (role 'user' with NO tool_result blocks).
    let seen = -1
    let target = -1
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i]
      if (
        m &&
        m.role === 'user' &&
        !(m.toolResults && m.toolResults.length > 0) &&
        !m.source?.startsWith('migrated-session') &&
        m.source !== 'team-update' &&
        m.source !== 'team-note'
      ) {
        seen++
        if (seen === idx) {
          target = i
          break
        }
      }
    }
    if (target < 0) return { text: '' }
    const text = msgs[target]?.content ?? ''

    // Truncate the durable transcript to the prefix BEFORE the reverted prompt,
    // then rebuild the live memory window from that surviving prefix (mirrors
    // adoptRestored) so the model's context forgets the reverted turns.
    const surviving = this.session.truncateAfter(sessionId, target)
    // Honour the compaction watermark only when it lies INSIDE the surviving
    // prefix. A revert to a point before the last compaction means the digest
    // already summarizes turns that no longer exist; replaying the whole surviving
    // prefix verbatim (the previous behaviour) is then the truthful choice.
    const mark = this.memory.watermark?.(key)
    let maxSurvivingId = 0
    for (const m of surviving) if (typeof m.id === 'number' && m.id > maxSurvivingId) maxSurvivingId = m.id
    const markInside = !!mark && mark.sessionId === sessionId && mark.id < maxSurvivingId
    if (!markInside) {
      const mem = this.memory as typeof this.memory & { clearDigest?: (scope: string) => void }
      if (typeof mem.clearDigest === 'function') mem.clearDigest(key)
      else this.memory.reset(key)
    }
    this.rehydrateWindow(key, sessionId, surviving, markInside)
    log.info('reverted conversation', { workspace, key, sessionId, userTurnIndex: idx, target, surviving: surviving.length })
    return { text }
  }

  /**
   * Build the session handoff for `key` from state that is about to be discarded.
   *
   * Deliberately sourced from the rolling DIGEST and the todo PLAN only. Episode
   * summaries are NOT included even though they describe finished work: they are
   * already pinned into every turn by the assembler's "Relevant past experience"
   * block, so carrying them here would duplicate them in the same prompt.
   *
   * Best-effort by construction — a handoff failure must never block a reset the
   * user asked for, so a throw degrades to the previous (lossy) behaviour rather
   * than leaving the conversation stuck on an exhausted context.
   */
  private captureHandoff(key: string, carryNotes: boolean): string {
    try {
      const digestBudget = this.memory.digestTokenBudget?.() ?? 0
      return buildSessionHandoff({
        digest: this.memory.digest(key),
        plan: this.workingMemory?.planFor(key) ?? '',
        ...(carryNotes ? { notes: this.workingMemory?.notesFor(key) ?? '' } : {}),
        // Sized to the digest slot it is seeded into (minus framing headroom).
        ...(digestBudget > 0 ? { budget: Math.floor(digestBudget * 0.9) } : {})
      })
    } catch (err) {
      log.warn('session handoff could not be built; rolling without carryover', errMsg(err))
      return ''
    }
  }

  /** Seed a freshly-reset scope with the handoff, when memory supports it. */
  private seedHandoff(key: string, handoff: string): void {
    if (!handoff) return
    try {
      this.memory.seedCarryover?.(key, handoff)
    } catch (err) {
      log.warn('session handoff could not be seeded', errMsg(err))
    }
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

  /**
   * MIGRATE a finished session's work into the WORKING session's context.
   *
   * The owner picks a past session; its transcript is carried to the MODEL,
   * which writes the handover ("what this session was doing, what it decided,
   * what is left"), and that handover is appended to the working session's
   * transcript AND to its live memory window — WITHOUT starting a turn: a
   * running agent is never interrupted, and it simply sees the handover in the
   * context of its next turn.
   *
   * The deterministic digest (`migrationDigest.ts`) is the FALLBACK: if the
   * provider errors, times out or returns nothing usable, the mechanical digest
   * is injected instead and the migration still succeeds. A handover is never
   * able to fail outright.
   */
  async migrate(
    sourceSessionId: string,
    targetWorkspace: WorkspaceId,
    title?: string,
    /**
     * The EXPLICIT destination session.
     *
     * WHY THIS EXISTS: without it the destination was ALWAYS "whatever session
     * is active right now". That is a race, not a contract: the owner could
     * click Migrate, switch sessions while the summary was being written, and
     * the handover would land in a conversation they had already left — or in
     * one they never opened. The summary is now bound to a destination that
     * was resolved BEFORE the (slow) summarization started, and the binding
     * is re-verified before the handover is committed.
     */
    destinationSessionId?: string
  ): Promise<{ ok: boolean; message: string }> {
    try {
      const msgs = this.session.messages(sourceSessionId)
      if (!msgs || msgs.length === 0) {
        return { ok: false, message: 'That session has nothing to migrate.' }
      }
      // ── RESOLVE THE DESTINATION FIRST ──────────────────────────────────────
      // The destination is bound BEFORE the summary is written, so a session
      // switch during summarization cannot redirect the handover.
      let sessionId: string | undefined
      if (destinationSessionId) {
        // An explicit destination must EXIST and belong to the target
        // workspace. A destination from another workspace is refused rather
        // than silently redirected.
        const owner = this.session.workspaceForSession?.(destinationSessionId)
        if (owner !== undefined && owner !== targetWorkspace) {
          return {
            ok: false,
            message: `That destination session belongs to the ${owner} workspace, not ${targetWorkspace}.`
          }
        }
        // EXISTENCE: `workspaceForSession` answers undefined for a session it
        // does not know (deleted, or never existed) and the owning workspace
        // for one it does. It is the authoritative check — `messages()` returns
        // an EMPTY array for a session that exists but has no turns yet, so it
        // cannot distinguish "empty" from "gone".
        if (owner === undefined && typeof this.session.workspaceForSession === 'function') {
          return { ok: false, message: 'The destination session no longer exists.' }
        }
        sessionId = destinationSessionId
      } else {
        const key = this.currentKeyFor(targetWorkspace)
        sessionId = this.session.sessionForConversation(key) ?? this.session.latestForWorkspace(targetWorkspace)
      }
      if (!sessionId) {
        return {
          ok: false,
          message:
            'There is no working session to migrate into. Open one first, or create a new session, ' +
            'then migrate again.'
        }
      }
      if (sessionId === sourceSessionId) {
        return { ok: false, message: 'That is already the working session.' }
      }
      // The conversation key the destination's memory lives under. Derived
      // from the DESTINATION (not from whatever is active now).
      const key = this.scopeKeyFor(targetWorkspace, sessionId)
      const label = title?.trim() || sourceSessionId
      // THE MODEL WRITES THE HANDOVER. The deterministic digest is the fallback.
      let body = ''
      let source: 'model' | 'digest' = 'model'
      const digest = buildMigrationDigest(msgs, label)
      if (this.summarizeMigration) {
        const outcome = await this.summarizeWithDeadline({ title: label, messages: msgs })
        if (outcome.ok) {
          body = outcome.summary
        } else {
          log.warn('migration fell back to the deterministic digest', outcome.reason)
          body = digest
          source = 'digest'
        }
      } else {
        body = digest
        source = 'digest'
      }
      // ── RE-VERIFY THE DESTINATION BEFORE COMMITTING ────────────────────────
      // The summarization above is slow (a model call). The destination may
      // have been DELETED in the meantime, or the user may have switched away
      // from it. Appending to a deleted session would either throw or land in
      // a session the user is no longer looking at.
      //
      // The bound destination is NOT re-resolved to "whatever is active now" —
      // that is exactly the ambiguity this method exists to remove. If the
      // bound destination is gone, the migration REFUSES rather than redirecting.
      if (destinationSessionId && destinationSessionId !== sessionId) {
        return { ok: false, message: 'The destination session changed before the summary was ready. Try again.' }
      }
      // The same authoritative existence check as before the summarization:
      // the destination may have been DELETED while the (slow) model call was
      // running.
      const liveOwner = this.session.workspaceForSession?.(sessionId)
      if (liveOwner === undefined && typeof this.session.workspaceForSession === 'function') {
        return { ok: false, message: 'The destination session no longer exists — the summary was not applied.' }
      }

      const note = this.buildMigrationNote(label, body)
      // The persisted source says WHO wrote the handover, so a restored
      // transcript shows the same provenance as the live one.
      const ref = this.session.append(sessionId, note, source === 'model' ? 'migrated-session' : 'migrated-session-digest')
      this.memory.remember(key, note, ref || undefined)
      // LIVE: the working session shows the handover immediately, without a
      // reload — the transcript row alone only appears on the next restore.
      this.bus.emit('agent:event', {
        type: 'migrated_session',
        workspace: targetWorkspace,
        sessionId,
        title: label,
        text: body,
        source
      })
      log.info('migrated a session into the working session', {
        workspace: targetWorkspace,
        source: sourceSessionId,
        target: sessionId,
        summary: source
      })
      return { ok: true, message: body }
    } catch (err) {
      log.warn('migrate failed', errMsg(err))
      return { ok: false, message: 'Could not migrate that session.' }
    }
  }

  /**
   * The note injected into the working session: the handover, framed so the
   * model reads it as BACKGROUND (not as a new request from the owner) and
   * acknowledges it in its next reply — the owner asked for the report, so it
   * has to be asked for explicitly.
   */
  private buildMigrationNote(title: string, body: string): ChatMessage {
    return {
      role: 'user',
      content:
        `**Migrated from the earlier session "${title}"** — context only, not a new request from the owner.\n\n` +
        `${body}\n\n` +
        "Treat the above as background: the owner's CURRENT request takes priority. In your next reply, " +
        'acknowledge this early session summary in one short sentence — what it covered and what that session was ' +
        'working on — then continue with the current request.'
    }
  }

  /**
   * The model-written handover, bounded by a deadline.
   *
   * The owner is waiting on the Migrate button, so the call cannot hang: past
   * the deadline the signal is aborted and the DETERMINISTIC digest is used
   * instead. A migration therefore always completes, with the best summary
   * available at the time.
   */
  private async summarizeWithDeadline(
    input: { title: string; messages: ChatMessage[] }
  ): Promise<{ ok: true; summary: string; model?: string } | { ok: false; reason: string }> {
    const summarize = this.summarizeMigration
    if (!summarize) return { ok: false, reason: 'no summarizer is wired' }
    const ctl = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      ctl.abort()
    }, MIGRATION_SUMMARY_TIMEOUT_MS)
    const timeoutReason = `the summary did not finish within ${Math.round(MIGRATION_SUMMARY_TIMEOUT_MS / 1000)}s`
    try {
      const outcome = await summarize(input, ctl.signal)
      if (!outcome.ok && timedOut) return { ok: false, reason: timeoutReason }
      return outcome
    } catch (err) {
      return { ok: false, reason: timedOut ? timeoutReason : errMsg(err) }
    } finally {
      clearTimeout(timer)
    }
  }

  clearSessionMemory(workspace: WorkspaceId): void {
    // Clear the bare-workspace live window AND any isolated conversation keys
    // under it (`workspace#<conversationId>`) — a WhatsApp/Telegram workspace
    // holds one memory window per contact/chat, and clearing only the bare key
    // would silently leave those per-conversation windows intact.
    //
    // A conversation with a run still in flight is SKIPPED. This fires on every
    // workspace switch, so starting a long task in Code and glancing at the
    // Assistant used to wipe the running task's live window mid-run. Its next
    // context rebuild (an auto-resume, a compaction) then started from nothing.
    // Its window is reclaimed on a later switch, once it has finished.
    const prefix = `${workspace}#`
    const cleared: string[] = []
    const candidates = [workspace, ...[...this.sessionByKey.keys()].filter((key) => key.startsWith(prefix))]
    for (const key of candidates) {
      if (this.hasRunInFlight(key)) continue
      this.memory.clear(key)
      cleared.push(key)
    }
    // Invariant: evict cached key→session bindings alongside reclaimed memory
    // windows so the next turn re-adopts the durable session and rebuilds its window on demand.
    for (const key of cleared) this.sessionByKey.delete(key)
  }

  private ownedSession(sessionId: string, workspace: WorkspaceId): string {
    // ISOLATION GATE (probe 4 — crossWorkspaceIsolation/adoptionPreservesIsolation).
    // A session adopted here rehydrates its WHOLE transcript into this
    // conversation's live window, so adopting a session owned by ANOTHER
    // workspace would graft that workspace's history into this one — a
    // cross-workspace leak through the restore path (stale binding, retired
    // workspace, session id reused across surfaces). Refuse fail-closed: warn
    // loudly and start a FRESH session in this workspace instead of rehydrating
    // the wrong conversation. Same recovery shape as bindConversationResilient.
    const owner = this.session.workspaceForSession?.(sessionId)
    if (owner !== undefined && !adoptionPreservesIsolation(owner, workspace)) {
      log.warn('refusing cross-workspace session adoption — starting fresh', { sessionId, owner, workspace })
      logEvent('session', 'adoption_refused', { owner, workspace }, 'warn')
      return this.session.create(workspace).sessionId
    }
    return sessionId
  }

  /** Hydrate without broadcasting history to the currently open desktop view. */
  private adoptConversation(key: string, candidate: string, workspace: WorkspaceId): string {
    const sessionId = this.ownedSession(candidate, workspace)
    if (candidate !== sessionId) this.memory.reset(key)
    // Relationship check (probe 4): for a session-scoped key the embedded
    // session must agree with the adopted one, else history grafts across
    // conversations. Fail-loud (warn) but proceed — the isolation gate above
    // is what refuses; this names the drift for diagnostics.
    if (!relationshipsPreserved(key, sessionId)) {
      log.warn('session/scope relationship drift on adoption', { key, sessionId })
    }
    this.session.ensure(sessionId, workspace)
    this.sessionByKey.set(key, sessionId)
    // Preserve the durable digest while replacing only the live window. Calling
    // reset() here used to erase a session's compacted older context on every
    // restart.
    this.rehydrateWindow(key, sessionId, this.session.messages(sessionId))
    return sessionId
  }

  /**
   * Rebuild a scope's live window from its session transcript while honouring
   * the compaction watermark so rows already folded into the durable digest
   * are not replayed on restart or workspace switch.
   */
  private rehydrateWindow(key: string, sessionId: string, messages: SessionMessage[], honourWatermark = true): void {
    const mark = honourWatermark ? this.memory.watermark?.(key) : undefined
    let from = 0
    if (mark && mark.sessionId === sessionId) {
      // Positional, not "first id above the mark": a row that lacks an id (its
      // store write failed and the journal repaired it later) must still replay
      // when it comes after the last folded row.
      let lastFolded = -1
      for (let i = 0; i < messages.length; i++) {
        const id = messages[i]?.id
        if (typeof id === 'number' && id <= mark.id) lastFolded = i
      }
      from = lastFolded + 1
    }
    const replay = recoverToolTrail(messages.slice(from))
    if (typeof this.memory.adoptWindow === 'function') {
      // The request the retained rows continue: the newest owner prompt among the
      // folded rows. Used only if the replayed window opens mid tool-chain.
      let anchor: string | undefined
      for (let i = from - 1; i >= 0; i--) {
        const m = messages[i]
        if (m && m.role === 'user' && !(m.toolResults && m.toolResults.length > 0) && m.content.trim()) {
          anchor = m.content
          break
        }
      }
      this.memory.adoptWindow(
        key,
        replay.map((m) => ({
          message: toChatMessage(m),
          ...(typeof m.id === 'number' ? { ref: { sessionId, id: m.id } } : {})
        })),
        anchor ? { anchor } : undefined
      )
      if (from > 0) log.debug('re-adopted after watermark', { key, sessionId, skipped: from, replayed: replay.length })
      return
    }
    this.memory.clear(key)
    for (const m of replay) {
      this.memory.remember(key, toChatMessage(m), typeof m.id === 'number' ? { sessionId, id: m.id } : undefined)
    }
  }

  private adoptRestored(sessionId: string, messages: SessionMessage[]): void {
    // A SUBAGENT session is restored whenever the user drills into it. Adopting
    // it here would rebind the workspace's bare conversation key to the child and
    // clear the master's live memory window — the master would lose its context
    // because the user LOOKED at one of its helpers. A child session's transcript
    // belongs to the subagent runtime, not to the workspace conversation.
    if (this.session.parentOf(sessionId)) return
    const workspace = parseSessionWorkspace(sessionId)
    // Every workspace with its own conversation soundness follows the same rule:
    // the multi-session desktops (assistant/code, each session on its OWN
    // scope key) and the single-owner telegram bridge (one continuing session on
    // the bare key) rehydrate the live window from the persisted transcript, so
    // a restored session continues with its actions/outcomes intact instead of
    // behaving like a fresh session. WhatsApp keys per contact
    // (`workspace#<jid>`) and can't be recovered from the session id — reseeding
    // it under the bare key would mis-place the history, so leave it untouched.
    if (workspace !== 'assistant' && workspace !== 'code' && workspace !== 'telegram') return
    // A multi-session workspace scopes each session to its OWN key, so a restore
    // rehydrates into that session's scope instead of overwriting a single shared
    // workspace window (which is what let opening session B wipe session A's
    // live context).
    const key = this.scopeKeyFor(workspace, sessionId)
    this.sessionByKey.set(key, sessionId)
    this.session.bindConversation(key, sessionId, workspace)
    // Rehydrate the FULL trail after the compaction watermark: assistant turns
    // carry the tool_use blocks they requested, and tool_result turns carry the
    // compact results (from the persisted `meta`). This restores the agent's
    // ACTIONS + OUTCOMES — not just narration — so a short "continue" after a
    // restart resumes exactly where it left off instead of behaving like a fresh
    // session. Rows without meta load as plain text (back-compat).
    this.rehydrateWindow(key, sessionId, messages)
    log.debug('adopted restored session', sessionId, `(${messages.length} msgs)`)
  }

  /**
   * A brand-new session was created for a workspace. For the non-isolated,
   * bare-keyed workspaces (assistant/code, plus the single-owner telegram
   * bridge) this rebinds the active session and clears the live window so the
   * next turn starts a genuinely fresh conversation. The internal `create()`
   * inside {@link start} sets the mapping itself afterward, so this is a no-op
   * there (guarded by the identity check). WhatsApp is excluded — it is keyed
   * per-contact (`workspace#<jid>`), so resetting the bare key would be wrong.
   */
  private onSessionCreated(sessionId: string): void {
    // Defence in depth: a subagent session is announced on `session:childCreated`
    // precisely so it never reaches this method, which WIPES the workspace's
    // memory and todo plan. Re-checked here so a future caller that emits the
    // wrong event cannot silently destroy a master agent's context mid-task.
    if (this.session.parentOf(sessionId)) return
    const workspace = parseSessionWorkspace(sessionId)
    if (workspace !== 'assistant' && workspace !== 'code' && workspace !== 'telegram') return
    // MULTI-SESSION: the new session gets its OWN conversation key, which has no
    // window, digest, plan or scope yet — so there is nothing to wipe, and wiping
    // is exactly what must NOT happen here. This listener fires synchronously from
    // `session.create()`, so with the old shared workspace key merely clicking
    // "New chat" destroyed the live context (and the todo plan) of whichever
    // session was still RUNNING, before that run was even cancelled.
    if (ChatService.MULTI_SESSION_WORKSPACES.has(workspace) && typeof this.session.activeFor === 'function') {
      const scoped = this.scopeKeyFor(workspace, sessionId)
      if (this.sessionByKey.get(scoped) === sessionId) return
      this.sessionByKey.set(scoped, sessionId)
      log.debug('adopted new session (own scope)', sessionId)
      return
    }
    if (this.sessionByKey.get(workspace) === sessionId) return
    this.sessionByKey.set(workspace, sessionId)
    // A CARRYOVER ROLL is creating this session, so the state below is not stale —
    // it is exactly what we are about to seed into the new session. This listener
    // fires SYNCHRONOUSLY from inside `session.create()`, so without the guard it
    // wiped the todo plan a few statements before `resetConversation` could
    // preserve it: the handoff text survived (it is seeded afterwards) but the
    // live checklist — the "what is left" half — silently did not.
    // `resetConversation` performs its own `memory.reset` immediately after, so
    // skipping the wipe here loses nothing.
    if (this.rollingOver !== null) {
      log.debug('adopted new session (carryover roll — working state preserved)', sessionId)
      return
    }
    // A genuinely fresh session starts from a clean slate: drop the live window
    // AND the rolling digest so the previous conversation's gist can't bleed
    // into the new one (the digest is otherwise preserved across clears). The
    // current-plan working memory shares the digest's lifecycle — clear it too.
    // The orchestrator's per-scope runtime and the cached compaction report are
    // reset alongside, so the meter starts at 0% and the compaction dropdown
    // doesn't seed from the previous session's cycle.
    this.memory.reset(workspace)
    this.orchestrator.forgetScope?.(workspace)
    this.memory.clearCompactionReport?.(workspace)
    this.workingMemory?.clear(workspace)
    log.debug('adopted new session', sessionId)
  }

  /**
   * A session was permanently deleted. Drop every conversation→session cache
   * entry that pointed at it (there can be more than one, e.g. a bare workspace
   * key and a session-scoped key) plus any in-flight task tracking, so the
   * NEXT turn for those conversations resolves/creates a fresh session instead
   * of binding to the now-missing session row (FK failure). The live memory
   * window is cleared too — its context belonged to the deleted session.
   */
  private onSessionDeleted(sessionId: string): void {
    // Deleting the OPEN session of a multi-session workspace (SessionService has
    // already dropped it as active by the time this fires) makes the next prompt
    // there start fresh; see `freshSessionNext`.
    const workspace = parseSessionWorkspace(sessionId)
    if (
      workspace &&
      ChatService.MULTI_SESSION_WORKSPACES.has(workspace) &&
      typeof this.session.activeFor === 'function' &&
      !this.session.activeFor(workspace)
    ) {
      this.freshSessionNext.add(workspace)
    }
    for (const [key, sid] of [...this.sessionByKey]) {
      if (sid !== sessionId) continue
      this.sessionByKey.delete(key)
      this.memory.clear(key)
      // The scope's runtime high-water belonged to the deleted session: a reused
      // conversation key must not force an instant compaction on its next turn.
      this.orchestrator.forgetScope?.(key)
      // The session row is GONE, so there is nothing left for a closing seal turn
      // to be appended to — suppress it rather than letting it try to persist
      // against a deleted session (an FK failure) or into the cleared window.
      const inFlight = this.activeTaskByKey.get(key) ?? this.lastTaskByKey.get(key)
      if (inFlight && this.settling.has(inFlight)) {
        this.markSuperseded(inFlight)
        this.cancel(inFlight)
      }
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

/** A persisted transcript row as the live-window turn it was remembered as. */
// Project unknown outcomes for interrupted requests before wire normalization
// drops their unmatched calls. Never write synthetic observations to the journal.
function recoverToolTrail(rows: SessionMessage[]): SessionMessage[] {
  const replay: SessionMessage[] = []
  for (let i = 0; i < rows.length; i++) {
    const request = rows[i]!
    replay.push(request)
    if (request.role !== 'assistant' || !request.toolUses?.length) continue
    const next = rows[i + 1]
    const paired = next?.role === 'user' && next.toolResults?.length &&
      (!request.taskId || !next.taskId || request.taskId === next.taskId) ? next : undefined
    const answered = new Set(paired?.toolResults?.map(r => r.toolUseId))
    const missing = request.toolUses.filter(call => !answered.has(call.id))
    if (!missing.length) continue
    if (paired) i++
    replay.push({
      ...(paired ?? { role: 'user', content: '' }),
      toolResults: [
        ...(paired?.toolResults ?? []),
        ...missing.map(call => ({
          toolUseId: call.id, isError: true,
          content: `Interrupted ${call.name}: outcome unknown. Verify the effect before continuing; do not automatically repeat this operation.`
        }))
      ]
    })
  }
  return replay
}

function toChatMessage(m: SessionMessage): ChatMessage {
  return {
    role: m.role,
    content: m.content,
    ...(m.images && m.images.length > 0 ? { images: m.images } : {}),
    ...(m.reasoning ? { reasoning: m.reasoning } : {}),
    ...(m.toolUses && m.toolUses.length > 0 ? { toolUses: m.toolUses } : {}),
    ...(m.toolResults && m.toolResults.length > 0 ? { toolResults: m.toolResults } : {})
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

import crypto from 'node:crypto'
import { createLogger } from '@shared/logger'
import { makeSessionId, parseSessionWorkspace, type WorkspaceId } from '@shared/types'
import type { SessionMessage, ChatAttachment } from '@shared/ipc'
import type {
  IChatService,
  IConfigService,
  IEventBus,
  IMemoryService,
  IOrchestrator,
  ISessionService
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
    private readonly config: IConfigService,
    private readonly orchestrator: IOrchestrator,
    private readonly memory: IMemoryService,
    private readonly session: ISessionService,
    private readonly bus: IEventBus
  ) {
    log.debug('chat service ready', { approvalPolicy: this.config.get().approvalPolicy })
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
  }

  async start(
    workspace: WorkspaceId,
    text: string,
    opts?: { conversationId?: string; voice?: boolean; island?: boolean; attachments?: ChatAttachment[]; hidden?: boolean }
  ): Promise<{ taskId: string }> {
    const conversationId = opts?.conversationId
    const key = conversationId ? `${workspace}#${conversationId}` : workspace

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
      this.sessionByKey.set(key, voiceId)
      sessionId = voiceId
      // Reseed the live memory window for the voice key from the permanent
      // transcript so recall carries across restarts.
      this.memory.reset(key)
      for (const m of this.session.messages(voiceId)) {
        this.memory.remember(key, {
          role: m.role,
          content: m.content,
          ...(m.toolUses && m.toolUses.length > 0 ? { toolUses: m.toolUses } : {}),
          ...(m.toolResults && m.toolResults.length > 0 ? { toolResults: m.toolResults } : {})
        })
      }
    }
    if (!sessionId) {
      // Telegram keeps ONE continuing session: on the first prompt after a
      // restart, resume the most recent stored telegram session (rehydrating
      // its memory) instead of spawning a fresh one. Assistant/code keep their
      // multi-session behavior; whatsapp stays isolated per-contact.
      if (workspace === 'telegram' && !conversationId) {
        const latest = this.session.latestForWorkspace('telegram')
        if (latest) {
          await this.session.restore(latest)
          sessionId = this.sessionByKey.get(key)
        }
      }
      if (!sessionId) {
        sessionId = this.session.create(workspace).sessionId
        this.sessionByKey.set(key, sessionId)
      }
    }

    // Fold user attachments into the turn: text-like files are inlined into the
    // prompt (so the transcript records them) and images ride along as vision
    // content blocks the provider translates per wire format.
    const atts = opts?.attachments ?? []
    const images = atts.filter((a) => a.kind === 'image' && a.dataUrl).map((a) => a.dataUrl as string)
    const textFiles = atts.filter((a) => a.kind === 'text' && a.text)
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
      this.session.append(sessionId, { role: 'user', content })
    }

    const taskId = crypto.randomUUID()
    this.session.bindTask(taskId, sessionId)
    const controller = new AbortController()
    this.tasks.set(taskId, controller)
    this.activeTaskByKey.set(key, taskId)
    this.trackWorkspaceTask(workspace, taskId)

    void this.orchestrator
      .run({
        taskId,
        workspace,
        prompt: content,
        signal: controller.signal,
        memoryKey: key,
        voice: opts?.voice ?? false,
        island: opts?.island ?? false,
        ephemeralPrompt: hidden
      })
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

  clearSessionMemory(workspace: WorkspaceId): void {
    // Clear the bare-workspace live window AND any isolated conversation keys
    // under it (`workspace#<conversationId>`) — a WhatsApp/Telegram workspace
    // holds one memory window per contact/chat, and clearing only the bare key
    // would silently leave those per-conversation windows intact.
    this.memory.clear(workspace)
    const prefix = `${workspace}#`
    for (const key of this.sessionByKey.keys()) {
      if (key.startsWith(prefix)) this.memory.clear(key)
    }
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
    void this.session.restore(voiceId)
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
        ...(m.toolUses && m.toolUses.length > 0 ? { toolUses: m.toolUses } : {}),
        ...(m.toolResults && m.toolResults.length > 0 ? { toolResults: m.toolResults } : {})
      })
    }
    log.debug('adopted restored session', sessionId, `(${messages.length} msgs)`)
  }

  /**
   * A brand-new session was created for a workspace. For the non-isolated
   * workspaces (assistant/code) this rebinds the active session and clears the
   * live window so the next turn starts a genuinely fresh conversation. The
   * internal `create()` inside {@link start} sets the mapping itself afterward,
   * so this is a no-op there (guarded by the identity check).
   */
  private onSessionCreated(sessionId: string): void {
    const workspace = parseSessionWorkspace(sessionId)
    if (workspace !== 'assistant' && workspace !== 'code' && workspace !== 'telegram') return
    if (this.sessionByKey.get(workspace) === sessionId) return
    this.sessionByKey.set(workspace, sessionId)
    // A genuinely fresh session starts from a clean slate: drop the live window
    // AND the rolling digest so the previous conversation's gist can't bleed
    // into the new one (the digest is otherwise preserved across clears).
    this.memory.reset(workspace)
    log.debug('adopted new session', sessionId)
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

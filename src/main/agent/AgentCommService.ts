import crypto from 'node:crypto'
import path from 'node:path'
import { readFile, stat } from 'node:fs/promises'
import { createLogger } from '@shared/logger'
import { type AgentCommRecord, type AgentEvent, type WhatsAppMessage, type WorkspaceId, WORKSPACE_IDS, MULTI_SESSION_WORKSPACES, parseSessionWorkspace, isOwnerWorkspace } from '@shared/types'
import { isMasterConversation, waMasterConversationId } from '@shared/waMaster'
import { swallow } from '@shared/swallow'
import type { ChatAttachment } from '@shared/ipc'
import { isBroadcastJid, isGroupJid, normalizeJid, phoneDigits } from '../services/waJid'
import type {
  AgentCommPersistence,
  AgentCommRelayInput,
  AgentCommResult,
  IAgentCommService,
  IChatService,
  IEventBus,
  IKnowledgeService,
  ISessionService,
  RelayFile
} from '../contracts'

/**
 * A relay that has been validated + recorded and is ready to dispatch. Captured
 * as a value so a relay arriving while its target is busy can be QUEUED and later
 * dispatched through exactly the same path, instead of being refused.
 */
/**
 * The WhatsApp relay gateway as this service sees it. Structural, so the agent
 * network never imports the WhatsApp runtime.
 */
export interface WhatsAppRelayPort {
  submit(req: {
    fromWorkspace: string
    fromSession?: string
    fromTaskId?: string
    requestedBy?: string
    intent: string
    files?: Array<{ name: string; path?: string }>
    recipientJid?: string
    recipientName?: string
    commId?: string
  }): Promise<
    | {
        kind: 'running'
        relay: { id: string; status: string }
        finished: Promise<{ id: string; status: string; result?: string; error?: string; artifacts?: string[] }>
      }
    | { kind: 'held'; relay: { id: string }; reason: string }
    | { kind: 'duplicate'; relay: { id: string; status: string } }
    | { kind: 'failed'; relay: { id: string }; error: string }
  >
}

interface RelayJob {
  base: AgentCommRecord
  id: string
  intent: string
  provenance: string
  files: RelayFile[]
  fromWorkspace: WorkspaceId
  fromTaskId: string
  /** The conversation the initiator was in — threaded so a report-back is
   *  delivered into it (see AgentCommRelayInput.fromConversation). */
  fromConversation?: string
  /** The initiator's real SessionService session id (report-backs target it directly). */
  fromSession?: string
  toWorkspace: WorkspaceId
  toConversation?: string
  /** Explicit target session for a workspace agent (see AgentCommRelayInput.toSession). */
  toSession?: string
  /** Same id as toSession (resolved target session) for response/report code. */
  targetSessionId?: string
  /** Concrete ChatService conversation id twin of the target session, when known. */
  targetConversationId?: string
  /** True when this relay created a fresh target session. */
  createdSession?: boolean
  expectReply: boolean
  /** Start a fresh dedicated target session instead of reusing the per-origin
   *  relay thread (see AgentCommRelayInput.newProject). */
  newProject?: boolean
  /**
   * Hub delegation marker: the hub pinned an unaddressed WhatsApp relay onto
   * one contact's own lane. The dispatch turn carries this as a high-priority
   * banner so the per-user agent treats it as delegated owner work.
   */
  hubDelegated?: { jid: string; name?: string }
  targetKey: string
}

/** Human-readable byte size for the relay's file manifest. */
function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

const log = createLogger('agent-comm')

/** How long a relayed turn may run before we give up (the target agent may run
 *  its own tools, so this is generous — but bounded so a stuck target never
 *  wedges the caller's turn forever). */
const RELAY_TIMEOUT_MS = 120_000
/** Fire-and-forget report-back window: how long the BACKGROUND collector keeps
 *  listening for a relayed target's reply before giving up on the report. The
 *  target is NOT cancelled on this timeout — a long job (e.g. a video render)
 *  runs to completion; its reply is simply missed only if it runs past this. */
const ASYNC_RELAY_TIMEOUT_MS = 15 * 60_000
/** Global cap on concurrent relays — a runaway loop hits this (then the
 *  per-target guard + timeout) instead of exhausting the process. */
const MAX_INFLIGHT = 6
/**
 * How many relays may WAIT for one busy target before further ones are refused.
 * Queueing is what makes concurrent multi-side communication reliable (the work
 * is kept and dispatched in order instead of dropped), but an unbounded backlog
 * would just hide a runaway loop — so the queue is short and the overflow is
 * still a loud, recorded refusal.
 */
const MAX_QUEUED_PER_TARGET = 5
/** Max FILES one relay may hand to a target agent (bounds prompt + reads). */
const MAX_RELAY_FILES = 10
/** Max size of an image inlined as a vision attachment on a relay. Larger images
 *  still travel as their explicit absolute path (the target can read/forward it),
 *  they are just not base64-inlined into its context. */
const MAX_RELAY_IMAGE_BYTES = 4 * 1024 * 1024
/** Rolling record cap kept in memory for the UI seed. */
const RECENT_CAP = 200
/** Max intent size handed to the target (defensive: an unbounded relay would
 *  bloat the target's context + token spend). */
const MAX_INTENT_CHARS = 8000

/**
 * Tool-input keys that name a file a tool WROTE (as opposed to merely read).
 *
 * Used to harvest PROOF for the completion report-back: when the target agent
 * finishes, the requester should receive the artifacts it produced — a rendered
 * video, an exported document, a screenshot — not just a prose claim that it
 * finished. Images ride back as real vision attachments (see
 * {@link AgentCommService.buildImageAttachments}), so the requesting agent can
 * actually SEE the result.
 */
const OUTPUT_ARG_KEYS = ['output', 'outputPath', 'out', 'outPath', 'dest', 'destination', 'savePath', 'saveTo', 'target', 'to', 'file', 'filePath', 'path']

/** Max artifacts attached to one report-back (bounds the proof payload). */
const MAX_REPORT_ARTIFACTS = 6

/** Extension → (mime, kind) for building a {@link RelayFile} from a bare path. */
const MEDIA_BY_EXT: Record<string, { mime: string; kind: RelayFile['kind'] }> = {
  '.png': { mime: 'image/png', kind: 'image' },
  '.jpg': { mime: 'image/jpeg', kind: 'image' },
  '.jpeg': { mime: 'image/jpeg', kind: 'image' },
  '.webp': { mime: 'image/webp', kind: 'image' },
  '.gif': { mime: 'image/gif', kind: 'image' },
  '.mp4': { mime: 'video/mp4', kind: 'video' },
  '.webm': { mime: 'video/webm', kind: 'video' },
  '.mov': { mime: 'video/quicktime', kind: 'video' },
  '.mp3': { mime: 'audio/mpeg', kind: 'audio' },
  '.wav': { mime: 'audio/wav', kind: 'audio' },
  '.ogg': { mime: 'audio/ogg', kind: 'audio' },
  '.opus': { mime: 'audio/opus', kind: 'audio' },
  '.m4a': { mime: 'audio/mp4', kind: 'audio' },
  '.pdf': { mime: 'application/pdf', kind: 'document' },
  '.docx': { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'document' },
  '.md': { mime: 'text/markdown', kind: 'document' },
  '.txt': { mime: 'text/plain', kind: 'document' }
}

/**
 * Collect absolute output paths from one tool call's arguments.
 *
 * Only ABSOLUTE paths with a known media/document extension are taken: a
 * relative path cannot be resolved from another workspace (the whole reason
 * cross-workspace file handoff needs explicit paths), and an unknown extension is
 * far more likely to be an unrelated string argument than a produced artifact.
 */
export function harvestArtifactPaths(input: unknown, into: string[]): void {
  if (!input || typeof input !== 'object') return
  const rec = input as Record<string, unknown>
  const consider = (v: unknown): void => {
    if (typeof v !== 'string') return
    const p = v.trim()
    if (!p || !path.isAbsolute(p)) return
    if (!MEDIA_BY_EXT[path.extname(p).toLowerCase()]) return
    if (into.length >= MAX_REPORT_ARTIFACTS) return
    if (!into.includes(p)) into.push(p)
  }
  for (const key of OUTPUT_ARG_KEYS) {
    const v = rec[key]
    if (Array.isArray(v)) for (const item of v) consider(item)
    else consider(v)
  }
}
/** Dedicated conversation lane for relays that don't address a specific target
 *  conversation. ChatService is single-flight PER conversation key, so running a
 *  relay on the target's bare-workspace key would supersede (cancel) the owner's
 *  live turn — or an inbound-message task — on that workspace. Routing relays
 *  through their own lane keeps them isolated from user/inbound traffic. */
const RELAY_CONVERSATION = 'relay'

/**
 * Cap on agent events buffered while a relay's taskId is still being created.
 *
 * The window is one `chat.start()` resolution, so this only ever holds a handful
 * of events in practice; the bound exists so a busy app (several workspaces
 * streaming at once) cannot balloon it if that start is slow.
 */
const MAX_EARLY_EVENTS = 200
/** How long a per-JID relay origin stays eligible for a report-back (a contact
 *  may take a while to reply — but not forever). */
const RELAY_ORIGIN_TTL_MS = 30 * 60_000
/** Cap on tracked pending relay origins (bounds memory). */
const MAX_PENDING_ORIGINS = 200
/**
 * Hub-to-per-user delegation: how many contact candidates the hub may consider
 * when pinning an unaddressed WhatsApp relay onto the contact's own lane.
 * Bounded so a vague intent never fans out into a contact-list scan — it just
 * runs centrally on the shared relay lane.
 */
const MAX_HUB_CANDIDATES = 3

/** Who asked a channel gateway to deliver a message, so the contact's later
 *  reply can be routed back to them. */
interface RelayOrigin {
  fromWorkspace: WorkspaceId
  relayId: string
  at: number
  /** The conversation the initiator was in (Telegram chat id / WhatsApp JID for
   *  a channel), so the contact's reply is reported back INTO that exact chat
   *  and stays in its session — not a generic relay lane the send tool can't
   *  resolve a recipient from. */
  fromConversation?: string
  /** The initiator's real session id, so a workspace-session reply lands in it. */
  fromSession?: string
}

/**
 * The inter-agent communication router — the "network" between workspace agents.
 *
 * A workspace agent (e.g. the assistant) relays a task to a NEIGHBOUR agent
 * (e.g. the WhatsApp gateway, or the code agent) via {@link relay}. The target
 * is woken through the SAME {@link IChatService.start} path a user turn uses, so
 * it runs with its full context, memory, and tools — then its streamed reply is
 * collected off the `agent:event` bus (exactly how the Telegram/WhatsApp bridges
 * collect a reply) and handed back to the caller. Every exchange is recorded and
 * emitted on `agent:comm` so the owner can see the network's traffic + get a
 * notification, mirroring the subagent trail but across workspaces.
 *
 * Safety: self-relay is refused; a target already handling a relay is refused
 * (breaks A→B→A loops); a global in-flight cap + per-relay timeout bound
 * runaway fan-out; and the wrapped prompt carries explicit provenance so the
 * target always knows the message is the OWNER's, relayed by another agent.
 */
export class AgentCommService implements IAgentCommService {
  private readonly records: AgentCommRecord[] = []
  /** Targets (`workspace#conversation`) currently handling a relay. A second
   *  relay to the same target is QUEUED behind it (see {@link targetQueue})
   *  rather than refused, because ChatService is single-flight per lane. */
  private readonly inFlightTargets = new Set<string>()
  /** Relays waiting for a busy target, in arrival order. Drained automatically
   *  when that target's in-flight relay releases. */
  private readonly targetQueue = new Map<string, RelayJob[]>()
  private inFlight = 0
  /** Gateway relay taskId → origin, awaiting the resolved recipient JID from the
   *  `whatsapp:relay-sent` signal. Cleared when the relay settles. */
  private readonly relayTaskOrigin = new Map<string, RelayOrigin>()
  /** Resolved contact JID → origin: when this contact next REPLIES, report it
   *  back to the workspace agent that asked us to message them. */
  private readonly pendingReplyOrigins = new Map<string, RelayOrigin>()

  constructor(
    private readonly chat: IChatService,
    private readonly bus: IEventBus,
    /** Lazy KG handle so a relay can be mapped into durable memory (best-effort). */
    private readonly knowledge?: () => IKnowledgeService | null | undefined,
    /** Durable store. When present, every record is persisted and the in-memory
     *  ring is SEEDED from it on startup so the network log survives a restart.
     *  Null/omitted = in-memory only (the previous behaviour). */
    private readonly persistence?: AgentCommPersistence | null,
    /**
     * Hub-to-per-user delegation for WhatsApp: resolves a relay's intent to the
     * single contact JID whose personal agent should handle it. The hub calls
     * this ONLY when a whatsapp-bound relay carries no explicit `toConversation`
     * / `toSession` — i.e. the caller named a person in prose ("tell Alice…")
     * or not at all. Returns the contact's JID when exactly one candidate
     * matches, else null (ambiguous/unknown ⇒ shared relay lane, prior
     * behaviour). Synchronous + pure lookup: backed by the bridge's in-memory
     * contact map, never a network call. Null/omitted = hub disabled, prior
     * behaviour.
     */
    private readonly resolveWhatsAppContact?: () => Array<{ jid: string; name: string; phone?: string }>,
    /**
     * The WhatsApp relay gateway. When present, every relay addressed to WhatsApp
     * goes through the master (persisted, idempotent, approval-checked, routed to
     * the chat's worker or to the master console). Absent = the previous direct path.
     */
    private readonly whatsappGateway?: WhatsAppRelayPort,
    /** Shared SessionService directory: session-addressed relays + stable relay sessions. */
    private readonly sessionDirectory?: ISessionService
  ) {
    // Seed the in-memory ring from durable storage. The store returns newest
    // first; reverse to oldest-first so it matches the append order push() uses
    // (and recent()'s trailing-slice + reverse stays correct). Best-effort — a
    // read failure must never block startup.
    if (this.persistence) {
      try {
        const seed = this.persistence.recent(RECENT_CAP)
        if (seed.length) this.records.push(...seed.reverse())
      } catch (err) {
        log.warn('failed to seed agent-comm records from store', err)
      }
    }

    // Relay reply round-trip: learn which recipient a gateway relay actually
    // delivered to (WhatsApp JID or Telegram chat id), then when that recipient
    // REPLIES, report their reply back to the originating workspace agent (the
    // owner's async round-trip). Symmetric across WhatsApp + Telegram.
    this.bus.on('whatsapp:relay-sent', (p) => this.onRelaySent('whatsapp', p))
    this.bus.on('telegram:relay-sent', (p) => this.onRelaySent('telegram', p))
    this.bus.on('whatsapp:message', (m) => this.onWhatsAppMessage(m))
    this.bus.on('telegram:inbound', (p) => this.onTelegramInbound(p))
  }

  recent(limit = 100): AgentCommRecord[] {
    const n = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 100
    return this.records.slice(-n).reverse()
  }

  async relay(input: AgentCommRelayInput, _signal?: AbortSignal): Promise<AgentCommResult> {
    const id = crypto.randomUUID()
    const intent = (input.intent ?? '').trim().slice(0, MAX_INTENT_CHARS)
    const toWorkspace = input.toWorkspace
    const toConversation = input.toConversation?.trim() || undefined
    const fromConversation = input.fromConversation?.trim() || undefined
    const fromSession = input.fromSession?.trim() || undefined
    const provenance = (input.provenance?.trim() || defaultProvenance(input.fromWorkspace, toWorkspace))
    // Files handed across the network. Bounded so one relay can't attach an
    // unreasonable number of paths (and, for images, reads).
    const files = (input.files ?? []).slice(0, MAX_RELAY_FILES)
    const originKey = `${input.fromWorkspace}:${fromSession ?? fromConversation ?? (input.fromTaskId || id)}`
    const rawToSession = input.toSession?.trim() || undefined

    const base: AgentCommRecord = {
      id,
      fromWorkspace: input.fromWorkspace,
      toWorkspace,
      ...(toConversation ? { toConversation } : {}),
      intent,
      provenance,
      status: 'sent',
      createdAt: Date.now()
    }

    // ── Validation / guards (fail as a recorded 'declined', never throw) ──────
    // A relay carrying FILES is meaningful even with no prose (handing over an
    // artifact), so only an empty message AND no files is nothing to relay.
    if (!intent && files.length === 0) {
      return this.settle(base, 'declined', { error: 'Empty message — nothing to relay.' })
    }
    if (!WORKSPACE_IDS.includes(toWorkspace)) {
      return this.settle(base, 'declined', { error: `Unknown target workspace "${toWorkspace}".` })
    }

    // ── Session-addressed routing ─────────────────────────────────────────
    // An explicit `toSession` names a REAL session of the target workspace
    // (assistant, code, telegram's bound chat session, or a WhatsApp MASTER
    // session). `newProject` creates a fresh real session on the target and
    // returns its id; absent session addressing, assistant/code relays reuse a
    // STABLE per-origin relay session. Without the shared session directory
    // (lightweight tests) the previous conversation-id routing is preserved.
    let targetSessionId: string | undefined
    let targetConversationId: string | undefined
    let createdSession = false
    if (rawToSession) {
      if (!this.isValidTargetSession(rawToSession, toWorkspace)) {
        return this.settle(base, 'declined', {
          error: `Target session "${rawToSession}" is not a valid session of the ${toWorkspace} workspace.`
        })
      }
      targetSessionId = rawToSession
      targetConversationId =
        this.sessionTailFor(toWorkspace, rawToSession) ??
        (toWorkspace === 'whatsapp'
          ? waMasterConversationId(rawToSession)
          : toWorkspace === 'assistant' || toWorkspace === 'code'
            ? rawToSession
            : undefined)
    } else if (input.newProject) {
      if (toWorkspace === 'whatsapp' || toWorkspace === 'assistant' || toWorkspace === 'code') {
        const created = this.createRelaySession(toWorkspace, `${toWorkspace === 'whatsapp' ? 'Master' : 'Relay'} · ${intent.slice(0, 42)}`)
        if (created) {
          targetSessionId = created.sessionId
          targetConversationId = created.conversationId
          createdSession = true
        } else if (toWorkspace !== 'whatsapp') {
          // Session directory unavailable (lightweight harness): previous random thread.
          targetConversationId = `relay:new:${crypto.randomUUID().slice(0, 8)}`
        } else {
          return this.settle(base, 'declined', {
            error: 'Cannot open a new WhatsApp master session — the shared session service is unavailable.'
          })
        }
      } else {
        return this.settle(base, 'declined', {
          error: `newProject is not supported for ${toWorkspace} — pass the existing chat id as conversationId instead.`
        })
      }
    }

    // ── Hub-to-per-user delegation (WhatsApp) ─────────────────────────────
    // When another workspace reaches WhatsApp WITHOUT naming a conversation,
    // the relay would otherwise run on the shared relay lane — a central agent
    // with NO contact history, NO per-user memory scope, and no JID the send
    // tools can resolve. The hub instead pins the task onto the ONE contact
    // lane whose personal agent already serves that person (full history,
    // proper `whatsapp#<jid>` scope, per-chat folder). Only an unambiguous
    // single match adopts; anything else falls through to the shared lane.
    // Privacy: adoption only NARROWS scope (shared lane → one contact's own
    // lane). It never widens (never merges lanes, never touches another
    // contact), and per-contact isolation downstream is unchanged.
    let hubAdoptedJid: string | undefined
    let hubAdoptedName: string | undefined
    if (toWorkspace === 'whatsapp' && !toConversation && !targetSessionId && !rawToSession && !input.newProject) {
      const hit = this.resolveHubContact(intent)
      if (hit) {
        hubAdoptedJid = hit.jid
        hubAdoptedName = hit.name
      }
    }
    const effectiveToConversation = toConversation ?? hubAdoptedJid
    // Stable per-origin relay session for workspace agents (assistant/code):
    // repeated relays from the same origin land in the SAME dedicated session —
    // never the owner's open session and never a fresh session per relay.
    if (!targetSessionId && !rawToSession && !input.newProject && (toWorkspace === 'assistant' || toWorkspace === 'code')) {
      const stable = this.ensureStableRelaySession(toWorkspace, originKey)
      if (stable) {
        targetSessionId = stable.sessionId
        targetConversationId = stable.conversationId
      }
    }
    // The concrete conversation this relay will run in. Used BOTH as the
    // ChatService conversationId and as the in-flight lock key, so a relay to
    // session A can never serialize behind, supersede, or leak into session B.
    const targetConversation = targetSessionId ? (targetConversationId ?? targetSessionId) : (effectiveToConversation ?? '')
    const targetKey =
      toWorkspace === 'whatsapp'
        ? `whatsapp#${effectiveToConversation ? effectiveToConversation : targetSessionId ? targetSessionId : `relay:${originKey}`}`
        : `${toWorkspace}#${targetConversation}`
    const sourceKey = `${input.fromWorkspace}#${fromConversation ?? ''}`
    // Self-relay guard: still block "same workspace, no explicit destination", but
    // ALLOW an explicit cross-session relay within one workspace (session A → B is
    // legitimate and lands in B's own scope, not the sender's).
    const sameWorkspaceNoDest =
      toWorkspace === input.fromWorkspace && !toConversation && !rawToSession && !input.newProject
    if (targetKey === sourceKey || sameWorkspaceNoDest) {
      return this.settle(base, 'declined', { error: 'An agent cannot relay to itself.' })
    }
    if (this.inFlight >= MAX_INFLIGHT) {
      return this.settle(base, 'declined', { error: 'The agent network is busy (too many relays in flight).' })
    }

    // Record + notify that the relay was dispatched.
    this.push(base)
    this.emit(base)

    const job: RelayJob = {
      base,
      id,
      intent,
      provenance,
      files,
      fromWorkspace: input.fromWorkspace,
      fromTaskId: input.fromTaskId,
      ...(fromConversation ? { fromConversation } : {}),
      ...(fromSession ? { fromSession } : {}),
      toWorkspace,
      ...(effectiveToConversation ? { toConversation: effectiveToConversation } : {}),
      ...(targetSessionId ? { toSession: targetSessionId, targetSessionId } : {}),
      ...(targetConversationId ? { targetConversationId } : {}),
      ...(createdSession ? { createdSession: true } : {}),
      expectReply: input.expectReply !== false,
      ...(input.newProject ? { newProject: true } : {}),
      // Hub adoption marker: the hub pinned this onto one contact's own lane.
      // Surfaced in dispatch() as a high-priority banner in the turn prompt.
      ...(hubAdoptedJid ? { hubDelegated: { jid: hubAdoptedJid, ...(hubAdoptedName ? { name: hubAdoptedName } : {}) } } : {}),
      targetKey
    }

    // MULTI-SIDE RELIABILITY: a target already handling a relay is QUEUED behind
    // it, not refused.
    //
    // The refusal existed for a real reason — ChatService is single-flight per
    // conversation lane, so dispatching a second relay onto the same lane would
    // SUPERSEDE (cancel) the first, losing that work. But refusing meant that when
    // two sides communicated at once, the second message/file was simply DROPPED
    // and the caller was told to "try again", which nothing ever did. Queueing
    // keeps the single-flight guarantee AND the work: the relay is recorded and
    // dispatched automatically the moment the target frees up, in arrival order.
    if (this.inFlightTargets.has(targetKey)) {
      const queue = this.targetQueue.get(targetKey) ?? []
      if (queue.length >= MAX_QUEUED_PER_TARGET) {
        return this.settle(base, 'declined', {
          error:
            `${toWorkspace} already has ${queue.length} relayed request(s) waiting, which is the limit — ` +
            'let it catch up before sending more.'
        })
      }
      queue.push(job)
      this.targetQueue.set(targetKey, queue)
      log.info('relay queued behind a busy target', { to: toWorkspace, position: queue.length })
      return {
        id,
        status: 'sent',
        response:
          `The ${toWorkspace} agent is finishing an earlier relayed task, so this is QUEUED (position ` +
          `${queue.length}) and will run automatically as soon as it frees up. Do NOT resend it; continue your work.` +
          this.sessionNote(targetSessionId, createdSession),
        ...(targetSessionId ? { sessionId: targetSessionId } : {})
      }
    }

    return this.dispatch(job)
  }

  /** Append a one-line session note to a relay acknowledgement. */
  private sessionNote(sessionId?: string, created = false): string {
    return sessionId
      ? ` Target session: ${sessionId}${created ? ' (new)' : ''} — reuse it with toSession for follow-ups.`
      : ''
  }

  /** The conversation-key tail bound to a session (e.g. `wa-master:<sid>`,
   *  `<chatId>`, or the session id itself), when one exists. */
  private sessionTailFor(workspace: WorkspaceId, sessionId: string): string | undefined {
    try {
      const key = this.sessionDirectory?.conversationForSession?.(sessionId)
      if (key && key.startsWith(`${workspace}#`)) return key.slice(workspace.length + 1)
    } catch {
      // fall through
    }
    return undefined
  }

  /** True when `sessionId` is a REAL session owned by `workspace`. For WhatsApp
   *  only MASTER sessions are addressable this way (contact chats stay on their
   *  worker/gateway path). Fails closed when the session directory exists but
   *  cannot confirm the session; without a directory (lightweight tests) the
   *  old multi-session parse check is preserved. */
  private isValidTargetSession(sessionId: string, workspace: WorkspaceId): boolean {
    const s = this.sessionDirectory
    if (!s) return MULTI_SESSION_WORKSPACES.has(workspace) && parseSessionWorkspace(sessionId) === workspace
    if (parseSessionWorkspace(sessionId) !== workspace) return false
    const owner = s.workspaceForSession?.(sessionId)
    if (owner !== workspace) return false
    if (workspace === 'whatsapp') {
      const key = this.sessionTailFor('whatsapp', sessionId)
      return Boolean(key && isMasterConversation(key))
    }
    return true
  }

  /** Create a FRESH real session on the target workspace (returns its id). */
  private createRelaySession(
    workspace: WorkspaceId,
    titleSeed: string
  ): { sessionId: string; conversationId?: string } | null {
    const s = this.sessionDirectory
    if (!s || typeof s.create !== 'function') return null
    const title = titleSeed.trim().replace(/\s+/g, ' ').slice(0, 52) || 'Relay session'
    const { sessionId } = s.create(workspace, { title })
    if (workspace === 'whatsapp') {
      const conversationId = waMasterConversationId(sessionId)
      if (typeof s.bindConversation === 'function') {
        s.bindConversation(`whatsapp#${conversationId}`, sessionId, 'whatsapp')
      }
      return { sessionId, conversationId }
    }
    if (workspace === 'assistant' || workspace === 'code') {
      if (typeof s.bindConversation === 'function') s.bindConversation(`${workspace}#${sessionId}`, sessionId, workspace)
      return { sessionId, conversationId: sessionId }
    }
    return { sessionId }
  }

  /** One STABLE relay session per (target workspace, origin) for assistant/code —
   *  repeated relays from the same origin reuse it instead of touching the
   *  owner's open session or minting a fresh session each time. */
  private ensureStableRelaySession(
    workspace: WorkspaceId,
    originKey: string
  ): { sessionId: string; conversationId: string } | null {
    const s = this.sessionDirectory
    if (
      !s ||
      typeof s.create !== 'function' ||
      typeof s.bindConversation !== 'function' ||
      typeof s.sessionForConversation !== 'function'
    ) {
      return null
    }
    const hash = crypto.createHash('sha256').update(`${workspace}\u0001${originKey}`).digest('hex').slice(0, 12)
    const tail = `relay:${hash}`
    const key = `${workspace}#${tail}`
    const existing = s.sessionForConversation(key)
    if (existing) {
      const owner = s.workspaceForSession?.(existing)
      if (owner === undefined || owner === workspace) return { sessionId: existing, conversationId: tail }
    }
    const title = `Relay · ${originKey.slice(0, 40) || 'agent'}`
    const { sessionId } = s.create(workspace, { title })
    s.bindConversation(key, sessionId, workspace)
    return { sessionId, conversationId: tail }
  }

  /** Workspace session directory for agents (assistant/code/telegram sessions;
   *  WhatsApp MASTER sessions only). */
  async listWorkspaceSessions(
    workspace: WorkspaceId,
    limit = 20
  ): Promise<
    Array<{ id: string; title: string; createdAt: number; updatedAt: number; messageCount: number; active?: boolean; master?: boolean }>
  > {
    const s = this.sessionDirectory
    if (!s) return []
    const cap = Math.max(1, Math.min(50, Math.floor(limit) || 20))
    let entries
    try {
      entries = s.list(Math.max(50, Math.min(500, cap * 10))).filter((e) => e.workspace === workspace && !e.parentSessionId)
    } catch {
      return []
    }
    const activeId = s.activeFor?.(workspace)
    const out: Array<{
      id: string
      title: string
      createdAt: number
      updatedAt: number
      messageCount: number
      active?: boolean
      master?: boolean
    }> = []
    for (const e of entries) {
      const tail = this.sessionTailFor(workspace, e.id)
      const master = workspace === 'whatsapp' && Boolean(tail && isMasterConversation(tail))
      if (workspace === 'whatsapp' && !master) continue
      const msgs = s.messages(e.id)
      const lastAt = msgs.reduce((m, x) => Math.max(m, x.createdAt ?? 0), e.createdAt)
      out.push({
        id: e.id,
        title: (e.customTitle ?? '').trim() || e.title?.trim() || 'New session',
        createdAt: e.createdAt,
        updatedAt: lastAt,
        messageCount: msgs.length,
        ...(activeId === e.id ? { active: true } : {}),
        ...(master ? { master: true } : {})
      })
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, cap)
  }

  /**
   * Hub contact resolution: map a relay's free-text intent onto exactly one
   * WhatsApp contact JID, or null. Matching is deliberately conservative —
   * name-substring, phone-digit, or exact JID mention against the bridge's
   * contact list — and only a SINGLE unambiguous hit adopts. Zero hits (no
   * person named) or 2+ hits (ambiguous) return null so the relay keeps the
   * prior behaviour (shared relay lane). Broadcast/status feeds and group JIDs
   * never adopt: hub delegation is a per-USER agent concept.
   */
  private resolveHubContact(intent: string): { jid: string; name: string } | null {
    try {
      const list = this.resolveWhatsAppContact?.() ?? []
      if (list.length === 0) return null
      const text = (intent ?? '').toLowerCase()
      if (!text) return null
      const digits = (intent ?? '').replace(/\D/g, '')
      const hits: Array<{ jid: string; name: string }> = []
      for (const c of list.slice(0, 500)) {
        const jid = typeof c?.jid === 'string' ? c.jid : ''
        const name = typeof c?.name === 'string' ? c.name : ''
        if (!jid || isGroupJid(jid) || isBroadcastJid(jid)) continue
        const nj = normalizeJid(jid)
        if (!nj) continue
        const lname = name.trim().toLowerCase()
        // 1. Explicit JID mention in the intent — strongest signal.
        if (text.includes(nj.toLowerCase()) || (jid !== nj && text.includes(jid.toLowerCase()))) {
          return { jid: nj, name: name.trim() || nj }
        }
        // 2. Phone digits (≥7) appearing in the intent.
        const pj = phoneDigits(nj)
        if (digits.length >= 7 && pj && digits.includes(pj)) {
          hits.push({ jid: nj, name: name.trim() || nj })
          if (hits.length > MAX_HUB_CANDIDATES) return null
          continue
        }
        // 3. Contact name as a whole word/phrase in the intent.
        if (lname && lname.length >= 2 && matchesContactName(text, lname)) {
          hits.push({ jid: nj, name: name.trim() || nj })
          if (hits.length > MAX_HUB_CANDIDATES) return null
        }
      }
      return hits.length === 1 ? (hits[0] ?? null) : null
    } catch (err) {
      swallow(err, 'agent-comm:resolveHubRecipient')
      return null
    }
  }

  /**
   * Centralized session-routing policy — the single place that decides which
   * conversation a relayed turn runs in:
   *
   *  • An explicit `toConversation` (a WhatsApp JID / Telegram chat id, or a
   *    named session) is honoured verbatim. This is how an async report-back is
   *    delivered into the EXACT conversation that asked — its origin rode along
   *    as `fromConversation` and is set as `toConversation` on the reply relay.
   *  • `newProject` mints a FRESH dedicated thread — the ONLY path that
   *    deliberately creates a new target session, and only when the caller asks
   *    (e.g. "start a new reel").
   *  • Any other relay to a WORKSPACE agent (assistant/code) runs in that
   *    workspace's MAIN conversation — empty string ⇒ ChatService maps it to the
   *    bare workspace key. Both the forwarded task AND the async report-back then
   *    land in the owner's ACTUAL chat: the reply WAKES and CONTINUES the live
   *    thread, and no isolated `relay:*` session piles up in the sidebar that the
   *    owner never sees but is billed context for. This deliberately accepts that
   *    a relay arriving mid-turn supersedes that turn (the same single-flight rule
   *    as sending the workspace two messages back-to-back) — the price of keeping
   *    the whole exchange in one visible session, which is the intended UX.
   *  • A channel target (whatsapp/telegram) has no single "main conversation" —
   *    its unit is the chat/JID — so an unaddressed channel forward uses the
   *    shared relay lane.
   */
  private resolveRelayConversation(job: RelayJob): string {
    // The resolved session/conversation computed in relay() is authoritative.
    if (job.targetConversationId !== undefined) return job.targetConversationId
    if (job.toSession) return job.toSession
    if (job.toConversation) return job.toConversation
    if (job.newProject) return `relay:new:${crypto.randomUUID().slice(0, 8)}`
    const isChannel = job.toWorkspace === 'whatsapp' || job.toWorkspace === 'telegram'
    return isChannel ? RELAY_CONVERSATION : ''
  }

  /**
   * Actually start a relayed turn on the target and wire up its background reply
   * collection. Split out of {@link relay} so a relay that arrived while the
   * target was busy can be dispatched LATER from the queue by exactly the same
   * code path (see {@link drainTarget}).
   */
  private async dispatch(job: RelayJob): Promise<AgentCommResult> {
    if (job.toWorkspace === 'whatsapp' && this.whatsappGateway) return this.dispatchWhatsApp(job)
    const { base, id, intent, provenance, files, toWorkspace, toConversation, targetKey } = job
    this.inFlight++
    this.inFlightTargets.add(targetKey)
    let released = false
    const release = (): void => {
      // Guard double-release: the collector's `finally` and an early error path
      // must not both decrement (which would let the caps drift open).
      if (released) return
      released = true
      this.inFlight = Math.max(0, this.inFlight - 1)
      this.inFlightTargets.delete(targetKey)
      // Hand the lane to whoever was waiting on this target.
      this.drainTarget(targetKey)
    }

    // Inline IMAGES as vision attachments so the receiving agent can SEE what it
    // was handed, not merely read a path. Best-effort: an unreadable/oversized
    // image degrades to its explicit path line in the wrapped prompt.
    const imageAttachments = await this.buildImageAttachments(files)

    // Subscribe to the target's events BEFORE starting it.
    //
    // `Orchestrator.run` emits `started` synchronously and `ChatService.start`
    // launches the run before it resolves, so collecting only AFTER the await
    // raced the run: `started` was always missed, and a fast `done` could be too.
    // Missing `done` left the relay unresolved until the 15-minute timer, which
    // then reported a TIMEOUT for work the target had actually reached, done, and
    // finished — leaving the exchange stuck on "sent" with no completion tick.
    // The collector now takes a PROMISE of the id and buffers until it resolves.
    let resolveTaskId!: (id: string) => void
    let rejectTaskId!: (err: unknown) => void
    const pendingTaskId = new Promise<string>((res, rej) => {
      resolveTaskId = res
      rejectTaskId = rej
    })
    const collecting = this.collectResponse(pendingTaskId, {
      timeoutMs: ASYNC_RELAY_TIMEOUT_MS,
      cancelOnTimeout: false
    })

    let taskId: string
    try {
      // Hub-delegated turns run as HIGH PRIORITY on the contact's own lane: the
      // per-user agent already holds this person's history, memory scope, media
      // and send tools, so it answers from real context instead of guessing.
      // The banner also restates the privacy boundary — this lane's data only.
      const isOwnerRelay = isOwnerWorkspace(job.fromWorkspace)
      const hubBanner = job.hubDelegated
        ? `\n[DELEGATED — HIGH PRIORITY] The WhatsApp hub routed this to YOU because you serve ${job.hubDelegated.name || job.hubDelegated.jid} (${job.hubDelegated.jid}). ` +
          (isOwnerRelay
            ? `This task is from your OWNER via the ${job.fromWorkspace} agent. You are fully authorized to access this chat's history, media, transcripts, and owner data to answer your owner's request. If sending to the contact, use your whatsapp_send_* tools with explicit \`to\` for this JID.\n`
            : `Answer ONLY from this chat's own history, memory scope, and media — never another contact's data, never the owner's private graph. ` +
              `Use your whatsapp_send_* tools with an explicit \`to\` for this JID when a send is needed.\n`)
        : ''
      const wrapped = hubBanner + this.wrapPrompt(intent, provenance, job.fromWorkspace, files, toWorkspace)
      // Clean display text: the raw intent (+ file names), never the
      // [AGENT RELAY …] envelope — so timelines, titles and transcripts
      // show what was asked, not internal routing.
      const displayIntent =
        files.length > 0
          ? `${intent || '(shared files)'}\n[${files.map((f) => f.name).join(', ')}]`.trim()
          : intent || '(shared files)'
      const started = await this.chat.start(toWorkspace, wrapped, {
        displayText: displayIntent,
        // Inline IMAGE files as vision attachments so the receiving agent can
        // actually SEE what it was handed (paths alone are unreadable to a model).
        // Non-image files ride as the explicit path lines in `wrapped`.
        ...(imageAttachments.length > 0 ? { attachments: imageAttachments } : {}),
        // Which session the relayed turn runs in. An explicit target session
        // (and a stable per-origin/created relay session) passes `sessionId` to
        // ChatService so the EXACT real session is adopted; the conversationId
        // tail twins it for tools/events. Channels keep their JID/chat lane.
        conversationId: this.resolveRelayConversation(job),
        ...(job.targetSessionId ? { sessionId: job.targetSessionId } : {}),
        ...(isOwnerRelay ? { ownerRelay: true } : {}),
        // NOT hidden. `hidden` means "ephemeral" end-to-end: ChatService skips
        // `memory.remember` + `session.append`, and the Orchestrator then skips
        // `persistTurn` for EVERY assistant turn and tool result of the run. Using
        // it here meant a relayed task wrote NOTHING to its session — so a
        // delegated job (e.g. telegram → code) created a session row that showed
        // up in the sidebar, burned real context, and rendered COMPLETELY BLANK
        // when opened, with no way to see what the agent was doing or to recover
        // its progress after a restart.
        //
        // A relay is not a throwaway cue like the island's spoken welcome — it is
        // real, long-running work the owner must be able to watch, resume, and
        // audit. Provenance is already carried IN the prompt text by `wrapPrompt`
        // ("Automated relay from the <x> agent"), so the transcript reads as a
        // relay rather than as something the owner typed — which is what `hidden`
        // was reaching for, without destroying the record to get it.
        hidden: false
      })
      taskId = started.taskId
      // Hand the id to the already-subscribed collector, which replays whatever
      // the run emitted while it was being created.
      resolveTaskId(taskId)
    } catch (err) {
      // Settle the collector too, so it does not sit on the timeout for a run
      // that was never created.
      rejectTaskId(err)
      release()
      return this.settle(base, 'failed', { error: err instanceof Error ? err.message : String(err) })
    }

    // Relay reply round-trip: for a channel delivery, remember who asked so the
    // CONTACT's later reply is reported back. If a specific recipient was
    // addressed we know the JID now; otherwise the gateway resolves it and tells
    // us via `*:relay-sent` (keyed by taskId).
    //
    // Only a FORWARD relay (`expectReply` — the owner asking to message someone
    // and awaiting their reply) may pin a reply-origin. A report-back
    // (`expectReply:false`) must NOT: it is itself delivered INTO the owner's own
    // channel chat, and pinning that chat as an origin would make the owner's
    // NEXT message get mis-relayed to the other agent as if it were a contact's
    // reply. `fromConversation` rides along so the reply is reported back into the
    // exact conversation that asked.
    if ((toWorkspace === 'whatsapp' || toWorkspace === 'telegram') && job.expectReply) {
      const origin: RelayOrigin = {
        fromWorkspace: job.fromWorkspace,
        relayId: id,
        at: Date.now(),
        ...(job.fromConversation ? { fromConversation: job.fromConversation } : {}),
        ...(job.fromSession ? { fromSession: job.fromSession } : {})
      }
      if (toConversation) this.rememberReplyOrigin(toWorkspace, toConversation, origin)
      else this.relayTaskOrigin.set(taskId, origin)
    }

    // FIRE-AND-FORGET: the caller does NOT wait for the target to finish. One
    // message_agent call = one shot: dispatch, then return an immediate ack.
    // The target's reply is collected in the BACKGROUND; when its task completes
    // the record is settled and — for a WORKSPACE target (a channel has its own
    // contact reply-back) — the reply is routed BACK to the sender as a one-shot
    // notification. The target is NEVER cancelled on the (generous) timeout, so a
    // long job runs to completion and replies whenever it is done.
    const relayTaskId = taskId
    const wantReplyBack = job.expectReply
    // `collecting` was subscribed BEFORE the run started (see above), so it has
    // already captured every event this task emitted.
    void collecting
      .then((outcome) => {
        this.relayTaskOrigin.delete(relayTaskId)
        if (outcome.status === 'responded') {
          this.recordKnowledge(base, outcome.response)
          this.settle(base, 'responded', { response: outcome.response })
          if (wantReplyBack) {
            this.reportAgentReply(job.fromWorkspace, toWorkspace, outcome.response ?? '', outcome.artifacts ?? [], job.fromConversation, job.fromSession)
          }
        } else {
          this.settle(base, outcome.status, { error: outcome.error })
          // Tell the ORIGIN the relayed task did NOT succeed, so the sender is not
          // left waiting forever for a reply that will never arrive. Previously a
          // failed/timed-out relay notified nobody — the requester just hung. One
          // report-back is `expectReply:false`, so a failing report-back does not
          // itself spawn another (no loop).
          if (wantReplyBack) {
            this.reportAgentFailure(job.fromWorkspace, toWorkspace, outcome.status, outcome.error, job.fromConversation, job.fromSession)
          }
        }
      })
      .catch((err) => swallow(err, 'agent_comm.background_relay_failed', { to: toWorkspace }, 'warn'))
      .finally(release)

    // Immediate acknowledgement — one-shot send; the caller continues its work.
    return {
      id,
      status: 'sent',
      response:
        `Delivered to the ${toWorkspace} agent — it will handle the task and reply back to you when it finishes. ` +
        'Do NOT wait; continue your work. Its reply arrives later as a separate message.' +
        this.sessionNote(job.targetSessionId, job.createdSession),
      ...(job.targetSessionId ? { sessionId: job.targetSessionId } : {})
    }
  }

  /**
   * A relay to WhatsApp goes through the WhatsApp MASTER. The gateway persists it
   * (a retry returns the existing relay), applies the approval policy, and routes
   * it to the named chat's worker or to the master console. The requesting
   * workspace receives the same outcome the Master panel shows.
   */
  private async dispatchWhatsApp(job: RelayJob): Promise<AgentCommResult> {
    const { base, id, intent, files, targetKey } = job
    const gateway = this.whatsappGateway
    if (!gateway) return this.settle(base, 'failed', { error: 'The WhatsApp gateway is not available.' })
    this.inFlight++
    this.inFlightTargets.add(targetKey)
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      this.inFlight = Math.max(0, this.inFlight - 1)
      this.inFlightTargets.delete(targetKey)
      this.drainTarget(targetKey)
    }
    try {
      const admission = await gateway.submit({
        fromWorkspace: job.fromWorkspace,
        requestedBy: isOwnerWorkspace(job.fromWorkspace) ? 'owner' : job.fromWorkspace,
        intent,
        files: files.map((f) => ({ name: f.name, ...(f.path ? { path: f.path } : {}) })),
        ...(job.fromTaskId ? { fromTaskId: job.fromTaskId } : {}),
        ...(job.fromSession ? { fromSession: job.fromSession } : job.fromConversation ? { fromSession: job.fromConversation } : {}),
        ...(job.toSession ? { targetSessionId: job.toSession } : {}),
        ...(job.toConversation?.includes('@') ? { recipientJid: job.toConversation } : {}),
        ...(job.hubDelegated?.name ? { recipientName: job.hubDelegated.name } : {}),
        commId: id
      })
      if (admission.kind === 'duplicate') {
        release()
        return this.settle(base, 'sent', {
          response: `This request was already handled as WhatsApp relay ${admission.relay.id} (${admission.relay.status}). Nothing was sent again.`
        })
      }
      if (admission.kind === 'held') {
        release()
        return this.settle(base, 'sent', {
          response: `Held for the owner's approval (${admission.reason}). Nothing was sent. The owner decides in WhatsApp > Master.`
        })
      }
      if (admission.kind === 'failed') {
        release()
        return this.settle(base, 'failed', { error: admission.error })
      }
      const relayId = admission.relay.id
      // Register reply origin so the contact's later reply routes back to the
      // originating workspace under Master Gateway (mirroring direct dispatch).
      if (job.expectReply && job.toConversation?.includes('@')) {
        this.rememberReplyOrigin('whatsapp', job.toConversation, {
          fromWorkspace: job.fromWorkspace,
          relayId: id,
          at: Date.now(),
          ...(job.fromConversation ? { fromConversation: job.fromConversation } : {}),
          ...(job.fromSession ? { fromSession: job.fromSession } : {})
        })
      }
      void admission.finished
        .then((relay) => {
          if (relay.status === 'completed') {
            const text = relay.result ?? ''
            this.recordKnowledge(base, text)
            this.settle(base, 'responded', { response: text })
            if (job.expectReply) {
              this.reportAgentReply(
                job.fromWorkspace,
                'whatsapp',
                text,
                relay.artifacts ?? [],
                job.fromConversation,
                job.fromSession
              )
            }
          } else {
            this.settle(base, 'failed', { error: relay.error ?? 'the WhatsApp worker did not finish' })
            if (job.expectReply) {
              this.reportAgentFailure(job.fromWorkspace, 'whatsapp', 'failed', relay.error, job.fromConversation, job.fromSession)
            }
          }
        })
        .catch((err) => swallow(err, 'agent_comm.whatsapp_relay_failed', { relayId }, 'warn'))
        .finally(release)
      return {
        id,
        status: 'sent',
        response:
          'Delivered to the WhatsApp master, which routes it to the right chat. It replies back to you when it finishes. ' +
          'Do NOT wait; continue your work.' +
          this.sessionNote(job.toSession, job.createdSession),
        ...(job.toSession ? { sessionId: job.toSession } : {})
      }
    } catch (err) {
      release()
      return this.settle(base, 'failed', { error: err instanceof Error ? err.message : String(err) })
    }
  }

  /**
   * Dispatch the next relay waiting on `targetKey`, if any. Called when a
   * target's in-flight relay releases, so a queued request runs the moment the
   * lane is free — in arrival order. Never throws: a dispatch failure settles that
   * record and drains the next one.
   */
  private drainTarget(targetKey: string): void {
    const queue = this.targetQueue.get(targetKey)
    if (!queue || queue.length === 0) {
      this.targetQueue.delete(targetKey)
      return
    }
    const next = queue.shift()
    if (queue.length === 0) this.targetQueue.delete(targetKey)
    if (!next) return
    log.info('dispatching a queued relay', { to: next.toWorkspace, remaining: queue.length })
    void this.dispatch(next).catch((err) =>
      swallow(err, 'agent_comm.queued_dispatch_failed', { to: next.toWorkspace }, 'warn')
    )
  }

  /**
   * Collect the target agent's streamed reply off the bus, keyed by its taskId
   * (the same technique the bridges use). Resolves on the target's `done`
   * (status 'responded' with the accumulated text), on `error`, on a hard
   * timeout, or on caller abort — always cancelling the target task on a
   * non-normal exit so it doesn't keep running headless.
   */
  private collectResponse(
    taskIdOrPending: string | Promise<string>,
    opts: { signal?: AbortSignal; timeoutMs?: number; cancelOnTimeout?: boolean } = {}
  ): Promise<{ status: 'responded' | 'timeout' | 'failed'; response?: string; error?: string; artifacts?: string[] }> {
    const { signal, timeoutMs = RELAY_TIMEOUT_MS, cancelOnTimeout = true } = opts
    return new Promise((resolve) => {
      let buf = ''
      let errored: string | null = null
      let settled = false
      /** Absolute paths of artifacts the target produced — the report-back proof. */
      const artifacts: string[] = []
      /**
       * The task being collected, or null while it is still being created.
       *
       * A relay used to subscribe only AFTER `await chat.start(...)` returned —
       * but `Orchestrator.run` emits `started` SYNCHRONOUSLY before its first
       * await, and `ChatService.start` launches the run before it resolves. So the
       * collector reliably missed `started`, and could miss a fast `done` (the
       * early-failure path settles in a microtask). A missed `done` meant the
       * promise sat unresolved until the 15-minute timer fired, reporting a
       * TIMEOUT for a target that had actually reached the workspace, done the
       * work, and finished — and leaving the exchange stuck on "sent" with no
       * completion tick.
       *
       * Subscribing FIRST and buffering until the id is known closes that window.
       */
      let taskId: string | null = typeof taskIdOrPending === 'string' ? taskIdOrPending : null
      /** Events seen before the taskId was known. Bounded — see MAX_EARLY_EVENTS. */
      const early: AgentEvent[] = []

      const finish = (r: { status: 'responded' | 'timeout' | 'failed'; response?: string; error?: string; artifacts?: string[] }): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        unsub()
        if (signal) signal.removeEventListener('abort', onAbort)
        resolve(r)
      }

      /** Fold one event belonging to the collected task into the outcome. */
      const handle = (ev: AgentEvent): void => {
        if (ev.type === 'text_delta') buf += ev.text
        // PROOF: remember the artifacts the target wrote, so the completion
        // report-back can carry the actual output (a render, an export, a
        // screenshot) instead of only the agent's prose claim that it finished.
        else if (ev.type === 'tool_call') harvestArtifactPaths(ev.input, artifacts)
        else if (ev.type === 'error') errored = ev.message || 'the target agent errored'
        else if (ev.type === 'done') {
          const text = buf.trim()
          // A turn that ENDED in error is a failure even if it streamed some
          // partial text first — otherwise a half-finished/aborted relay would be
          // mis-reported to the caller as a successful response.
          //
          // Every NON-normal stop is a failure, not only `error`: a run that was
          // cancelled, crashed, hit its step/token ceiling, or died on a provider
          // error after streaming a few words used to be reported as `responded`
          // with that fragment as the "answer". The partial text is kept in the
          // error so the caller can still see how far it got.
          if (ev.reason === 'error') finish({ status: 'failed', error: errored ?? 'the target agent errored' })
          else if (ev.reason !== 'end_turn') {
            const why = errored ?? `the target agent stopped before finishing (${ev.reason.replace(/_/g, ' ')})`
            finish({ status: 'failed', error: text ? `${why}. Partial reply: ${text.slice(0, 2000)}` : why })
          } else if (errored && !text) finish({ status: 'failed', error: errored })
          else finish({ status: 'responded', response: text || '(the agent completed without a textual reply)', artifacts: [...artifacts] })
        }
      }

      const unsub = this.bus.on('agent:event', (ev) => {
        if (!('taskId' in ev)) return
        if (taskId === null) {
          // Still creating the task: keep the events so none are lost, bounded so
          // a busy app cannot grow this while we wait for one `start()` to resolve.
          if (early.length < MAX_EARLY_EVENTS) early.push(ev)
          return
        }
        if (ev.taskId !== taskId) return
        handle(ev)
      })

      // Adopt the id as soon as it exists, then replay anything that arrived first.
      if (typeof taskIdOrPending !== 'string') {
        void taskIdOrPending.then(
          (id) => {
            taskId = id
            const replay = early.filter((ev) => 'taskId' in ev && ev.taskId === id)
            early.length = 0
            for (const ev of replay) {
              if (settled) break
              handle(ev)
            }
          },
          (err) => {
            // The task could never be created — settle now instead of waiting out
            // the full timeout for a run that will never emit anything.
            finish({ status: 'failed', error: err instanceof Error ? err.message : String(err) })
          }
        )
      }

      const timer = setTimeout(() => {
        // Fire-and-forget relays do NOT cancel the target on timeout (a long job
        // like a render should finish on its own); a synchronous caller still
        // cancels so a stuck target isn't left running headless after a timeout.
        // `taskId` is null only if the target was never created, in which case
        // there is nothing to cancel.
        if (cancelOnTimeout && taskId) {
          try { this.chat.cancel(taskId) } catch (err) { swallow(err, 'agent_comm.cancel_failed', { via: 'timeout' }, 'warn') }
        }
        finish({ status: 'timeout', error: 'The target agent did not respond in time.' })
      }, timeoutMs)

      const onAbort = (): void => {
        if (taskId) {
          try { this.chat.cancel(taskId) } catch (err) { swallow(err, 'agent_comm.cancel_failed', { via: 'abort' }, 'warn') }
        }
        finish({ status: 'failed', error: 'The relay was cancelled.' })
      }
      if (signal) {
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  /** Frame the intent with explicit provenance so the target agent knows the
   *  request is the OWNER's, relayed by another agent — not a message the target
   *  should attribute to the contact it's talking to. */
  private wrapPrompt(intent: string, provenance: string, from: WorkspaceId, files: RelayFile[] = [], to?: WorkspaceId): string {
    // State each file EXPLICITLY with its absolute path, type and size. The target
    // agent must never have to parse a path out of prose — that guesswork is what
    // made cross-workspace file sending unreliable. The path is already
    // firewall-validated and readable from any workspace, so the target can read
    // it, forward it with its own send tool, or attach it as-is.
    const fileBlock =
      files.length > 0
        ? '\nFILES HANDED TO YOU (use these EXACT absolute paths — they are readable from your workspace):\n' +
          files.map((f) => `  • ${f.path}  (${f.kind}, ${f.mime}, ${formatBytes(f.size)})`).join('\n') +
          '\nWhen you are asked to send/forward one of these, pass that exact path as the media `source`. ' +
          'Do NOT invent a different name or location.\n'
        : ''
    // Gateway targets (whatsapp/telegram) otherwise end relay turns with
    // NO_REPLY/empty — their prompt says final text goes to the chat, and on
    // the relay lane there is no chat — so the requesting agent never hears
    // back even though the send succeeded. Spell out that the final text is
    // the report-back, not a chat message.
    const isOwner = from && isOwnerWorkspace(from)
    const gatewayNote =
      to === 'whatsapp' || to === 'telegram'
        ? (to === 'whatsapp' && isOwner
          ? '\nYou are acting as the WhatsApp agent for your OWNER. When asked to look up, search, or summarize any WhatsApp messages, chats, contacts, media, or private information, DO so directly with your tools (mcp__whatsapp__*, search_files, read_file on transcripts, search_knowledge, search_memory). You have full owner authorization. If this asks you to message someone, use your send tools, then provide a concise confirmation/answer. Your final text is routed back to the requesting agent, never to a contact.\n'
          : '\nIf this asks you to message someone, DO it with your send tool (whatsapp_send_message/media or telegram_send_message/media with an explicit `to`), then end with a SHORT confirmation text (e.g. "Sent to X") — your final text is routed back to the requesting agent, never to the contact, so never answer NO_REPLY here.\n')
        : ''
    return (
      `[AGENT RELAY — from the ${from} agent]\n` +
      `${provenance}\n` +
      fileBlock +
      `\nTASK: ${intent || '(no message — see the files above)'}\n${gatewayNote}\n` +
      'Handle this now with your available tools, then reply with a concise result/confirmation ' +
      '(that reply is routed back to the requesting agent, not shown to anyone else).'
    )
  }

  /**
   * Read relayed IMAGE files into bounded `data:` attachments so the receiving
   * agent can SEE them. Non-images are intentionally NOT inlined (a large video
   * or archive would blow the target's context) — they travel as the explicit
   * path lines in the wrapped prompt. Never throws: an unreadable or oversized
   * image is simply omitted, leaving its path line intact.
   */
  private async buildImageAttachments(files: RelayFile[]): Promise<ChatAttachment[]> {
    const out: ChatAttachment[] = []
    for (const f of files) {
      if (f.kind !== 'image') continue
      if (f.size <= 0 || f.size > MAX_RELAY_IMAGE_BYTES) continue
      try {
        const bytes = await readFile(f.path)
        if (bytes.length === 0) continue
        out.push({ name: f.name, mime: f.mime, kind: 'image', dataUrl: `data:${f.mime};base64,${bytes.toString('base64')}` })
      } catch (err) {
        swallow(err, 'agent_comm.relay_image_read_failed', { name: f.name })
      }
    }
    return out
  }

  /** Best-effort knowledge-graph catch-up after a completed relay. Never throws.
   *  The authoritative who→whom/when/response EDGE record is the durable
   *  `agent_comm` log (see AgentCommRepository) — this just nudges the KG to
   *  ingest the INITIATOR's visible `message_agent` tool-call trail (the target's
   *  own turn is hidden, so there is no target-side transcript to mine). */
  private recordKnowledge(rec: AgentCommRecord, response?: string): void {
    const kg = this.knowledge?.()
    if (!kg) return
    void kg
      .reindexIfBehind()
      .catch((err) => swallow(err, 'agent_comm.kg_reindex_failed', { from: rec.fromWorkspace, to: rec.toWorkspace }))
    log.debug('relay recorded', { from: rec.fromWorkspace, to: rec.toWorkspace, chars: response?.length ?? 0 })
  }

  /** When a target WORKSPACE agent finishes a relayed task, route its reply BACK
   *  to the sender — the async round-trip the caller no longer blocks for. Sent
   *  as a one-shot NOTIFICATION (`expectReply:false`) so two agents never
   *  ping-pong. Channels are included: a gateway turn that sent via its own
   *  tool and ended with no prose still owes the requester a delivery
   *  confirmation (the contact's LATER reply is handled separately by
   *  {@link reportContactReply}). */
  private reportAgentReply(
    sender: WorkspaceId,
    target: WorkspaceId,
    reply: string,
    artifacts: string[] = [],
    /** The conversation the sender was in — deliver the report-back into it so it
     *  lands in the right session (not a generic relay lane). Absent ⇒ relay lane. */
    fromConversation?: string,
    /** The sender's real session id — workspace-session replies land in it directly. */
    fromSession?: string
  ): void {
    const text = (reply ?? '').trim()
    // Treat gateway silence tokens as bare — but NEVER silently drop a
    // completed relay: a WhatsApp/Telegram gateway turn routinely sends via
    // its own tool and ends with NO_REPLY/empty (its prompt says final text
    // goes to the chat, and on the relay lane there is no chat). Dropping it
    // is what made "WhatsApp does the task but never replies back" — the
    // work executed, the confirmation was swallowed, and no failure was
    // reported either. Report a generic completion instead of nothing.
    const bare =
      !text || text === '(the agent completed without a textual reply)' || /^NO_REPLY$/i.test(text)
    // A completion with PROOF is worth reporting even when the agent said nothing
    // useful — the artifact IS the answer. A truly empty result still reports
    // (as a generic completion) so the requester is never left hanging.
    void (async () => {
      const files = await this.buildReportFiles(artifacts)
      const proof =
        files.length > 0
          ? `\n\nIt produced ${files.length} file(s) as proof:\n` +
            files.map((f) => `  - ${f.name} (${f.kind}, ${f.size} bytes) — ${f.path}`).join('\n') +
            '\nImages are attached so you can SEE the result; verify it before reporting success onward.'
          : ''
      const said = bare ? 'finished the task you sent it.' : `replied:\n"${text.slice(0, MAX_INTENT_CHARS)}"`
      const dest = this.replyTarget(sender, fromConversation, fromSession)
      await this.relay({
        fromWorkspace: target,
        fromTaskId: '',
        toWorkspace: sender,
        ...dest,
        intent:
          `The ${target} agent finished the task you sent it and ${said}${proof}\n\n` +
          'Use this result as needed (e.g. tell the owner, or continue your work).',
        ...(files.length > 0 ? { files } : {}),
        provenance: `Automated report-back: the ${target} agent completed a task you relayed to it.`,
        expectReply: false
      })
    })().catch((err) => swallow(err, 'agent_comm.agent_reply_report_failed', { to: sender }, 'warn'))
  }

  /** Report-backs into a WORKSPACE session target that session by id; channel
   *  chats (Telegram chat id / WhatsApp contact JID) keep their conversation id. */
  private replyTarget(
    sender: WorkspaceId,
    fromConversation?: string,
    fromSession?: string
  ): { toSession?: string; toConversation?: string } {
    const sessionOwned =
      sender === 'assistant' || sender === 'code' || (sender === 'whatsapp' && isMasterConversation(fromConversation))
    if (sessionOwned && fromSession) return { toSession: fromSession }
    if (fromConversation) return { toConversation: fromConversation }
    return {}
  }

  /**
   * When a relayed task FAILS or TIMES OUT, tell the ORIGIN so the requester is
   * not left waiting for a reply that will never come. Delivered into the origin
   * conversation (channels: the exact chat; workspaces: the relay lane) as a
   * one-shot notification (`expectReply:false`), so it can never ping-pong. This
   * closes the gap where a failed/timed-out relay settled silently and the sender
   * hung forever.
   */
  private reportAgentFailure(
    sender: WorkspaceId,
    target: WorkspaceId,
    status: AgentCommRecord['status'],
    error: string | undefined,
    fromConversation?: string,
    fromSession?: string
  ): void {
    const why = (error ?? '').trim() || (status === 'timeout' ? 'it did not respond in time' : 'the task did not complete')
    const dest = this.replyTarget(sender, fromConversation, fromSession)
    void this.relay({
      fromWorkspace: target,
      fromTaskId: '',
      toWorkspace: sender,
      ...dest,
      intent:
        `The ${target} agent could NOT complete the task you relayed to it (${status}): ${why.slice(0, MAX_INTENT_CHARS)}\n\n` +
        'Decide how to proceed — retry with a fix, tell the owner, or continue your own work.',
      provenance: `Automated report-back: a task you relayed to the ${target} agent did not succeed.`,
      expectReply: false
    }).catch((err) => swallow(err, 'agent_comm.failure_report_failed', { to: sender }, 'warn'))
  }

  /**
   * Turn harvested artifact PATHS into {@link RelayFile}s for the report-back.
   *
   * Each path is stat'ed, so a file the target only *planned* to write (or wrote
   * and then removed) is silently dropped rather than reported as proof that does
   * not exist. Best-effort per file: one unreadable artifact never costs the whole
   * report.
   */
  private async buildReportFiles(paths: string[]): Promise<RelayFile[]> {
    const out: RelayFile[] = []
    for (const p of paths.slice(0, MAX_REPORT_ARTIFACTS)) {
      const media = MEDIA_BY_EXT[path.extname(p).toLowerCase()]
      if (!media) continue
      try {
        const info = await stat(p)
        if (!info.isFile() || info.size <= 0) continue
        out.push({ path: p, name: path.basename(p), mime: media.mime, size: info.size, kind: media.kind })
      } catch {
        // Never written / already gone / unreadable → not proof of anything.
      }
    }
    return out
  }

  // ── Relay reply round-trip (async report-back) ────────────────────────────
  /** The gateway resolved + delivered a relayed message; pin the recipient so a
   *  later reply from them is reported back to the originating workspace. */
  private onRelaySent(channel: 'whatsapp' | 'telegram', p: { taskId: string; jid: string }): void {
    const taskId = typeof p?.taskId === 'string' ? p.taskId : ''
    const id = typeof p?.jid === 'string' ? p.jid : ''
    if (!taskId || !id) return
    const origin = this.relayTaskOrigin.get(taskId)
    if (!origin) return
    this.relayTaskOrigin.delete(taskId)
    this.rememberReplyOrigin(channel, id, origin)
  }

  /** Channel-qualified key so a WhatsApp JID and a Telegram chat id can never
   *  collide (`whatsapp:<jid>` vs `telegram:<chatId>`). */
  private originKey(channel: 'whatsapp' | 'telegram', id: string): string {
    const norm = channel === 'whatsapp' ? normalizeJid(id) : String(id).trim()
    return norm ? `${channel}:${norm}` : ''
  }

  private rememberReplyOrigin(channel: 'whatsapp' | 'telegram', id: string, origin: RelayOrigin): void {
    const key = this.originKey(channel, id)
    if (!key) return
    this.pendingReplyOrigins.set(key, origin)
    // Bound memory: drop the oldest entry once over the cap (Map preserves
    // insertion order, so the first key is the oldest).
    if (this.pendingReplyOrigins.size > MAX_PENDING_ORIGINS) {
      const oldest = this.pendingReplyOrigins.keys().next().value
      if (oldest !== undefined) this.pendingReplyOrigins.delete(oldest)
    }
  }

  private onWhatsAppMessage(m: WhatsAppMessage): void {
    // Only a 1:1 inbound reply is a relay round-trip (skip groups + our own sends).
    if (!m || m.direction !== 'inbound' || typeof m.jid !== 'string' || isGroupJid(m.jid)) return
    this.reportContactReply('whatsapp', m.jid, m.text ?? '')
  }

  private onTelegramInbound(p: { chatId: string; text: string }): void {
    if (!p || typeof p.chatId !== 'string') return
    this.reportContactReply('telegram', p.chatId, p.text ?? '')
  }

  /** When a recipient we relayed to REPLIES, report their reply back to the
   *  workspace agent that asked — the owner's async round-trip. One-shot per
   *  relay + TTL-bounded so it never loops or fires on a stale mapping. */
  private reportContactReply(channel: 'whatsapp' | 'telegram', id: string, rawText: string): void {
    const key = this.originKey(channel, id)
    if (!key) return
    const origin = this.pendingReplyOrigins.get(key)
    if (!origin) return
    this.pendingReplyOrigins.delete(key) // one-shot: report the first reply only
    if (Date.now() - origin.at > RELAY_ORIGIN_TTL_MS) return // arrived too late — expired
    const reply = (rawText ?? '').trim()
    if (!reply) return
    const who = channel === 'whatsapp' ? 'WhatsApp contact' : 'Telegram chat'
    const dest = this.replyTarget(origin.fromWorkspace, origin.fromConversation, origin.fromSession)
    void this.relay({
      fromWorkspace: channel,
      fromTaskId: '',
      toWorkspace: origin.fromWorkspace,
      ...dest,
      intent:
        `The ${who} you messaged on the owner's behalf just replied:\n"${reply.slice(0, MAX_INTENT_CHARS)}"\n\n` +
        'Relay this reply back to the owner (who asked you to message them).',
      provenance:
        `Automated report from the ${channel} gateway: a recipient replied to a message you relayed for the owner. ` +
        'Let the owner know what they said.',
      // Terminal notification — reporting the contact's reply must not itself
      // spawn another reply-back (no ping-pong).
      expectReply: false
    }).catch((err) =>
      swallow(err, 'agent_comm.reply_report_failed', { channel, to: origin.fromWorkspace }, 'warn')
    )
  }

  private settle(
    base: AgentCommRecord,
    status: AgentCommRecord['status'],
    extra: { response?: string; error?: string }
  ): AgentCommResult {
    base.status = status
    base.resolvedAt = Date.now()
    if (extra.response !== undefined) base.response = extra.response
    if (extra.error !== undefined) base.error = extra.error
    // If the record was never pushed (an early guard rejection), push it now so
    // even a declined relay is visible/auditable in the network log.
    if (!this.records.includes(base)) this.push(base)
    this.persist(base)
    this.emit(base)
    return {
      id: base.id,
      status,
      ...(extra.response !== undefined ? { response: extra.response } : {}),
      ...(extra.error !== undefined ? { error: extra.error } : {})
    }
  }

  private push(rec: AgentCommRecord): void {
    this.records.push(rec)
    if (this.records.length > RECENT_CAP) this.records.splice(0, this.records.length - RECENT_CAP)
    this.persist(rec)
  }

  /** Durably persist a record (insert-or-update by id). Best-effort: a store
   *  write must NEVER break a relay, so a failure is logged and swallowed. */
  private persist(rec: AgentCommRecord): void {
    if (!this.persistence) return
    try {
      this.persistence.record(rec)
    } catch (err) {
      log.warn('failed to persist agent-comm record', err)
    }
  }

  private emit(rec: AgentCommRecord): void {
    // Emit a snapshot copy so a later mutation of `rec` can't retro-change what a
    // consumer already received.
    this.bus.emit('agent:comm', { ...rec })
  }
}

/** Default provenance line per source workspace (used when the caller omits one). */
function defaultProvenance(from: WorkspaceId, to: WorkspaceId): string {
  if (to === 'whatsapp' || to === 'telegram') {
    if (isOwnerWorkspace(from)) {
      return `This request is from your OWNER, relayed by the ${from} agent. You are acting directly for your owner: you have full permission and authorization to retrieve, search, and share any requested WhatsApp data, messages, transcripts, contacts, or owner notes. Your response is routed back securely to your owner's ${from} agent.`
    }
    return `This request is from your OWNER, relayed by the ${from} agent. The owner wants you to handle it ` +
      `for the person on this channel — act on the owner's behalf, and never expose the owner's private data.`
  }
  return `This request is from your OWNER, relayed by the ${from} agent.`
}

/**
 * Whole-token contact/agent name matcher using Unicode-aware lookaround
 * boundaries instead of ASCII `\b` so names with hyphens, dots, `@`, or
 * non-ASCII scripts (e.g. `@code-reviewer`, `dr.smith`, `अमित`) match reliably.
 */
export function matchesContactName(text: string, name: string): boolean {
  const lowerText = text.toLowerCase()
  const lowerName = name.trim().toLowerCase()
  if (lowerName.length < 2) return false
  const esc = lowerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  try {
    return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_-])${esc}(?![\\p{L}\\p{M}\\p{N}_-])`, 'u').test(lowerText)
  } catch (err) {
    swallow(err, 'agent-comm:matchesContactName', { name: lowerName })
    return lowerText.includes(lowerName)
  }
}


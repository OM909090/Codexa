import crypto from 'node:crypto'
import { createLogger } from '@shared/logger'
import { type AgentCommRecord, type AgentEvent, type WhatsAppMessage, type WorkspaceId, WORKSPACE_IDS } from '@shared/types'
import { swallow } from '@shared/swallow'
import { isGroupJid, normalizeJid } from '../services/waJid'
import type {
  AgentCommPersistence,
  AgentCommRelayInput,
  AgentCommResult,
  IAgentCommService,
  IChatService,
  IContentGatewayService,
  IEventBus,
  IKnowledgeService
} from '../contracts'

const log = createLogger('agent-comm')

/** How long a relayed turn may run before we give up (the target agent may run
 *  its own tools, so this is generous — but bounded so a stuck target never
 *  wedges the caller's turn forever). */
const RELAY_TIMEOUT_MS = 120_000
/** Fire-and-forget report-back window: how long the BACKGROUND collector keeps
 *  listening for a relayed target's reply before giving up on the report. The
 *  target is NOT cancelled on this timeout — a long job (e.g. a studio render)
 *  runs to completion; its reply is simply missed only if it runs past this. */
const ASYNC_RELAY_TIMEOUT_MS = 15 * 60_000
/** Global cap on concurrent relays — a runaway loop hits this (then the
 *  per-target guard + timeout) instead of exhausting the process. */
const MAX_INFLIGHT = 6
/** Rolling record cap kept in memory for the UI seed. */
const RECENT_CAP = 200
/** Max intent size handed to the target (defensive: an unbounded relay would
 *  bloat the target's context + token spend). */
const MAX_INTENT_CHARS = 8000
/** Dedicated conversation lane for relays that don't address a specific target
 *  conversation. ChatService is single-flight PER conversation key, so running a
 *  relay on the target's bare-workspace key would supersede (cancel) the owner's
 *  live turn — or an inbound-message task — on that workspace. Routing relays
 *  through their own lane keeps them isolated from user/inbound traffic. */
const RELAY_CONVERSATION = 'relay'
/** How long a per-JID relay origin stays eligible for a report-back (a contact
 *  may take a while to reply — but not forever). */
const RELAY_ORIGIN_TTL_MS = 30 * 60_000
/** Cap on tracked pending relay origins (bounds memory). */
const MAX_PENDING_ORIGINS = 200

/** Who asked a channel gateway to deliver a message, so the contact's later
 *  reply can be routed back to them. */
interface RelayOrigin {
  fromWorkspace: WorkspaceId
  relayId: string
  at: number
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
  /** Targets (`workspace#conversation`) currently handling a relay — used to
   *  refuse a second concurrent relay to the same target (loop/back-pressure). */
  private readonly inFlightTargets = new Set<string>()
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
    /** Lazy handle to the Content-workspace MASTER gateway. When a relay targets
     *  'studio', the intent is auto-deposited here (provenance-tagged) so the
     *  master always holds a record of what was sent into the content workspace —
     *  the single stable destination the many content sessions can pull from. */
    private readonly gateway?: () => IContentGatewayService | null | undefined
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
    this.bus.on('whatsapp:relay-sent', (p) => this.onRelaySent('whatsapp', p as { taskId: string; jid: string }))
    this.bus.on('telegram:relay-sent', (p) => this.onRelaySent('telegram', p as { taskId: string; jid: string }))
    this.bus.on('whatsapp:message', (m) => this.onWhatsAppMessage(m as WhatsAppMessage))
    this.bus.on('telegram:inbound', (p) => this.onTelegramInbound(p as { chatId: string; text: string }))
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
    const provenance = (input.provenance?.trim() || defaultProvenance(input.fromWorkspace, toWorkspace))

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
    if (!intent) return this.settle(base, 'declined', { error: 'Empty message — nothing to relay.' })
    if (!WORKSPACE_IDS.includes(toWorkspace)) {
      return this.settle(base, 'declined', { error: `Unknown target workspace "${toWorkspace}".` })
    }
    const targetKey = `${toWorkspace}#${toConversation ?? ''}`
    const sourceKey = `${input.fromWorkspace}#`
    if (targetKey === sourceKey || (toWorkspace === input.fromWorkspace && !toConversation)) {
      return this.settle(base, 'declined', { error: 'An agent cannot relay to itself.' })
    }
    if (this.inFlightTargets.has(targetKey)) {
      return this.settle(base, 'declined', {
        error: `${toWorkspace} is already handling a relayed request — try again once it responds.`
      })
    }
    if (this.inFlight >= MAX_INFLIGHT) {
      return this.settle(base, 'declined', { error: 'The agent network is busy (too many relays in flight).' })
    }

    // Record + notify that the relay was dispatched.
    this.push(base)
    this.emit(base)

    // Content gateway: anything relayed INTO the content workspace is ALSO
    // deposited with the MASTER gateway, provenance-tagged with who sent it, so
    // the content agents can pull it on referral even though there is no single
    // well-known content session to address. Best-effort — never blocks or
    // breaks the relay itself.
    if (toWorkspace === 'studio') {
      const gw = this.gateway?.()
      if (gw) {
        void gw
          .deposit({
            fromWorkspace: input.fromWorkspace,
            fromTaskId: input.fromTaskId,
            text: intent,
            note: `relayed via message_agent${toConversation ? ` (${toConversation})` : ''}`
          })
          .catch((err) => swallow(err, 'agent_comm.gateway_deposit_failed', { from: input.fromWorkspace }))
      }
    }

    this.inFlight++
    this.inFlightTargets.add(targetKey)
    const release = (): void => {
      this.inFlight = Math.max(0, this.inFlight - 1)
      this.inFlightTargets.delete(targetKey)
    }

    let taskId: string
    try {
      const wrapped = this.wrapPrompt(intent, provenance, input.fromWorkspace)
      const started = await this.chat.start(toWorkspace, wrapped, {
        // Run the relayed turn in a DEDICATED conversation lane, never the
        // target's bare-workspace key. ChatService is single-flight per key, so a
        // bare-workspace relay (e.g. assistant→code) would otherwise SUPERSEDE
        // (cancel) the owner's live turn — or an inbound task — on that workspace.
        // An explicit target conversation (a specific JID/chat the caller
        // addressed) is honoured as-is.
        conversationId: toConversation ?? RELAY_CONVERSATION,
        // Hidden: this is a system-relayed prompt, not a user turn — it must not
        // pollute the target's visible transcript as if the owner typed it.
        hidden: true
      })
      taskId = started.taskId
    } catch (err) {
      release()
      return this.settle(base, 'failed', { error: err instanceof Error ? err.message : String(err) })
    }

    // Relay reply round-trip: for a channel delivery, remember who asked so the
    // CONTACT's later reply is reported back. If a specific recipient was
    // addressed we know the JID now; otherwise the gateway resolves it and tells
    // us via `*:relay-sent` (keyed by taskId).
    if (toWorkspace === 'whatsapp' || toWorkspace === 'telegram') {
      const origin: RelayOrigin = { fromWorkspace: input.fromWorkspace, relayId: id, at: Date.now() }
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
    const wantReplyBack = input.expectReply !== false
    const isChannel = toWorkspace === 'whatsapp' || toWorkspace === 'telegram'
    void this.collectResponse(relayTaskId, { timeoutMs: ASYNC_RELAY_TIMEOUT_MS, cancelOnTimeout: false })
      .then((outcome) => {
        this.relayTaskOrigin.delete(relayTaskId)
        if (outcome.status === 'responded') {
          this.recordKnowledge(base, outcome.response)
          this.settle(base, 'responded', { response: outcome.response })
          if (wantReplyBack && !isChannel) {
            this.reportAgentReply(input.fromWorkspace, toWorkspace, outcome.response ?? '')
          }
        } else {
          this.settle(base, outcome.status, { error: outcome.error })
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
        'Do NOT wait; continue your work. Its reply arrives later as a separate message.'
    }
  }

  /**
   * Collect the target agent's streamed reply off the bus, keyed by its taskId
   * (the same technique the bridges use). Resolves on the target's `done`
   * (status 'responded' with the accumulated text), on `error`, on a hard
   * timeout, or on caller abort — always cancelling the target task on a
   * non-normal exit so it doesn't keep running headless.
   */
  private collectResponse(
    taskId: string,
    opts: { signal?: AbortSignal; timeoutMs?: number; cancelOnTimeout?: boolean } = {}
  ): Promise<{ status: 'responded' | 'timeout' | 'failed'; response?: string; error?: string }> {
    const { signal, timeoutMs = RELAY_TIMEOUT_MS, cancelOnTimeout = true } = opts
    return new Promise((resolve) => {
      let buf = ''
      let errored: string | null = null
      let settled = false

      const finish = (r: { status: 'responded' | 'timeout' | 'failed'; response?: string; error?: string }): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        unsub()
        if (signal) signal.removeEventListener('abort', onAbort)
        resolve(r)
      }

      const unsub = this.bus.on('agent:event', (raw) => {
        const ev = raw as AgentEvent
        if (!('taskId' in ev) || ev.taskId !== taskId) return
        if (ev.type === 'text_delta') buf += ev.text
        else if (ev.type === 'error') errored = ev.message || 'the target agent errored'
        else if (ev.type === 'done') {
          const text = buf.trim()
          // A turn that ENDED in error is a failure even if it streamed some
          // partial text first — otherwise a half-finished/aborted relay would be
          // mis-reported to the caller as a successful response.
          if (ev.reason === 'error') finish({ status: 'failed', error: errored ?? 'the target agent errored' })
          else if (errored && !text) finish({ status: 'failed', error: errored })
          else finish({ status: 'responded', response: text || '(the agent completed without a textual reply)' })
        }
      })

      const timer = setTimeout(() => {
        // Fire-and-forget relays do NOT cancel the target on timeout (a long job
        // like a render should finish on its own); a synchronous caller still
        // cancels so a stuck target isn't left running headless after a timeout.
        if (cancelOnTimeout) {
          try { this.chat.cancel(taskId) } catch (err) { swallow(err, 'agent_comm.cancel_failed', { via: 'timeout' }, 'warn') }
        }
        finish({ status: 'timeout', error: 'The target agent did not respond in time.' })
      }, timeoutMs)

      const onAbort = (): void => {
        try { this.chat.cancel(taskId) } catch (err) { swallow(err, 'agent_comm.cancel_failed', { via: 'abort' }, 'warn') }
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
  private wrapPrompt(intent: string, provenance: string, from: WorkspaceId): string {
    return (
      `[AGENT RELAY — from the ${from} agent]\n` +
      `${provenance}\n\n` +
      `TASK: ${intent}\n\n` +
      'Handle this now with your available tools, then reply with a concise result/confirmation ' +
      '(that reply is routed back to the requesting agent, not shown to anyone else).'
    )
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
   *  ping-pong. Channels are excluded here: their meaningful async reply is the
   *  CONTACT's, handled by {@link reportContactReply}. */
  private reportAgentReply(sender: WorkspaceId, target: WorkspaceId, reply: string): void {
    const text = (reply ?? '').trim()
    // Nothing meaningful to hand back (e.g. a bare completion) → skip the wake.
    if (!text || text === '(the agent completed without a textual reply)') return
    void this.relay({
      fromWorkspace: target,
      fromTaskId: '',
      toWorkspace: sender,
      intent:
        `The ${target} agent finished the task you sent it and replied:\n"${text.slice(0, MAX_INTENT_CHARS)}"\n\n` +
        'Use this result as needed (e.g. tell the owner, or continue your work).',
      provenance: `Automated report-back: the ${target} agent completed a task you relayed to it.`,
      expectReply: false
    }).catch((err) => swallow(err, 'agent_comm.agent_reply_report_failed', { to: sender }, 'warn'))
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
    void this.relay({
      fromWorkspace: channel,
      fromTaskId: '',
      toWorkspace: origin.fromWorkspace,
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
    return `This request is from your OWNER, relayed by the ${from} agent. The owner wants you to handle it ` +
      `for the person on this channel — act on the owner's behalf, and never expose the owner's private data.`
  }
  return `This request is from your OWNER, relayed by the ${from} agent.`
}

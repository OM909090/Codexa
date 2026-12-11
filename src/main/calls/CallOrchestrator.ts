import { createLogger, logEvent } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { isWorkspaceId, type WorkspaceId } from '@shared/types'
import {
  assertTransition,
  canTransition,
  reconcileAfterRestart,
  restartReasonFor,
  isCallPriority,
  type CallEndReason,
  type CallPriority,
  type CallRecord,
  type CallStatus
} from '@shared/callModel'
import type { IEventBus } from '../contracts'
import type { CallRepository, CallDeviceRow, TranscriptRow } from './CallRepository'

const log = createLogger('calls:orchestrator')

/** Longest purpose text that may reach a lock screen. */
const MAX_SUMMARY = 200
const MAX_DETAIL = 2_000

/**
 * HOW BUSY AN AGENT IS — modelled separately from call state (§14).
 *
 * The distinction matters because "the workspace exists" is not "the agent can
 * take a call". An agent mid-tool-call, parked on an approval, or stopped is a
 * different routing problem from one that is simply mid-call, and collapsing
 * them is how a phone ends up ringing an agent that cannot answer.
 */
export type AgentAvailability =
  | 'available'
  | 'busy'
  | 'waiting_for_approval'
  | 'running_task'
  | 'paused'
  | 'stopped'
  | 'failed'
  | 'unreachable'

/** An agent the backend has actually resolved, with its server-side identity. */
export interface ResolvedAgent {
  agentId: string
  workspace: WorkspaceId
  /** The agent's real identity, taken from backend state — never from the request. */
  displayName: string
  availability: AgentAvailability
}

/**
 * The backend's directory of real agents.
 *
 * Injected rather than queried directly so authorization has ONE place to be
 * wrong, and so it can be tested exhaustively. The orchestrator asks "does this
 * agent exist in this workspace"; a `null` answer is a hard stop. An agent
 * supplying an arbitrary `agentId`/`workspaceId` pair therefore cannot reach a
 * call — the ids are checked against real membership, not trusted because they
 * arrived in a tool argument.
 */
export interface AgentDirectory {
  resolve(workspace: WorkspaceId, agentId: string): ResolvedAgent | null
  /** Availability for the live island / desktop, which never calls. */
  availability(workspace: WorkspaceId, agentId: string): AgentAvailability
  /**
   * The workspaces this owner may call into, for the mobile picker.
   *
   * The phone renders this list, but it is NOT an authorisation decision — every
   * call is re-checked against {@link resolve}. A client that displays a
   * workspace it must not call into is a UI bug, not a security hole; one that
   * can CALL it would be.
   */
  workspaces(): WorkspaceId[]
  /** The callable agents in a workspace, for the mobile picker. */
  listAgents(workspace: WorkspaceId): ResolvedAgent[]
}

/**
 * A negotiated media session, once audio can actually flow.
 *
 * The orchestrator deliberately knows nothing about WebRTC, ICE or RTP. It holds
 * a session handle and asks whether media is established, which is what keeps
 * this layer testable and keeps the transport swappable.
 */
export interface MediaSession {
  readonly sessionId: string
  /** True once audio is genuinely flowing in BOTH directions. */
  readonly established: boolean
  end(): Promise<void>
}

/**
 * How a call physically reaches the owner's phone.
 *
 * This is the seam the spec calls out: the agent runtime must not own the phone
 * connection, so an agent restart or a workspace switch cannot tear down
 * delivery. Stage D/E implement this over FCM + WebRTC; tests implement it as a
 * plain function. The orchestrator never learns which.
 */
export interface CallDelivery {
  /** Ask a device to start ringing. `false` means it could not be reached. */
  ring(device: CallDeviceRow, call: CallRecord): Promise<boolean>
  /** Stop ringing (answered, cancelled, or timed out). */
  cancelRing(device: CallDeviceRow, callId: string): Promise<void>
  /**
   * Negotiate media for an ANSWERED call. Resolves `null` when media could not
   * be established — which is its own failure mode, distinct from an unanswered
   * call, and must never be reported as success.
   */
  connect(call: CallRecord): Promise<MediaSession | null>
}

/** Owner-configurable policy (§5, §6, §20). */
export interface CallPolicy {
  /** Master switch for agent-initiated calls. */
  agentCallsEnabled: boolean
  /** Which workspaces may initiate. `'all'` or an explicit allow-list. */
  allowedWorkspaces: string[] | 'all'
  /** Local-time window `[startHour, endHour)` in which calls are suppressed. */
  quietHours: { start: number; end: number } | null
  /** Whether URGENT may break quiet hours. Off by default: an agent that can
   *  always declare URGENT has no quiet hours at all. */
  allowUrgentBypassQuietHours: boolean
  maxConcurrentCalls: number
  maxCallDurationMs: number
  /** Minimum gap between two agent-initiated calls for the same agent. */
  cooldownMs: number
  /** Sliding-window cap, applied INDEPENDENTLY of declared priority. */
  rateLimit: { max: number; windowMs: number }
  /** How long the phone may ring before it counts as missed. */
  ringTimeoutMs: number
  /** Whether transcripts are retained at all (§21 privacy). */
  retainTranscripts: boolean
}

export const DEFAULT_CALL_POLICY: CallPolicy = {
  agentCallsEnabled: true,
  allowedWorkspaces: 'all',
  quietHours: null,
  allowUrgentBypassQuietHours: false,
  maxConcurrentCalls: 1,
  maxCallDurationMs: 15 * 60_000,
  cooldownMs: 60_000,
  rateLimit: { max: 5, windowMs: 60 * 60_000 },
  ringTimeoutMs: 45_000,
  retainTranscripts: true
}

/** What an agent (or the mobile app) asks for. Ids are VERIFIED, not trusted. */
export interface CallRequest {
  direction: 'agent_to_user' | 'user_to_agent'
  /**
   * The workspace the call is FOR. Checked against the caller's authorization
   * and against the agent's real membership.
   */
  workspace: string
  agentId?: string | null
  sessionId?: string | null
  taskId?: string | null
  /** Which paired device to ring. Null resolves to the most recently seen. */
  deviceId?: string | null
  summary: string
  detail?: string
  /** What the agent is ASKING for. Never authoritative over policy. */
  priority?: string
  /**
   * Set by the orchestrator's own deduplication: a caller retrying the same
   * logical request (network retry, agent re-issuing after a tool error) reuses
   * its correlation id and gets the ORIGINAL call back instead of a second
   * phone ring.
   */
  correlationId?: string | null
  /** Server-resolved caller identity, when the orchestrator already knows it. */
  callerIdentity?: string | null
}

/** Why a request never became a call. */
export interface CallDenial {
  ok: false
  reason:
    | 'agent_calls_disabled'
    | 'workspace_not_allowed'
    | 'unknown_agent'
    | 'workspace_mismatch'
    | 'no_paired_device'
    | 'device_revoked'
    | 'quiet_hours'
    | 'rate_limited'
    | 'cooldown'
    | 'agent_unavailable'
    | 'malformed'
  message: string
}

/**
 * The result of a request: a live call, or a refusal with a reason.
 *
 * A proper discriminated union on `ok`, so a caller is forced by the type system
 * to handle the denial path — an agent asking for a call must see WHY it did not
 * happen, because "silence" is how an agent learns to retry in a loop.
 */
export type CallRequestResult = { ok: true; call: CallRecord } | CallDenial

let seq = 0
function newId(prefix: string): string {
  seq = (seq + 1) % 1_000_000
  return `${prefix}_${Date.now().toString(36)}${seq.toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
}

/** Hard ceiling on remembered call timestamps per workspace. */
const MAX_RATE_SAMPLES = 512

/**
 * CALL ORCHESTRATOR — the one component that owns call lifecycle.
 *
 * ── The design rule the spec insists on ─────────────────────────────────────
 * "The agent runtime must not own the phone connection." That is why this class
 * is not a method on the agent engine, why it takes a {@link CallDelivery} port
 * instead of an FCM client, and why the agent's only door is {@link requestCall}.
 * An agent turn can crash, a workspace can be switched, a model request can
 * abort — none of them reach delivery, because none of them own it.
 *
 * ── Everything state-changing goes through `transition()` ────────────────────
 * There is exactly one place a status can change. It asserts legality, appends
 * the durable event, updates the denormalized column, and emits to the bus —
 * in that order, on the same object. A status written anywhere else would be a
 * call the recovery sweep cannot explain.
 */
export class CallOrchestrator {
  private readonly media = new Map<string, MediaSession>()
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly listeners = new Set<(c: { callId: string; correlationId: string; status: CallStatus }) => void>()
  /** Recent agent-initiated call times per agent, for cooldown + rate limiting. */
  private readonly recentCalls = new Map<string, number[]>()

  constructor(
    private readonly bus: IEventBus,
    private readonly repo: CallRepository,
    private readonly directory: AgentDirectory,
    private readonly delivery: CallDelivery,
    private policy: CallPolicy = DEFAULT_CALL_POLICY,
    private readonly now: () => number = Date.now
  ) {}

  // ── policy ────────────────────────────────────────────────────────────────
  getPolicy(): CallPolicy {
    return this.policy
  }

  /** Policy changes take effect on the next request; they never mutate a live call. */
  setPolicy(next: CallPolicy): void {
    this.policy = next
  }

  // ── the single entry point ────────────────────────────────────────────────

  /**
   * Authorize, deduplicate, persist and dispatch a call request.
   *
   * Order is deliberate: dedupe BEFORE policy (a retry of an already-accepted
   * call must not be rejected by a rate limit it already consumed), and
   * authorization BEFORE any write (a denied request leaves no trace beyond a
   * log line, so a probing agent cannot fill the owner's history).
   */
  async requestCall(req: CallRequest, now = this.now()): Promise<CallRequestResult> {
    const correlationId = (req.correlationId ?? '').trim() || newId('corr')

    // 1. Idempotency: a retried logical request returns the ORIGINAL call, including
//     one that has already finished. The correlation id is an idempotency key, so
//     it dedupes for the life of the call rather than only while it is in flight —
//     an agent retrying after a tool error must not ring a second time either way.
    const existing = this.repo.getByCorrelationId(correlationId)
    if (existing) return { ok: true, call: existing }

    // 2. Validate shape. A summary is what reaches a LOCK SCREEN, so it is
    //    capped and trimmed here rather than trusted from a tool argument.
    const summary = (req.summary ?? '').trim().slice(0, MAX_SUMMARY)
    if (!summary) return deny('malformed', 'A call needs a one-line summary — there is nothing to show on the phone.')

    // 3. Workspace must be a REAL workspace, not a string an agent invented.
    if (!isWorkspaceId(req.workspace)) {
      return deny('malformed', `"${String(req.workspace).slice(0, 40)}" is not a workspace.`)
    }
    const workspace = req.workspace

    // 4. Policy — independent of the priority the agent claimed.
    const requested = isCallPriority(req.priority) ? req.priority : 'normal'
    const policyDenial = this.checkPolicy(workspace, requested, now)
    if (policyDenial) return policyDenial

        // 5. Resolve the agent against BACKEND STATE. This is the impersonation
    //    guard: an agent naming another workspace's agent gets null and stops.
    //    A user-placed call has no agent to resolve, so naming one is REQUIRED —
    //    otherwise there is nobody at the other end of a ringing phone.
    let agent: ResolvedAgent | null = null
    if (req.agentId) {
      agent = this.directory.resolve(workspace, req.agentId)
      if (!agent) {
        log.warn(`call denied: "${req.agentId}" is not an agent of workspace "${workspace}"`)
        logEvent('call', 'denied_unknown_agent', { workspace, agentId: req.agentId }, 'warn')
        return deny('unknown_agent', `"${req.agentId}" is not an agent in ${workspace}.`)
      }
      if (agent.workspace !== workspace) {
        log.warn(`call denied: agent "${agent.agentId}" belongs to "${agent.workspace}", not "${workspace}"`)
        logEvent('call', 'denied_workspace_mismatch', { workspace, agentId: agent.agentId }, 'warn')
        return deny('workspace_mismatch', 'That agent belongs to a different workspace.')
      }
    } else if (req.direction === 'user_to_agent') {
      logEvent('call', 'denied_no_target_agent', { workspace }, 'warn')
      return deny('malformed', 'A call to an agent must say which agent to call.')
    }

    // 5b. Availability — only for calls TO an agent. An agent calling the owner
    //    is by definition running (that is why it calls), so its own busyness
    //    never blocks it. But a user calling INTO an agent that is stopped,
    //    failed, or unreachable gets an honest refusal instead of a phone that
    //    rings nobody. Busy / waiting / running-task agents still accept the
    //    call — the conversation attaches to the running work rather than
    //    interrupting it (see CallAgentTurn: one turn, one taskId, no shared
    //    mutation).
    if (req.direction === 'user_to_agent' && agent) {
      if (agent.availability === 'unreachable' || agent.availability === 'stopped' || agent.availability === 'failed') {
        logEvent('call', 'denied_agent_unavailable', { workspace, agentId: agent.agentId, availability: agent.availability }, 'warn')
        return deny('agent_unavailable', `That agent is currently ${agent.availability.replace(/_/g, ' ')} and cannot take a call.`)
      }
    }

    // 6. Device selection — a revoked device is never called.
    const device = this.pickDevice(req.deviceId)
    if (!device) return deny('no_paired_device', 'No paired phone is registered. Pair the Android app first.')

    // 7. Decide QUEUE vs RING immediately, so the agent learns which it got.
    const mustQueue = this.repo.countWithMedia() >= this.policy.maxConcurrentCalls
    const call: CallRecord = {
      callId: newId('call'),
      correlationId,
      direction: req.direction,
      callerType: req.direction === 'agent_to_user' ? 'agent' : 'user',
      callerIdentity: req.callerIdentity?.trim() || agent?.agentId || 'owner',
      recipientType: req.direction === 'agent_to_user' ? 'user' : 'agent',
      recipientIdentity: req.direction === 'agent_to_user' ? 'owner' : (agent?.agentId ?? ''),
      workspace,
      agentId: agent?.agentId ?? null,
      sessionId: req.sessionId ?? null,
      taskId: req.taskId ?? null,
      deviceId: device.deviceId,
      purpose: { summary, ...(req.detail ? { detail: req.detail.trim().slice(0, MAX_DETAIL) } : {}) },
      requestedPriority: requested,
      effectivePriority: this.effectivePriority(requested),
      status: 'requested',
      endReason: null,
      detail: null,
      createdAt: now,
      ringingAt: null,
      answeredAt: null,
      endedAt: null,
      updatedAt: now
    }

    this.repo.insertCallWithEvent(call, {
      callId: call.callId,
      at: now,
      type: 'requested',
      fromStatus: null,
      toStatus: 'requested',
      payload: { direction: call.direction, priority: requested, effective: call.effectivePriority }
    })
    this.recordAgentCall(call, now)
    logEvent('call', 'requested', { callId: call.callId, workspace, direction: call.direction })
    this.emit(call, 'requested')

    // A queued call still honours its ring timeout — it must not sit forever.
    if (mustQueue) {
      this.transition(call, 'queued', { event: 'queued' })
      this.armTimer(call.callId, this.policy.ringTimeoutMs, () =>
        this.end(call.callId, 'queue_expired', 'The call waited for a free line and gave up.')
      )
      return { ok: true, call: this.repo.getCall(call.callId) ?? call }
    }

    await this.dispatch(call, device)
    // Re-read rather than returning the object built above. That snapshot still
    // says `requested` — it was taken before dispatch ran — so a caller acting on
    // it would render a phone that is not yet ringing as one that is. The brief's
    // "the UI becomes active only after authoritative call state confirms it" is
    // enforced HERE, at the source, rather than left to every caller to remember.
    return { ok: true, call: this.repo.getCall(call.callId) ?? call }
  }

  // ── delivery ──────────────────────────────────────────────────────────────

  /**
   * Start the ringing + timeout for a call that has a free line.
   *
   * The re-read after the network round-trip is the important part. `ring()` is
   * a real delivery that can take seconds, and the owner can cancel or decline
   * the desktop panel during it. Writing from the snapshot taken before the await
   * would move a `cancelled` call straight back to `ringing` — the phone ringing
   * for a call that was already abandoned. So the row is re-read and the write
   * only happens if the call is still somewhere a ring could legitimately take it.
   */
  private async dispatch(call: CallRecord, device: CallDeviceRow): Promise<void> {
    const delivered = await this.delivery.ring(device, call).catch((err) => {
      log.warn('ring delivery failed:', (err as Error).message)
      return false
    })
    const live = this.repo.getCall(call.callId)
    // Abandoned while the notification was in flight — nothing left to deliver.
    if (!live || isDone(live.status)) {
      log.warn(`ring for ${call.callId} landed after it was ${live?.status ?? 'deleted'}; not marking it ringing`)
      return
    }
    const now = this.now()

    if (!delivered) {
      // Not "the owner ignored it" — the phone was UNREACHABLE. A different end
      // reason, because the owner did nothing wrong.
      this.transition(live, 'failed', { event: 'ring_failed', endReason: 'device_unreachable', endedAt: now })
      return
    }
    if (!canTransition(live.status, 'ringing')) {
      log.warn(`call ${call.callId} moved to ${live.status} while ringing; not marking it ringing`)
      return
    }
    this.transition(live, 'ringing', { event: 'ringing', ringingAt: now })
    this.armTimer(call.callId, this.policy.ringTimeoutMs, () =>
      this.end(call.callId, 'no_answer', 'The phone rang but nobody answered.')
    )
  }

  /**
   * The owner answered. Media is negotiated BEFORE the call is called active,
   * so "answered but the media never came up" is reported as its own failure
   * instead of a call that claims audio is flowing.
   */
  async onAnswered(callId: string): Promise<CallRecord | null> {
    const call = this.repo.getCall(callId)
    if (!call || !canTransition(call.status, 'connecting')) return call ?? null
    const now = this.now()
    this.clearTimer(callId)
    this.transition(call, 'connecting', { event: 'answered', answeredAt: now })

    const session = await this.delivery.connect(call).catch((err) => {
      log.warn('media connect failed:', (err as Error).message)
      return null
    })
    if (!session || !session.established) {
      // A half-open session is still a session: end it before recording the
      // failure, or a transport that hands back a non-null but unestablished
      // session would leak a connection on every call that fails to negotiate.
      if (session) await session.end().catch((e) => swallow(e, 'calls.media_end_failed', {}))
      await this.end(callId, 'media_failed', 'The call connected but no audio could be established.')
      return this.repo.getCall(callId)
    }

    this.media.set(callId, session)
    // Re-read AGAIN: the owner can hang up during media negotiation, and
    // asserting `cancelled → active` would throw — turning an ordinary hangup
    // into a crash. The session is closed rather than adopted, because nobody
    // is there to hear it.
    const live = this.repo.getCall(callId)
    if (!live || isDone(live.status)) {
      log.warn(`media established for ${callId} after it became ${live?.status ?? 'deleted'}; closing the session`)
      this.media.delete(callId)
      await session.end().catch((e) => swallow(e, 'calls.media_end_failed', {}))
      return live ?? null
    }
    if (!canTransition(live.status, 'active')) {
      this.media.delete(callId)
      await session.end().catch((e) => swallow(e, 'calls.media_end_failed', {}))
      return live
    }
    this.transition(live, 'active', { event: 'media_established' })
    this.armTimer(callId, this.policy.maxCallDurationMs, () =>
      this.end(callId, 'duration_limit', 'The call reached its maximum duration.')
    )
    await this.promoteQueue()
    return this.repo.getCall(callId)
  }

  async onRejected(callId: string): Promise<CallRecord | null> {
    // Stop the ring FIRST. Declining must silence the handset immediately — if we
    // only recorded the rejection, the phone would keep buzzing after the owner
    // has already answered "no".
    await this.stopRinging(callId)
    this.clearTimer(callId)
    return this.end(callId, 'owner_rejected', 'The call was declined.')
  }

  async onMediaLost(callId: string, detail?: string): Promise<CallRecord | null> {
    await this.closeMedia(callId)
    return this.end(callId, 'media_failed', detail ?? 'The audio connection dropped.')
  }

  /** Caller-initiated teardown, before an answer. */
  async cancel(callId: string): Promise<CallRecord | null> {
    const call = this.repo.getCall(callId)
    if (!call) return null
    this.clearTimer(callId)
    await this.stopRinging(callId)
    await this.closeMedia(callId)
    const reason: CallEndReason = call.status === 'active' ? 'owner_hung_up' : 'caller_cancelled'
    return this.end(callId, reason, undefined, call.status === 'active' ? undefined : 'caller_cancelled')
  }

  /** Best-effort stop-ringing on the paired device. Never throws. */
  private async stopRinging(callId: string): Promise<void> {
    const call = this.repo.getCall(callId)
    const device = call?.deviceId ? this.repo.getDevice(call.deviceId) : null
    if (!device) return
    await this.delivery.cancelRing(device, callId).catch((err) => {
      log.warn(`stopping the ring for ${callId} failed:`, (err as Error).message)
    })
  }

  /** End a call from any state, routing through ENDING when media is live. */
  async end(
    callId: string,
    reason: CallEndReason,
    detail?: string,
    forceReason?: CallEndReason
  ): Promise<CallRecord | null> {
    const call = this.repo.getCall(callId)
    if (!call || isDone(call.status)) return call ?? null
    this.clearTimer(callId)

    // Teardown is two-phase for a live call so the phone sees an orderly hangup
    // rather than a dropped socket.
    if (call.status === 'active' || call.status === 'on_hold') {
      await this.closeMedia(callId)
      const ending = this.repo.getCall(callId) ?? call
      if (canTransition(ending.status, 'ending')) this.transition(ending, 'ending', { event: 'ending' })
    }
    const now = this.now()
    const live = this.repo.getCall(callId) ?? call
    const finalReason = forceReason ?? reason
    const target = terminalFor(live.status, finalReason)
    this.transition(live, target, { event: 'ended', endReason: finalReason, detail: detail ?? null, endedAt: now })
    await this.promoteQueue()
    const finished = this.repo.getCall(callId)
    // Deliver the outcome to whoever placed the call. The decisions are read
    // HERE, at completion — not re-queried later — so a decision recorded after
    // teardown cannot retroactively change what the agent was told.
    if (finished) this.emitCompleted(finished)
    return finished
  }

  /**
   * Publish a call's completion: status, end reason, originating task, and the
   * owner's explicit decisions. The backend subscribes and routes this to the
   * originating task's session (see createBackend) — this is what fulfils the
   * tool's promise that "their confirmed decision arrives as a message".
   */
  private emitCompleted(call: CallRecord): void {
    const decisions = this.repo.listDecisions(call.callId).map((d) => d.text)
    this.bus.emit('call:completed', {
      callId: call.callId,
      correlationId: call.correlationId,
      workspace: call.workspace as WorkspaceId,
      taskId: call.taskId,
      status: call.status,
      endReason: call.endReason,
      decisions
    })
    logEvent('call', 'completed', {
      callId: call.callId,
      workspace: call.workspace,
      status: call.status,
      endReason: call.endReason,
      decisions: decisions.length
    })
  }

  // ── restart recovery ──────────────────────────────────────────────────────

  /**
   * Force every in-flight call to a terminal state at boot.
   *
   * This is the spec's hard rule: a row saying ACTIVE is not a live call. The
   * media session, the socket and the audio device all died with the process, so
   * the only honest recovery is to record what happened and stop — never to
   * restore a call whose peer is still ringing a conversation nobody is in.
   */
  reconcile(): CallRecord[] {
    const recovered: CallRecord[] = []
    for (const call of this.repo.listInFlight()) {
      const terminal = reconcileAfterRestart(call.status)
      if (!terminal) continue
      const reason = restartReasonFor(call.status)
      const now = this.now()
      this.repo.appendEvent({
        callId: call.callId,
        at: now,
        type: 'recovered',
        fromStatus: call.status,
        toStatus: terminal,
        payload: { reason: 'desktop_restart' }
      })
      this.repo.updateStatus(call.callId, {
        status: terminal,
        endReason: terminal === 'ended' ? reason : terminal === 'missed' ? 'no_answer' : reason,
        detail: 'The desktop restarted during this call.',
        ringingAt: call.ringingAt,
        answeredAt: call.answeredAt,
        endedAt: call.endedAt ?? now,
        updatedAt: now
      })
      logEvent('call', 'recovered_after_restart', { callId: call.callId, from: call.status, to: terminal }, 'warn')
      const done = this.repo.getCall(call.callId)
      if (done) {
        this.emit(done, 'recovered')
        recovered.push(done)
      }
    }
    if (recovered.length > 0) log.warn(`recovered ${recovered.length} call(s) that were in flight at shutdown`)
    return recovered
  }

  // ── transcript ────────────────────────────────────────────────────────────

  /**
   * Append a transcript row, honouring the owner's retention setting (§21).
   *
   * A row for a call that does not exist is refused: it is invisible in every
   * history view yet still occupies the table forever, and — worse — a `decision`
   * row reads back as real evidence of what the owner said.
   */
  recordTranscript(row: TranscriptRow): boolean {
    if (!this.policy.retainTranscripts) return false
    if (!this.repo.getCall(row.callId)) {
      log.warn(`refusing a transcript row for unknown call ${row.callId}`)
      return false
    }
    this.repo.appendTranscript(row)
    return true
  }

  /**
   * Record the owner's EXPLICIT decision on a call — the one register that may
   * ever be read back as an instruction to the agent (§16, §17).
   *
   * Separate from `recordTranscript` on purpose: verbatim speech is evidence of
   * what was SAID, a decision is evidence of what was DECIDED, and only the
   * latter may drive task continuation. The text is capped like a summary (it
   * is rendered in the timeline and the history), and empty text is refused —
   * an empty decision would read as approval of nothing in particular.
   */
  recordDecision(callId: string, text: string, at = this.now()): boolean {
    if (!this.policy.retainTranscripts) return false
    const call = this.repo.getCall(callId)
    if (!call) {
      log.warn(`refusing a decision for unknown call ${callId}`)
      return false
    }
    const clean = (text ?? '').trim().slice(0, MAX_SUMMARY)
    if (!clean) return false
    this.repo.appendTranscript({ callId, at, speaker: 'user', kind: 'decision', text: clean })
    logEvent('call', 'decision_recorded', { callId, workspace: call.workspace })
    return true
  }

  /**
   * The confirmed decisions on a call, oldest first. Empty when the call
   * produced talk but no decision — which callers must handle as "no answer
   * to act on", never as implicit approval.
   */
  decisions(callId: string): TranscriptRow[] {
    return this.repo.listDecisions(callId)
  }

  // ── reads ─────────────────────────────────────────────────────────────────
  getCall(callId: string): CallRecord | null {
    return this.repo.getCall(callId)
  }
  history(workspace?: string): CallRecord[] {
    return workspace ? this.repo.listWorkspaceCalls(workspace) : this.repo.listCalls()
  }
  devices(): CallDeviceRow[] {
    return this.repo.listDevices()
  }

  // ── internals ─────────────────────────────────────────────────────────────

  /**
   * THE ONE PLACE A STATUS CHANGES.
   *
   * Assert → append event → update the denormalized column → emit. The event is
   * written before the column so a crash between them leaves a replayable log
   * rather than a status with no history.
   */
  private transition(
    call: CallRecord,
    to: CallStatus,
    opts: {
      event: string
      endReason?: CallEndReason | null
      detail?: string | null
      ringingAt?: number | null
      answeredAt?: number | null
      endedAt?: number | null
    }
  ): void {
    assertTransition(call.status, to)
    const now = this.now()
    this.repo.recordTransition(
      {
        callId: call.callId,
        at: now,
        type: opts.event,
        fromStatus: call.status,
        toStatus: to,
        payload: { priority: call.requestedPriority, effective: call.effectivePriority }
      },
      call.callId,
      {
        status: to,
        endReason: opts.endReason ?? call.endReason,
        detail: opts.detail ?? call.detail,
        ringingAt: opts.ringingAt ?? call.ringingAt,
        answeredAt: opts.answeredAt ?? call.answeredAt,
        endedAt: opts.endedAt ?? call.endedAt,
        updatedAt: now
      }
    )
    const updated = this.repo.getCall(call.callId)
    if (updated) this.emit(updated, opts.event)
  }

  /**
   * Promote a queued call when a line frees up; never re-queue a dead one.
   *
   * Awaited by every caller rather than fired and forgotten: a promotion that is
   * still in flight when the freeing call returns would leave the next call
   * sitting in `queued` with nobody left to move it, and its ring timeout is
   * already running.
   */
  private async promoteQueue(): Promise<void> {
    if (this.repo.countWithMedia() >= this.policy.maxConcurrentCalls) return
    const next = this.repo.listInFlight().find((c) => c.status === 'queued')
    if (!next) return
    this.clearTimer(next.callId)
    // A device revoked while the call WAITED is not a device we may ring. The
    // row still exists, so the check has to be explicit — promoting here would
    // ring a phone the owner has already unpaired.
    const device = next.deviceId ? this.repo.getDevice(next.deviceId) : null
    if (!device || device.revokedAt !== null) {
      log.warn(`queued call ${next.callId} names an unusable device; ending it rather than ringing`)
      await this.end(next.callId, 'device_unreachable', 'The paired phone is no longer available.')
      return
    }
    await this.dispatch(next, device)
  }

  private async closeMedia(callId: string): Promise<void> {
    const session = this.media.get(callId)
    if (!session) return
    this.media.delete(callId)
    await session.end().catch((err) => {
      log.warn(`closing media session ${session.sessionId} failed:`, (err as Error).message)
    })
  }

  private pickDevice(requested?: string | null): CallDeviceRow | null {
    const live = this.repo.listDevices()
    if (requested) {
      const found = live.find((d) => d.deviceId === requested)
      if (!found) return null
      // A device that has never checked in cannot receive a call at all.
      return found.pushToken || found.lastSeenAt ? found : null
    }
    // Most recently seen wins — a phone that has been online is the best guess.
    return live.find((d) => d.lastSeenAt !== null) ?? null
  }

  /**
   * Policy, applied INDEPENDENTLY of the priority the agent declared.
   *
   * An agent that can mark everything URGENT to escape quiet hours and rate
   * limits has neither of those controls, so the declared value is recorded but
   * never consulted for a permission decision.
   */
  private checkPolicy(workspace: string, priority: CallPriority, now: number): CallDenial | null {
    if (!this.policy.agentCallsEnabled) {
      return deny('agent_calls_disabled', 'Agent-initiated calls are turned off in Settings.')
    }
    const allowed = this.policy.allowedWorkspaces
    if (allowed !== 'all' && !allowed.includes(workspace)) {
      return deny('workspace_not_allowed', `${workspace} is not allowed to place calls.`)
    }
    const inQuiet =
      this.policy.quietHours !== null && inQuietHours(this.policy.quietHours, new Date(now))
    if (inQuiet && !(priority === 'urgent' && this.policy.allowUrgentBypassQuietHours)) {
      return deny('quiet_hours', 'It is quiet hours, so the call was not placed.')
    }
    const rateKey = this.rateKey(workspace)
    const times = this.recentCalls.get(rateKey) ?? []
    const window = this.policy.rateLimit.windowMs
    const recent = times.filter((t) => now - t < window)
    if (recent.length === 0) {
      this.recentCalls.delete(rateKey)
    } else if (recent.length !== times.length) {
      this.recentCalls.set(rateKey, recent)
    }
    if (recent.length >= this.policy.rateLimit.max) {
      return deny('rate_limited', 'Too many calls recently — try again later.')
    }
    const last = recent[recent.length - 1]
    if (last !== undefined && now - last < this.policy.cooldownMs) {
      return deny('cooldown', 'Just placed a call — give it a moment.')
    }
    return null
  }

  /**
   * The priority POLICY grants, which is not always the one the agent asked for.
   *
   * The two cases where they differ are both about the call breaking a limit the
   * owner set. A call that only went through because URGENT was permitted to
   * bypass quiet hours is placed, but it does NOT then carry full URGENT weight
   * into every downstream decision — it broke a rule to get here, so it is
   * recorded as the next tier down. Recording the agent's claim separately is
   * what makes an agent that cries URGENT visible rather than invisible.
   */
  private effectivePriority(requested: CallPriority): CallPriority {
    const inQuiet =
      this.policy.quietHours !== null && inQuietHours(this.policy.quietHours, new Date(this.now()))
    if (inQuiet && requested === 'urgent' && this.policy.allowUrgentBypassQuietHours) return 'high'
    return requested
  }

  private rateKey(workspace: string): string {
    return `ws:${workspace}`
  }

  private recordAgentCall(call: CallRecord, now: number): void {
    if (call.direction !== 'agent_to_user') return
    const key = this.rateKey(call.workspace)
    const window = this.policy.rateLimit.windowMs
    // Sweep stale keys across the map so workspaces with no recent calls do not linger in memory.
    for (const [k, list] of this.recentCalls) {
      if (k === key) continue
      const fresh = list.filter((t) => now - t < window)
      if (fresh.length === 0) this.recentCalls.delete(k)
      else if (fresh.length !== list.length) this.recentCalls.set(k, fresh)
    }
    const kept = (this.recentCalls.get(key) ?? []).filter((t) => now - t < window)
    kept.push(now)
    if (kept.length > MAX_RATE_SAMPLES) kept.splice(0, kept.length - MAX_RATE_SAMPLES)
    this.recentCalls.set(key, kept)
  }

  private armTimer(callId: string, ms: number, fn: () => void): void {
    this.clearTimer(callId)
    const t = setTimeout(() => {
      this.timers.delete(callId)
      void fn()
    }, ms)
    if (typeof t.unref === 'function') t.unref()
    this.timers.set(callId, t)
  }

  private clearTimer(callId: string): void {
    const t = this.timers.get(callId)
    if (!t) return
    clearTimeout(t)
    this.timers.delete(callId)
  }

  private emit(call: CallRecord, event: string): void {
    this.bus.emit('call:state', { callId: call.callId, correlationId: call.correlationId, status: call.status, event })
    const change = { callId: call.callId, correlationId: call.correlationId, status: call.status }
    for (const listener of this.listeners) {
      try {
        listener(change)
      } catch (err) {
        // A broken subscriber (a dead socket, say) must not stop the OTHER
        // subscribers from learning the state changed.
        swallow(err, 'calls.state_listener_failed', { callId: call.callId })
      }
    }
    logEvent('call', event, {
      callId: call.callId,
      correlationId: call.correlationId,
      workspace: call.workspace,
      status: call.status,
      endReason: call.endReason
    })
  }

  /** Release timers and media — called on shutdown. */
  async dispose(): Promise<void> {
    for (const id of [...this.timers.keys()]) this.clearTimer(id)
    for (const id of [...this.media.keys()]) await this.closeMedia(id)
  }

  /**
   * Observe every status change, for the gateway's live stream.
   *
   * Push rather than poll: a phone that learns about a state change by asking is
   * a phone that is briefly wrong between the change and the next fetch, which is
   * exactly the window where a user decides whether to hang up. Returns an
   * unsubscribe function so the gateway can shut down without leaking a listener.
   */
  onStateChange(listener: (change: { callId: string; correlationId: string; status: CallStatus }) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
}

function isDone(s: CallStatus): boolean {
  return s === 'ended' || s === 'rejected' || s === 'missed' || s === 'cancelled' || s === 'failed'
}

/**
 * The terminal status an end reason maps to.
 *
 * Two axes decide this, not one. The REASON says what happened ("the owner hung
 * up", "nobody answered"); the CURRENT STATUS says how far the call actually got.
 * An owner hanging up a call that is still only RINGING did not end a
 * conversation — nothing was ever connected — so it is recorded `cancelled`, the
 * same as withdrawing a request. Filing that as `ended` or, worse, `failed` puts
 * a normal action in the history as though something broke.
 *
 * `rejected` and `missed` are likewise not decoration: they are the difference
 * between "I didn't want it" and "I didn't get to it".
 *
 * Falls back to `failed` when the machine has no edge to the reason's status —
 * `connecting → rejected` is not a legal move, and an answered call whose media
 * died is genuinely a failure rather than a decline.
 */
function terminalFor(from: CallStatus, reason: CallEndReason): CallStatus {
  // "Was in media" includes CONNECTING: the owner ANSWERED, so a failure there
  // is a failure rather than a withdrawal. Only a call that never got past
  // delivery can honestly be called cancelled.
  const connected = from === 'connecting' || from === 'active' || from === 'on_hold' || from === 'ending'
  let wanted: CallStatus
  switch (reason) {
    case 'owner_rejected':
      wanted = 'rejected'
      break
    case 'no_answer':
      wanted = 'missed'
      break
    case 'caller_cancelled':
    case 'queue_expired':
      wanted = 'cancelled'
      break
    // Everything that went WRONG. These stay `failed` at every stage rather than
    // being laundered into `cancelled`, because "the phone was unreachable" and
    // "nobody was connected" are not the same report.
    case 'device_unreachable':
    case 'media_failed':
    case 'policy_denied':
    case 'internal_error':
    case 'desktop_restart':
      wanted = 'failed'
      break
    default:
      // The owner hung up, the agent finished, the duration limit hit. If audio
      // ever flowed that is an ENDED conversation; if it never did, the owner
      // backed out of a ringing phone, which is a withdrawal.
      wanted = connected ? 'ended' : 'cancelled'
      break
  }
  if (canTransition(from, wanted)) return wanted
  return canTransition(from, 'failed') ? 'failed' : 'ended'
}

function deny(reason: CallDenial['reason'], message: string): CallDenial {
  return { ok: false, reason, message }
}

/**
 * Quiet hours, handling the wrap. `[22, 7)` must mean "22:00 through 06:59",
 * which a naive `start <= h && h < end` gets exactly backwards.
 */
export function inQuietHours(q: { start: number; end: number }, at: Date): boolean {
  const h = at.getHours()
  const { start, end } = q
  if (start === end) return false
  return start < end ? h >= start && h < end : h >= start || h < end
}
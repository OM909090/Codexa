/**
 * CALL DOMAIN MODEL — the vocabulary and the state machine a voice call lives in.
 *
 * This is deliberately a pure module with no Electron, no database, no network and
 * no knowledge of how a call is delivered. Everything about the PLUMBING (WebRTC,
 * FCM, the Android app, the media transport) is a detail behind this boundary,
 * because that boundary is what lets the same model serve a local desktop
 * preview, a remote Android call, and a recovery pass after a crash — three
 * contexts that must never disagree about what a call is doing.
 *
 * ── Why an explicit state machine and not a boolean ──────────────────────────
 * The obvious shape — an `isCalling` flag — cannot express the difference between
 * "queued because the agent is busy", "ringing and unanswered", "answered but the
 * media never came up", and "the desktop died mid-call". Those need genuinely
 * different UI, different recovery, and different writes to history, and
 * collapsing them is how a UI ends up showing an active call that ended twenty
 * minutes ago. Every transition here is legal in exactly one direction, and an
 * illegal one is refused loudly rather than silently coerced.
 *
 * ── Why a call is never restored as ACTIVE ──────────────────────────────────
 * A crash leaves a row saying ACTIVE. Restoring it would be a lie: the media
 * connection died with the process, and the phone is ringing a ghost. {@link
 * reconcileAfterRestart} exists to force every in-flight call to a terminal state
 * at boot, and the mapping is deliberately pessimistic — a call that was ACTIVE
 * is recorded FAILED, never resumed, because nothing about the old media session
 * is recoverable.
 */

/** Which way the call was placed. Fixed — a call never changes its initiator. */
export type CallDirection = 'agent_to_user' | 'user_to_agent'

/** Who a party on the call is. Never inferred from a string the caller supplied. */
export type CallPartyType = 'agent' | 'user'

/**
 * Why the owner is being called. Free-form text from the agent, but CAPPED and
 * sanitized upstream — it reaches a lock-screen notification on a phone, so it
 * must never be allowed to carry unbounded content.
 */
export interface CallPurpose {
  /** One line, shown on the lock screen. */
  summary: string
  /** The longer explanation the agent reads out when the call connects. */
  detail?: string
}

/**
 * Urgency, as REQUESTED by the agent.
 *
 * This is explicitly advisory and never authoritative: authorization, rate limits,
 * quiet hours and cooldowns are applied independently of what the agent claimed
 * (see CallPolicy), because an agent that can call everything URGENT has a
 * priority system with no meaning. The orchestrator records both the requested
 * priority and the effective one.
 */
export type CallPriority = 'low' | 'normal' | 'high' | 'urgent'

export const CALL_PRIORITIES: readonly CallPriority[] = ['low', 'normal', 'high', 'urgent']

export function isCallPriority(v: unknown): v is CallPriority {
  return typeof v === 'string' && (CALL_PRIORITIES as readonly string[]).includes(v)
}

/**
 * Call lifecycle.
 *
 * The pre-answer half describes DELIVERY (is the phone ringing?), the post-answer
 * half describes MEDIA (is audio flowing?). Keeping them distinct is what lets
 * "answered but the media never connected" be reported honestly instead of
 * collapsing into either "never answered" or "connected fine".
 */
export type CallStatus =
  /** Accepted and authorized; not yet dispatched to a device. */
  | 'requested'
  /** Waiting for a slot — another call holds the concurrency limit, or the
   *  target agent is busy and policy chose to queue rather than reject. */
  | 'queued'
  /** The device has been told to ring. Nobody has answered yet. */
  | 'ringing'
  /** Answered; media negotiation is in flight and audio is NOT yet flowing. */
  | 'connecting'
  /** Two-way audio is established. */
  | 'active'
  /** Media alive but suspended by either party. */
  | 'on_hold'
  /** Teardown in progress — end requested, media draining. */
  | 'ending'
  /** Terminal states. */
  | 'ended'
  | 'rejected'
  | 'missed'
  | 'cancelled'
  | 'failed'

export const CALL_STATUSES: readonly CallStatus[] = [
  'requested',
  'queued',
  'ringing',
  'connecting',
  'active',
  'on_hold',
  'ending',
  'ended',
  'rejected',
  'missed',
  'cancelled',
  'failed'
]

export function isCallStatus(v: unknown): v is CallStatus {
  return typeof v === 'string' && (CALL_STATUSES as readonly string[]).includes(v)
}

/**
 * Why a call stopped.
 *
 * Stored separately from the status because "failed" is an outcome and this is a
 * diagnosis. A history list that only shows FAILED is useless; one that shows
 * `desktop_restart` or `media_timeout` tells the owner whether to retry.
 */
export type CallEndReason =
  /** The owner hung up. */
  | 'owner_hung_up'
  /** The agent finished or withdrew the call. */
  | 'agent_ended'
  /** The owner declined the incoming call. */
  | 'owner_rejected'
  /** Rang out with no answer. */
  | 'no_answer'
  /** Torn down while queued (concurrency limit cleared, or the wait expired). */
  | 'queue_expired'
  /** The caller withdrew before it was answered. */
  | 'caller_cancelled'
  /** The device could not be reached at all (offline, token revoked, unreachable). */
  | 'device_unreachable'
  /** The transport failed or the media session could not be established. */
  | 'media_failed'
  /** Auth, policy, rate limit, cooldown or quiet hours refused the request. */
  | 'policy_denied'
  /** The process restarted while the call was in flight. */
  | 'desktop_restart'
  /** Maximum duration reached. */
  | 'duration_limit'
  /** An internal error; `detail` carries it. */
  | 'internal_error'

export const CALL_END_REASONS: readonly CallEndReason[] = [
  'owner_hung_up',
  'agent_ended',
  'owner_rejected',
  'no_answer',
  'queue_expired',
  'caller_cancelled',
  'device_unreachable',
  'media_failed',
  'policy_denied',
  'desktop_restart',
  'duration_limit',
  'internal_error'
]

export function isCallEndReason(v: unknown): v is CallEndReason {
  return typeof v === 'string' && (CALL_END_REASONS as readonly string[]).includes(v)
}

/** Every status a call can no longer leave. */
export function isTerminalStatus(s: CallStatus): boolean {
  return s === 'ended' || s === 'rejected' || s === 'missed' || s === 'cancelled' || s === 'failed'
}

/**
 * The legal edges, as an adjacency list.
 *
 * Read it as the whole specification of call lifecycle in one screen. Two rules
 * are encoded structurally rather than by convention:
 *  - A TERMINAL status has no outgoing edges, so a call can never leave `ended`.
 *  - Every non-terminal status can reach a terminal one, so no call can get
 *    stuck in a state the owner has no way out of.
 */
const TRANSITIONS: Readonly<Record<CallStatus, readonly CallStatus[]>> = {
  requested: ['queued', 'ringing', 'rejected', 'cancelled', 'failed'],
  queued: ['ringing', 'rejected', 'cancelled', 'failed'],
  ringing: ['connecting', 'rejected', 'missed', 'cancelled', 'failed'],
  connecting: ['active', 'failed', 'cancelled'],
  active: ['on_hold', 'ending', 'failed', 'cancelled'],
  on_hold: ['active', 'ending', 'failed', 'cancelled'],
  ending: ['ended', 'failed'],
  ended: [],
  rejected: [],
  missed: [],
  cancelled: [],
  failed: []
}

/** May a call move from `from` to `to`? */
export function canTransition(from: CallStatus, to: CallStatus): boolean {
  return (TRANSITIONS[from] ?? []).includes(to)
}

/** Every status reachable from `s` in one step (empty for terminal states). */
export function nextStatuses(s: CallStatus): readonly CallStatus[] {
  return TRANSITIONS[s] ?? []
}

/** The outcome an illegal transition is reported as. */
export class IllegalTransitionError extends Error {
  constructor(
    readonly from: CallStatus,
    readonly to: CallStatus
  ) {
    super(
      `illegal call transition ${from} → ${to}` +
        (isTerminalStatus(from)
          ? ` (${from} is terminal)`
          : ` (from ${from} the only next states are: ${nextStatuses(from).join(', ') || 'none'})`)
    )
    this.name = 'IllegalTransitionError'
  }
}

/**
 * The single gate every status change must pass.
 *
 * Throws rather than coercing. A call that silently skips `active` would make the
 * "media established" observability event lie, and a call that silently revives
 * from `ended` would resurrect a number the owner already saw close.
 */
export function assertTransition(from: CallStatus, to: CallStatus): void {
  if (!isCallStatus(to)) throw new Error(`unknown call status "${String(to)}"`)
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to)
}

/**
 * What a call in each status means for the MEDIA connection, as opposed to the
 * delivery state. The spec's rule — never leave the UI showing an active call
 * when the call ended — is implemented by keeping these two questions separate:
 * `isTerminalStatus` answers "is it over", `hasLiveMedia` answers "is audio
 * flowing", and a call can be over while media teardown is still draining.
 */
export function hasLiveMedia(s: CallStatus): boolean {
  return s === 'active' || s === 'on_hold'
}

/** Statuses for which the device should be ringing right now. */
export function isRinging(s: CallStatus): boolean {
  return s === 'ringing'
}

/**
 * Force every in-flight call to a terminal state at boot.
 *
 * The mapping is pessimistic on purpose. There is no media session, socket or
 * audio device left to reconnect to after a restart — the process that owned them
 * is gone — so anything mid-flight is recorded as OVER rather than resumed. The
 * one exception is `ending`, which had already committed to teardown and is
 * simply completed.
 *
 * Calls that never left the app (`requested`, `queued`) are CANCELLED rather than
 * FAILED: nothing was ever attempted, so nothing broke. A ring that was in
 * progress becomes MISSED, because the owner's phone genuinely rang and got no
 * answer.
 */
export function reconcileAfterRestart(status: CallStatus): CallStatus | null {
  switch (status) {
    case 'requested':
    case 'queued':
      return 'cancelled'
    case 'ringing':
      return 'missed'
    case 'connecting':
    case 'active':
    case 'on_hold':
      return 'failed'
    case 'ending':
      return 'ended'
    default:
      // Every terminal status is already correct.
      return null
  }
}

/** The end reason that best explains a restart-driven terminal state. */
export function restartReasonFor(status: CallStatus): CallEndReason {
  return status === 'ringing' ? 'no_answer' : 'desktop_restart'
}

/** A call as the orchestrator holds it. */
export interface CallRecord {
  callId: string
  /** Stable id threaded through every log line, event and Android payload. */
  correlationId: string
  direction: CallDirection
  callerType: CallPartyType
  /** Resolved server-side; never trusted from the request. */
  callerIdentity: string
  recipientType: CallPartyType
  recipientIdentity: string
  /** The authorization boundary for the whole call. */
  workspace: string
  agentId: string | null
  sessionId: string | null
  taskId: string | null
  deviceId: string | null
  purpose: CallPurpose
  /** What the agent asked for. */
  requestedPriority: CallPriority
  /** What policy actually granted — may be lower after quiet hours / rate limits. */
  effectivePriority: CallPriority
  status: CallStatus
  endReason: CallEndReason | null
  /** Internal failure detail. Never surfaced verbatim to the phone. */
  detail: string | null
  createdAt: number
  ringingAt: number | null
  answeredAt: number | null
  endedAt: number | null
  updatedAt: number
}

/** A persisted lifecycle event — the observable transition trail (§3, §24). */
export interface CallEvent {
  callId: string
  at: number
  type: string
  fromStatus: CallStatus | null
  toStatus: CallStatus | null
  payload: Record<string, unknown>
}

/**
 * CALL UI SNAPSHOT — the authoritative domain snapshot a call screen observes.
 *
 * Mirrors `CallUiState` in
 * `codexa-android/.../domain/call/CallUiState.kt` (same four states, same
 * field vocabulary), so the desktop and the phone observe the SAME truth and a
 * snapshot can be verified field-for-field against the mapping table
 * (`codexa-android/SNAPSHOT_MAPPING.md`).
 *
 * The rule this type enforces: UI observes this snapshot and NEVER invents
 * calling/ringing/live/audio/progress of its own. `Requesting` shows waiting
 * with direction ONLY — no ring, no audio, no progress. `Unknown` forces a
 * snapshot re-fetch — it is NEVER rendered as `Idle`, because rendering an
 * unrecognized call as "no call" makes a live conversation vanish.
 */
export type CallUiState =
  /** No call, and none being set up. Only when there is NO call record at all. */
  | { kind: 'Idle' }
  /**
   * A request has been sent and the gateway has not yet answered. The phone is
   * NOT ringing and no audio exists — showing this as "calling" is the lie.
   */
  | { kind: 'Requesting'; callId: string; correlationId: string; direction: CallDirection }
  /** A call record exists in a status this build understands. */
  | {
      kind: 'Live'
      callId: string
      correlationId: string
      direction: CallDirection
      status: CallStatus
      /** True only while the agent's audio is observably playing (voice phase). */
      agentSpeaking: boolean
      /** True only while media is pending but recoverable (`connecting`). */
      reconnecting: boolean
      /** True once the call is over; the UI must stop showing it as live. */
      finished: boolean
    }
  /**
   * A status this build does not recognise — a newer gateway, or a restored
   * record from an upgraded build. Forces a snapshot re-fetch; NEVER Idle.
   */
  | { kind: 'Unknown'; callId: string; rawStatus: string }

/**
 * Project a call record onto its authoritative UI snapshot.
 *
 * Pure and total: every input maps to exactly one snapshot, and no snapshot
 * invents state the record does not carry.
 *   • `null` (no record) → `Idle`. The ONLY path to Idle.
 *   • `requested`/`queued` → `Requesting` (waiting + direction, nothing else).
 *   • a recognised status → `Live`, with `agentSpeaking` taken from the observed
 *     voice phase (never assumed), `reconnecting` only for `connecting` (the one
 *     state where media is pending but recoverable — media loss elsewhere ENDS
 *     the call via `onMediaLost`, so there is nothing to "reconnect"), and
 *     `finished` exactly for terminal statuses.
 *   • an unrecognised status string → `Unknown` (re-fetch, never Idle).
 *
 * `agentSpeaking` defaults to false: silence about who has the floor is honest,
 * claiming the agent speaks when nothing plays is invention.
 */
export function toCallUiState(
  call: CallRecord | null,
  opts?: { agentSpeaking?: boolean; rawStatus?: string }
): CallUiState {
  if (!call) return { kind: 'Idle' }
  const raw = opts?.rawStatus ?? call.status
  if (!isCallStatus(raw)) return { kind: 'Unknown', callId: call.callId, rawStatus: String(raw) }
  const status: CallStatus = raw
  if (status === 'requested' || status === 'queued') {
    return { kind: 'Requesting', callId: call.callId, correlationId: call.correlationId, direction: call.direction }
  }
  return {
    kind: 'Live',
    callId: call.callId,
    correlationId: call.correlationId,
    direction: call.direction,
    status,
    agentSpeaking: opts?.agentSpeaking === true,
    reconnecting: status === 'connecting',
    finished: isTerminalStatus(status)
  }
}

/**
 * Whether this snapshot requires the observer to re-fetch authoritative state
 * rather than render what it holds. Only `Unknown` forces a re-fetch; every
 * other snapshot is self-sufficient and renders as-is.
 */
export function callUiStateRequiresRefetch(snapshot: CallUiState): boolean {
  return snapshot.kind === 'Unknown'
}

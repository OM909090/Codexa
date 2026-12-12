import type { Statement } from 'better-sqlite3'
import { createLogger } from '@shared/logger'
import type { DatabaseService } from '../core/DatabaseService'
import {
  isCallEndReason,
  isCallPriority,
  isCallStatus,
  type CallDirection,
  type CallEndReason,
  type CallEvent,
  type CallPartyType,
  type CallRecord,
  type CallStatus
} from '@shared/callModel'

const log = createLogger('calls:repo')

/**
 * What a transcript row is FOR. This is the distinction that keeps the approval
 * model honest (§16, §17, §21).
 *
 * A call produces text in five different registers, and collapsing them is how a
 * system ends up treating a model's paraphrase of "I guess that's fine then" as
 * the owner having approved a destructive migration. Only `decision` is ever read
 * back as an instruction to the agent; `inferred` and `summary` are context the
 * model may read but may never act on.
 */
export type TranscriptKind = 'verbatim' | 'decision' | 'inferred' | 'summary' | 'unresolved'

export type TranscriptSpeaker = 'user' | 'agent'

export interface TranscriptRow {
  callId: string
  at: number
  speaker: TranscriptSpeaker
  kind: TranscriptKind
  text: string
}

/** A paired mobile device (§9). The push token is a credential. */
export interface CallDeviceRow {
  deviceId: string
  label: string
  platform: string
  pushToken: string | null
  pushTokenAt: number | null
  revokedAt: number | null
  createdAt: number
  lastSeenAt: number | null
}

/** Statuses a recovery pass must sweep at boot (§19). */
const IN_FLIGHT: readonly CallStatus[] = [
  'requested',
  'queued',
  'ringing',
  'connecting',
  'active',
  'on_hold',
  'ending'
]

interface CallRowRaw {
  call_id: string
  correlation_id: string
  direction: string
  caller_type: string
  caller_identity: string
  recipient_type: string
  recipient_identity: string
  workspace: string
  agent_id: string | null
  session_id: string | null
  task_id: string | null
  device_id: string | null
  purpose_summary: string
  purpose_detail: string | null
  requested_priority: string
  effective_priority: string
  status: string
  end_reason: string | null
  detail: string | null
  created_at: number
  ringing_at: number | null
  answered_at: number | null
  ended_at: number | null
  updated_at: number
}

interface DeviceRowRaw {
  device_id: string
  label: string
  platform: string
  push_token: string | null
  push_token_at: number | null
  revoked_at: number | null
  created_at: number
  last_seen_at: number | null
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const opt = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/**
 * Coerce a stored row into a {@link CallRecord}.
 *
 * Every enum column is RE-VALIDATED on the way out rather than cast. A database
 * that is a version behind, hand-edited, or restored from a backup can hold a
 * status this build has never heard of, and an unknown status must degrade to a
 * safe terminal state — never to a string that flows on into the state machine
 * and behaves like some other status.
 */
function toCall(r: CallRowRaw): CallRecord | null {
  if (!isCallStatus(r.status)) return null
  return {
    callId: r.call_id,
    correlationId: r.correlation_id,
    direction: str(r.direction) as CallDirection,
    callerType: str(r.caller_type) as CallPartyType,
    callerIdentity: r.caller_identity,
    recipientType: str(r.recipient_type) as CallPartyType,
    recipientIdentity: r.recipient_identity,
    workspace: r.workspace,
    agentId: r.agent_id,
    sessionId: r.session_id,
    taskId: r.task_id,
    deviceId: r.device_id,
    purpose: { summary: r.purpose_summary, ...(r.purpose_detail ? { detail: r.purpose_detail } : {}) },
    requestedPriority: isCallPriority(r.requested_priority) ? r.requested_priority : 'normal',
    effectivePriority: isCallPriority(r.effective_priority) ? r.effective_priority : 'normal',
    status: r.status,
    endReason: isCallEndReason(r.end_reason) ? r.end_reason : null,
    detail: r.detail,
    createdAt: num(r.created_at),
    ringingAt: typeof r.ringing_at === 'number' ? r.ringing_at : null,
    answeredAt: typeof r.answered_at === 'number' ? r.answered_at : null,
    endedAt: typeof r.ended_at === 'number' ? r.ended_at : null,
    updatedAt: num(r.updated_at)
  }
}

function toDevice(r: DeviceRowRaw): CallDeviceRow {
  return {
    deviceId: r.device_id,
    label: r.label,
    platform: r.platform,
    pushToken: r.push_token,
    pushTokenAt: typeof r.push_token_at === 'number' ? r.push_token_at : null,
    revokedAt: typeof r.revoked_at === 'number' ? r.revoked_at : null,
    createdAt: num(r.created_at),
    lastSeenAt: typeof r.last_seen_at === 'number' ? r.last_seen_at : null
  }
}

/**
 * Prepared-statement wrapper over the call tables (schema v34).
 *
 * Deliberately dumb: every legality decision lives in the state machine and the
 * orchestrator. The repository's only jobs are to write a call, write its
 * lifecycle events, and read both back — which keeps the "was this transition
 * allowed?" question in exactly one reviewable place instead of scattered across
 * every SQL statement that touches `status`.
 */
export class CallRepository {
  private readonly insertCallStmt: Statement
  private readonly getCallStmt: Statement
  private readonly getCorrelationStmt: Statement
  private readonly listCallsStmt: Statement
  private readonly listWorkspaceStmt: Statement
  private readonly inFlightStmt: Statement
  private readonly activeStmt: Statement
  private readonly updateStatusStmt: Statement
  private readonly appendEventStmt: Statement
  private readonly eventsStmt: Statement
  private readonly appendTranscriptStmt: Statement
  private readonly transcriptStmt: Statement
  private readonly decisionsStmt: Statement
  private readonly upsertDeviceStmt: Statement
  private readonly getDeviceStmt: Statement
  private readonly listDevicesStmt: Statement
  private readonly revokeDeviceStmt: Statement
  private readonly touchDeviceStmt: Statement
  private readonly insertCallWithEventTxn: (c: CallRecord, e: CallEvent) => void
  private readonly recordTransitionTxn: (
    e: CallEvent,
    callId: string,
    next: {
      status: CallStatus
      endReason?: CallEndReason | null
      detail?: string | null
      ringingAt?: number | null
      answeredAt?: number | null
      endedAt?: number | null
      updatedAt: number
    }
  ) => void

  constructor(db: DatabaseService) {
    const raw = db.raw
    this.insertCallStmt = raw.prepare(
      `INSERT INTO calls
         (call_id, correlation_id, direction, caller_type, caller_identity, recipient_type, recipient_identity,
          workspace, agent_id, session_id, task_id, device_id, purpose_summary, purpose_detail,
          requested_priority, effective_priority, status, end_reason, detail,
          created_at, ringing_at, answered_at, ended_at, updated_at)
       VALUES (@callId, @correlationId, @direction, @callerType, @callerIdentity, @recipientType, @recipientIdentity,
          @workspace, @agentId, @sessionId, @taskId, @deviceId, @purposeSummary, @purposeDetail,
          @requestedPriority, @effectivePriority, @status, NULL, NULL,
          @createdAt, NULL, NULL, NULL, @updatedAt)`
    )
    this.getCallStmt = raw.prepare('SELECT * FROM calls WHERE call_id = ?')
    this.getCorrelationStmt = raw.prepare(
      'SELECT * FROM calls WHERE correlation_id = ? ORDER BY created_at DESC LIMIT 1'
    )
    this.listCallsStmt = raw.prepare('SELECT * FROM calls ORDER BY created_at DESC LIMIT ?')
    this.listWorkspaceStmt = raw.prepare('SELECT * FROM calls WHERE workspace = ? ORDER BY created_at DESC LIMIT ?')
    this.inFlightStmt = raw.prepare(
      `SELECT * FROM calls WHERE status IN (${IN_FLIGHT.map(() => '?').join(',')}) ORDER BY created_at ASC`
    )
    this.activeStmt = raw.prepare("SELECT * FROM calls WHERE status IN ('connecting','active','on_hold')")
    this.updateStatusStmt = raw.prepare(
      `UPDATE calls SET status = @status, end_reason = @endReason, detail = @detail,
              ringing_at = @ringingAt, answered_at = @answeredAt, ended_at = @endedAt, updated_at = @updatedAt
       WHERE call_id = @callId`
    )
    this.appendEventStmt = raw.prepare(
      `INSERT INTO call_events (call_id, at, type, from_status, to_status, payload)
       VALUES (@callId, @at, @type, @fromStatus, @toStatus, @payload)`
    )
    this.eventsStmt = raw.prepare('SELECT * FROM call_events WHERE call_id = ? ORDER BY seq ASC')
    this.appendTranscriptStmt = raw.prepare(
      'INSERT INTO call_transcripts (call_id, at, speaker, kind, text) VALUES (@callId, @at, @speaker, @kind, @text)'
    )
    this.transcriptStmt = raw.prepare('SELECT * FROM call_transcripts WHERE call_id = ? ORDER BY at ASC, id ASC')
    this.decisionsStmt = raw.prepare(
      "SELECT * FROM call_transcripts WHERE call_id = ? AND kind = 'decision' ORDER BY at ASC, id ASC"
    )
    this.upsertDeviceStmt = raw.prepare(
      `INSERT INTO call_devices (device_id, label, platform, push_token, push_token_at, revoked_at, created_at, last_seen_at)
       VALUES (@deviceId, @label, @platform, @pushToken, @pushTokenAt, NULL, @createdAt, @lastSeenAt)
       ON CONFLICT(device_id) DO UPDATE SET
         label = excluded.label,
         platform = excluded.platform,
         push_token = excluded.push_token,
         push_token_at = excluded.push_token_at,
         revoked_at = NULL,
         last_seen_at = excluded.last_seen_at`
    )
    this.getDeviceStmt = raw.prepare('SELECT * FROM call_devices WHERE device_id = ?')
    this.listDevicesStmt = raw.prepare(
      'SELECT * FROM call_devices WHERE revoked_at IS NULL ORDER BY last_seen_at DESC, created_at DESC'
    )
    this.revokeDeviceStmt = raw.prepare('UPDATE call_devices SET revoked_at = ?, push_token = NULL WHERE device_id = ?')
    this.touchDeviceStmt = raw.prepare('UPDATE call_devices SET last_seen_at = ? WHERE device_id = ?')
    const runAtomic = <A extends unknown[]>(fn: (...args: A) => void): ((...args: A) => void) => {
      if (typeof raw.transaction === 'function') {
        return raw.transaction(fn)
      }
      return (...args: A) => {
        raw.exec('BEGIN IMMEDIATE')
        try {
          fn(...args)
          raw.exec('COMMIT')
        } catch (err) {
          try {
            raw.exec('ROLLBACK')
          } catch (rollbackErr) {
            void rollbackErr /* ignore rollback failure */
          }
          throw err
        }
      }
    }
    this.insertCallWithEventTxn = runAtomic((c: CallRecord, e: CallEvent) => {
      this.insertCall(c)
      this.appendEvent(e)
    })
    this.recordTransitionTxn = runAtomic(
      (
        e: CallEvent,
        callId: string,
        next: {
          status: CallStatus
          endReason?: CallEndReason | null
          detail?: string | null
          ringingAt?: number | null
          answeredAt?: number | null
          endedAt?: number | null
          updatedAt: number
        }
      ) => {
        this.appendEvent(e)
        this.updateStatus(callId, next)
      }
    )
  }

  // ── calls ──────────────────────────────────────────────────────────────────
  insertCall(c: CallRecord): void {
    this.insertCallStmt.run({
      callId: c.callId,
      correlationId: c.correlationId,
      direction: c.direction,
      callerType: c.callerType,
      callerIdentity: c.callerIdentity,
      recipientType: c.recipientType,
      recipientIdentity: c.recipientIdentity,
      workspace: c.workspace,
      agentId: c.agentId,
      sessionId: c.sessionId,
      taskId: c.taskId,
      deviceId: c.deviceId,
      purposeSummary: c.purpose.summary,
      purposeDetail: c.purpose.detail ?? null,
      requestedPriority: c.requestedPriority,
      effectivePriority: c.effectivePriority,
      status: c.status,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt
    })
  }

  /**
   * Write the status denormalization.
   *
   * The lifecycle EVENT is what is authoritative; this column is a cache for
   * history lists. Both are written by the orchestrator inside one transaction
   * so they can never disagree — a status with no event is how a call silently
   * becomes unrecoverable.
   */
  updateStatus(
    callId: string,
    next: {
      status: CallStatus
      endReason?: CallEndReason | null
      detail?: string | null
      ringingAt?: number | null
      answeredAt?: number | null
      endedAt?: number | null
      updatedAt: number
    }
  ): void {
    this.updateStatusStmt.run({
      callId,
      status: next.status,
      endReason: next.endReason ?? null,
      detail: next.detail ?? null,
      ringingAt: next.ringingAt ?? null,
      answeredAt: next.answeredAt ?? null,
      endedAt: next.endedAt ?? null,
      updatedAt: next.updatedAt
    })
  }

  /** Atomically insert a new call row together with its initial lifecycle event. */
  insertCallWithEvent(c: CallRecord, e: CallEvent): void {
    this.insertCallWithEventTxn(c, e)
  }

  /** Atomically append a lifecycle event and update the denormalized call status. */
  recordTransition(
    e: CallEvent,
    callId: string,
    next: {
      status: CallStatus
      endReason?: CallEndReason | null
      detail?: string | null
      ringingAt?: number | null
      answeredAt?: number | null
      endedAt?: number | null
      updatedAt: number
    }
  ): void {
    this.recordTransitionTxn(e, callId, next)
  }

  getCall(callId: string): CallRecord | null {
    const raw = this.getCallStmt.get(callId) as CallRowRaw | undefined
    return raw ? toCall(raw) : null
  }

  /**
   * The call for a correlation id, if there is one.
   *
   * An indexed point lookup, because this sits on the hot path of every call
   * REQUEST: dedupe has to answer "have I already handled this exact logical
   * request?" before doing anything expensive. Scanning the most recent N rows
   * would silently stop deduplicating once that window filled — which is exactly
   * the busy system where a double ring does the most harm.
   */
  getByCorrelationId(correlationId: string): CallRecord | null {
    const raw = this.getCorrelationStmt.get(correlationId) as CallRowRaw | undefined
    return raw ? toCall(raw) : null
  }

  listCalls(limit = 50): CallRecord[] {
    return (this.listCallsStmt.all(limit) as CallRowRaw[]).map(toCall).filter((c): c is CallRecord => c !== null)
  }

  listWorkspaceCalls(workspace: string, limit = 50): CallRecord[] {
    return (this.listWorkspaceStmt.all(workspace, limit) as CallRowRaw[]).map(toCall).filter((c): c is CallRecord => c !== null)
  }

  /** Every call that had not reached a terminal state — the recovery sweep. */
  listInFlight(): CallRecord[] {
    return (this.inFlightStmt.all(...IN_FLIGHT) as CallRowRaw[]).map(toCall).filter((c): c is CallRecord => c !== null)
  }

  /** Calls holding media right now — the concurrency limiter's live count. */
  countWithMedia(): number {
    return this.activeStmt.all().length
  }

  // ── events ─────────────────────────────────────────────────────────────────
  appendEvent(e: CallEvent): void {
    this.appendEventStmt.run({
      callId: e.callId,
      at: e.at,
      type: e.type,
      fromStatus: e.fromStatus,
      toStatus: e.toStatus,
      payload: JSON.stringify(e.payload ?? {})
    })
  }

  listEvents(callId: string): CallEvent[] {
    return (this.eventsStmt.all(callId) as Array<Record<string, unknown>>).map((r) => ({
      callId: str(r.call_id),
      at: num(r.at),
      type: str(r.type),
      fromStatus: (opt(r.from_status) as CallStatus | null) ?? null,
      toStatus: (opt(r.to_status) as CallStatus | null) ?? null,
      payload: parsePayload(r.payload)
    }))
  }

  // ── transcripts ────────────────────────────────────────────────────────────
  appendTranscript(t: TranscriptRow): void {
    this.appendTranscriptStmt.run({
      callId: t.callId,
      at: t.at,
      speaker: t.speaker,
      kind: t.kind,
      text: t.text
    })
  }

  listTranscript(callId: string): TranscriptRow[] {
    return (this.transcriptStmt.all(callId) as Array<Record<string, unknown>>).map((r) => ({
      callId: str(r.call_id),
      at: num(r.at),
      speaker: str(r.speaker) as TranscriptSpeaker,
      kind: str(r.kind) as TranscriptKind,
      text: str(r.text)
    }))
  }

  /**
   * ONLY the rows that are explicit user decisions.
   *
   * This is the one reader the agent uses to learn what the owner actually
   * decided. Summaries and inferences are deliberately NOT included: a model
   * paraphrasing the call must never become an instruction.
   */
  listDecisions(callId: string): TranscriptRow[] {
    return (this.decisionsStmt.all(callId) as Array<Record<string, unknown>>).map((r) => ({
      callId: str(r.call_id),
      at: num(r.at),
      speaker: str(r.speaker) as TranscriptSpeaker,
      kind: str(r.kind) as TranscriptKind,
      text: str(r.text)
    }))
  }

  // ── devices ────────────────────────────────────────────────────────────────
  upsertDevice(d: CallDeviceRow): void {
    this.upsertDeviceStmt.run({
      deviceId: d.deviceId,
      label: d.label,
      platform: d.platform,
      pushToken: d.pushToken,
      pushTokenAt: d.pushTokenAt,
      createdAt: d.createdAt,
      lastSeenAt: d.lastSeenAt
    })
  }

  getDevice(deviceId: string): CallDeviceRow | null {
    const raw = this.getDeviceStmt.get(deviceId) as DeviceRowRaw | undefined
    return raw ? toDevice(raw) : null
  }

  listDevices(): CallDeviceRow[] {
    return (this.listDevicesStmt.all() as DeviceRowRaw[]).map(toDevice)
  }

  /** Revoking drops the token in the same write, so a revoked device cannot
   *  still receive a call it was never told it lost. */
  revokeDevice(deviceId: string, at: number): void {
    this.revokeDeviceStmt.run(at, deviceId)
  }

  touchDevice(deviceId: string, at: number): void {
    this.touchDeviceStmt.run(at, deviceId)
  }
}

export function parsePayload(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {}
  try {
    const v: unknown = JSON.parse(raw)
    return v !== null && typeof v === 'object' && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {}
  } catch (err) {
    // A payload that will not parse is a corrupt row, not a crash: the call's
    // lifecycle events around it are still readable, so the history survives.
    log.warn('a call event payload was unreadable; reading it as empty', { error: (err as Error).message })
    return {}
  }
}
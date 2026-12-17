import crypto from 'node:crypto'
import { createLogger } from '@shared/logger'
import {
  WA_RELAY_TERMINAL,
  type WaInstruction,
  type WaMasterEventKind,
  type WaMasterOverview,
  type WaMasterSnapshot,
  type WaRelay,
  type WaRelayStatus,
  type WaRelayTaskType,
  type WaTaskKind,
  type WaTaskStatus,
  type WaWorker,
  type WaWorkerDecision,
  type WaWorkerDetail,
  type WaWorkerKind,
  type WaWorkerTask
} from '@shared/waMaster'
import type { IEventBus } from '../../../contracts'
import type { WhatsAppMasterRepository } from '../../../db/repositories/WhatsAppMasterRepository'
import {
  preview,
  relayApprovalReason,
  relayIdempotencyKey,
  renderWorkerDirectives,
  sendHash,
  withActiveFlags,
  workerIdFor
} from './policies'

const log = createLogger('whatsapp:master')

const GLOBAL_SCOPE = 'global'
const workerScope = (jid: string): string => `worker:${jid}`
const OPEN_TASK: WaTaskStatus[] = ['pending', 'running', 'awaiting_approval']
/** Consecutive failed turns after which a worker reads as `failed`, not `degraded`. */
const FAIL_STREAK = 3

export interface AdmitRelayInput {
  fromWorkspace: string
  fromSession?: string
  fromTaskId?: string
  requestedBy?: string
  recipientJid?: string
  recipientName?: string
  taskType?: WaRelayTaskType
  instruction: string
  context?: string
  files?: Array<{ name: string; path?: string }>
  priority?: 'low' | 'normal' | 'high'
  commId?: string
  idempotencyKey?: string
  approvalPolicy?: 'sensitive' | 'always' | 'never'
  targetSessionId?: string
}

/**
 * The WhatsApp MASTER: durable registry and control plane of the per-chat
 * personal workers, the versioned instruction hierarchy, master-assigned tasks,
 * held replies awaiting the owner, workspace relay envelopes and the activity
 * timeline. It owns STATE and RULES; transport (sending, running turns) stays
 * in the bridge, which calls in here at every lifecycle point.
 *
 * Everything is persisted through {@link WhatsAppMasterRepository}, so a worker,
 * its instructions and its open tasks are identical after an app restart.
 */
export class WhatsAppMasterService {
  private readonly now: () => number
  private notifyTimer: ReturnType<typeof setTimeout> | null = null
  private pendingNotify: { kind: string; workerJid?: string; relayId?: string } | null = null

  constructor(
    private readonly repo: WhatsAppMasterRepository,
    private readonly deps: { bus?: IEventBus; now?: () => number } = {}
  ) {
    this.now = deps.now ?? Date.now
  }

  // ── change notification ───────────────────────────────────────────────────
  private changed(kind: string, refs: { workerJid?: string; relayId?: string } = {}): void {
    const bus = this.deps.bus
    if (!bus) return
    this.pendingNotify = { kind, ...refs }
    if (this.notifyTimer) return
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null
      const p = this.pendingNotify
      this.pendingNotify = null
      if (p) bus.emit('whatsapp:master', { at: this.now(), ...p })
    }, 250)
    this.notifyTimer.unref?.()
  }

  record(kind: WaMasterEventKind, detail: string, refs: { workerJid?: string; relayId?: string; taskId?: string } = {}): void {
    try {
      this.repo.insertEvent({ at: this.now(), kind, detail: detail.slice(0, 500), ...refs })
    } catch (err) {
      log.warn('master event persist failed', kind, err)
    }
    this.changed(kind, refs)
  }

  // ── workers ───────────────────────────────────────────────────────────────
  /**
   * Resolve the ONE worker for a chat, creating it on first contact. Atomic: a
   * burst of concurrent first messages yields a single worker (UNIQUE jid), and
   * only the creating call reports `created`.
   */
  ensureWorker(jid: string, info: { kind: WaWorkerKind; name?: string; paused?: boolean }): { worker: WaWorker; created: boolean } {
    const now = this.now()
    const name = (info.name ?? '').trim()
    const res = this.repo.ensureWorker({ id: workerIdFor(jid), jid, kind: info.kind, displayName: name, now })
    if (res.created) {
      this.record('worker_created', `${info.kind === 'group' ? 'Group' : 'Contact'} worker created for ${name || jid}`, { workerJid: jid })
      log.info('worker created', { kind: info.kind })
      const patched = this.repo.patchWorker(
        jid,
        { status: info.paused ? 'paused' : 'hydrating', statusDetail: info.paused ? 'paused by owner' : 'loading history' },
        now
      )
      return { worker: patched ?? res.worker, created: true }
    }
    let worker = res.worker
    if (name && name !== worker.displayName && !/^[+\d\s().-]+$/.test(name)) {
      worker = this.repo.patchWorker(jid, { displayName: name }, now) ?? worker
    }
    return { worker, created: false }
  }

  getWorker(jid: string): WaWorker | null {
    return this.repo.getWorker(jid)
  }

  listWorkers(): WaWorker[] {
    return this.repo.listWorkers()
  }

  /** Record how much of the complete archive backs this worker. */
  markHydrated(jid: string, historyMessages: number): WaWorker | null {
    const w = this.repo.getWorker(jid)
    if (!w) return null
    const now = this.now()
    const status = w.paused ? 'paused' : w.status === 'hydrating' || w.status === 'initializing' ? 'ready' : w.status
    const next = this.repo.patchWorker(
      jid,
      { historyMessages: Math.max(0, Math.floor(historyMessages)), hydratedAt: now, status, statusDetail: status === 'ready' ? '' : w.statusDetail },
      now
    )
    if (w.status === 'hydrating' || w.status === 'initializing') {
      this.record('worker_hydrated', `History attached: ${historyMessages} archived message(s)`, { workerJid: jid })
    }
    return next
  }

  /** A turn starts on this worker. */
  beginTurn(jid: string, input: { agentTaskId: string; inbound: string; at?: number; source: 'contact' | 'owner' | 'master' | 'relay' }): void {
    const now = this.now()
    const w = this.repo.getWorker(jid)
    if (!w) return
    this.repo.patchWorker(
      jid,
      {
        status: 'processing',
        statusDetail: input.source === 'contact' ? 'answering a message' : `running a ${input.source} task`,
        currentTaskId: input.agentTaskId,
        lastActiveAt: now,
        ...(input.source === 'contact' ? { lastInboundAt: input.at ?? now, lastInboundText: preview(input.inbound) ?? null } : {}),
        globalVersionSeen: this.globalVersion()
      },
      now
    )
    if (input.source === 'contact') this.record('message_received', preview(input.inbound, 120) ?? '(media)', { workerJid: jid })
  }

  /** A turn on this worker finished (delivered, silent, held, or failed). */
  endTurn(jid: string, input: { decision: WaWorkerDecision; response?: string; error?: string }): void {
    const now = this.now()
    const w = this.repo.getWorker(jid)
    if (!w) return
    const ok = input.decision !== 'error'
    this.repo.countTurn(jid, ok, now, input.error)
    const after = this.repo.getWorker(jid) ?? w
    const status = w.paused
      ? 'paused'
      : input.decision === 'held'
        ? 'waiting_approval'
        : ok
          ? 'ready'
          : after.consecutiveErrors >= FAIL_STREAK
            ? 'failed'
            : 'degraded'
    this.repo.patchWorker(
      jid,
      {
        status,
        statusDetail: ok ? (input.decision === 'held' ? 'reply held for approval' : '') : preview(input.error, 160) ?? 'turn failed',
        currentTaskId: null,
        lastActiveAt: now,
        lastDecision: input.decision,
        ...(input.decision === 'replied' && input.response ? { lastResponse: preview(input.response) ?? null, lastOutboundAt: now } : {})
      },
      now
    )
    if (input.decision === 'replied') this.record('response_generated', preview(input.response, 120) ?? '', { workerJid: jid })
    else if (input.decision === 'silent') this.record('response_silent', 'Chose not to reply (NO_REPLY)', { workerJid: jid })
    else if (input.decision === 'error') {
      this.record(status === 'failed' ? 'worker_failed' : 'task_failed', preview(input.error, 200) ?? 'turn failed', { workerJid: jid })
    }
    if (ok && (w.status === 'failed' || w.status === 'degraded' || w.status === 'recovering')) {
      this.record('worker_recovered', 'Worker answered successfully again', { workerJid: jid })
    }
  }

  /** A message reached the worker but a gate held the reply (allowlist, pause,
   *  auto-reply off, owner takeover). Not a turn; recorded so the dashboard can
   *  show WHY the contact got no answer. */
  noteSkipped(jid: string, reason: string, inbound?: string): void {
    const now = this.now()
    const w = this.repo.getWorker(jid)
    if (!w) return
    this.repo.patchWorker(
      jid,
      {
        lastDecision: 'skipped',
        statusDetail: `not answered: ${reason}`,
        lastActiveAt: now,
        ...(inbound ? { lastInboundAt: now, lastInboundText: preview(inbound) ?? null } : {}),
        ...(w.status === 'hydrating' || w.status === 'initializing' ? { status: w.paused ? 'paused' : 'ready' } : {})
      },
      now
    )
    this.changed('worker_skipped', { workerJid: jid })
  }

  /** An owner-authorized task turn (master task / relay) left the worker. */
  finishOwnerTask(jid: string, error?: string): void {
    const now = this.now()
    const w = this.repo.getWorker(jid)
    if (!w) return
    if (error) this.repo.countTurn(jid, false, now, error)
    this.repo.patchWorker(
      jid,
      {
        status: w.paused ? 'paused' : error ? 'degraded' : 'ready',
        statusDetail: error ? preview(error, 160) ?? 'task failed' : '',
        currentTaskId: null,
        lastActiveAt: now
      },
      now
    )
    this.changed('task', { workerJid: jid })
  }

  /** A worker could not run at all (watchdog, quarantine, crash). */
  markFailed(jid: string, reason: string): void {
    const now = this.now()
    if (!this.repo.getWorker(jid)) return
    this.repo.countTurn(jid, false, now, reason)
    this.repo.patchWorker(jid, { status: 'failed', statusDetail: preview(reason, 160) ?? 'failed', currentTaskId: null }, now)
    this.record('worker_failed', reason, { workerJid: jid })
  }

  setPaused(jid: string, paused: boolean, by: string): WaWorker | null {
    const now = this.now()
    const w = this.repo.getWorker(jid)
    if (!w) return null
    if (w.paused === paused) return w
    const next = this.repo.patchWorker(
      jid,
      { paused, status: paused ? 'paused' : 'ready', statusDetail: paused ? `paused by ${by}` : '' },
      now
    )
    this.record(paused ? 'worker_paused' : 'worker_resumed', `${paused ? 'Paused' : 'Resumed'} by ${by}`, { workerJid: jid })
    return next
  }

  /** Mark a worker as being restarted (its session is reset by the bridge). */
  beginRestart(jid: string, by: string): WaWorker | null {
    const now = this.now()
    if (!this.repo.getWorker(jid)) return null
    this.record('worker_restarted', `Safe restart requested by ${by} — conversation session reset, archive kept`, { workerJid: jid })
    return this.repo.patchWorker(jid, { status: 'recovering', statusDetail: 'restarting', currentTaskId: null }, now)
  }

  finishRestart(jid: string, historyMessages: number): WaWorker | null {
    const now = this.now()
    const w = this.repo.getWorker(jid)
    if (!w) return null
    return this.repo.patchWorker(
      jid,
      { status: w.paused ? 'paused' : 'ready', statusDetail: '', historyMessages, hydratedAt: now, lastError: null },
      now
    )
  }

  forgetWorker(jid: string): void {
    this.repo.deleteWorker(jid)
    this.changed('worker_forgotten', { workerJid: jid })
  }

  // ── instructions ──────────────────────────────────────────────────────────
  addInstruction(
    scope: { kind: 'global' } | { kind: 'worker'; jid: string },
    text: string,
    by: { author?: 'owner' | 'master'; origin?: string } = {}
  ): WaInstruction {
    const body = text.replace(/\s+\n/g, '\n').trim().slice(0, 2_000)
    if (!body) throw new Error('Instruction text is empty.')
    if (scope.kind === 'worker' && !this.repo.getWorker(scope.jid)) throw new Error('No worker exists for that chat yet.')
    const row = this.repo.appendInstruction({
      id: `ins_${crypto.randomUUID()}`,
      scopeKey: scope.kind === 'global' ? GLOBAL_SCOPE : workerScope(scope.jid),
      action: 'add',
      text: body,
      author: by.author ?? 'owner',
      origin: by.origin ?? 'ui',
      now: this.now()
    })
    this.record(
      'instruction_added',
      `${scope.kind === 'global' ? `Global v${row.version}` : `Chat v${row.version}`}: ${preview(body, 140) ?? ''}`,
      scope.kind === 'worker' ? { workerJid: scope.jid } : {}
    )
    return { ...row, active: true }
  }

  revokeInstruction(id: string, by: { author?: 'owner' | 'master'; origin?: string } = {}): WaInstruction | null {
    const target = this.repo.getInstruction(id)
    if (!target || target.action !== 'add') return null
    const scopeKey = target.scope === 'global' ? GLOBAL_SCOPE : workerScope(target.workerJid ?? '')
    const already = this.repo.listInstructions(scopeKey).some((r) => r.action === 'revoke' && r.targetId === id)
    if (already) return null
    const row = this.repo.appendInstruction({
      id: `ins_${crypto.randomUUID()}`,
      scopeKey,
      action: 'revoke',
      targetId: id,
      text: target.text,
      author: by.author ?? 'owner',
      origin: by.origin ?? 'ui',
      now: this.now()
    })
    this.record(
      'instruction_revoked',
      `${target.scope === 'global' ? 'Global' : 'Chat'} v${row.version} revoked v${target.version}`,
      target.workerJid ? { workerJid: target.workerJid } : {}
    )
    return row
  }

  /** The full change log of a scope (adds flagged active/retired), newest first. */
  instructions(scope: { kind: 'global' } | { kind: 'worker'; jid: string }): WaInstruction[] {
    const key = scope.kind === 'global' ? GLOBAL_SCOPE : workerScope(scope.jid)
    return withActiveFlags(this.repo.listInstructions(key)).reverse()
  }

  activeInstructions(scope: { kind: 'global' } | { kind: 'worker'; jid: string }): WaInstruction[] {
    return this.instructions(scope)
      .filter((i) => i.action === 'add' && i.active)
      .reverse()
  }

  globalVersion(): number {
    return this.repo.scopeVersion(GLOBAL_SCOPE)
  }

  workerVersion(jid: string): number {
    return this.repo.scopeVersion(workerScope(jid))
  }

  /**
   * The directive block the worker's next turn receives: active global
   * directives + this worker's own. Open TASKS are deliberately NOT included —
   * a task is executed by its own task turn; repeating it in a contact turn
   * would let the worker do it twice.
   */
  directivesFor(jid: string, ownerName: string): { text: string; globalVersion: number; workerVersion: number } {
    const globalVersion = this.globalVersion()
    const workerVersion = this.workerVersion(jid)
    const text = renderWorkerDirectives({
      ownerName,
      global: this.activeInstructions({ kind: 'global' }),
      worker: this.activeInstructions({ kind: 'worker', jid }),
      globalVersion,
      workerVersion
    })
    return { text, globalVersion, workerVersion }
  }

  // ── tasks ─────────────────────────────────────────────────────────────────
  createTask(
    jid: string,
    input: {
      kind?: WaTaskKind
      instruction: string
      origin?: string
      relayId?: string
      priority?: 'low' | 'normal' | 'high'
      status?: WaTaskStatus
      result?: string
      approvalReason?: string
    }
  ): WaWorkerTask {
    if (!this.repo.getWorker(jid)) throw new Error('No worker exists for that chat.')
    const now = this.now()
    const task = this.repo.insertTask({
      id: `tsk_${crypto.randomUUID()}`,
      workerJid: jid,
      ...(input.relayId ? { relayId: input.relayId } : {}),
      kind: input.kind ?? 'message',
      instruction: input.instruction.trim().slice(0, 4_000),
      status: input.status ?? 'pending',
      priority: input.priority ?? 'normal',
      origin: input.origin ?? 'master',
      createdAt: now,
      updatedAt: now,
      ...(input.result ? { result: input.result } : {}),
      ...(input.approvalReason ? { approvalReason: input.approvalReason } : {})
    })
    this.record(
      task.status === 'awaiting_approval' ? 'approval_requested' : 'task_assigned',
      `${task.kind}: ${preview(task.instruction, 140) ?? ''}`,
      { workerJid: jid, taskId: task.id, ...(input.relayId ? { relayId: input.relayId } : {}) }
    )
    return task
  }

  updateTask(
    id: string,
    patch: { status?: WaTaskStatus; result?: string; error?: string; agentTaskId?: string; instruction?: string }
  ): WaWorkerTask | null {
    const now = this.now()
    const before = this.repo.getTask(id)
    if (!before) return null
    const terminal = patch.status === 'completed' || patch.status === 'failed' || patch.status === 'cancelled'
    const next = this.repo.patchTask(
      id,
      {
        ...(patch.status ? { status: patch.status } : {}),
        ...(patch.status === 'running' && !before.startedAt ? { startedAt: now } : {}),
        ...(terminal ? { finishedAt: now } : {}),
        ...(patch.result !== undefined ? { result: patch.result.slice(0, 4_000) } : {}),
        ...(patch.error !== undefined ? { error: patch.error.slice(0, 1_000) } : {}),
        ...(patch.agentTaskId ? { agentTaskId: patch.agentTaskId } : {}),
        ...(patch.instruction ? { instruction: patch.instruction.slice(0, 4_000) } : {})
      },
      now
    )
    if (patch.status && patch.status !== before.status) {
      const kind: WaMasterEventKind | null =
        patch.status === 'completed'
          ? 'task_completed'
          : patch.status === 'failed'
            ? 'task_failed'
            : patch.status === 'cancelled'
              ? 'task_cancelled'
              : null
      if (kind) {
        this.record(kind, preview(patch.result ?? patch.error ?? before.instruction, 160) ?? '', {
          workerJid: before.workerJid,
          taskId: id,
          ...(before.relayId ? { relayId: before.relayId } : {})
        })
      } else this.changed('task', { workerJid: before.workerJid })
    }
    return next
  }

  getTask(id: string): WaWorkerTask | null {
    return this.repo.getTask(id)
  }

  listTasks(filter: { workerJid?: string; statuses?: WaTaskStatus[]; limit?: number } = {}): WaWorkerTask[] {
    return this.repo.listTasks(filter)
  }

  /** Tasks left `running` by a previous app run can never complete: fail them
   *  honestly on boot instead of showing them as in progress forever. */
  recoverInterrupted(): number {
    const stale = this.repo.listTasks({ statuses: ['running'], limit: 500 })
    for (const t of stale) this.updateTask(t.id, { status: 'failed', error: 'interrupted by an app restart before it finished' })
    for (const w of this.repo.listWorkers()) {
      if (w.status === 'processing' || w.status === 'recovering' || w.status === 'initializing' || w.status === 'hydrating') {
        this.repo.patchWorker(w.jid, { status: w.paused ? 'paused' : 'ready', statusDetail: '', currentTaskId: null }, this.now())
      }
    }
    for (const r of this.repo.listRelays(500, ['processing', 'assigned', 'routed', 'accepted', 'created'])) {
      this.updateRelay(r.id, 'failed', { error: 'interrupted by an app restart before it finished' })
    }
    return stale.length
  }

  // ── held replies (approval gate) ─────────────────────────────────────────
  holdReply(jid: string, input: { inbound: string; draft: string; reason: string }): WaWorkerTask {
    const task = this.createTask(jid, {
      kind: 'held_reply',
      instruction: input.inbound || '(no text)',
      result: input.draft,
      status: 'awaiting_approval',
      origin: 'worker',
      approvalReason: input.reason,
      priority: 'high'
    })
    this.repo.patchWorker(jid, { status: 'waiting_approval', statusDetail: `reply held: ${input.reason}` }, this.now())
    return task
  }

  pendingApprovals(): WaWorkerTask[] {
    return this.repo.listTasks({ statuses: ['awaiting_approval'], limit: 200 })
  }

  /** Resolve a held reply. Returns the task; the caller performs the send. */
  resolveApproval(taskId: string, approve: boolean, by: string): WaWorkerTask | null {
    const t = this.repo.getTask(taskId)
    if (!t || t.status !== 'awaiting_approval') return null
    const next = this.updateTask(taskId, approve ? { status: 'running' } : { status: 'cancelled', error: `rejected by ${by}` })
    this.record('approval_resolved', `${approve ? 'Approved' : 'Rejected'} by ${by}`, { workerJid: t.workerJid, taskId })
    const w = this.repo.getWorker(t.workerJid)
    if (w && w.status === 'waiting_approval' && this.repo.listTasks({ workerJid: t.workerJid, statuses: ['awaiting_approval'] }).length === 0) {
      this.repo.patchWorker(t.workerJid, { status: w.paused ? 'paused' : 'ready', statusDetail: '' }, this.now())
    }
    return next
  }

  // ── relays ────────────────────────────────────────────────────────────────
  /**
   * Persist a workspace → WhatsApp request. A retry with the same idempotency
   * key returns the EXISTING relay (`duplicate: true`) so callers never run (or
   * send) it twice.
   */
  admitRelay(input: AdmitRelayInput): { relay: WaRelay; duplicate: boolean } {
    const now = this.now()
    const instruction = input.instruction.trim().slice(0, 4_000)
    const taskType = input.taskType ?? 'message'
    const key = relayIdempotencyKey({
      fromWorkspace: input.fromWorkspace,
      ...(input.fromTaskId ? { fromTaskId: input.fromTaskId } : {}),
      recipient: input.recipientJid ?? input.recipientName ?? '',
      instruction: `${instruction}\n${(input.files ?? []).map((f) => f.name).join(',')}`,
      taskType,
      now,
      ...(input.idempotencyKey ? { explicitKey: input.idempotencyKey } : {})
    })
    const approvalReason = relayApprovalReason(instruction, input.approvalPolicy ?? 'sensitive')
    const { relay, created } = this.repo.insertRelay({
      id: `rly_${crypto.randomUUID()}`,
      idempotencyKey: key,
      fromWorkspace: input.fromWorkspace,
      ...(input.fromSession ? { fromSession: input.fromSession } : {}),
      ...(input.fromTaskId ? { fromTaskId: input.fromTaskId } : {}),
      requestedBy: input.requestedBy ?? 'owner',
      ...(input.recipientJid ? { recipientJid: input.recipientJid } : {}),
      ...(input.recipientName ? { recipientName: input.recipientName } : {}),
      taskType,
      instruction,
      context: (input.context ?? '').slice(0, 4_000),
      files: (input.files ?? []).slice(0, 10),
      priority: input.priority ?? 'normal',
      requiresApproval: Boolean(approvalReason),
      ...(approvalReason ? { approvalReason } : {}),
      status: 'created',
      createdAt: now,
      updatedAt: now,
      ...(input.targetSessionId ? { targetSessionId: input.targetSessionId } : {}),
      sends: []
    })
    if (!created) {
      this.record('relay_duplicate', `Duplicate of relay ${relay.id} (${relay.status}) — not run again`, { relayId: relay.id })
      return { relay, duplicate: true }
    }
    const accepted = this.repo.patchRelay(relay.id, { status: 'accepted', ...(input.commId ? { commId: input.commId } : {}) }, now) ?? relay
    this.record('relay_received', `From ${input.fromWorkspace}: ${preview(instruction, 140) ?? ''}`, { relayId: relay.id })
    return { relay: accepted, duplicate: false }
  }

  updateRelay(
    id: string,
    status: WaRelayStatus,
    patch: {
      recipientJid?: string
      recipientName?: string
      workerId?: string
      route?: 'worker' | 'master'
      agentTaskId?: string
      commId?: string
      result?: string
      error?: string
    } = {}
  ): WaRelay | null {
    const before = this.repo.getRelay(id)
    if (!before) return null
    // A terminal relay never moves again (a late event must not reopen it).
    if (WA_RELAY_TERMINAL.includes(before.status) && before.status !== status) return before
    const next = this.repo.patchRelay(
      id,
      {
        status,
        ...(patch.recipientJid ? { recipientJid: patch.recipientJid } : {}),
        ...(patch.recipientName ? { recipientName: patch.recipientName } : {}),
        ...(patch.workerId ? { workerId: patch.workerId } : {}),
        ...(patch.route ? { route: patch.route } : {}),
        ...(patch.agentTaskId ? { agentTaskId: patch.agentTaskId } : {}),
        ...(patch.commId ? { commId: patch.commId } : {}),
        ...(patch.result !== undefined ? { result: patch.result.slice(0, 4_000) } : {}),
        ...(patch.error !== undefined ? { error: patch.error.slice(0, 1_000) } : {})
      },
      this.now()
    )
    if (before.status !== status) {
      const refs = { relayId: id, ...((patch.recipientJid ?? before.recipientJid) ? { workerJid: patch.recipientJid ?? before.recipientJid } : {}) }
      if (status === 'routed' || status === 'assigned') {
        this.record(
          'relay_routed',
          patch.route === 'master' || (!patch.route && before.route === 'master')
            ? 'Handled by the master (no single recipient)'
            : `Assigned to ${patch.recipientName ?? before.recipientName ?? patch.recipientJid ?? 'worker'}`,
          refs
        )
      } else if (status === 'awaiting_approval') this.record('approval_requested', before.approvalReason ?? 'approval required', refs)
      else if (status === 'completed') this.record('relay_completed', preview(patch.result, 160) ?? 'completed', refs)
      else if (status === 'failed' || status === 'cancelled') this.record('relay_failed', preview(patch.error, 160) ?? status, refs)
      else this.changed('relay', { relayId: id })
    }
    return next
  }

  getRelay(id: string): WaRelay | null {
    return this.repo.getRelay(id)
  }

  relayForAgentTask(agentTaskId: string): WaRelay | null {
    if (!agentTaskId) return null
    return this.repo.relayByAgentTask(agentTaskId)
  }

  listRelays(limit = 50): WaRelay[] {
    return this.repo.listRelays(limit)
  }

  /** Non-mutating check: did this relay already send `payload` to `jid`? */
  hasRelaySend(relayId: string, jid: string, payload: string): boolean {
    const relay = this.repo.getRelay(relayId)
    if (!relay) return false
    const hash = sendHash(jid, payload)
    return relay.sends.some((s) => s.hash === hash)
  }

  /**
   * Record one outbound send made on behalf of a relay. Returns
   * `duplicate: true` (and records nothing) when the same payload already went
   * to the same chat for this relay — the caller must then NOT send.
   */
  noteRelaySend(relayId: string, jid: string, payload: string): { duplicate: boolean } {
    const relay = this.repo.getRelay(relayId)
    if (!relay) return { duplicate: false }
    const hash = sendHash(jid, payload)
    if (relay.sends.some((s) => s.hash === hash)) {
      this.record('send_duplicate_blocked', 'Identical message to the same chat already sent for this relay', { relayId, workerJid: jid })
      return { duplicate: true }
    }
    this.repo.patchRelay(relayId, { sends: [...relay.sends, { jid, hash, at: this.now() }].slice(-50) }, this.now())
    this.record('message_sent', `Relay send to ${jid}`, { relayId, workerJid: jid })
    return { duplicate: false }
  }

  // ── read models ───────────────────────────────────────────────────────────
  snapshot(extra: {
    connection: WaMasterOverview['connection']
    contacts: number
    groups: number
  }): WaMasterSnapshot {
    const workers = this.repo.listWorkers()
    const relays = this.repo.listRelays(40)
    const approvals = this.pendingApprovals()
    const count = (s: WaWorker['status']): number => workers.filter((w) => w.status === s).length
    const pendingTasks = this.repo.listTasks({ statuses: OPEN_TASK, limit: 1000 }).filter((t) => t.kind !== 'held_reply').length
    const relayApprovals = relays.filter((r) => r.status === 'awaiting_approval').length
    const lastActivityAt = workers.reduce<number | undefined>((m, w) => (w.lastActiveAt && (!m || w.lastActiveAt > m) ? w.lastActiveAt : m), undefined)
    return {
      overview: {
        connection: extra.connection,
        contacts: extra.contacts,
        groups: extra.groups,
        workers: {
          total: workers.length,
          ready: count('ready'),
          processing: count('processing'),
          paused: workers.filter((w) => w.paused).length,
          failed: count('failed'),
          degraded: count('degraded'),
          waitingApproval: count('waiting_approval')
        },
        pendingTasks,
        pendingApprovals: approvals.length + relayApprovals,
        openRelays: relays.filter((r) => !WA_RELAY_TERMINAL.includes(r.status)).length,
        messagesProcessed: this.repo.totalTurns(),
        globalInstructionVersion: this.globalVersion(),
        ...(lastActivityAt ? { lastActivityAt } : {})
      },
      workers,
      globalInstructions: this.instructions({ kind: 'global' }),
      relays,
      approvals,
      events: this.repo.listEvents({ limit: 80 })
    }
  }

  workerDetail(jid: string, ownerName: string): WaWorkerDetail | null {
    const worker = this.repo.listWorkers().find((w) => w.jid === jid) ?? null
    if (!worker) return null
    return {
      worker,
      instructions: this.instructions({ kind: 'worker', jid }),
      effectiveDirectives: this.directivesFor(jid, ownerName).text,
      tasks: this.repo.listTasks({ workerJid: jid, limit: 50 }),
      events: this.repo.listEvents({ workerJid: jid, limit: 60 })
    }
  }
}

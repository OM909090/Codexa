/**
 * Pure view-model helpers for the WhatsApp master panel: labels, tones, filters
 * and time formatting. No React and no IPC, so the rules are unit-testable.
 */
import type { WaMasterEventKind, WaRelayStatus, WaWorker, WaWorkerStatus } from '@shared/waMaster'

export type WorkerFilter = 'all' | 'attention' | 'active' | 'paused'
export type Tone = 'ok' | 'busy' | 'warn' | 'bad' | 'muted'

/** The status a person reads: a paused worker says so, whatever its last state. */
export function workerLabel(w: Pick<WaWorker, 'status' | 'paused'>): string {
  if (w.paused) return 'Paused'
  const labels: Record<WaWorkerStatus, string> = {
    initializing: 'Starting',
    hydrating: 'Loading history',
    ready: 'Ready',
    processing: 'Working',
    waiting_approval: 'Awaiting approval',
    paused: 'Paused',
    degraded: 'Degraded',
    failed: 'Failed',
    recovering: 'Recovering'
  }
  return labels[w.status] ?? w.status
}

export function workerTone(w: Pick<WaWorker, 'status' | 'paused'>): Tone {
  if (w.paused) return 'muted'
  switch (w.status) {
    case 'ready':
      return 'ok'
    case 'processing':
    case 'hydrating':
    case 'initializing':
    case 'recovering':
      return 'busy'
    case 'waiting_approval':
    case 'degraded':
      return 'warn'
    case 'failed':
      return 'bad'
    default:
      return 'muted'
  }
}

/** Does a worker belong under this filter? */
export function matchesFilter(w: WaWorker, filter: WorkerFilter): boolean {
  switch (filter) {
    case 'all':
      return true
    case 'paused':
      return w.paused || w.status === 'paused'
    case 'active':
      return w.status === 'processing' || (w.pendingTasks ?? 0) > 0
    case 'attention':
      return w.status === 'failed' || w.status === 'degraded' || w.status === 'waiting_approval'
  }
}

/** Filter by a text query (name or JID) and a status filter; newest activity first. */
export function filterWorkers(workers: readonly WaWorker[], query: string, filter: WorkerFilter): WaWorker[] {
  const q = query.trim().toLowerCase()
  return workers
    .filter((w) => matchesFilter(w, filter))
    .filter((w) => !q || w.displayName.toLowerCase().includes(q) || w.jid.toLowerCase().includes(q))
    .slice()
    .sort((a, b) => (b.lastActiveAt ?? b.updatedAt) - (a.lastActiveAt ?? a.updatedAt))
}

/** Connection health as the panel states it. `unproven` is never shown as healthy. */
export function connectionLabel(health: string | undefined, status: string): string {
  switch (health) {
    case 'healthy':
      return 'Healthy'
    case 'degraded':
      return 'Degraded'
    case 'reconnecting':
      return 'Reconnecting'
    case 'stalled':
      return 'Stalled: restarting'
    case 'offline':
      return status === 'disconnected' ? 'Not linked' : 'Offline'
    case 'auth_required':
      return 'Needs QR login'
    case 'unproven':
      return 'Connected, not yet verified'
    default:
      return status
  }
}

export function connectionTone(health: string | undefined): Tone {
  switch (health) {
    case 'healthy':
      return 'ok'
    case 'degraded':
    case 'reconnecting':
      return 'warn'
    case 'stalled':
    case 'offline':
    case 'auth_required':
      return 'bad'
    default:
      return 'muted'
  }
}

const RELAY_LABELS: Record<WaRelayStatus, string> = {
  created: 'Received',
  accepted: 'Accepted',
  routed: 'Routed',
  assigned: 'Assigned',
  processing: 'Working',
  awaiting_approval: 'Awaiting approval',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled'
}

export function relayLabel(status: WaRelayStatus): string {
  return RELAY_LABELS[status] ?? status
}

export function relayTone(status: WaRelayStatus): Tone {
  switch (status) {
    case 'completed':
      return 'ok'
    case 'awaiting_approval':
      return 'warn'
    case 'failed':
    case 'cancelled':
      return 'bad'
    case 'created':
    case 'accepted':
      return 'muted'
    default:
      return 'busy'
  }
}

const EVENT_LABELS: Partial<Record<WaMasterEventKind, string>> = {
  worker_created: 'Worker created',
  worker_hydrated: 'History attached',
  message_received: 'Message received',
  response_generated: 'Reply sent',
  response_silent: 'Stayed silent',
  message_sent: 'Message sent',
  approval_requested: 'Approval requested',
  approval_resolved: 'Approval decided',
  task_assigned: 'Task assigned',
  task_completed: 'Task completed',
  task_failed: 'Task failed',
  task_cancelled: 'Task cancelled',
  instruction_added: 'Instruction added',
  instruction_revoked: 'Instruction retired',
  worker_paused: 'Worker paused',
  worker_resumed: 'Worker resumed',
  worker_restarted: 'Worker restarted',
  worker_failed: 'Worker failed',
  worker_recovered: 'Worker recovered',
  relay_received: 'Relay received',
  relay_routed: 'Relay routed',
  relay_completed: 'Relay completed',
  relay_failed: 'Relay failed',
  relay_duplicate: 'Duplicate relay stopped',
  send_duplicate_blocked: 'Duplicate send blocked',
  connection: 'Connection',
  context_retrieved: 'Context retrieved'
}

export function eventLabel(kind: string): string {
  return EVENT_LABELS[kind as WaMasterEventKind] ?? kind.replace(/_/g, ' ')
}

/** Short local time, or '' for an unknown instant. */
export function formatWhen(ts: number | undefined): string {
  if (!ts) return ''
  return new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

/** Trim a long piece of text for a list row. */
export function clipText(s: string | undefined, n = 140): string {
  const t = (s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/**
 * LIVE RUNTIME — the structured event vocabulary.
 *
 * A delegated background task (a "worker") never talks to the owner. It reports
 * REALITY as small structured events; the main voice assistant turns those into
 * conversation. Everything the conversation layer knows about a task — the world
 * model, what is worth saying, what was already said — is derived from this log,
 * which is append-only and persisted (see TaskStore). Nothing here is prose meant
 * for the owner; prose is the narrator's job.
 */

/** Where a task is in its arc. Reported by the worker (`report_progress`) or
 *  derived from its lifecycle (started / completed / blocked…). */
export const LIVE_PHASES = [
  'started',
  'exploring',
  'investigating',
  'found_lead',
  'verifying',
  'confirmed',
  'blocked',
  'delegated',
  'assembling',
  'finalizing',
  'completed'
] as const
export type LivePhase = (typeof LIVE_PHASES)[number]

export function isLivePhase(v: unknown): v is LivePhase {
  return typeof v === 'string' && (LIVE_PHASES as readonly string[]).includes(v)
}

/** Lifecycle status of a task (what the supervisor knows, not what the model says). */
export type LiveTaskStatus =
  | 'running'
  | 'waiting_input'
  | 'waiting_resource'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

export function isTerminalStatus(s: LiveTaskStatus): boolean {
  return s === 'completed' || s === 'failed' || s === 'cancelled' || s === 'interrupted'
}

/**
 * Extra powers a task can be granted at delegation. Everything else a worker may
 * use by default (web, browser, files + shell inside its own folder, knowledge
 * read, documents, MCP servers). See policy.ts.
 */
export const LIVE_GRANTS = ['project_write', 'computer', 'messaging'] as const
export type LiveGrant = (typeof LIVE_GRANTS)[number]

export function normalizeGrants(input: unknown): LiveGrant[] {
  const raw = Array.isArray(input) ? input : typeof input === 'string' ? [input] : []
  const out = new Set<LiveGrant>()
  for (const g of raw) {
    const s = String(g).trim().toLowerCase()
    if ((LIVE_GRANTS as readonly string[]).includes(s)) out.add(s as LiveGrant)
  }
  return [...out]
}

/** How urgently an event deserves the owner's attention (drives interruption). */
export type InterruptLevel = 'low' | 'medium' | 'high' | 'critical'

export function isInterruptLevel(v: unknown): v is InterruptLevel {
  return v === 'low' || v === 'medium' || v === 'high' || v === 'critical'
}

/** Who answered a worker's question. */
export type AnswerSource = 'main' | 'owner'

/** One event body. `importance`/`confidence` are 0..1 when present. */
export type LiveEventBody =
  | { type: 'TASK_CREATED'; goal: string; title: string; grants: LiveGrant[] }
  | { type: 'PHASE'; phase: LivePhase; note?: string }
  | { type: 'ACTIVITY'; tool: string; summary: string }
  | {
      type: 'PROGRESS'
      summary: string
      phase?: LivePhase
      importance?: number
      confidence?: number
      evidence?: string
      nextStep?: string
      urgency?: InterruptLevel
    }
  | {
      type: 'FINDING'
      summary: string
      importance: number
      confidence: number
      evidence?: string
      nextStep?: string
      urgency?: InterruptLevel
    }
  | { type: 'BLOCKED'; reason: string; urgency?: InterruptLevel }
  | { type: 'QUESTION'; questionId: string; question: string; options?: string[]; why?: string }
  | { type: 'ANSWERED'; questionId: string; answer: string; by: AnswerSource }
  | { type: 'RESOURCE_WAITING'; resource: string; holder: string }
  | { type: 'RESOURCE_ACQUIRED'; resource: string }
  | { type: 'STEERED'; instruction: string }
  | { type: 'RESUMED'; instruction: string }
  /**
   * The supervisor's watchdog saw no sign of life for too long: no streamed
   * token, no tool call or result, no report. Recorded once per quiet spell so
   * "running" can never quietly mean "stuck". `waitingOn` says what it is stuck
   * behind; `retries` counts the provider's failed attempts during that wait.
   */
  | { type: 'STALLED'; waitingOn: 'model' | 'tool'; tool?: string; idleMs: number; retries?: number; detail?: string }
  /** The first sign of life after a STALLED spell. */
  | { type: 'RECOVERED'; stalledMs: number }
  | { type: 'COMPLETED'; report: string }
  | { type: 'FAILED'; error: string }
  | { type: 'CANCELLED'; reason?: string }
  | { type: 'INTERRUPTED'; reason: string }

export const LIVE_EVENT_TYPES: ReadonlySet<LiveEventType> = new Set<LiveEventType>([
  'TASK_CREATED',
  'PHASE',
  'ACTIVITY',
  'PROGRESS',
  'FINDING',
  'BLOCKED',
  'QUESTION',
  'ANSWERED',
  'RESOURCE_WAITING',
  'RESOURCE_ACQUIRED',
  'STEERED',
  'RESUMED',
  'STALLED',
  'RECOVERED',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'INTERRUPTED'
])

export function isLiveEventType(v: string): v is LiveEventType {
  return LIVE_EVENT_TYPES.has(v as LiveEventType)
}

export type LiveEventType = LiveEventBody['type']

/** A persisted event: the body plus its position in the global log. */
export type LiveTaskEvent = LiveEventBody & {
  /** Monotonic, global (across tasks and conversations). */
  seq: number
  taskId: string
  /** The main conversation the task belongs to (the delegating run's memory key). */
  conversationKey: string
  at: number
}

/** Baseline importance per event type, used when the worker did not score it. */
export function defaultImportance(e: LiveEventBody): number {
  switch (e.type) {
    case 'ACTIVITY':
      return 0.1
    case 'ANSWERED':
    case 'RESOURCE_ACQUIRED':
    case 'STEERED':
    case 'RESUMED':
    case 'RECOVERED':
      return 0.2
    case 'TASK_CREATED':
    case 'PHASE':
      return 0.3
    case 'PROGRESS':
      return clamp01(e.importance, 0.4)
    case 'CANCELLED':
      return 0.4
    case 'RESOURCE_WAITING':
      return 0.5
    case 'FINDING':
      return clamp01(e.importance, 0.6)
    case 'INTERRUPTED':
    case 'STALLED':
      return 0.6
    case 'BLOCKED':
      return 0.7
    case 'COMPLETED':
    case 'FAILED':
      return 0.8
    case 'QUESTION':
      return 0.9
  }
}

/**
 * How strongly an event may interrupt the conversation. A worker-declared
 * urgency wins; otherwise the event type decides. Questions are HIGH because a
 * task is blocked until someone answers; a CRITICAL level is only ever declared
 * by the worker (a safety or data-loss situation).
 */
export function defaultInterruptLevel(e: LiveEventBody): InterruptLevel {
  if ('urgency' in e && isInterruptLevel(e.urgency)) return e.urgency
  switch (e.type) {
    case 'QUESTION':
    case 'FAILED':
      return 'high'
    case 'COMPLETED':
    case 'BLOCKED':
    case 'INTERRUPTED':
    // A stuck task is worth a word at the next natural pause — the owner may be
    // waiting on it and should decide whether to keep waiting.
    case 'STALLED':
      return 'medium'
    case 'FINDING':
      return defaultImportance(e) >= 0.8 ? 'medium' : 'low'
    default:
      return 'low'
  }
}

/** "45s", "2m 5s", "1h 3m" — a spoken-length duration for status lines and logs. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`
}

/** One line saying what a stalled task is stuck behind, from its STALLED event. */
export function stallReason(e: { waitingOn: 'model' | 'tool'; tool?: string; idleMs: number; retries?: number }): string {
  const quiet = `no progress for ${formatDuration(e.idleMs)}`
  if (e.waitingOn === 'tool') return `${quiet} — ${e.tool ?? 'a tool'} has not returned`
  const retries = e.retries ?? 0
  return retries > 0
    ? `${quiet} — waiting for the model; the provider failed ${retries === 1 ? 'once' : `${retries} times`} and is retrying`
    : `${quiet} — waiting for the model to answer`
}

export function clamp01(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(1, n))
}

/** Maximum UTF-8 byte size for a persisted `live_task_events.payload` JSON blob. */
export const MAX_LIVE_EVENT_PAYLOAD_BYTES = 16_384

const TRUNCATION_SUFFIX = '… [truncated]'

/** Truncate string fields in a shallow copy of an event payload object so the
 *  serialized JSON stays within `maxBytes` UTF-8 bytes without corrupting JSON. */
function truncatePayloadFields(rest: Record<string, unknown>, maxBytes: number): string {
  const initial = JSON.stringify(rest)
  if (Buffer.byteLength(initial, 'utf8') <= maxBytes) return initial

  const copy: Record<string, unknown> = { ...rest }
  const stringKeys = Object.keys(copy)
    .filter((k) => typeof copy[k] === 'string')
    .sort((a, b) => (copy[b] as string).length - (copy[a] as string).length)

  for (const key of stringKeys) {
    const serialized = JSON.stringify(copy)
    const overBy = Buffer.byteLength(serialized, 'utf8') - maxBytes
    if (overBy <= 0) return serialized
    const val = copy[key] as string
    const suffixBytes = Buffer.byteLength(TRUNCATION_SUFFIX, 'utf8')
    // Shrink this field by at least the excess bytes (accounting for JSON escaping overhead)
    const valBytes = Buffer.byteLength(val, 'utf8')
    const targetBytes = Math.max(0, valBytes - overBy - suffixBytes - 16)
    if (targetBytes <= 0) {
      copy[key] = TRUNCATION_SUFFIX
    } else {
      // Trim UTF-8 safely by code units until byte length fits
      let end = Math.min(val.length, targetBytes)
      while (end > 0 && Buffer.byteLength(val.slice(0, end), 'utf8') > targetBytes) {
        end = Math.floor(end * 0.85)
      }
      copy[key] = val.slice(0, end) + TRUNCATION_SUFFIX
    }
  }

  const afterPass = JSON.stringify(copy)
  if (Buffer.byteLength(afterPass, 'utf8') <= maxBytes) return afterPass
  // Last-resort hard cap: keep only a bounded summary marker if non-string fields dominated.
  return JSON.stringify({ truncated: true, summary: TRUNCATION_SUFFIX })
}

/** Parse a persisted `(type, payload)` pair back into an event body. Unknown or
 *  corrupt rows return null (the log is tolerant — one bad row never hides the rest). */
export function parseEventBody(type: string, payload: string): LiveEventBody | null {
  if (!isLiveEventType(type)) return null
  if (typeof payload !== 'string' || !payload.trim()) return null
  try {
    const parsed: unknown = JSON.parse(payload)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return { ...(parsed as Record<string, unknown>), type } as LiveEventBody
  } catch (err) {
    void err
    return null
  }
}

/** Serialize an event body's payload (everything except `type`), enforcing a
 *  consistent UTF-8 byte cap so verbose tool/worker outputs never bloat SQLite rows. */
export function serializeEventBody(
  e: LiveEventBody,
  maxBytes: number = MAX_LIVE_EVENT_PAYLOAD_BYTES
): { type: LiveEventType; payload: string } {
  const { type, ...rest } = e
  return { type, payload: truncatePayloadFields(rest, Math.max(256, maxBytes)) }
}

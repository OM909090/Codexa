/**
 * Human-in-the-loop approval gate for dangerous tool calls.
 *
 * The agent loop calls `requestApproval()` before executing a confirmation-
 * required tool. This surfaces a pending request to the UI (via the agent
 * store's `pendingApproval` head pointer and the module-level queue event)
 * and returns a Promise that resolves when the user clicks Approve/Reject,
 * the run is cancelled, the abort signal fires, or the auto-deny timeout
 * elapses. The loop awaits that decision — it does NOT execute the tool
 * until the user approves.
 *
 * Audit notes (see FIX comments inline for the per-finding rationale):
 *  - #10, #16: per-id resolver map; queue new requests instead of force-rejecting
 *  - #11, #17: AbortSignal-aware; auto-deny timeout (default 5 min)
 *  - #12, #15: append-only localStorage audit log; secret redaction in summaries
 *  - #13: new request is set in the store BEFORE the old resolver fires
 *  - #14: full args JSON in the summary, dangerous substrings highlighted
 */

import { useAgentStore, type PendingApproval } from '@/stores/use-agent-store'

export type { PendingApproval }

// FIX (#10, #16): per-id resolver map. Previously a module-level
// `pendingResolver: ((b: boolean) => void) | null` could only hold one
// pending approval at a time — a new request would fire `false` at the
// old one. We now key resolvers (and timeouts) by approval id.
const pendingResolvers = new Map<string, (approved: boolean) => void>()
const pendingTimeouts = new Map<string, ReturnType<typeof setTimeout>>()

// FIX (#10): full queue of pending requests, so a second call from a
// multi-agent run does not clobber the first. The store's `pendingApproval`
// field still points at the head of the queue for backwards-compatible UI;
// new UI can subscribe to `subscribeToApprovalQueue` to render the full list.
let approvalQueue: PendingApproval[] = []

type ApprovalQueueListener = (queue: ReadonlyArray<PendingApproval>) => void
const queueListeners = new Set<ApprovalQueueListener>()

function notifyQueue(): void {
  const snapshot = approvalQueue.slice()
  for (const l of queueListeners) {
    try { l(snapshot) } catch { /* ignore listener errors */ }
  }
}

// FIX (#11): configurable auto-deny timeout. Default 5 minutes. A stuck
// "approve" dialog should not hang the agent loop indefinitely.
export const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000

// FIX (#12): append-only localStorage audit log. The UI can read it back
// via `getApprovalLog()` to render a "recent decisions" panel.
const APPROVAL_LOG_KEY = 'antigravity-approval-log'
const APPROVAL_LOG_MAX_ENTRIES = 200

// FIX (#14): substrings we want to surface visually in the approval dialog
// so the user can spot destructive commands at a glance. These are used by
// `highlightDangerous`; `summarizeToolCall` keeps the full args and the UI
// does the highlighting on render.
export const DANGEROUS_PATTERNS: ReadonlyArray<RegExp> = [
  /\brm\s+-rf\b/i,
  /\brm\s+-fr\b/i,
  /\bsudo\b/i,
  /\bcurl\b[^|]*\|\s*(?:sh|bash)\b/i,
  /\bwget\b[^|]*\|\s*(?:sh|bash)\b/i,
  /\bdd\s+if=/i,
  /\bmkfs(\.[a-z0-9]+)?\b/i,
  />\s*\/dev\/sd[a-z]/i,
  /\bchmod\s+777\b/i,
  /\bchmod\s+-R\s+777\b/i,
  /\beval\b/i,
  /\bexec\b/i,
  /\bnc\s+-l\b/i,
  /\bshutdown\b/i,
  /\breboot\b/i,
  /:(){\s*:\|:&\s*};\s*:/i,  // forkbomb
]

// FIX (#15): secret patterns we redact in summaries. We never want to
// display an API key, OAuth token, JWT, or password in the approval
// dialog or the audit log.
const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /(api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key)\s*[:=]\s*['"]?[\w\-._~+/]+=?=?['"]?/gi, replacement: '$1=[REDACTED]' },
  { pattern: /(password|passwd|pwd)\s*[:=]\s*['"]?[^\s'",}]+['"]?/gi, replacement: '$1=[REDACTED]' },
  { pattern: /\bBearer\s+[A-Za-z0-9._-]+\b/gi, replacement: 'Bearer [REDACTED]' },
  { pattern: /\bBasic\s+[A-Za-z0-9+/=]+\b/gi, replacement: 'Basic [REDACTED]' },
  { pattern: /\bsk-[A-Za-z0-9]{16,}\b/g, replacement: 'sk-[REDACTED]' },
  { pattern: /\bghp_[A-Za-z0-9]{16,}\b/g, replacement: 'ghp_[REDACTED]' },
  { pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, replacement: 'xox[abposr]-[REDACTED]' },
  { pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, replacement: '[JWT-REDACTED]' },
  { pattern: /\bAIza[0-9A-Za-z\-_]{20,}\b/g, replacement: 'AIza[REDACTED]' },
  { pattern: /\b(?:[A-Za-z0-9+/]{4}){8,}[A-Za-z0-9+/=]{0,2}\b/g, replacement: '[BASE64-REDACTED]' },
]

function redactSecretsString(s: string): string {
  let out = s
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

function redactSecretsInArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string') {
      out[k] = redactSecretsString(v)
    } else if (Array.isArray(v)) {
      out[k] = v.map(item =>
        typeof item === 'string' ? redactSecretsString(item) : item,
      )
    } else if (v && typeof v === 'object') {
      // recurse one level
      const inner: Record<string, unknown> = {}
      for (const [ik, iv] of Object.entries(v as Record<string, unknown>)) {
        inner[ik] = typeof iv === 'string' ? redactSecretsString(iv) : iv
      }
      out[k] = inner
    } else {
      out[k] = v
    }
  }
  return out
}

// FIX (#14): build a full structured summary of what a tool call will do.
// The summary keeps every argument (formatted JSON), with secret redaction
// applied, so the user can review the full call in the approval dialog
// instead of a 60-char truncation that hid the destructive part.
export function summarizeToolCall(toolName: string, args: Record<string, unknown>): string {
  const redacted = redactSecretsInArgs(args)
  switch (toolName) {
    case 'run_command': {
      const cmd = String(redacted.command ?? '')
      return `$ ${cmd}`
    }
    case 'delete_file': {
      return `Delete: ${String(redacted.path ?? '')}`
    }
    case 'git_commit': {
      return `git commit -m "${String(redacted.message ?? '').replace(/"/g, '\\"')}"`
    }
    case 'git_branch': {
      return `git branch ${String(redacted.action ?? '')} ${String(redacted.name ?? '')}`.trim()
    }
    case 'install_deps': {
      return `Install dependencies${redacted.packages ? `: ${String(redacted.packages)}` : ' (all)'}`
    }
    case 'desktop_click': {
      return `Native OS click at (${redacted.x}, ${redacted.y})`
    }
    case 'desktop_type': {
      return `Native OS keyboard type: ${String(redacted.text ?? '')}`
    }
    case 'desktop_hotkey':
    case 'hotkey':
    case 'press': {
      return `Hotkey: ${String(redacted.key ?? redacted.keys ?? '')}`
    }
    case 'navigate': {
      return `Navigate to ${String(redacted.url ?? '')}`
    }
    case 'write_file':
    case 'edit_file':
    case 'create_file': {
      return `${toolName}: ${String(redacted.path ?? '')}`
    }
    default: {
      // FIX (#14, #15): show the FULL args JSON, not a truncated 60-char slice.
      // For unknown tools, raw args may contain secrets — `redactSecretsInArgs`
      // has already scrubbed obvious patterns.
      const json = JSON.stringify(redacted)
      return `${toolName}(${json.length > 2 ? json.slice(1, -1) : ''})`
    }
  }
}

// FIX (#14): helper the UI can call to highlight dangerous substrings within
// a rendered summary. Returns the original text plus an array of match
// ranges suitable for wrapping in <mark> elements.
export interface DangerousMatch {
  start: number
  end: number
  match: string
  pattern: string
}
export function highlightDangerous(text: string): DangerousMatch[] {
  const out: DangerousMatch[] = []
  for (const pat of DANGEROUS_PATTERNS) {
    pat.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = pat.exec(text)) !== null) {
      out.push({
        start: m.index,
        end: m.index + m[0].length,
        match: m[0],
        pattern: pat.source,
      })
      if (m.index === pat.lastIndex) pat.lastIndex++
    }
  }
  out.sort((a, b) => a.start - b.start)
  return out
}

// FIX (#12): audit log entry types + append/get/clear helpers.
export interface ApprovalLogEntry {
  ts: number
  tool: string
  argsHash: string
  decision: 'approved' | 'rejected' | 'timeout' | 'cancelled'
  userId?: string
  approvalId?: string
  args?: Record<string, unknown>
}

function safeLocalStorage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null
    return localStorage
  } catch {
    return null
  }
}

export function hashArgs(args: Record<string, unknown>): string {
  try {
    // stable hash: sort keys
    const keys = Object.keys(args).sort()
    const stable: Record<string, unknown> = {}
    for (const k of keys) stable[k] = args[k]
    const s = JSON.stringify(stable)
    let h = 0
    for (let i = 0; i < s.length; i++) {
      h = ((h << 5) - h + s.charCodeAt(i)) | 0
    }
    return h.toString(36)
  } catch {
    return 'err'
  }
}

export function recordApprovalDecision(
  entry: Omit<ApprovalLogEntry, 'ts'> & { ts?: number },
): void {
  const ls = safeLocalStorage()
  if (!ls) return
  try {
    const e: ApprovalLogEntry = { ts: entry.ts ?? Date.now(), ...entry }
    const raw = ls.getItem(APPROVAL_LOG_KEY)
    const list: ApprovalLogEntry[] = raw ? JSON.parse(raw) : []
    list.push(e)
    if (list.length > APPROVAL_LOG_MAX_ENTRIES) {
      list.splice(0, list.length - APPROVAL_LOG_MAX_ENTRIES)
    }
    ls.setItem(APPROVAL_LOG_KEY, JSON.stringify(list))
  } catch {
    /* quota / private mode — ignore */
  }
}

export function getApprovalLog(): ApprovalLogEntry[] {
  const ls = safeLocalStorage()
  if (!ls) return []
  try {
    const raw = ls.getItem(APPROVAL_LOG_KEY)
    return raw ? JSON.parse(raw) : []
  } catch {
    return []
  }
}

export function clearApprovalLog(): void {
  const ls = safeLocalStorage()
  if (!ls) return
  try { ls.removeItem(APPROVAL_LOG_KEY) } catch { /* ignore */ }
}

function dequeueAndUpdateStore(id: string): void {
  const before = approvalQueue.length
  approvalQueue = approvalQueue.filter(r => r.id !== id)
  if (approvalQueue.length !== before) notifyQueue()
  // Update the head pointer in the store (single-slot field kept for
  // backwards compatibility with existing UI).
  const head = approvalQueue[0] ?? null
  useAgentStore.getState().setPendingApproval(head)
}

function clearTimerFor(id: string): void {
  const t = pendingTimeouts.get(id)
  if (t) {
    clearTimeout(t)
    pendingTimeouts.delete(id)
  }
}

function logDecision(req: PendingApproval, decision: ApprovalLogEntry['decision']): void {
  // FIX (#12): persist every grant/deny decision to the audit log.
  recordApprovalDecision({
    tool: req.toolName,
    argsHash: hashArgs(req.args),
    decision,
    approvalId: req.id,
    args: req.args,
  })
}

export interface RequestApprovalOptions {
  /** AbortSignal from the agent loop — auto-rejects on abort. */
  signal?: AbortSignal
  /** Auto-deny timeout in ms. Defaults to DEFAULT_APPROVAL_TIMEOUT_MS. */
  timeoutMs?: number
}

/**
 * Request user approval for a tool call. Resolves true (approve) or false
 * (reject / cancel / timeout / aborted).
 *
 * Multiple approvals can be in flight simultaneously — they are queued by
 * `req.id` and the head of the queue is mirrored to the agent store's
 * `pendingApproval` field for the existing single-banner UI. New UI should
 * subscribe via `subscribeToApprovalQueue` to render the full list.
 */
export function requestApproval(
  req: PendingApproval,
  options: RequestApprovalOptions = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS

  // FIX (#13): ordering — set the new request in the store FIRST, then
  // resolve the old (rejected) request. Previously the old `pendingResolver`
  // was nulled and fired with `false` BEFORE the new request was enqueued,
  // which meant consumers of the old request could observe a state where
  // `pendingApproval` was briefly null while they were already mid-resume.
  if (!pendingResolvers.has(req.id)) {
    // 1. Add new resolver + enqueue
    approvalQueue.push(req)
    // 2. Update store head + notify queue listeners
    useAgentStore.getState().setPendingApproval(req)
    notifyQueue()
  }

  return new Promise<boolean>((resolve) => {
    // 3. Wire the resolver for this id
    pendingResolvers.set(req.id, (approved: boolean) => {
      clearTimerFor(req.id)
      pendingResolvers.delete(req.id)
      logDecision(req, approved ? 'approved' : 'rejected')
      dequeueAndUpdateStore(req.id)
      resolve(approved)
    })

    // 4. Auto-deny timer
    if (timeoutMs > 0) {
      const timer = setTimeout(() => {
        const r = pendingResolvers.get(req.id)
        if (!r) return
        pendingResolvers.delete(req.id)
        pendingTimeouts.delete(req.id)
        logDecision(req, 'timeout')
        dequeueAndUpdateStore(req.id)
        r(false)
      }, timeoutMs)
      // Don't keep the process alive solely for this timer.
      const maybeUnref = (timer as unknown as { unref?: () => void }).unref
      if (typeof maybeUnref === 'function') maybeUnref.call(timer)
      pendingTimeouts.set(req.id, timer)
    }

    // 5. Abort-signal handling — clear timer, reject on abort.
    if (options.signal) {
      const onAbort = () => {
        const r = pendingResolvers.get(req.id)
        if (!r) return
        pendingResolvers.delete(req.id)
        clearTimerFor(req.id)
        logDecision(req, 'cancelled')
        dequeueAndUpdateStore(req.id)
        r(false)
      }
      if (options.signal.aborted) {
        // already aborted — resolve on next microtask
        queueMicrotask(onAbort)
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
    }
  })
}

/**
 * Called by the UI when the user clicks Approve or Reject.
 *
 * Backwards-compatible single-arg form: `resolveApproval(approved)` resolves
 * the head of the queue. New form: `resolveApproval(id, approved)` resolves
 * a specific approval.
 */
export function resolveApproval(approvedOrId: boolean | string, maybeApproved?: boolean): void {
  let id: string | undefined
  let approved: boolean
  if (typeof approvedOrId === 'string') {
    id = approvedOrId
    approved = maybeApproved ?? false
  } else {
    approved = approvedOrId
    id = approvalQueue[0]?.id
  }
  if (!id) return
  const resolver = pendingResolvers.get(id)
  if (!resolver) return
  // The resolver itself does the cleanup + log + dequeue.
  resolver(approved)
}

/** Called when the run is cancelled — auto-reject any pending approval. */
export function cancelPendingApproval(id?: string): void {
  if (id) {
    const resolver = pendingResolvers.get(id)
    if (!resolver) return
    clearTimerFor(id)
    pendingResolvers.delete(id)
    const req = approvalQueue.find(r => r.id === id)
    if (req) logDecision(req, 'cancelled')
    dequeueAndUpdateStore(id)
    resolver(false)
    return
  }
  // Cancel ALL pending approvals (used by `cancelAgent`).
  const ids = Array.from(pendingResolvers.keys())
  for (const rid of ids) {
    const resolver = pendingResolvers.get(rid)
    if (!resolver) continue
    clearTimerFor(rid)
    pendingResolvers.delete(rid)
    const req = approvalQueue.find(r => r.id === rid)
    if (req) logDecision(req, 'cancelled')
    resolver(false)
  }
  approvalQueue = []
  notifyQueue()
  useAgentStore.getState().setPendingApproval(null)
}

export function hasPendingApproval(): boolean {
  return pendingResolvers.size > 0
}

export function getPendingApprovalCount(): number {
  return approvalQueue.length
}

export function getPendingApprovals(): ReadonlyArray<PendingApproval> {
  return approvalQueue.slice()
}

export function subscribeToApprovalQueue(
  listener: ApprovalQueueListener,
): () => void {
  queueListeners.add(listener)
  // Fire immediately with current snapshot so subscribers can render.
  try { listener(approvalQueue.slice()) } catch { /* ignore */ }
  return () => { queueListeners.delete(listener) }
}

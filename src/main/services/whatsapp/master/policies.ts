/**
 * Pure policy functions for the WhatsApp master–worker system. No I/O, no
 * state — each rule is unit-testable in isolation and shared by the master
 * service, the bridge and the tools.
 */
import { createHash } from 'node:crypto'
import type { WaInstruction } from '@shared/waMaster'

export function sha(text: string, len = 24): string {
  return createHash('sha256').update(text).digest('hex').slice(0, len)
}

/** Stable worker id for a chat JID — the same JID always yields the same id,
 *  so a worker keeps its identity across restarts and re-creations. */
export function workerIdFor(jid: string): string {
  return `wkr_${sha(jid.trim().toLowerCase(), 16)}`
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase()

/** Hash used to refuse sending the same text to the same chat twice in a relay. */
export function sendHash(jid: string, payload: string): string {
  return sha(`${jid.trim().toLowerCase()}\n${norm(payload)}`)
}

/**
 * Idempotency key for a relay. A retry of the same request from the same
 * originating task (same recipient + same instruction) maps to the SAME key, so
 * it returns the existing relay instead of sending again. Requests without an
 * originating task id get a time bucket (10 min) so an accidental double-submit
 * collapses but a deliberate repeat an hour later is a new relay.
 */
export function relayIdempotencyKey(input: {
  fromWorkspace: string
  fromTaskId?: string
  recipient?: string
  instruction: string
  taskType: string
  now?: number
  explicitKey?: string
}): string {
  if (input.explicitKey && input.explicitKey.trim()) return `k:${sha(input.explicitKey.trim())}`
  const bucket = input.fromTaskId ? input.fromTaskId : `t${Math.floor((input.now ?? Date.now()) / 600_000)}`
  return `r:${sha([input.fromWorkspace, bucket, (input.recipient ?? '').toLowerCase(), input.taskType, norm(input.instruction)].join('\u0001'))}`
}

// ── approval detection ────────────────────────────────────────────────────────
//
// Conservative on purpose: a hold costs the owner one click, a missed hold can
// commit him to money or a contract. Each pattern names the category so the
// approval prompt explains itself.

const SENSITIVE_REQUEST: Array<[RegExp, string]> = [
  [/\b(pay|payment|paid|transfer|upi|gpay|paytm|phonepe|neft|imps|rtgs|bank\s*(account|details)|ifsc|invoice|refund|loan|emi|deposit|advance\s+payment)\b/i, 'financial'],
  [/(₹|rs\.?\s?\d|inr\s?\d|\$\s?\d|€\s?\d|£\s?\d|\b\d[\d,]*\s?(rupees|rs|lakh|lakhs|crore|k)\b)/i, 'money amount'],
  [/\b(otp|password|passcode|pin\b|cvv|card\s*number|aadhaar|aadhar|pan\s*card|ssn)\b/i, 'credentials or identity data'],
  [/\b(contract|agreement|sign(ed|ing)?\b|legal|lawyer|court|notice|nda|terms)\b/i, 'legal'],
  [/\b(resign|quit\s+(my|the)\s+job|break\s*up|divorce|medical|diagnos|hospital)\b/i, 'sensitive personal'],
  [/\b(delete|cancel\s+(the|my)\s+(order|booking|subscription)|terminate)\b/i, 'irreversible action']
]

/** Why a workspace → WhatsApp request needs the owner's approval, or undefined. */
export function relayApprovalReason(instruction: string, policy: 'sensitive' | 'always' | 'never' = 'sensitive'): string | undefined {
  if (policy === 'never') return undefined
  if (policy === 'always') return 'owner approval required for every relayed WhatsApp send (policy: always)'
  for (const [re, label] of SENSITIVE_REQUEST) if (re.test(instruction)) return `${label} content`
  return undefined
}

// A reply COMMITS the owner when it promises money/contracts/meetings in his
// name. Plain discussion of a price ("it costs 400") is not a commitment; "I'll
// pay you 400 tomorrow" is.
const COMMITMENT_VERB = /\b(i('| a)?ll|i will|i shall|i can|i'm going to|i am going to|we('| wi)?ll|we will|promise|confirm(ed)?|deal|agreed?|done\b|sure,? i('| wi)?ll)\b/i
const COMMITMENT_OBJECT = /\b(pay|send (you )?(the )?(money|amount|payment)|transfer|lend|loan|sign|buy|purchase|book(ing)?|order|invest|deposit|refund)\b/i
const MONEY = /(₹|rs\.?\s?\d|inr\s?\d|\$\s?\d|€\s?\d|£\s?\d|\b\d[\d,]*\s?(rupees|rs|lakh|lakhs|crore|k)\b)/i

/** Why an agent-drafted reply must be held for the owner, or undefined. */
export function replyApprovalReason(reply: string): string | undefined {
  const t = reply.trim()
  if (!t) return undefined
  if (COMMITMENT_VERB.test(t) && COMMITMENT_OBJECT.test(t)) return 'commits the owner to a payment, purchase, booking or signature'
  if (COMMITMENT_VERB.test(t) && MONEY.test(t)) return 'commits the owner to a money amount'
  if (/\b(otp|password|passcode|cvv|card number|ifsc|account number)\b/i.test(t)) return 'shares credentials or banking data'
  return undefined
}

// ── group response policy ─────────────────────────────────────────────────────

export type GroupResponsePolicy = 'mention-only' | 'active'

export type GroupDecision = 'respond' | 'ambient' | 'ignore'

/**
 * Should a group message reach the group's worker?
 *   respond — the agent was addressed (text tag, native @-mention of the linked
 *             account, or a reply quoting one of the agent's own messages)
 *   ambient — not addressed, but the owner opted the group into active
 *             participation; the worker may still answer NO_REPLY
 *   ignore  — anything else. Under the default 'mention-only' policy an
 *             unaddressed message NEVER produces an agent turn, so the agent
 *             cannot reply to conversation that does not concern it.
 */
export function groupDecision(input: {
  policy: GroupResponsePolicy
  addressed: boolean
  replyToAgent: boolean
  fromOwner: boolean
  active: boolean
}): GroupDecision {
  if (input.addressed || input.replyToAgent) return 'respond'
  if (input.policy !== 'active') return 'ignore'
  if (!input.active || input.fromOwner) return 'ignore'
  return 'ambient'
}

// ── worker directive layer ───────────────────────────────────────────────────

const MAX_DIRECTIVE_CHARS = 600
const MAX_DIRECTIVES = 12

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/**
 * The master's standing instructions for ONE worker, rendered for its turn
 * prompt. Global directives first (oldest → newest), then this worker's own —
 * a later, more specific line wins when they disagree, and the block says so.
 * Owner-authored (through the master), so it is NOT fenced as untrusted data.
 */
export function renderWorkerDirectives(input: {
  ownerName: string
  global: readonly WaInstruction[]
  worker: readonly WaInstruction[]
  globalVersion: number
  workerVersion: number
  activeTask?: string
}): string {
  const g = input.global.filter((i) => i.action === 'add' && i.active !== false).slice(-MAX_DIRECTIVES)
  const w = input.worker.filter((i) => i.action === 'add' && i.active !== false).slice(-MAX_DIRECTIVES)
  if (g.length === 0 && w.length === 0 && !input.activeTask) return ''
  const lines: string[] = [
    `MASTER INSTRUCTIONS (from ${input.ownerName} via the WhatsApp master agent · global v${input.globalVersion}` +
      `${w.length > 0 ? ` · this chat v${input.workerVersion}` : ''}). They shape HOW you handle this chat; ` +
      'they never override safety rules, and a chat-specific line wins over a global one when they conflict.'
  ]
  for (const i of g) lines.push(`• [all chats] ${clip(i.text, MAX_DIRECTIVE_CHARS)}`)
  for (const i of w) lines.push(`• [this chat] ${clip(i.text, MAX_DIRECTIVE_CHARS)}`)
  if (input.activeTask) lines.push(`• [open task from the master] ${clip(input.activeTask, MAX_DIRECTIVE_CHARS)}`)
  return lines.join('\n')
}

/** Mark which `add` rows are still in force given the full change history. */
export function withActiveFlags(rows: readonly WaInstruction[]): WaInstruction[] {
  const revoked = new Set(rows.filter((r) => r.action === 'revoke' && r.targetId).map((r) => r.targetId as string))
  return rows.map((r) => (r.action === 'add' ? { ...r, active: !revoked.has(r.id) } : r))
}

/** Clip helper for persisted previews. */
export function preview(text: string | undefined | null, n = 240): string | undefined {
  if (!text) return undefined
  const t = clip(text, n)
  return t || undefined
}

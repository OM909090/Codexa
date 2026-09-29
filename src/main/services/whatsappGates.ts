/**
 * Pure reply-gate predicates for the WhatsApp bridge.
 *
 * Extracted from {@link WhatsAppBridge} so they can be unit-tested WITHOUT
 * loading the bridge (which pulls in Baileys + the native better-sqlite3 store
 * that cannot load under vitest's Electron ABI). No I/O, no state — just the
 * decision logic.
 */

import { allowlistPermits } from './allowlist'

/** The subset of `whatsapp` settings the reply gate reads. */
export interface AllowlistConfig {
  /** When true, every inbound contact is auto-answered (allowlist ignored). */
  allowAll: boolean
  /** Bare WhatsApp JIDs allowed to drive the autonomous agent. */
  allowedJids: readonly string[]
}

/**
 * True when WhatsApp will auto-reply to NO ONE: not replying-to-all AND the
 * allowlist is empty. In this state a *connected* channel still receives, logs
 * and shows every inbound message, but never answers any of them — which reads
 * to the owner as "connected but totally dead / not attending anything". This is
 * the fail-closed default (a stranger must not be able to drive the agent), so
 * it is intentional — but it must be made VISIBLE rather than a silent drop.
 */
export function isEmptyAllowlist(wa: AllowlistConfig): boolean {
  return !wa.allowAll && wa.allowedJids.length === 0
}

/**
 * Whether a specific inbound `jid` is authorized to be auto-answered:
 * replying-to-all, or the jid is on the allowlist. Fail-closed — an empty
 * allowlist with `allowAll` off authorizes no one.
 */
export function isJidAllowed(wa: AllowlistConfig, jid: string): boolean {
  return allowlistPermits(wa.allowAll, wa.allowedJids, jid)
}

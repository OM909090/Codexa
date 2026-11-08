/**
 * Pure contact-registry helpers for the WhatsApp workspace.
 *
 * The mutable registry (the contact map, pause/quarantine state, persistence
 * and bus emission) lives in the bridge, because it is shared with the rest of
 * the workspace. What this module owns is the pure, separately verifiable logic
 * every contact upsert path uses:
 *
 *   • `isNumericName`       — is this "name" actually just a phone-ish string?
 *   • `computeDisplay`      — best human-facing label (name, else JID-derived)
 *   • `keptRealName`        — keep a previously learned name only when it is a
 *                            real name, never a digit-only placeholder
 *   • `resolveContactName`   — precedence: caller-provided > kept name > fallback
 *
 * Pure — no I/O, no bridge instance — so the name rules are testable in isolation.
 */
import { displayJid } from '../waJid'

export function isNumericName(name: string): boolean {
  const s = (name ?? '').trim()
  if (!s) return true
  return /^[+\d\s().-]+$/.test(s)
}

/** Best human-facing identifier for a JID + optional name, never empty. */
export function computeDisplay(jid: string, name?: string): string {
  const n = name?.trim()
  if (n && !isNumericName(n)) return n
  return displayJid(jid)
}

/** Kept name is honored only when it is a real name (never pure digits). */
export function keptRealName(existingName?: string | null): string | undefined {
  if (!existingName) return undefined
  return isNumericName(existingName) ? undefined : existingName
}

/**
 * Name precedence shared by every upsert path: the caller's freshly supplied
 * name wins, then a previously kept real name, then the display fallback.
 * Guards the common bug where the store re-delivered a numeric "name" and it
 * overwrote a real learned name.
 */
export function resolveContactName(
  primary: string | undefined,
  kept: string | undefined,
  fallback: string
): string {
  const p = primary?.trim()
  if (p && !isNumericName(p)) return p
  if (kept) return kept
  return fallback
}

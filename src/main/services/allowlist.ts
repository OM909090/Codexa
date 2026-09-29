/**
 * The one fail-closed allowlist decision shared by the channel bridges.
 *
 * Both WhatsApp ({@link ./whatsappGates}) and Telegram ({@link ./TelegramBridge})
 * gate who may drive the autonomous agent with the SAME rule: reply-to-all, or
 * the sender is on an explicit allowlist — otherwise deny. That decision is
 * security-critical (the channel workspaces can run shell/desktop/browser tools),
 * so it lives in ONE place: if the matching ever needs to change (case-fold, trim,
 * normalize), both channels change together and cannot silently diverge.
 *
 * Fail-closed by construction: an empty allowlist with `allowAll` off permits no
 * one. Generic over the id type — a WhatsApp JID is a string, a Telegram chat id
 * is a number — because the rule is identical either way.
 *
 * Pure: no I/O, no state. The channels layer their own side effects (Telegram's
 * throttled `allowAll` security warning, WhatsApp's empty-allowlist notice) around
 * this decision rather than inside it.
 */
export function allowlistPermits<T>(allowAll: boolean, allowed: readonly T[], id: T): boolean {
  return allowAll || allowed.includes(id)
}

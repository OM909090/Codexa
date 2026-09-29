import { describe, it, expect } from 'vitest'
import { isEmptyAllowlist, isJidAllowed, type AllowlistConfig } from '../main/services/whatsappGates'

/**
 * WhatsApp reply-gate predicates.
 *
 * The reported symptom: WhatsApp shows "connected" but "attends nothing". The
 * fail-closed default (`allowAll:false`, `allowedJids:[]`) means a connected
 * channel receives + logs every message yet auto-replies to NO ONE. These pure
 * predicates drive the gate + the one-time actionable warning in WhatsAppBridge;
 * tested here because the bridge itself pulls in Baileys + the native
 * better-sqlite3 store, neither of which loads under vitest.
 */

const wa = (over: Partial<AllowlistConfig> = {}): AllowlistConfig => ({
  allowAll: false,
  allowedJids: [],
  ...over
})

const JID = '15551234567@s.whatsapp.net'

describe('isEmptyAllowlist — the "answers no one" state', () => {
  it('is true on the fail-closed default (allowAll off + empty list)', () => {
    expect(isEmptyAllowlist(wa())).toBe(true)
  })
  it('is false when allowAll is on (replies to everyone)', () => {
    expect(isEmptyAllowlist(wa({ allowAll: true }))).toBe(false)
  })
  it('is false once at least one jid is allow-listed', () => {
    expect(isEmptyAllowlist(wa({ allowedJids: [JID] }))).toBe(false)
  })
  it('allowAll on with a non-empty list is still not "empty"', () => {
    expect(isEmptyAllowlist(wa({ allowAll: true, allowedJids: [JID] }))).toBe(false)
  })
})

describe('isJidAllowed — per-contact authorization (fail-closed)', () => {
  it('denies everyone on the empty default', () => {
    expect(isJidAllowed(wa(), JID)).toBe(false)
  })
  it('allows any jid when allowAll is on', () => {
    expect(isJidAllowed(wa({ allowAll: true }), JID)).toBe(true)
  })
  it('allows a jid that is on the list', () => {
    expect(isJidAllowed(wa({ allowedJids: [JID] }), JID)).toBe(true)
  })
  it('denies a jid that is NOT on the list', () => {
    expect(isJidAllowed(wa({ allowedJids: ['999@s.whatsapp.net'] }), JID)).toBe(false)
  })
})

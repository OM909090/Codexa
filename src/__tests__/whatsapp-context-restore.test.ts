import { describe, it, expect } from 'vitest'
import { relationshipsPreserved } from '../main/state/ownership'
import { makeSessionId } from '@shared/types'

/**
 * These two tests reproduce, exactly, two failures found in the LIVE
 * ~/.config/codexa/logs/codexa.log while auditing the WhatsApp workspace:
 *
 *   WARN [codexa:memory:service] adoptWindow: refusing seed from another
 *        session (history graft) {"key":"whatsapp#167924698472564@lid",
 *        "refSession":"ws:whatsapp-9f72821a-..."}          (1,646 occurrences)
 *   WARN [codexa:knowledge:ingestion] registerAsset failed: SqliteError:
 *        NOT NULL constraint failed: ukg_assets.storage_ref   (per inbound media turn)
 *
 * Together they explain the reported symptom "the agent forgets who I am and
 * what we shared": the per-contact window was REBUILT EMPTY on every turn, and
 * media never reached durable storage.
 */
describe('relationshipsPreserved — channel keys carry no embedded session', () => {
  it('admits a WhatsApp contact session into its own conversation key', () => {
    // The key tail is a JID, NOT a session id. Comparing it to the session id
    // (what the old implementation did) could never match, so EVERY seed of
    // this conversation's own history was refused.
    const sid = makeSessionId('whatsapp', '9f72821a-e7dd-4a15-80f8-136a8495a305')
    expect(relationshipsPreserved('whatsapp#167924698472564@lid', sid)).toBe(true)
  })

  it('admits the shared relay lane and a group key', () => {
    const sid = makeSessionId('whatsapp', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
    expect(relationshipsPreserved('whatsapp#relay', sid)).toBe(true)
    expect(relationshipsPreserved('whatsapp#120363414083955653@g.us', sid)).toBe(true)
  })

  it('admits a Telegram chat key', () => {
    const sid = makeSessionId('telegram', '11111111-2222-3333-4444-555555555555')
    expect(relationshipsPreserved('telegram#5534299811', sid)).toBe(true)
  })

  it('STILL refuses a genuine cross-session graft', () => {
    // A session-scoped key naming session A must not adopt session B's
    // transcript. This is the isolation the gate exists for, and the fix above
    // must not weaken it.
    const a = makeSessionId('assistant', 'ffffffff-1111-2222-3333-444444444444')
    const b = makeSessionId('assistant', '99999999-8888-7777-6666-555555555555')
    expect(relationshipsPreserved(`assistant#${a}`, b)).toBe(false)
    expect(relationshipsPreserved(`assistant#${a}`, a)).toBe(true)
  })

  it('treats a bare workspace key as nothing to contradict', () => {
    const sid = makeSessionId('code', 'cccccccc-0000-0000-0000-000000000000')
    expect(relationshipsPreserved('assistant', sid)).toBe(true)
    expect(relationshipsPreserved('', sid)).toBe(true)
  })
})
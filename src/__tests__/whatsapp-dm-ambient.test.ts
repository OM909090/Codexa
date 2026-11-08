/**
 * DM ambient gate — a contact who addressed the assistant with nothing but a
 * greeting/emoji must be treated as "not asking", mirroring group ambient.
 *
 * Regression pin for the 2026-11-08 baby-clothes-in-a-greeting failure: the
 * assistant was told "the new message is a contact (not Om)" but given no
 * NO_REPLY option and no signal that the utterance carried no ask, so it
 * invented a whole shopping scenario just to have something to say. The
 * identical shape groups already handle — the DM path did not.
 */
import { describe, it, expect } from 'vitest'
import { buildWhatsAppTurnPrompt, isAmbientDm, NO_REPLY_TOKEN } from '../main/services/whatsapp/waContext'
const base = {
  kind: 'dm' as const,
  ownerName: 'Om',
  chatJid: '123@lid',
  chatName: 'Ashish',
  sender: { name: 'Ashish', jid: '123@lid', isOwner: false },
  text: '👋🏻',
  context: { mode: 'none' as const, lines: [], omitted: 0, newestTs: 0, full: false }
}
describe('isAmbientDm — strict but fail-open on ambiguity', () => {
  it('treats a bare greeting as ambient', () => {
    expect(isAmbientDm({ isOwner: false, text: '👋🏻' })).toBe(true)
    expect(isAmbientDm({ isOwner: false, text: 'Hi' })).toBe(true)
    expect(isAmbientDm({ isOwner: false, text: 'hey there 🙂' })).toBe(true)
  })
  it('treats a bare media marker as ambient', () => {
    expect(isAmbientDm({ isOwner: false, text: '[image]' })).toBe(true)
    expect(isAmbientDm({ isOwner: false, text: '[voice note]' })).toBe(true)
  })
  it('stays open on questions', () => {
    expect(isAmbientDm({ isOwner: false, text: 'kya chal raha hai?' })).toBe(false)
    expect(isAmbientDm({ isOwner: false, text: 'where are you' })).toBe(false)
  })
  it('stays open on imperatives', () => {
    expect(isAmbientDm({ isOwner: false, text: 'hey order food' })).toBe(false)
    expect(isAmbientDm({ isOwner: false, text: 'please call mom' })).toBe(false)
  })
  it('owner-typed messages are never ambient', () => {
    expect(isAmbientDm({ isOwner: true, text: '👋🏻' })).toBe(false)
  })
  it('owner-instruction turns are never ambient', () => {
    expect(isAmbientDm({ isOwner: false, text: 'hi', engagement: 'owner-instruction' })).toBe(false)
  })
})
describe('buildWhatsAppTurnPrompt — ambient DM envelope', () => {
  it('does NOT hand the agent an implicit work contract when the contact barely wrote', () => {
    const prompt = buildWhatsAppTurnPrompt({ ...base })
    expect(prompt).toContain('NOT addressed')
    expect(prompt).toContain(NO_REPLY_TOKEN)
    expect(prompt).not.toContain('CONTACT, not')
  })
  it('still tells the agent the sender is a contact when a real ask exists', () => {
    const prompt = buildWhatsAppTurnPrompt({ ...base, text: 'what are Em and Ashish doing tonight?' })
    expect(prompt).toContain('CONTACT, not')
    expect(prompt).not.toContain('NOT addressed')
  })
  it('the ambient line names the counterpart so the model cannot drift into inventing a topic', () => {
    const prompt = buildWhatsAppTurnPrompt({ ...base })
    expect(prompt).toMatch(/Ashish said very little/)
  })
})

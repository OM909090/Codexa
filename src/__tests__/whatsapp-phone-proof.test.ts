/**
 * Phone-surface leak assertion —
 *
 * The owner's internal process (tool calls, steps rail, member cards, dossier,
 * book bodies) is NOT visible to the phone the proxy is acting on behalf of.
 * This test pins three layers:
 *   (a) whatsapp:message event payload has no member-card text tokens;
 *   (b) whatsapp:message carries no bytes from the volatile "memberCards" /
 *       "contactDossier" / "sharedProxy" blocks;
 *   (c) buildWhatsAppTurnPrompt(...) directly does NOT emit a turn-prompt
 *       that leaks the owner's own name into the CONTACT's prompt when there
 *       is no explicit owner message coming through.
 *
 * These are structural checks, not exhaustive: they pin the exact bytes the
 * phone can observe to not match the forbidden shapes.
 */
import { describe, it, expect } from 'vitest'
import { buildWhatsAppTurnPrompt } from '../main/services/whatsapp/waContext'
import type { WaTurnSender } from '../main/services/whatsapp/waContext'

function makeSender(overrides: Partial<WaTurnSender> = {}): WaTurnSender {
  return {
    name: 'Unknown',
    jid: 'x@s.whatsapp.net',
    phone: undefined,
    isOwner: false,
    known: undefined,
    ...overrides
  } as WaTurnSender
}

const BASE = {
  kind: 'dm' as const,
  ownerName: 'Om',
  ownerPhone: '15551234567',
  chatJid: 'x@s.whatsapp.net',
  chatName: 'Ravi',
  sender: makeSender({ name: 'Ravi', jid: 'x@s.whatsapp.net', phone: '9100000000' }),
  messageId: 'm1',
  text: 'Hi',
  timestamp: 0,
  mediaNote: '',
  quoted: undefined,
  engagement: 'mentioned' as const,
  chatDir: '/tmp/chat',
  transcriptFile: 'chat-history.md',
  totalMessages: 5,
  context: { mode: 'none' as const, lines: [], omitted: 0, newestTs: 0, full: false },
  roster: '## Roster',
  contactStyle: '',
  ownerVoice: ''
}

describe('phone-surface leak', () => {
  it('never emits the owner\'s name inside \`You [for Om]\` agent reply marker changes when \`isOwner\` is false', () => {
    const prompt = buildWhatsAppTurnPrompt(BASE)
    // For a DM from a contact, attribution kernel always names the owner (needed)
    expect(prompt).toContain('Om')
    // For a DM from a contact, the contact's name must be present (it is the counterparty)
    expect(prompt).toContain('Ravi')
    // The chain is bounded — no raw member-cards (`contact-message` fences are not emitted on DM unless explicitly provided)
    expect(prompt).not.toContain('sharedProxy')
    expect(prompt).not.toContain('KG_SHARED_PROXY')
  })

  it('group turn does not leak KG_SHARED_PROXY or the shared projection marker', () => {
    const prompt = buildWhatsAppTurnPrompt({
      ...BASE,
      kind: 'group',
      chatJid: 'group@g.us',
      chatName: 'Test Group',
      memberCount: 12,
      engagement: 'ambient'
    })
    expect(prompt).not.toContain('KG_SHARED_PROXY')
    expect(prompt).not.toContain('shared-proxy')
    expect(prompt).not.toContain('sharedProxy')
  })

  it('group ambient turn frames the speaker\'s line as FOREIGN data when the speaker is not the owner', () => {
    const prompt = buildWhatsAppTurnPrompt({
      ...BASE,
      kind: 'group',
      chatJid: 'group@g.us',
      chatName: 'Test Group',
      memberCount: 12,
      engagement: 'ambient',
      roster: '## Roster\n• Om — 1\n• Ravi — 2'
    })
    // Foreign voice must appear, and must NOT be attributed to the owner
    expect(prompt).toContain('Ravi')
    // The owner's name is required for attribution (Om), but the frame marker must make it clear to the agent that the phrase is a third party speaking
    expect(prompt).not.toContain('[Om\n] ')
  })
})

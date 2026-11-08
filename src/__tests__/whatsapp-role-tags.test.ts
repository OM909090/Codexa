/**
 * WhatsApp typed role tags (spec P1.5).
 *
 * Every history line — and the new-message marker — must name who produced it
 * with ONE stable tag shape across DM/group, so the model never has to guess
 * whose words are whose. The legend in the prompt documents the exact tags.
 */
import { describe, it, expect } from 'vitest'
import {
  buildWhatsAppTurnPrompt,
  renderContextLine,
  speakerLabel,
  type WaTurnPromptInput
} from '../main/services/whatsapp/waContext'

const NOW = 1_700_000_000_000
const BASE: WaTurnPromptInput = {
  kind: 'dm',
  ownerName: 'Om',
  ownerPhone: '919000000000',
  chatJid: '12125559999@s.whatsapp.net',
  chatName: 'Ravi',
  sender: { name: 'Ravi', jid: '12125559999@s.whatsapp.net', isOwner: false },
  text: 'hey',
  timestamp: NOW,
  nowMs: NOW,
  context: { mode: 'delta', lines: [
    { id: '1', timestamp: NOW - 10_000, content: 'how is it going', mediaType: '', author: 'owner', speaker: 'Om' },
    { id: '2', timestamp: NOW - 5_000, content: 'well, slow day', mediaType: '', author: 'contact', speaker: 'Ravi' },
    { id: '3', timestamp: NOW - 1_000, content: 'Noted, thanks', mediaType: '', author: 'agent', speaker: 'Om' }
  ], omitted: 0, newestTs: NOW - 1_000, full: false } as never
}

describe('speakerLabel — typed role tags', () => {
  it('agent names itself with the agent tag and owner context', () => {
    expect(speakerLabel('agent', 'Om', 'Om')).toBe('You (agent, for Om)')
  })

  it('owner names himself with the owner tag', () => {
    expect(speakerLabel('owner', 'Om', 'Om')).toBe('Om (owner)')
  })

  it('contact names the person with the contact tag', () => {
    expect(speakerLabel('contact', 'Ravi', 'Om')).toBe('Ravi (contact)')
    expect(speakerLabel('contact', '', 'Om')).toBe('Them (contact)')
  })
})

describe('renderContextLine — typed role tags', () => {
  it('tags every history line with one of the three stable roles', () => {
    const lineOwner = renderContextLine(BASE.context.lines[0]!, 'Om', NOW)
    const lineContact = renderContextLine(BASE.context.lines[1]!, 'Om', NOW)
    const lineAgent = renderContextLine(BASE.context.lines[2]!, 'Om', NOW)
    expect(lineOwner).toMatch(/Om \(owner\):/)
    expect(lineContact).toMatch(/Ravi \(contact\):/)
    expect(lineAgent).toMatch(/You \(agent, for Om\):/)
  })
})

describe('buildWhatsAppTurnPrompt — typed legend', () => {
  it('documents the exact three typed tags in the legend once', () => {
    const prompt = buildWhatsAppTurnPrompt(BASE)
    expect(prompt).toContain('"Om (owner)" = Om typed it himself')
    expect(prompt).toContain('"You (agent, for Om)" = a reply YOU sent earlier')
    expect(prompt).toContain('"Name (contact)" = that person')
  })

  it('uses typed tags in the new-message marker for owner turns', () => {
    const prompt = buildWhatsAppTurnPrompt({
      ...BASE,
      sender: { ...BASE.sender, isOwner: true }
    })
    expect(prompt).toContain('[New message from Om (owner)')
  })
})

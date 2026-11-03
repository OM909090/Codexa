import { describe, it, expect } from 'vitest'
import { composeSystemPrompt } from '../main/agent/context/systemPrompt'

/**
 * TELEGRAM LONG-FORM vs WHATSAPP SHORT
 * ────────────────────────────────────
 * Telegram is the owner's own phone: answers may be long, beautiful, and
 * human-friendly with NO length cap. WhatsApp is a contact on a phone: replies
 * stay SHORT but meaningful and mirror the chat's register. These tests pin
 * that split at the prompt layer (the bridges already chunk long Telegram
 * sends, so nothing truncates).
 */

function stable(ws: 'telegram' | 'whatsapp'): string {
  return composeSystemPrompt({ workspace: ws, voice: false, island: false, vision: 'no' }).stable
}

describe('telegram — long-form, no cap', () => {
  it('removes the 1-10-word brevity cap', () => {
    const s = stable('telegram')
    expect(s).toMatch(/no length limit/i)
    expect(s).not.toMatch(/1 to 10 words/)
  })

  it('keeps phone readability + plain-text (no markdown)', () => {
    const s = stable('telegram')
    expect(s).toMatch(/short paragraphs/i)
    expect(s).toMatch(/PLAIN TEXT/)
  })

  it('still finishes multi-step work in one turn', () => {
    expect(stable('telegram')).toMatch(/FINISH THE JOB/i)
  })
})

describe('whatsapp — short but meaningful', () => {
  it('keeps the brevity doctrine', () => {
    const s = stable('whatsapp')
    expect(s).toMatch(/1 to 10 words/)
  })

  it('grounds replies in the whole conversation + memory', () => {
    const s = stable('whatsapp')
    expect(s).toMatch(/WHOLE CONTEXT|whole conversation/i)
  })
})

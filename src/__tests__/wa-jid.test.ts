import { describe, it, expect } from 'vitest'
import {
  classifyJid,
  normalizeJid,
  phoneDigits,
  displayJid,
  isGroupJid,
  isLidJid,
  parseAgentDirective
} from '../main/services/waJid'

describe('waJid — classification', () => {
  it('classifies each JID form', () => {
    expect(classifyJid('15551234567@s.whatsapp.net')).toBe('phone')
    expect(classifyJid('15551234567:12@s.whatsapp.net')).toBe('phone')
    expect(classifyJid('99999999@lid')).toBe('lid')
    expect(classifyJid('12036-1600000000@g.us')).toBe('group')
    expect(classifyJid('status@broadcast')).toBe('broadcast')
    expect(classifyJid('garbage')).toBe('unknown')
    expect(isGroupJid('x@g.us')).toBe(true)
    expect(isLidJid('x@lid')).toBe(true)
  })
})

describe('waJid — normalization (stable routing key)', () => {
  it('strips the :device suffix and canonicalizes host', () => {
    expect(normalizeJid('15551234567:12@s.whatsapp.net')).toBe('15551234567@s.whatsapp.net')
    expect(normalizeJid('15551234567@c.us')).toBe('15551234567@s.whatsapp.net')
    expect(normalizeJid('15551234567@s.whatsapp.net')).toBe('15551234567@s.whatsapp.net')
    expect(normalizeJid('99999999:3@lid')).toBe('99999999@lid')
    expect(normalizeJid('12036-1600000000@g.us')).toBe('12036-1600000000@g.us')
  })
  it('never throws on junk', () => {
    expect(normalizeJid(undefined)).toBe('')
    expect(normalizeJid('')).toBe('')
    expect(normalizeJid('nohost')).toBe('nohost')
  })
})

describe('waJid — phone digits + display', () => {
  it('extracts digits only for real phone jids (device stripped)', () => {
    expect(phoneDigits('15551234567@s.whatsapp.net')).toBe('15551234567')
    expect(phoneDigits('15551234567:9@s.whatsapp.net')).toBe('15551234567')
    expect(phoneDigits('99999999@lid')).toBe('') // a LID is NOT a phone number
    expect(phoneDigits('x@g.us')).toBe('')
  })
  it('never renders a LID or group id as a fake +number (the wrong-country bug)', () => {
    expect(displayJid('15551234567@s.whatsapp.net')).toBe('+15551234567')
    expect(displayJid('99999999@lid')).toBe('WhatsApp user')
    expect(displayJid('12036-1600000000@g.us')).toBe('Group chat')
    expect(displayJid(undefined)).toBe('Unknown')
  })
})

describe('waJid — group agent directive parsing', () => {
  const TAG = 'jarvis'
  it('detects an @tag mention and cleans the body', () => {
    const d = parseAgentDirective('@jarvis what time is the meeting?', TAG)
    expect(d.mentioned).toBe(true)
    expect(d.hold).toBe(false)
    expect(d.cleaned).toBe('what time is the meeting?')
  })
  it('detects the tag without @ and mid-sentence', () => {
    expect(parseAgentDirective('hey jarvis help', TAG).mentioned).toBe(true)
    expect(parseAgentDirective('no mention here', TAG).mentioned).toBe(false)
  })
  it('does NOT trigger on a substring of another word', () => {
    expect(parseAgentDirective('jarvisson said hi', TAG).mentioned).toBe(false)
  })
  it('recognizes @tag _hold / _resume only after the tag', () => {
    expect(parseAgentDirective('@jarvis _hold', TAG)).toMatchObject({ mentioned: true, hold: true, resume: false })
    expect(parseAgentDirective('@jarvis _resume', TAG)).toMatchObject({ mentioned: true, resume: true, hold: false })
    // the word "hold" alone (not after the tag) must NOT pause the agent
    expect(parseAgentDirective('please hold on everyone', TAG).hold).toBe(false)
  })
  it('honors a native mention even when the text tag is absent', () => {
    const d = parseAgentDirective('can you summarize this?', TAG, true)
    expect(d.mentioned).toBe(true)
    expect(d.cleaned).toBe('can you summarize this?')
  })
  it('honors a leading _hold control under a native mention', () => {
    expect(parseAgentDirective('_hold', TAG, true)).toMatchObject({ mentioned: true, hold: true })
  })
  it('empty tag falls back to native mention only', () => {
    expect(parseAgentDirective('hello', '', false).mentioned).toBe(false)
    expect(parseAgentDirective('hello', '', true).mentioned).toBe(true)
  })
})

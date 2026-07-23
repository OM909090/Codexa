/**
 * Pure WhatsApp mention/roster helpers: extracting @<number> mentions into
 * JIDs (7–15 digits only, deduped) and formatting a group roster for the prompt.
 */
import { describe, it, expect } from 'vitest'
import { extractMentionJids, formatGroupRoster } from '../main/services/messaging/waMentions'

describe('extractMentionJids', () => {
  it('maps @<number> tokens to WhatsApp JIDs, deduped and order-preserving', () => {
    expect(extractMentionJids('Hi @919876543210 and @15551234567!')).toEqual([
      '919876543210@s.whatsapp.net',
      '15551234567@s.whatsapp.net'
    ])
    expect(extractMentionJids('ping @919876543210 @919876543210')).toEqual(['919876543210@s.whatsapp.net'])
  })

  it('ignores short numbers and non-mentions', () => {
    expect(extractMentionJids('meet at 3:30, item @12 of 5')).toEqual([]) // too short
    expect(extractMentionJids('email me@example.com')).toEqual([]) // not a number
    expect(extractMentionJids('no mentions here')).toEqual([])
  })
})

describe('formatGroupRoster', () => {
  it('lists members with numbers + count and an @-mention hint', () => {
    const s = formatGroupRoster('Team', 3, [
      { name: 'Alice', phone: '919876543210', admin: true },
      { name: 'Bob', phone: '15551234567' },
      { name: 'Carol' }
    ])
    expect(s).toContain('Group "Team" has 3 participants')
    expect(s).toContain('- Alice — @919876543210 (admin)')
    expect(s).toContain('- Bob — @15551234567')
    expect(s).toContain('- Carol')
  })

  it('returns empty string when there are no members', () => {
    expect(formatGroupRoster('X', 0, [])).toBe('')
  })

  it('caps a huge roster with a "+N more" note', () => {
    const members = Array.from({ length: 100 }, (_, i) => ({ name: `P${i}`, phone: `1555000${String(i).padStart(4, '0')}` }))
    const s = formatGroupRoster('Big', 100, members)
    expect(s).toContain('…(+36 more)')
  })
})

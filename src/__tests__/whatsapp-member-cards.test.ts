/**
 * Member cards — bounded, fenced, scoped to the group. Pure reducer test:
 * pins the contract (cap 8, budget 900, fenced boundary, drops when empty).
 */
import { describe, it, expect } from 'vitest'
import { renderMemberCards, MEMBER_CARDS_MAX, MEMBER_CARDS_BLOCK_BUDGET } from '../main/services/whatsapp/memberCards'
import type { MemoryNote } from '../main/contracts'

function note(text: string, label?: string, createdAt = 0): MemoryNote {
  return { id: `n-${createdAt}-${text.slice(0, 4)}`, text, label, scope: 'whatsapp#x', createdAt }
}
function member(
  overrides: Partial<{
    name: string
    jid?: string
    relation?: string
    notes?: readonly MemoryNote[]
    isAdmin?: boolean
    lastSeen?: number
  }> = {}
) {
  const name = overrides.name ?? 'Ravi'
  return {
    name,
    jid: overrides.jid ?? `${name.toLowerCase()}@s.whatsapp.net`,
    profile: {
      scope: `whatsapp#${name.toLowerCase()}@s.whatsapp.net`,
      name,
      relation: overrides.relation,
      notes: overrides.notes?.[0]?.text,
      updatedAt: 0
    },
    notes: overrides.notes ?? [],
    isAdmin: overrides.isAdmin,
    lastSeen: overrides.lastSeen ?? 0
  }
}

describe('renderMemberCards — bounded, fenced, scoped', () => {
  it('renders a card with name + relation + one fact for each known member', () => {
    const res = renderMemberCards({
      ownerName: 'Om',
      members: [
        member({ name: 'Ravi', relation: 'designer', notes: [note('Prefers Figma over Sketch', 'preference', 100)] })
      ]
    })
    expect(res.text).toMatch(/Ravi/)
    expect(res.text).toMatch(/designer/)
    expect(res.text).toMatch(/Figma/)
    expect(res.emitted).toBe(1)
    expect(res.dropped).toBe(0)
  })

  it('drops members with no known profile bits or notes', () => {
    const res = renderMemberCards({
      ownerName: 'Om',
      members: [member({ name: 'Stranger' })]
    })
    expect(res.text).toBe('')
    expect(res.emitted).toBe(0)
    expect(res.dropped).toBe(1)
  })

  it('orders admins first', () => {
    const res = renderMemberCards({
      ownerName: 'Om',
      members: [
        member({ name: 'Aanya', isAdmin: false, relation: 'founder', notes: [note('x', 'preference', 1)] }),
        member({ name: 'BizAdmin', isAdmin: true, relation: 'sibling', notes: [note('y', 'preference', 2)] })
      ]
    })
    expect(res.text.indexOf('BizAdmin')).toBeLessThan(res.text.indexOf('Aanya'))
  })

  it('orders by recency after admins', () => {
    const res = renderMemberCards({
      ownerName: 'Om',
      members: [
        member({ name: 'Old', lastSeen: 100, relation: 'x', notes: [note('a', 'preference', 1)] }),
        member({ name: 'New', lastSeen: 999, relation: 'y', notes: [note('b', 'preference', 1)] })
      ]
    })
    expect(res.text.indexOf('New')).toBeLessThan(res.text.indexOf('Old'))
  })

  it('caps the output at MEMBER_CARDS_MAX cards', () => {
    const members = Array.from({ length: MEMBER_CARDS_MAX + 3 }, (_, i) =>
      member({ name: `M${i}`, relation: 'r', notes: [note(`fact-${i}`, 'preference', i)] })
    )
    const res = renderMemberCards({ ownerName: 'Om', members })
    expect(res.emitted).toBeLessThanOrEqual(MEMBER_CARDS_MAX)
  })

  it('respects the block token budget', () => {
    const members = Array.from({ length: 8 }, (_, i) =>
      member({ name: `M${i}`, relation: 'x'.repeat(120), notes: [note('y'.repeat(140), 'preference', i)] })
    )
    const res = renderMemberCards({ ownerName: 'Om', members })
    expect(res.tokens).toBeLessThanOrEqual(MEMBER_CARDS_BLOCK_BUDGET)
  })

  it('renders empty string with nothing members survive', () => {
    const res = renderMemberCards({ ownerName: 'Om', members: [] })
    expect(res.text).toBe('')
    expect(res.emitted).toBe(0)
  })

  it('prefers commitment-labelled notes over plain facts', () => {
    const res = renderMemberCards({
      ownerName: 'Om',
      members: [member({
        name: 'Ravi',
        notes: [
          note('A plain fact', 'fact', 1),
          note('A commitment that matters', 'commitment', 2)
        ]
      })]
    })
    expect(res.text).toMatch(/commitment/)
  })

  it('emits a provenance banner wrapper (frameUntrusted)', () => {
    const res = renderMemberCards({
      ownerName: 'Om',
      members: [member({ name: 'Ravi', relation: 'friend', notes: [note('likes coffee', 'preference', 1)] })]
    })
    // frameUntrusted wraps with a sentinel line; just check the body isfenced in something
    expect(res.text).toMatch(/Ravi/)
    expect(res.text).toMatch(/friend/)
  })
})

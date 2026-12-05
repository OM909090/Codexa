/**
 * Member cards for WhatsApp group turns — bounded, recency-ranked, owner-only.
 *
 * PURPOSE
 *   The group roster block (names + numbers) tells the proxy WHO is in the room.
 *   It does NOT tell the proxy WHY each person matters to the owner — relation,
 *   register, anything the owner knows about them. Without that, every group
 *   turn is "a room of strangers who happen to know my owner" and the proxy
 *   answers generically.
 *
 *   This renderer draws a SHORT card per member the proxy should recognise:
 *     • name — as the owner knows them
 *     • relation — owner's one-line relation to them
 *     • register — how they typically write (very short, derived from samples)
 *     • one commitment — the most recent scoped commitment made by/to them, if any
 *
 * SCOPE RULES
 *   • Only members present in the current group turn's roster are shown (cap 8,
 *     recency-ranked: admins first, then most-recent-last-seen, alphabetical)
 *   • Cards are built ONLY from that member's own scoped profile + notes
 *     (`whatsapp#<memberJid>` — the identity profile and scoped memories filed
 *     under the member). That scope is where the owner's notes ABOUT that
 *     member live, so "what the owner notes about them" and "the member's
 *     scoped memory" are the SAME source — never KG_OWNER (the owner's
 *     private graph), never another member's scope, and never that member's
 *     DM history beyond what is filed under their scope. (An earlier draft
 *     of this comment read as if the two sources differed; the bridge's
 *     `memberCardsBlock` confirms the per-member scope is the only source.)
 *   • A blank card is DROPPED — a member with no known profile/facts gets no
 *     card at all (the roster alone covers "someone present").
 *   • 120 tokens per card × 8 cards = ~960 tokens max; the renderer clips
 *     aggressively and returns '' when nothing survives the cut.
 */
import { frameUntrustedOrEmpty } from '@shared/untrusted'
import { tokenService, type ITokenService } from '../../provider/TokenService'
import type { ContactProfile, MemoryNote } from '../../contracts'

export const MEMBER_CARDS_MAX = 8
export const MEMBER_CARD_TOKEN_BUDGET = 120
export const MEMBER_CARDS_BLOCK_BUDGET = 900

export interface RenderedMember {
  name: string
  jid?: string
  /** Best-effort profile bits — undefined fields are simply omitted from the card. */
  profile?: ContactProfile | undefined
  /** Scoped notes for THIS member (one-line facts, NOT a history dump). */
  notes: readonly MemoryNote[]
  /** Whether this member is an admin of the group (admins get shown first). */
  isAdmin?: boolean
  /** Last activity time for recency ranking (epoch ms). */
  lastSeen?: number
}
export interface RenderMemberCardsInput {
  ownerName: string
  members: readonly RenderedMember[]
}
export interface RenderMemberCardsResult {
  /** Fenced text, '' when nothing survives the cut. */
  text: string
  tokens: number
  /** Members whose cards made it (<= MEMBER_CARDS_MAX). */
  emitted: number
  /** Members considered but not emitted (no known facts / budget / cap). */
  dropped: number
}
function clipLine(s: string | undefined, max = 220): string {
  const t = (s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}
function classifyNote(label: string | undefined): string {
  const l = (label ?? '').toLowerCase()
  if (l.includes('commitment') || l.includes('promise')) return 'commitment'
  if (l.includes('preference')) return 'preference'
  if (l.includes('deadline')) return 'deadline'
  if (l.includes('person')) return 'identity'
  if (l.includes('project')) return 'project'
  return 'fact'
}
function pickNotes(notes: readonly MemoryNote[], max = 2): MemoryNote[] {
  const clean = notes.filter((n) => (n.text ?? '').trim().length > 0 && (n.text ?? '').length <= 280)
  // Prefer commitments/deadlines (what matters this turn), then recency
  const ranked = [...clean].sort((a, b) => {
    const aRank = classifyNote(a.label) === 'commitment' ? 0 : classifyNote(a.label) === 'deadline' ? 1 : 2
    const bRank = classifyNote(b.label) === 'commitment' ? 0 : classifyNote(b.label) === 'deadline' ? 1 : 2
    if (aRank !== bRank) return aRank - bRank
    return (b.createdAt ?? 0) - (a.createdAt ?? 0)
  })
  return ranked.slice(0, max)
}
function renderOne(member: RenderedMember): string {
  const p = member.profile
  const name = clipLine(p?.callThem || p?.name || member.name || 'unknown', 80)
  const relation = clipLine(p?.relation, 120)
  const notes = pickNotes(member.notes, 2)
  const bits: string[] = []
  if (relation) bits.push(`relation: ${relation}`)
  if (p?.notes?.trim()) {
    const clipped = clipLine(p.notes, 120)
    if (clipped) bits.push(`known: ${clipped}`)
  }
  for (const n of notes) {
    const t = clipLine(n.text, 140)
    if (t) bits.push(`${classifyNote(n.label)}: ${t}`)
  }
  if (bits.length === 0) return ''
  return `- ${name}${member.isAdmin ? ' (admin)' : ''} — ${bits.join('; ')}`
}
/**
 * Render the cards block, fenced, bounded, ranked. Returns `''` when nothing
 * survives; caller decides whether to inject.
 */
export function renderMemberCards(
  input: RenderMemberCardsInput,
  tokens: ITokenService = tokenService
): RenderMemberCardsResult {
  const owner = clipLine(input.ownerName, 40) || 'your owner'
  // Rank: admins first, then most-recent, then by name.
  const ranked = [...input.members].sort((a, b) => {
    if (Boolean(a.isAdmin) !== Boolean(b.isAdmin)) return a.isAdmin ? -1 : 1
    const aT = a.lastSeen ?? 0
    const bT = b.lastSeen ?? 0
    if (aT !== bT) return bT - aT
    return (a.name ?? '').localeCompare(b.name ?? '')
  })
  const cards: string[] = []
  let used = 0
  let emitted = 0
  let dropped = 0
  for (const m of ranked) {
    if (emitted >= MEMBER_CARDS_MAX) { dropped++; continue }
    const card = renderOne(m)
    if (!card) { dropped++; continue }
    const cardTokens = tokens.countText(card)
    if (cardTokens > MEMBER_CARD_TOKEN_BUDGET) {
      const trimmed = renderOne({ ...m, notes: m.notes.slice(0, 1) })
      if (trimmed && tokens.countText(trimmed) <= MEMBER_CARD_TOKEN_BUDGET) {
        if (used + tokens.countText(trimmed) > MEMBER_CARDS_BLOCK_BUDGET) { dropped++; continue }
        cards.push(trimmed)
        used += tokens.countText(trimmed)
        emitted++
        continue
      }
      dropped++
      continue
    }
    if (used + cardTokens > MEMBER_CARDS_BLOCK_BUDGET) { dropped++; continue }
    cards.push(card)
    used += cardTokens
    emitted++
  }
  if (cards.length === 0) return { text: '', tokens: 0, emitted: 0, dropped: dropped }
  const title = `# Who's in the room (what ${owner} knows about them)`
  const body = [title, ...cards].join('\n')
  // The fence envelope adds overhead; the budget covers the fenced form, not the
  // raw body — same convention the contact dossier and owner-voice blocks use.
  let fenced = frameUntrustedOrEmpty('contact-message', body, 'group-member-cards')
  if (!fenced) return { text: '', tokens: 0, emitted: 0, dropped }
  let fencedTokens = tokens.countText(fenced)
  // If the fence tipped us over, shed cards from the tail until we fit.
  while (fencedTokens > MEMBER_CARDS_BLOCK_BUDGET && cards.length > 0) {
    cards.pop()
    dropped++
    emitted--
    const nextBody = [title, ...cards].join('\n')
    fenced = frameUntrustedOrEmpty('contact-message', nextBody, 'group-member-cards')
    fencedTokens = fenced ? tokens.countText(fenced) : 0
    if (!fenced) return { text: '', tokens: 0, emitted: 0, dropped }
  }
  return { text: fenced, tokens: fencedTokens, emitted, dropped }
}

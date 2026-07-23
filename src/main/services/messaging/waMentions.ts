/**
 * Pure helpers for WhatsApp group awareness: turning `@<number>` tokens in the
 * agent's reply into real WhatsApp mention JIDs, and formatting a group's
 * roster (names + numbers) so the agent knows who is present and can @mention
 * them. Pure so they are unit-testable and carry no Baileys dependency.
 */

/**
 * Extract `@<number>` mention targets from reply text and map each to a
 * WhatsApp JID (`<digits>@s.whatsapp.net`). Requires 7–15 digits so ordinary
 * short numbers (times, small counts) don't become bogus mentions. Deduped and
 * order-preserving.
 */
export function extractMentionJids(text: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const re = /@(\d{7,15})(?!\d)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const jid = `${m[1]}@s.whatsapp.net`
    if (!seen.has(jid)) {
      seen.add(jid)
      out.push(jid)
    }
  }
  return out
}

export interface RosterMember {
  name: string
  /** E.164 digits (no +), when the participant is addressable by phone. */
  phone?: string
  admin?: boolean
}

/**
 * Build the roster block injected into a group turn's prompt so the agent knows
 * the participants and can @mention them by number. Returns '' when there are
 * no members (nothing to inject). Bounded so a huge group can't blow the prompt.
 */
export function formatGroupRoster(subject: string, count: number, members: RosterMember[]): string {
  if (members.length === 0) return ''
  const shown = members.slice(0, 64)
  const example = shown.find((m) => m.phone)?.phone ?? '15551234567'
  const lines = shown.map((m) => `- ${m.name}${m.phone ? ` — @${m.phone}` : ''}${m.admin ? ' (admin)' : ''}`)
  const omitted = members.length - shown.length
  const more = omitted > 0 ? [`…(+${omitted} more)`] : []
  return [
    `Group "${subject}" has ${count} participant${count === 1 ? '' : 's'}. To @mention someone in your reply, write @<their-number> (e.g. @${example}); it becomes a real mention that notifies them.`,
    ...lines,
    ...more
  ].join('\n')
}

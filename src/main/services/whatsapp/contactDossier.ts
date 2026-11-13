/**
 * Contact dossier renderer — the scoped, bounded context block the WhatsApp
 * proxy injects for ONE counterparty (a phone contact or a group).
 *
 * WHAT THIS IS
 *   The proxy, on any turn, should know a little about WHO it is talking to —
 *   name, relationship to the owner, how to address them, ongoing matters — so
 *   a reply reads like Continuity, not like a stranger's. That knowledge comes
 *   from exactly two stores the proxy is allowed to see, and only for this
 *   scope:
 *
 *     1. `IdentityService.getProfile(`whatsapp#<jid>`)` — the narrow record the
 *        owner (or an earlier turn via remember_contact) maintains for this
 *        person/group (name, relation, what to call them, short notes).
 *     2. `IdentityService.listMemories('whatsapp#<jid>')` — the per-scope
 *        memory notes (facts/commitments/preferences) written ONLY for this
 *        chat. The gateway never yields the owner's global memory into a
 *        WhatsApp turn, so this is the correct and only set the proxy sees.
 *
 * WHAT THIS IS NOT
 *   • Not the owner's about/skills/recipes/KG — those are gated by workspace
 *     for every other volatile block; we do NOT open a back door here.
 *   • Not a summary of the whole history (that is the seed/transcript's job).
 *   • Not a growth system. The deterministic capture pass decides what is worth
 *     writing next; this renderer only DISPLAYS what is already persisted.
 *
 * Pure module (no Electron, no state): the bridge injects, the model reads, the
 * tests pin the shape — so mis-fencing or token creep is caught in unit tests.
 */
import { frameUntrustedOrEmpty } from '@shared/untrusted'
import { tokenService, type ITokenService } from '../../provider/TokenService'
import type { ContactProfile, MemoryNote } from '../../contracts'
/** Hard cap in approximate tokens — the dossier is a hint, not a file. */
export const DOSSIER_TOKEN_BUDGET = 320
/** Never show more than this many notes in a single dossier render. */
export const DOSSIER_MAX_NOTES = 8
/** Per-line character cap so one verbose note can't blow the budget. */
export const DOSSIER_MAX_LINE_CHARS = 220
/** Kind labels we surface to the model; others are dropped (we keep this honest). */
const VISIBLE_LABELS = new Set(['commitment', 'preference', 'fact', 'person', 'project', 'owner_instruction', 'deadline'])
export interface RenderDossierInput {
  ownerName: string
  /** The stored profile for this scope, if any. */
  profile?: ContactProfile | undefined
  /** The scope's durable notes (scope `whatsapp#<jid>` already applied by caller). */
  notes: readonly MemoryNote[]
  /** Now, for recency ordering. Defaults Date.now(). */
  now?: number
}
export interface RenderDossierResult {
  /** Fenced text block, or '' when there is nothing meaningful to render. */
  text: string
  /** Approximate tokens used (for the budget accounting). */
  tokens: number
  /** How many notes made it in (<= DOSSIER_MAX_NOTES). */
  includedNotes: number
  /** How many candidate notes were dropped to honor the cap. */
  droppedNotes: number
  /** Approximate tokens the profile lines consumed. */
  profileTokens: number
}
/** What kind of memory is useful here, from its label (best-effort). */
function classify(note: MemoryNote): 'commitment' | 'preference' | 'fact' | 'person' | 'project' | 'deadline' | 'other' {
  const label = (note.label ?? '').toLowerCase()
  if (label.includes('commitment') || label.includes('promise') || label.includes('follow')) return 'commitment'
  if (label.includes('preference') || label.includes('likes') || label.includes('style')) return 'preference'
  if (label.includes('deadline') || label.includes('due')) return 'deadline'
  if (label.includes('person') || label.includes('contact')) return 'person'
  if (label.includes('project')) return 'project'
  return 'fact'
}
/** Pick the notes worth showing, newest-first. */
function pickNotes(notes: readonly MemoryNote[], max = DOSSIER_MAX_NOTES): MemoryNote[] {
  const visible = notes.filter((n) => {
    const label = (n.label ?? '').toLowerCase()
    // Opaque note with no label at all is acceptable — surface it as a fact.
    if (!label) return true
    // Labels we deliberately do not surface (e.g. owner storage, credentials).
    if (label === 'secret' || label.includes('credential') || label.includes('password')) return false
    // Visible steers via label; otherwise show plain facts.
    for (const k of VISIBLE_LABELS) if (label.includes(k)) return true
    return label === 'fact' || label === 'note' || label === 'memory'
  })
  return visible.slice(-max).reverse()
}
/** A single notes line, clipped. */
function noteLine(n: MemoryNote): string {
  const kind = classify(n)
  const text = (n.text ?? '').replace(/\s+/g, ' ').trim()
  const clipped = text.length > DOSSIER_MAX_LINE_CHARS ? `${text.slice(0, DOSSIER_MAX_LINE_CHARS - 1)}…` : text
  return `- [${kind}] ${clipped}`
}
/** Render the OWNER-nameable lines from the profile (never leak about). */
function profileLines(ownerName: string, p: ContactProfile | undefined): string[] {
  const out: string[] = []
  if (!p) return out
  const name = (p.name ?? '').trim()
  const callThem = (p.callThem ?? '').trim()
  const relation = (p.relation ?? '').trim()
  const head = callThem || name
  if (head) out.push(`- You know them as: ${head}${name && name !== head ? ` (full: ${name})` : ''}`)
  if (relation) out.push(`- Their relationship: ${relation}`)
  if (p.notes?.trim()) {
    const clipped = p.notes.replace(/\s+/g, ' ').trim()
    const c = clipped.length > DOSSIER_MAX_LINE_CHARS ? `${clipped.slice(0, DOSSIER_MAX_LINE_CHARS - 1)}…` : clipped
    out.push(`- What ${ownerName} knows: ${c}`)
  }
  return out
}
/**
 * Render the dossier block for the current counterpart.
 * Returns `{ text: '', tokens: 0, includedNotes: 0, ... }` when there is no
 * usable signal (no profile and no notes) — the caller should then omit it.
 */
export function renderDossier(input: RenderDossierInput, tokens: ITokenService = tokenService): RenderDossierResult {
  const owner = (input.ownerName || 'your owner').trim() || 'your owner'
  const profileLinesOut = profileLines(owner, input.profile)
  const chosen = pickNotes(input.notes)
  const dropped = Math.max(0, input.notes.length - chosen.length)
  // Build the body within the budget — profile first (it's what the reply will
  // address them by), then notes newest-first.
  const body: string[] = []
  if (profileLinesOut.length > 0) {
    body.push('Who they are:')
    body.push(...profileLinesOut)
  }
  if (chosen.length > 0) {
    if (body.length > 0) body.push('')
    body.push('What you know about them so far (from earlier chats here):')
    body.push(...chosen.map(noteLine))
  }
  if (body.length === 0) return { text: '', tokens: 0, includedNotes: 0, droppedNotes: input.notes.length, profileTokens: 0 }
  const raw = body.join('\n')
  // Clip to the budget. frameUntrusted adds overhead, so count the fenced form.
  const fenced = frameUntrustedOrEmpty('identity-profile', `# About the other person in this chat\n${raw}`, 'whatsapp')
  if (!fenced) return { text: '', tokens: 0, includedNotes: 0, droppedNotes: input.notes.length, profileTokens: 0 }
  // Steady the count under budget: drop trailing note lines one at a time if over.
  let text = fenced
  let used = tokens.countText(text)
  if (used > DOSSIER_TOKEN_BUDGET && chosen.length > 0) {
    const lines = [...body]
    // The notes start after the "What you know" line. Find it; peel lines from the end.
    let cut = 0
    while (used > DOSSIER_TOKEN_BUDGET && lines[lines.length - 1]?.startsWith('- [')) {
      lines.pop()
      cut++
      text = frameUntrustedOrEmpty('identity-profile', `# About the other person in this chat\n${lines.join('\n')}`, 'whatsapp')
      used = tokens.countText(text)
      if (lines.length === 0) break
    }
    const kept = chosen.length - cut
    const profileTokens = tokens.countText(profileLinesOut.join('\n'))
    return { text, tokens: used, includedNotes: Math.max(0, kept), droppedNotes: input.notes.length - Math.max(0, kept), profileTokens }
  }
  const profileTokens = tokens.countText(profileLinesOut.join('\n'))
  return { text, tokens: used, includedNotes: chosen.length, droppedNotes: dropped, profileTokens }
}

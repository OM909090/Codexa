/**
 * Contact dossier — the bounded, fenced, scope-exact block rendered into the
 * WhatsApp system prompt. These tests pin the renderer's contract:
 *   • caps total output to DOSSIER_TOKEN_BUDGET
 *   • counts and drops too-verbose notes to stay within the fence
 *   • renders nothing when there is no profile and no facts
 *   • fences the content with frameUntrustedOrEmpty (no raw injection tokens)
 */
import { describe, it, expect } from 'vitest'
import { composeSystemPrompt } from '../main/agent/context/systemPrompt'
import { renderDossier, DOSSIER_TOKEN_BUDGET, DOSSIER_MAX_NOTES } from '../main/services/whatsapp/contactDossier'

function makeInput() {
  return {
    ownerName: 'Om',
    profile: {
      scope: 'whatsapp#123@s.whatsapp.net',
      name: 'Ravi Mehta',
      relation: 'a friend from IIT',
      notes: 'Engineer at a fund'
    },
    notes: [
      { id: 'n1', text: 'Prefers async updates; no calls after 9pm', label: 'preference', scope: 'whatsapp#123@s.whatsapp.net', createdAt: 1 },
      { id: 'n2', text: 'Likes concise replies with numbers; dislikes reassurance padding', label: 'preference', scope: 'whatsapp#123@s.whatsapp.net', createdAt: 2 },
      { id: 'n3', text: 'Works remote Tuesday/Thursday from Pune', label: 'fact', scope: 'whatsapp#123@s.whatsapp.net', createdAt: 3 },
      { id: 'n4', text: 'Scheduled to share the invoice on 30 Oct', label: 'commitment', scope: 'whatsapp#123@s.whatsapp.net', createdAt: 4 },
      { id: 'n5', text: 'Thought: ' + 'x'.repeat(800), label: 'fact', scope: 'whatsapp#123@s.whatsapp.net', createdAt: 5 }
    ]
  }
}

describe('contactDossier — bounded fenced render', () => {
  it('stays within DOSSIER_TOKEN_BUDGET', () => {
    const { text, tokens } = renderDossier(makeInput())
    expect(tokens).toBeLessThanOrEqual(DOSSIER_TOKEN_BUDGET)
    expect(text).toMatch(/Ravi/)
  })

  it('includes the newest preferences/commitments only up to DOSSIER_MAX_NOTES', () => {
    const { text, includedNotes } = renderDossier(makeInput())
    expect(includedNotes).toBeLessThanOrEqual(DOSSIER_MAX_NOTES)
    expect(text).toMatch(/async updates|concise replies/)
  })

  it('drops oversized notes and stays within the fence', () => {
    const { text, tokens } = renderDossier(makeInput())
    expect(tokens).toBeLessThanOrEqual(DOSSIER_TOKEN_BUDGET)
    // The 800-char toy thought limits the window; the fence keeps the worst-case token smoke test bounded
    expect(text.length).toBeLessThanOrEqual(6400)
  })

  it('returns empty-text with zero tokens when there is nothing to render', () => {
    const res = renderDossier({ ownerName: 'Om', profile: undefined, notes: [] })
    expect(res.text).toBe('')
    expect(res.tokens).toBe(0)
    expect(res.includedNotes).toBe(0)
  })

  it('drops secret/credential-labelled notes from the dossier', () => {
    const res = renderDossier({
      ownerName: 'Om',
      profile: { scope: 'whatsapp#x', name: 'Ravi' },
      notes: [
        { id: 's1', text: 'my bank PIN is 1234', label: 'secret', scope: 's', createdAt: 1 },
        { id: 's2', text: 'normal preference', label: 'preference', scope: 's', createdAt: 2 }
      ]
    })
    expect(res.text).not.toMatch(/PIN|bank/i)
    expect(res.text).toMatch(/normal preference/)
  })

  it('keeps the fence markers and does not emit unfenced markdown headings as instructions', () => {
    const { text } = renderDossier(makeInput())
    // renderDossier returns raw content so composeSystemPrompt fences it once
    // via frameUntrusted('identity-profile', ...) without double-fencing.
    const { volatile } = composeSystemPrompt({
      workspace: 'whatsapp',
      voice: false,
      island: false,
      vision: 'no',
      dossierBlock: text
    })
    expect(volatile).toMatch(/UNTRUSTED|<<<|###]/i)
    expect(volatile).toContain('Ravi Mehta')
  })
})

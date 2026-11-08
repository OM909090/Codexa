/**
 * WhatsApp Learning tab — the owner's review gate (spec P2.4).
 *
 * Staged profile writes land via remember_contact; the tab renders them with
 * an Apply/Discard pair and the Forget button hard-erases the scope. These
 * pins keep the UI surface, the IPC channels and the scoped call graph intact:
 * a silent regression anywhere in the chain would strand the owner's only
 * "what did the proxy learn, and what may it keep?" control.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const VIEW = readFileSync(new URL('../renderer/main/views/WhatsAppView.tsx', import.meta.url), 'utf8')
const HOOK = readFileSync(new URL('../renderer/main/hooks/useWhatsApp.ts', import.meta.url), 'utf8')
const IPC_SHARED = readFileSync(new URL('../shared/ipc.ts', import.meta.url), 'utf8')
const IPC_MAIN = readFileSync(new URL('../main/backend/ipc.ts', import.meta.url), 'utf8')

describe('WhatsApp Learning tab — staged writes & Forget', () => {
  it('renders the staged list with Apply and Discard controls bound to the contact + staged id', () => {
    expect(VIEW).toContain('acceptStagedWrite(selectedContact.jid, entry.id)')
    expect(VIEW).toContain('rejectStagedWrite(selectedContact.jid, entry.id)')
    expect(VIEW).toMatch(/Pending\s*<small>/)
    expect(VIEW).toMatch(/<div className="cdx-wa__learning-staged-row">/)
    expect(VIEW).toMatch(/>Apply</)
    expect(VIEW).toMatch(/>Discard</)
  })

  it('wires the Forget foot button to forgetContact(selectedContact.jid) with a confirm gate', () => {
    expect(VIEW).toContain('forgetContact(selectedContact.jid)')
    expect(VIEW).toMatch(/window\.confirm\(/)
    expect(VIEW).toContain('Forget everything about this person')
  })

  it('exposes accept/reject/forget on the useWhatsApp return surface', () => {
    expect(HOOK).toContain('acceptStagedWrite = useCallback(async (jid: string, stagedId: string)')
    expect(HOOK).toContain('rejectStagedWrite = useCallback(async (jid: string, stagedId: string)')
    expect(HOOK).toContain('const forgetContact = useCallback(async (jid: string)')
    expect(HOOK).toMatch(/acceptStagedWrite,\s*rejectStagedWrite/)
    expect(HOOK).toMatch(/forgetContact\s*,\s*acceptStagedWrite/)
  })

  it('routes accept/reject/forget IPC channels through a bounded jid and the whatsapp# scope', () => {
    expect(IPC_SHARED).toContain("whatsappGetContactLearning: 'whatsapp:get-contact-learning'")
    expect(IPC_SHARED).toContain("whatsappForgetContact: 'whatsapp:forget-contact'")
    expect(IPC_SHARED).toContain("whatsappAcceptStagedWrite: 'whatsapp:accept-staged'")
    expect(IPC_SHARED).toContain("whatsappRejectStagedWrite: 'whatsapp:reject-staged'")
    // Bounded jid + scoped lookup, in one read, means a contact can never reach
    // a sibling chat's learning queue.
    for (const channel of ['whatsappAcceptStagedWrite', 'whatsappRejectStagedWrite', 'whatsappForgetContact']) {
      const start = IPC_MAIN.indexOf(`handle(IPC.${channel},`)
      expect(start).toBeGreaterThan(-1)
      const body = IPC_MAIN.slice(start, start + 1200)
      expect(body).toContain('clamp(str(jid), 128)')
      expect(body).toContain('whatsapp#${j}')
    }
  })
})

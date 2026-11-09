/**
 * WhatsApp per-JID context panel — deep transparency UI (meter + probe + attribution).
 *
 * Backend already exposes whatsappContextUsage + getWhatsAppProbe; these pins keep
 * the selected-chat panel and bubble authorKind wiring from drifting away.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const VIEW = readFileSync(new URL('../renderer/main/views/WhatsAppView.tsx', import.meta.url), 'utf8')
const PANEL = readFileSync(new URL('../renderer/main/components/WaContextPanel.tsx', import.meta.url), 'utf8')
const PRELOAD = readFileSync(new URL('../preload/index.ts', import.meta.url), 'utf8')
const DOCS = readFileSync(new URL('../../docs/WHATSAPP_CONTEXT_AND_PROBE.md', import.meta.url), 'utf8')

describe('WhatsApp context panel — meter + probe + attribution', () => {
  it('mounts WaContextPanel for the selected contact with per-JID usage', () => {
    expect(VIEW).toContain("from '../components/WaContextPanel'")
    expect(VIEW).toContain('<WaContextPanel')
    expect(VIEW).toContain('jid={selectedContact.jid}')
    expect(VIEW).toContain('usage={ctxUsage[selectedContact.jid]}')
  })

  it('pulls getWhatsAppProbe(jid) and never renders probe payloads as message bodies', () => {
    expect(PRELOAD).toContain('getWhatsAppProbe: (jid) => invoke(IPC.whatsappProbe, jid)')
    expect(PANEL).toMatch(/getWhatsAppProbe\(\s*jid\s*\)/)
    expect(PANEL).toContain('omittedBlocks')
    // Privacy contract: no tool args / message bodies in the panel source.
    expect(PANEL).not.toMatch(/tool\.args|toolArgs|message\.body|promptText/)
  })

  it('attributes bubbles with authorKind (falling back through byAgent / direction)', () => {
    expect(VIEW).toMatch(/m\.authorKind \?\?/)
    expect(VIEW).toContain("m.byAgent ? 'agent'")
    expect(VIEW).toContain('cdx-wa__msg--${authorKind}')
    expect(VIEW).toContain('cdx-wa__msg-author')
  })

  it('documents the probe UI as wired (no longer open)', () => {
    expect(DOCS).toMatch(/WaContextPanel|getWhatsAppProbe/)
    expect(DOCS).not.toMatch(/UI-Anbindung \(WhatsApp-Details[\s\S]*offen/i)
  })
})

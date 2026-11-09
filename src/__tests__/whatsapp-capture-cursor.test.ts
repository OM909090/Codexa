/**
 * wa_capture_cursor high-water — pure skip/advance + bridge wiring pins.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { alreadyCaptured, nextCaptureCursor } from '../main/services/whatsapp/captureCursor'

const BRIDGE = readFileSync(new URL('../main/services/WhatsAppBridge.ts', import.meta.url), 'utf8')
const REPO = readFileSync(new URL('../main/db/repositories/WhatsAppRepository.ts', import.meta.url), 'utf8')
const CONTRACTS = readFileSync(new URL('../main/contracts.ts', import.meta.url), 'utf8')

describe('captureCursor — alreadyCaptured / nextCaptureCursor', () => {
  it('skips an exact waId match', () => {
    expect(alreadyCaptured({ jid: 'a', lastWaId: 'w1', lastTs: 100 }, 'w1', 200)).toBe(true)
  })

  it('skips timestamps older than the high-water', () => {
    expect(alreadyCaptured({ jid: 'a', lastWaId: 'w9', lastTs: 500 }, 'w1', 400)).toBe(true)
  })

  it('runs when there is no cursor', () => {
    expect(alreadyCaptured(null, 'w1', 100)).toBe(false)
    expect(alreadyCaptured(undefined, 'w1', 100)).toBe(false)
  })

  it('runs a newer distinct waId', () => {
    expect(alreadyCaptured({ jid: 'a', lastWaId: 'w1', lastTs: 100 }, 'w2', 200)).toBe(false)
  })

  it('advances waId and never lowers lastTs', () => {
    const next = nextCaptureCursor('a@s.whatsapp.net', 'w2', 150, { jid: 'a@s.whatsapp.net', lastWaId: 'w1', lastTs: 200 })
    expect(next.lastWaId).toBe('w2')
    expect(next.lastTs).toBe(200)
  })
})

describe('captureCursor — wiring', () => {
  it('exposes get/advance on WhatsAppPersistence and the repository', () => {
    expect(CONTRACTS).toContain('getCaptureCursor?')
    expect(CONTRACTS).toContain('advanceCaptureCursor?')
    expect(REPO).toContain('getCaptureCursor(jid: string)')
    expect(REPO).toContain('advanceCaptureCursor(jid: string')
    expect(REPO).toContain('wa_capture_cursor')
    expect(REPO).toContain('clearCaptureCursorStmt')
  })

  it('bridge skips already-captured turns and advances after capture', () => {
    expect(BRIDGE).toContain('alreadyCaptured')
    expect(BRIDGE).toContain('nextCaptureCursor')
    expect(BRIDGE).toContain('advanceCaptureCursor')
    expect(BRIDGE).toContain("capture.skipped")
    // Real inbound id from turnInfo — shorthand `waId` (not hard-coded undefined).
    expect(BRIDGE).toMatch(/const waId = turn\?\.messageId/)
    expect(BRIDGE).toMatch(/void captureFromTurn\(\{[\s\S]*?\bwaId,/)
    expect(BRIDGE).not.toMatch(/waId:\s*undefined/)
  })
})

/**
 * captureFromTurn — unit tests for the deterministic capture pass.
 *
 * Every assertion mirrors one of the rules in capturePass.ts:
 *   • evidence substring gate: items without verbatim evidence are dropped
 *   • caps are enforced (MAX_FACTS_PER_TURN etc.)
 *   • only writes to the contact's scope; never global, never another chat
 *   • empty/stress outputs are lost without throwing
 *   • failing provider is swallowed, not re-thrown
 */
import { describe, it, expect, vi } from 'vitest'
import { captureFromTurn, MAX_FACTS_PER_TURN, type CaptureInput } from '../main/services/whatsapp/capturePass'

function makeProvider(raw: unknown, opts: { throwProvider?: boolean } = {}) {
  return {
    stream: vi.fn(async function* () {
      if (opts.throwProvider) throw new Error('provider exploded')
      const text = typeof raw === 'string' ? raw : JSON.stringify(raw)
      yield { type: 'text', text }
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 40, costUsd: 0 } }
    }),
  } as never
}

function makeIdentity() {
  const written: Array<{ id: string; text: string; label?: string; scope?: string }> = []
  return {
    added: written,
    addMemory(text: string, opts?: { label?: string; scope?: string }) {
      const item = { id: `n-${written.length}`, text, label: opts?.label, scope: opts?.scope }
      written.push(item)
      return item as never
    },
    listMemories(scope?: string) {
      return written
        .filter((m) => (scope ? m.scope === scope : true))
        .map((m) => ({ id: m.id, text: m.text, label: m.label, scope: m.scope, createdAt: 1 })) as never
    },
    updateProfile() {
      return {} as never
    },
    getProfile() {
      return undefined
    },
    getOwner: () => ({ name: 'Om', callMe: 'Om', about: 'owner-secret' })
  } as never
}

const VALID_USER = 'hi I am going to be at Bandra office on Friday 2–6pm for the founder meet, bring the pitch deck'
const VALID_AGENT = 'Noted. I will have the deck ready by Thursday evening.'

function capture(provider: ReturnType<typeof makeProvider>, identity: ReturnType<typeof makeIdentity>, userLine = VALID_USER, agentReply = VALID_AGENT) {
  const input: CaptureInput = {
    jid: '123@s.whatsapp.net',
    userLine,
    agentReply,
    provider,
    identity,
    waId: 'w1',
    existingProfile: undefined
  }
  return captureFromTurn(input)
}

describe('whatsapp capture — evidence gate and caps', () => {
  it('drops facts whose evidence is not a verbatim substring of the conversation', async () => {
    const provider = makeProvider({
      facts: [
        { text: 'Attends Friday founder meet', evidence: 'bring the pitch deck', confidence: 0.9, kind: 'person' },
        { text: 'Claims he likes sushi', evidence: 'I adore sushi', confidence: 0.9, kind: 'person' }
      ]
    })
    const identity = makeIdentity()
    const res = await capture(provider, identity)
    expect(res.wrote).toBe(1)
    expect(res.notes.length).toBe(1)
    expect(res.notes[0]?.text).toContain('Friday')
  })

  it('caps total facts to MAX_FACTS_PER_TURN', async () => {
    const provider = makeProvider({
      facts: Array.from({ length: MAX_FACTS_PER_TURN + 2 }, (_, i) => ({
        text: `Fact ${i} relevant to the founder meet`,
        evidence: 'founder meet',
        confidence: 0.9,
        kind: 'person'
      }))
    })
    const identity = makeIdentity()
    const res = await capture(provider, identity)
    expect(res.factKinds.length).toBeGreaterThan(0)
    expect(res.notes.filter((n) => !n.label?.startsWith('preference')).length).toBeLessThanOrEqual(MAX_FACTS_PER_TURN)
  })

  it('rejects low-confidence captures', async () => {
    const provider = makeProvider({
      facts: [{ text: 'Maybe busy Friday', evidence: 'founder meet', confidence: 0.2, kind: 'person' }]
    })
    const identity = makeIdentity()
    const res = await capture(provider, identity)
    expect(res.notes.length).toBe(0)
  })

  it('only writes to whatsapp#<jid> scope, never global', async () => {
    const provider = makeProvider({
      facts: [{ text: 'Goes to Bandra office Friday', evidence: 'Bandra office', confidence: 0.9, kind: 'person' }]
    })
    const identity = makeIdentity()
    await capture(provider, identity)
    for (const note of (identity as any).added) {
      expect(note.scope).toBe('whatsapp#123@s.whatsapp.net')
    }
  })

  it('returns empty without throwing on bad JSON', async () => {
    const provider = makeProvider('not json at all') as never
    const identity = makeIdentity()
    const res = await capture(provider, identity)
    expect(res.skipped.length).toBeGreaterThan(0)
    expect(res.wrote).toBe(0)
  })

  it('swallows provider errors — reply path never blocks on capture failure', async () => {
    const provider = makeProvider(null, { throwProvider: true }) as never
    const identity = makeIdentity()
    await expect(capture(provider, identity)).resolves.toMatchObject({ wrote: 0 })
  })

  it('rejects evidence shorter than 3 chars', async () => {
    const provider = makeProvider({
      facts: [{ text: 'Did something with p', evidence: 'p', confidence: 0.9, kind: 'person' }]
    })
    const identity = makeIdentity()
    const res = await capture(provider, identity)
    expect(res.notes.length).toBe(0)
    expect(res.skipped.some((s) => s.reason === 'fact_no_evidence' || s.reason === 'fact_too_long')).toBe(true)
  })
})

import { describe, it, expect } from 'vitest'
import { categorizeMemory } from '../main/identity/IdentityService'
import { isRelevantHit } from '../main/knowledge/KnowledgeService'
import { detectDecisions } from '../main/knowledge/UserSignals'
import type { KgNode } from '@shared/ipc'

/**
 * USER MEMORY BOOK + CLOSE RECALL
 * ───────────────────────────────
 * The durable `remember` store was one flat list: an agent checking out "what
 * the owner decided" got everything. These tests pin the book contract —
 * chapter auto-categorization (explicit label wins, secrets first, then text
 * cues, then the `note` catch-all) — plus the two retrieval upgrades: the
 * multi-token relevance gate (a single shared word no longer admits a node)
 * and the agent-decision detector that feeds `decision` nodes.
 */

function kgNode(over: Partial<KgNode> & Pick<KgNode, 'id' | 'name'>): KgNode {
  return {
    type: 'fact',
    summary: '',
    scope: 'global',
    ownerPrivate: false,
    confidence: 1,
    mentionCount: 1,
    createdAt: 0,
    updatedAt: Date.now(),
    ...over
  }
}

describe('categorizeMemory — the book shelves', () => {
  it('an explicit label naming a chapter wins', () => {
    expect(categorizeMemory('decision', 'something vague')).toBe('decision')
    expect(categorizeMemory('preference', 'something vague')).toBe('preference')
    expect(categorizeMemory('project', 'something vague')).toBe('project')
  })

  it('secret cues win over everything (label or text)', () => {
    expect(categorizeMemory('note', 'my api key is sk-abcdefghijklmnop')).toBe('secret')
    expect(categorizeMemory('my token', 'something innocent')).toBe('secret')
    expect(categorizeMemory('password', 'whatever')).toBe('secret')
  })

  it('text cues route to the right shelf', () => {
    expect(categorizeMemory(undefined, 'We decided to use HS256 for the gateway')).toBe('decision')
    expect(categorizeMemory(undefined, 'I prefer concise replies')).toBe('preference')
    expect(categorizeMemory(undefined, 'npm run build && npm test')).toBe('command')
    expect(categorizeMemory(undefined, 'the codexa workspace setup')).toBe('project')
    expect(categorizeMemory(undefined, 'my brother works in finance')).toBe('person')
    expect(categorizeMemory(undefined, 'my laptop is a ThinkPad')).toBe('fact')
  })

  it('falls back to the note catch-all', () => {
    expect(categorizeMemory(undefined, 'hello')).toBe('note')
    expect(categorizeMemory('', '')).toBe('note')
  })
})

describe('isRelevantHit — multi-token gate (close meaningful recall)', () => {
  it('single-token queries keep the old behavior (one hit admits)', () => {
    const n = kgNode({ id: 'a', name: 'Kokoro TTS engine' })
    expect(isRelevantHit(n, ['kokoro'])).toBe(true)
    expect(isRelevantHit(n, ['deployment'])).toBe(false)
  })

  it('multi-token queries need a phrase hit or 2+ distinct token hits', () => {
    const close = kgNode({ id: 'close', name: 'voice pipeline decision', summary: 'chose Kokoro for TTS' })
    const filler = kgNode({ id: 'filler', name: 'project scaffolding', summary: 'pipeline setup notes' })
    // "voice pipeline" as a phrase hits the close node; the filler shares only "pipeline".
    expect(isRelevantHit(close, ['voice', 'pipeline'], undefined, null, 'voice pipeline')).toBe(true)
    expect(isRelevantHit(filler, ['voice', 'pipeline'], undefined, null, 'voice pipeline')).toBe(false)
  })

  it('two distinct token hits admit without the phrase', () => {
    const n = kgNode({ id: 'b', name: 'voice notes', summary: 'pipeline retrospective' })
    expect(isRelevantHit(n, ['voice', 'pipeline'], undefined, null, 'voice pipeline status')).toBe(true)
  })

  it('a semantic vector at/above the floor still admits (no over-filtering)', () => {
    const n = kgNode({ id: 'far', name: 'Kokoro TTS engine' })
    const q = new Float32Array([1, 0])
    const vecs = new Map<string, Float32Array>([['kg:far', new Float32Array([1, 0])]])
    expect(isRelevantHit(n, ['deployment'], q, vecs, 'deployment')).toBe(true)
  })
})

describe('detectDecisions — the agent decision detector', () => {
  it('detects a decision statement with its content', () => {
    const sigs = detectDecisions('I decided to use HS256 because the gateway requires it.')
    expect(sigs.length).toBeGreaterThan(0)
    expect(sigs[0]!.label.toLowerCase()).toContain('hs256')
  })

  it('returns nothing for ordinary chatter', () => {
    expect(detectDecisions('hello, how are you today?')).toEqual([])
    expect(detectDecisions('the file is short')).toEqual([])
  })

  it('is bounded (at most 2 per message)', () => {
    const long = Array.from(
      { length: 10 },
      (_, i) => `I decided to use approach${i} for the module.`
    ).join(' ')
    expect(detectDecisions(long).length).toBeLessThanOrEqual(2)
  })
})

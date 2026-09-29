import { describe, expect, it } from 'vitest'
import {
  DEFAULT_WEIGHTS,
  fuseScore,
  graphScore,
  lexicalScore,
  rankFused,
  salienceScore,
  signalsFor,
  type FusableItem
} from '../main/knowledge/fuse'

const DAY = 86_400_000
const NOW = 1_800_000_000_000

const item = (over: Partial<FusableItem> = {}): FusableItem => ({
  name: 'voice pipeline decision',
  summary: 'we chose kokoro for local tts',
  type: 'fact',
  confidence: 0.8,
  mentionCount: 2,
  updatedAt: NOW,
  verifiedAt: NOW,
  ...over
})

describe('normalized signals', () => {
  it('scores lexical as a RATIO so short and long queries are comparable', () => {
    // Two different query lengths, both fully matched, must score alike — the old
    // additive hit-count made a long query mechanically outscore a short one.
    const oneOfOne = lexicalScore('kokoro', undefined, 'kokoro')
    const twoOfTwo = lexicalScore('kokoro voice', undefined, 'kokoro voice')
    expect(oneOfOne).toBeGreaterThan(0.9)
    expect(twoOfTwo).toBeGreaterThan(0.9)
  })

  it('scores a full match at 1.0 and a half match near half', () => {
    expect(lexicalScore('alpha beta', undefined, 'alpha beta')).toBeCloseTo(1, 5)
    // One of two tokens hit, no exact-name match ⇒ half of the reserved range.
    expect(lexicalScore('alpha zulu', undefined, 'alpha beta')).toBeCloseTo(0.5 * 0.65, 5)
  })

  it('weights a name hit above a summary-only hit', () => {
    expect(lexicalScore('kokoro', 'unrelated', 'kokoro')).toBeGreaterThan(
      lexicalScore('unrelated', 'kokoro', 'kokoro')
    )
  })

  it('rewards an exact whole-name match', () => {
    expect(lexicalScore('kokoro', undefined, 'kokoro')).toBeGreaterThan(
      lexicalScore('kokoro tts engine', undefined, 'kokoro')
    )
  })

  it('returns 0 lexical for a query that shares nothing', () => {
    expect(lexicalScore('kokoro', 'tts', 'kubernetes ingress')).toBe(0)
  })

  it('LOG-normalizes salience so repetition cannot dominate (the K11 fix)', () => {
    // The old scorer added `mentionCount` RAW: 200 mentions scored 200, which was
    // an order of magnitude above every other signal combined.
    expect(salienceScore(1)).toBeLessThan(0.3)
    expect(salienceScore(50)).toBeCloseTo(1, 1)
    // Past the ceiling it saturates instead of growing without bound.
    expect(salienceScore(500)).toBeLessThanOrEqual(1)
    expect(salienceScore(5000)).toBeLessThanOrEqual(1)
  })

  it('decays graph proximity with hop distance', () => {
    expect(graphScore(0)).toBe(1)
    expect(graphScore(1)).toBeCloseTo(0.5, 5)
    expect(graphScore(2)).toBeCloseTo(1 / 3, 5)
    expect(graphScore(undefined)).toBe(0)
  })

  it('keeps every signal inside [0,1]', () => {
    const s = signalsFor(
      item({ mentionCount: 99_999, confidence: 5, updatedAt: 0, verifiedAt: 0 }),
      'voice pipeline decision kokoro tts local',
      2 // an out-of-range cosine
    )
    for (const [k, v] of Object.entries(s)) {
      expect(v, `${k} out of range`).toBeGreaterThanOrEqual(0)
      expect(v, `${k} out of range`).toBeLessThanOrEqual(1)
    }
  })
})

describe('fused score', () => {
  it('is bounded in [0,1] and interpretable', () => {
    const all1 = fuseScore({ lexical: 1, semantic: 1, graph: 1, confidence: 1, recency: 1, salience: 1, pattern: 1 })
    const all0 = fuseScore({ lexical: 0, semantic: 0, graph: 0, confidence: 0, recency: 0, salience: 0, pattern: 0 })
    expect(all1).toBeCloseTo(1, 5)
    expect(all0).toBe(0)
  })

  it('no single signal can dominate the others', () => {
    // Maxing ONLY salience must not beat a candidate that is strong on relevance
    // and semantics — the precise failure of the old unbounded formula.
    const onlySalient = fuseScore({ lexical: 0, semantic: 0, graph: 0, confidence: 0, recency: 0, salience: 1, pattern: 0 })
    const relevant = fuseScore({ lexical: 1, semantic: 1, graph: 0, confidence: 0, recency: 0, salience: 0, pattern: 0 })
    expect(onlySalient).toBeLessThan(relevant)
    expect(onlySalient).toBeLessThan(relevant)
  })

  it('normalizes custom weights that do not sum to 1', () => {
    const s = fuseScore(
      { lexical: 1, semantic: 1, graph: 1, confidence: 1, recency: 1, salience: 1, pattern: 1 },
      { lexical: 5, semantic: 5, graph: 5, confidence: 5, recency: 5, salience: 5, pattern: 5 }
    )
    expect(s).toBeCloseTo(1, 5)
  })

  it('ranks confidence above recency and salience', () => {
    // A well-evidenced fact should beat a fresh guess or a much-repeated one.
    expect(DEFAULT_WEIGHTS.confidence).toBeGreaterThan(DEFAULT_WEIGHTS.recency)
    expect(DEFAULT_WEIGHTS.confidence).toBeGreaterThan(DEFAULT_WEIGHTS.salience)
  })
})

describe('rankFused', () => {
  it('puts a relevant, confident, fresh node above a merely popular one', () => {
    const popular = item({ name: 'session log', summary: 'chatter', mentionCount: 400, confidence: 0.3 })
    const relevant = item({ name: 'voice pipeline decision', mentionCount: 1, confidence: 0.95 })
    const ranked = rankFused([popular, relevant], 'voice pipeline decision', () => undefined, { now: NOW })
    expect(ranked[0]?.item.name).toBe('voice pipeline decision')
  })

  it('lets a PURELY SEMANTIC match compete with no shared keywords', () => {
    // The reason embeddings exist: this candidate shares zero query tokens.
    const semantic = item({ name: 'kokoro engine', summary: 'local synthesis', mentionCount: 1, confidence: 0.9 })
    const ranked = rankFused([semantic], 'text to voice offline', (i) => (i.name === 'kokoro engine' ? 0.85 : 0), {
      now: NOW
    })
    expect(ranked[0]?.signals.lexical).toBe(0)
    expect(ranked[0]?.signals.semantic).toBeCloseTo(0.85, 5)
    expect(ranked[0]?.score).toBeGreaterThan(0)
  })

  it('penalises a stale config fact against a freshly verified one', () => {
    const stale = item({ name: 'endpoint config', type: 'file', verifiedAt: NOW - 40 * DAY })
    const fresh = item({ name: 'endpoint config', type: 'file', verifiedAt: NOW })
    const ranked = rankFused([stale, fresh], 'endpoint config', () => undefined, { now: NOW })
    expect(ranked[0]?.item.verifiedAt).toBe(NOW)
    expect(ranked[0]!.score).toBeGreaterThan(ranked[1]!.score)
  })

  it('is deterministic on ties (prompt-cache stability)', () => {
    const a = item({ name: 'alpha', summary: undefined, mentionCount: 1, confidence: 0.5, verifiedAt: NOW })
    const b = item({ name: 'beta', summary: undefined, mentionCount: 1, confidence: 0.5, verifiedAt: NOW })
    const first = rankFused([a, b], 'zzz', () => undefined, { now: NOW }).map((r) => r.item.name)
    const second = rankFused([b, a], 'zzz', () => undefined, { now: NOW }).map((r) => r.item.name)
    expect(first).toEqual(second)
    expect(first).toEqual(['alpha', 'beta'])
  })

  it('does not decay a decision, so an old decision still ranks', () => {
    const oldDecision = item({ name: 'use browseros', type: 'decision', verifiedAt: NOW - 900 * DAY })
    const s = signalsFor(oldDecision, 'browseros', undefined, NOW)
    expect(s.recency).toBe(1)
  })
})

import { describe, it, expect } from 'vitest'
import { queryOverlap, rankHits, type SearchHit } from '../main/agent/tools/builtin/WebSearchTools'
import { mainAssistantPrompt, buildCapabilityManifest } from '../main/live/prompts'

/**
 * VOICE + SEARCH RELEVANCE
 * ────────────────────────
 * Pins the two Agent-C retrieval behaviors: web-search rank boosting by query
 * overlap (a hit that names the query terms outranks an equal-scored one that
 * does not), and the tiered voice-delegation doctrine (small lookups done
 * directly, real multi-step work delegated — never "delegate everything").
 */

function hit(over: Partial<SearchHit> & Pick<SearchHit, 'title' | 'url'>): SearchHit {
  return { snippet: '', ...over }
}

describe('queryOverlap — lexical tiebreak over SearXNG scores', () => {
  it('scores a hit naming the terms above one that does not', () => {
    const q = 'rust async traits'
    const named = hit({ title: 'Rust async traits explained', url: 'https://example.com/rust-async' })
    const vague = hit({ title: 'Programming blog', url: 'https://example.com/blog', snippet: 'some posts' })
    expect(queryOverlap(q, named)).toBeGreaterThan(queryOverlap(q, vague))
  })

  it('uses word boundaries (go ≠ google, ai ≠ said)', () => {
    expect(queryOverlap('go module', hit({ title: 'Google homepage', url: 'https://google.com' }))).toBe(0)
    expect(queryOverlap('ai model', hit({ title: 'said the model', url: 'https://example.com/x' }))).toBeLessThan(1)
  })

  it('returns 0 for an empty query', () => {
    expect(queryOverlap('', hit({ title: 'anything', url: 'https://example.com' }))).toBe(0)
  })
})

describe('rankHits — overlap breaks score ties, nothing is dropped', () => {
  it('an equal-scored hit naming the terms leads', () => {
    const q = 'kokoro tts'
    const named = hit({ title: 'Kokoro TTS engine guide', url: 'https://example.com/k', score: 5 })
    const vague = hit({ title: 'Audio news roundup', url: 'https://example.com/a', score: 5 })
    const ranked = rankHits([vague, named], q)
    expect(ranked[0]!.title).toBe('Kokoro TTS engine guide')
  })

  it('a higher SearXNG score still wins over overlap (secondary key only)', () => {
    const q = 'kokoro tts'
    const named = hit({ title: 'Kokoro TTS engine guide', url: 'https://example.com/k', score: 1 })
    const scored = hit({ title: 'Other audio news', url: 'https://example.com/a', score: 9 })
    const ranked = rankHits([named, scored], q)
    expect(ranked[0]!.title).toBe('Other audio news')
  })

  it('keeps every hit (reorders, never drops)', () => {
    const hits = [
      hit({ title: 'c', url: 'https://c.example', score: 1 }),
      hit({ title: 'a', url: 'https://a.example', score: 3 }),
      hit({ title: 'b', url: 'https://b.example', score: 2 })
    ]
    expect(rankHits(hits, 'zzz-no-match').map((h) => h.title)).toEqual(['a', 'b', 'c'])
  })
})

describe('mainAssistantPrompt — tiered delegation (small tasks done directly)', () => {
  const manifest = buildCapabilityManifest(
    ['parallel_web_search', 'read_file', 'delegate_task'],
    ['parallel_web_search', 'read_file']
  )
  const prompt = mainAssistantPrompt(manifest)

  it('tells the main to do small lookups itself', () => {
    expect(prompt).toMatch(/SMALL LOOKUPS ARE YOURS/i)
    expect(prompt).toMatch(/parallel_web_search/)
  })

  it('reserves delegate_task for real multi-step work', () => {
    expect(prompt).toMatch(/REAL multi-step work/i)
    expect(prompt).toMatch(/delegate_task/)
  })
})

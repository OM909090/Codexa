/**
 * Layer 5 — provider-family heuristics from the base URL.
 *
 * The endpoint is a capability signal of LAST resort: an unmatched model served
 * from a known cloud host gets that family's context floor instead of the
 * generic default; a bare LOCAL server gets the conservative small window, since
 * self-hosted runtimes typically serve 4K-8K and over-estimating breaks the whole
 * request. A provider-reported window and a curated-DB match still win over both.
 */
import { describe, it, expect } from 'vitest'
import { detectProviderFamily, familyContextFloor } from '../main/provider/modelRegistry'
import { resolveContextWindow } from '../main/provider/resolve'
import { LOCAL_CONTEXT_WINDOW } from '../main/provider/wire'

describe('detectProviderFamily', () => {
  it('maps well-known cloud + local hosts', () => {
    expect(detectProviderFamily('https://api.openai.com/v1')).toBe('openai')
    expect(detectProviderFamily('https://api.anthropic.com')).toBe('anthropic')
    expect(detectProviderFamily('https://generativelanguage.googleapis.com/v1beta')).toBe('google')
    expect(detectProviderFamily('https://api.x.ai/v1')).toBe('xai')
    expect(detectProviderFamily('https://openrouter.ai/api/v1')).toBe('openrouter')
    expect(detectProviderFamily('http://localhost:11434/v1')).toBe('ollama')
    expect(detectProviderFamily('http://localhost:1234/v1')).toBe('lmstudio')
    expect(detectProviderFamily('https://my-proxy.example.com/v1')).toBe('unknown')
    expect(detectProviderFamily('not a url')).toBe('unknown')
  })
})

describe('familyContextFloor — cloud floors only', () => {
  it('returns a floor for known cloud families, undefined for local/unknown/aggregator', () => {
    expect(familyContextFloor('anthropic')).toBe(200_000)
    expect(familyContextFloor('openai')).toBe(128_000)
    expect(familyContextFloor('google')).toBe(1_000_000)
    expect(familyContextFloor('xai')).toBe(131_072)
    expect(familyContextFloor('ollama')).toBeUndefined()
    expect(familyContextFloor('lmstudio')).toBeUndefined()
    expect(familyContextFloor('openrouter')).toBeUndefined()
    expect(familyContextFloor('unknown')).toBeUndefined()
  })
})

describe('resolveContextWindow — URL floor precedence (Layer 5)', () => {
  const DEFAULT = 200_000

  it('an UNMATCHED model on a known cloud host gets the family floor (heuristic)', () => {
    const anth = resolveContextWindow({ id: 'some-unlisted-model' }, 'custom', 'https://api.anthropic.com')
    expect(anth).toEqual({ value: 200_000, source: 'heuristic' })
    const oai = resolveContextWindow({ id: 'some-unlisted-model' }, 'custom', 'https://api.openai.com/v1')
    expect(oai).toEqual({ value: 128_000, source: 'heuristic' })
    const goog = resolveContextWindow({ id: 'weird-gemini-variant' }, 'custom', 'https://generativelanguage.googleapis.com')
    expect(goog).toEqual({ value: 1_000_000, source: 'heuristic' })
  })

  it('a bare LOCAL server gets the CONSERVATIVE window, not the cloud default', () => {
    // This assertion used to expect the 200K cloud default and called it "safe".
    // It is the opposite of safe here: Ollama and llama.cpp commonly serve 4K–8K
    // contexts, so the fitter packed ~190K tokens into a 4K model and every
    // request failed outright. Under-estimating costs some history; over-estimating
    // costs the whole request — so an unreported LOCAL server gets the floor.
    const ollama = resolveContextWindow({ id: 'some-local-model' }, 'custom', 'http://localhost:11434/v1')
    expect(ollama).toEqual({ value: LOCAL_CONTEXT_WINDOW, source: 'default' })
    expect(LOCAL_CONTEXT_WINDOW).toBeLessThan(DEFAULT)
  })

  it('an UNKNOWN REMOTE host keeps the cloud default', () => {
    // Not local: a hosted proxy is far more likely to front a large-context model,
    // and we have no evidence either way, so the general default stands.
    const unknown = resolveContextWindow({ id: 'mystery' }, 'custom', 'https://my-proxy.test/v1')
    expect(unknown).toEqual({ value: DEFAULT, source: 'default' })
  })

  it('a provider-reported window WINS over the URL floor', () => {
    const reported = resolveContextWindow({ id: 'x', context_length: 500_000 }, 'custom', 'https://api.anthropic.com')
    expect(reported).toEqual({ value: 500_000, source: 'provider' })
  })

  it('a curated-DB match (e.g. Claude Opus 4.8 = 1M) WINS over the anthropic floor', () => {
    const db = resolveContextWindow({ id: 'claude-opus-4.8-thinking-agentic' }, 'custom', 'https://api.anthropic.com')
    expect(db.value).toBe(1_000_000)
    expect(db.source).toBe('registry')
  })
})

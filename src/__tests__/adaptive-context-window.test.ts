import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  AdaptiveWindowStore,
  adaptWindow,
  isContextOverflowError,
  parseOverflowTokens,
  MIN_LEARNED_WINDOW,
  OVERFLOW_BACKOFF
} from '../main/provider/adaptiveWindow'
import { resolveContextWindow, isLocalModelServer } from '../main/provider/resolve'
import { DEFAULT_CONTEXT_WINDOW, LOCAL_CONTEXT_WINDOW } from '../main/provider/wire'
import type { OpenAIModel } from '../main/provider/types'

/**
 * PROVIDER-AGNOSTIC CONTEXT-WINDOW RESOLUTION
 * ───────────────────────────────────────────
 * Two defects are covered here, both of which made the runtime budget against a
 * window the provider never agreed to:
 *
 *  (1) STATIC MISCLASSIFICATION — "the endpoint is on localhost" was treated as
 *      "the model is small", pinning every loopback endpoint to
 *      LOCAL_CONTEXT_WINDOW (8_192). That is right for Ollama/llama.cpp and WRONG
 *      for a gateway/router/proxy/tunnel serving large remote models: the fitter
 *      then stripped nearly all history and the agent forgot the conversation
 *      after one turn. Verified with the real-world shape that triggered it —
 *      `oc/muse-spark-1.2-contributor-free` on `http://localhost:20128/v1`.
 *
 *  (2) NO EMPIRICAL CORRECTION — a wrong guess stayed wrong forever. Now the two
 *      signals every provider emits refine it: an ACCEPTED prompt size proves the
 *      window is at least that large, and a context-overflow REJECTION proves it
 *      is smaller. Both outrank the static layers, including `/models` metadata,
 *      because aggregators routinely under-report or omit it.
 *
 * All functions under test are pure (or hold an injectable store), so this needs
 * no network, provider, or Electron runtime.
 */

/** Minimal `/models` entry — only `id` matters unless a window key is set. */
function model(id: string, extra: Partial<OpenAIModel> = {}): OpenAIModel {
  return { id, ...extra } as OpenAIModel
}

describe('resolveContextWindow — breadth across provider shapes', () => {
  it('does NOT pin a LOCAL GATEWAY serving a vendor-namespaced model to the small local floor', () => {
    // The exact configurations that caused "the model forgets everything after one
    // turn": a router on a loopback port fronting a large cloud model.
    for (const id of ['oc/muse-spark-1.2-contributor-free', 'oc/hy3-free']) {
      const win = resolveContextWindow(model(id), 'custom', 'http://localhost:20128/v1')
      expect(win.value, id).not.toBe(LOCAL_CONTEXT_WINDOW)
      // A curated registry entry (e.g. 1M for muse-spark) outranks the generic
      // default — the property under test is "not pinned to the 8K floor", not
      // "exactly the default".
      expect(win.value, id).toBeGreaterThan(LOCAL_CONTEXT_WINDOW)
    }
  })

  it('KEEPS the conservative floor for a genuine local model server (Ollama port + tagged id)', () => {
    const win = resolveContextWindow(model('llama3:8b'), 'custom', 'http://localhost:11434/v1')
    expect(win.value).toBe(LOCAL_CONTEXT_WINDOW)
  })

  it('KEEPS the conservative floor for LM Studio', () => {
    const win = resolveContextWindow(model('some-local-model'), 'custom', 'http://localhost:1234/v1')
    expect(win.value).toBe(LOCAL_CONTEXT_WINDOW)
  })

  it('KEEPS the conservative floor for a quantised/GGUF local build on an arbitrary port', () => {
    for (const id of ['ggml-model-q4_0.gguf', 'mistral-7b-instruct-q5_K_M', 'qwen2.5-coder-awq']) {
      const win = resolveContextWindow(model(id), 'custom', 'http://127.0.0.1:8080/v1')
      expect(win.value, id).toBe(LOCAL_CONTEXT_WINDOW)
    }
  })

  it('a PROVIDER-REPORTED window always wins, on any host', () => {
    const local = resolveContextWindow(
      model('llama3:8b', { context_length: 32_768 }),
      'custom',
      'http://localhost:11434/v1'
    )
    expect(local.value).toBe(32_768)
    expect(local.source).toBe('provider')

    const gateway = resolveContextWindow(
      model('oc/some-unlisted-gateway-model', { context_length: 1_000_000 }),
      'custom',
      'http://localhost:20128/v1'
    )
    expect(gateway.value).toBe(1_000_000)
    expect(gateway.source).toBe('provider')
  })

  it('a known CLOUD family still gets its floor rather than the generic default', () => {
    const win = resolveContextWindow(model('some-unlisted-model'), 'custom', 'https://api.anthropic.com')
    expect(win.value).toBe(200_000)
  })

  it('a remote/unknown cloud endpoint gets the generic default (never the local floor)', () => {
    const win = resolveContextWindow(model('mystery-model'), 'custom', 'https://llm.example.com/v1')
    expect(win.value).toBe(DEFAULT_CONTEXT_WINDOW)
  })
})

describe('isLocalModelServer — local WEIGHTS vs local GATEWAY', () => {
  it('treats conventional local-inference ports as local weights', () => {
    expect(isLocalModelServer('ollama', 'anything')).toBe(true)
    expect(isLocalModelServer('lmstudio', 'anything')).toBe(true)
  })

  it('treats a vendor-namespaced id as a ROUTED model, not local weights', () => {
    for (const id of [
      'oc/muse-spark-1.2-contributor-free',
      'openai/gpt-4o',
      'anthropic/claude-sonnet-4',
      'google/gemini-2.5-pro'
    ]) {
      expect(isLocalModelServer('unknown', id), id).toBe(false)
    }
  })

  it('a namespaced id that ALSO carries local-weight markers stays local', () => {
    // e.g. an Ollama model pulled from a hub keeps its `:tag`.
    expect(isLocalModelServer('unknown', 'hf.co/user/model:q4_0')).toBe(true)
    expect(isLocalModelServer('unknown', 'library/llama3:latest')).toBe(true)
  })

  it('an ambiguous bare id stays conservative', () => {
    expect(isLocalModelServer('unknown', 'my-model')).toBe(true)
    expect(isLocalModelServer('unknown', '')).toBe(true)
  })
})

describe('adaptWindow — evidence outranks the static guess', () => {
  it('ACCEPTANCE raises an under-estimate to the proven size', () => {
    // The gateway served a 12.5k prompt while we assumed 8_192.
    expect(adaptWindow(8_192, 'default', { acceptedMax: 12_500 })).toBe(12_500)
  })

  it('ACCEPTANCE raises even a PROVIDER-reported window (aggregators under-report)', () => {
    expect(adaptWindow(8_192, 'provider', { acceptedMax: 40_000 })).toBe(40_000)
  })

  it('OVERFLOW caps strictly below the proven failure point', () => {
    const out = adaptWindow(DEFAULT_CONTEXT_WINDOW, 'default', { overflowMin: 8_000 })
    expect(out).toBe(Math.floor(8_000 * OVERFLOW_BACKOFF))
    expect(out).toBeLessThan(8_000)
  })

  it('OVERFLOW outranks a PROVIDER-reported window (a rejection is not an opinion)', () => {
    const out = adaptWindow(1_000_000, 'provider', { overflowMin: 32_000 })
    expect(out).toBe(Math.floor(32_000 * OVERFLOW_BACKOFF))
  })

  it('never returns below MIN_LEARNED_WINDOW, however hostile the evidence', () => {
    expect(adaptWindow(200_000, 'provider', { overflowMin: 10 })).toBe(MIN_LEARNED_WINDOW)
    expect(adaptWindow(0, 'default')).toBe(MIN_LEARNED_WINDOW)
  })

  it('passes a correct static value through untouched when there is no evidence', () => {
    expect(adaptWindow(128_000, 'provider')).toBe(128_000)
    expect(adaptWindow(200_000, 'heuristic', {})).toBe(200_000)
  })

  it('is pure — repeated calls agree', () => {
    const args = [8_192, 'default', { acceptedMax: 20_000 }] as const
    expect(adaptWindow(...args)).toBe(adaptWindow(...args))
  })
})

describe('AdaptiveWindowStore — monotonic ratchets + isolation', () => {
  let store: AdaptiveWindowStore
  const KEY = 'custom\u0000http://localhost:20128/v1\u0000k\u0000oc/muse'

  beforeEach(() => {
    store = new AdaptiveWindowStore()
  })

  it('keeps the LARGEST accepted prompt (a short turn never lowers the floor)', () => {
    store.observeAccepted(KEY, 12_500)
    store.observeAccepted(KEY, 900)
    expect(store.evidenceFor(KEY).acceptedMax).toBe(12_500)
    expect(store.adapt(KEY, 8_192, 'default')).toBe(12_500)
  })

  it('keeps the SMALLEST overflow bound (a later bigger failure never loosens it)', () => {
    store.observeOverflow(KEY, 30_000)
    store.observeOverflow(KEY, 12_000)
    store.observeOverflow(KEY, 50_000)
    expect(store.evidenceFor(KEY).overflowMin).toBe(12_000)
  })

  it('an overflow DROPS a stale acceptance floor at or above the new bound', () => {
    // Both cannot be true: 20k served AND 15k overflows. The rejection is newer
    // evidence about the same deployment, so the stale floor must not fight it.
    store.observeAccepted(KEY, 20_000)
    store.observeOverflow(KEY, 15_000)
    const ev = store.evidenceFor(KEY)
    expect(ev.acceptedMax).toBeUndefined()
    expect(ev.overflowMin).toBe(15_000)
    expect(store.adapt(KEY, 200_000, 'provider')).toBe(Math.floor(15_000 * OVERFLOW_BACKOFF))
  })

  it('keeps an acceptance floor BELOW the overflow bound (both can be true)', () => {
    store.observeAccepted(KEY, 10_000)
    store.observeOverflow(KEY, 15_000)
    expect(store.evidenceFor(KEY).acceptedMax).toBe(10_000)
  })

  it('scopes evidence per key so two endpoints never teach each other', () => {
    const localLlama = 'custom\u0000http://localhost:11434/v1\u0000\u0000llama3:8b'
    const cloudRouter = 'custom\u0000https://router.example.com/v1\u0000k\u0000llama3:8b'
    store.observeOverflow(localLlama, 8_000)
    store.observeAccepted(cloudRouter, 500_000)
    expect(store.adapt(localLlama, 200_000, 'default')).toBeLessThan(8_000)
    expect(store.adapt(cloudRouter, 8_192, 'default')).toBe(500_000)
  })

  it('ignores nonsense observations', () => {
    store.observeAccepted(KEY, 0)
    store.observeAccepted(KEY, Number.NaN)
    store.observeOverflow(KEY, -5)
    expect(store.evidenceFor(KEY)).toEqual({})
  })

  it('reset clears evidence (used when the provider is reconfigured)', () => {
    store.observeAccepted(KEY, 50_000)
    store.reset(KEY)
    expect(store.evidenceFor(KEY)).toEqual({})
  })
})

describe('isContextOverflowError — vendor-agnostic detection', () => {
  it('matches the phrasings real providers use', () => {
    const samples = [
      // OpenAI / most OpenAI-compatible gateways
      "This model's maximum context length is 8192 tokens, however you requested 12500 tokens",
      // Anthropic
      'prompt is too long: 210000 tokens > 200000 maximum',
      // vLLM
      'This model has a maximum model length of 32768 tokens',
      // llama.cpp
      'the request exceeds the available context size',
      // generic gateway translations
      'context window exceeded',
      'Please reduce the length of the messages'
    ]
    for (const s of samples) expect(isContextOverflowError(s), s).toBe(true)
  })

  it('does NOT match unrelated failures (which must not shrink the window)', () => {
    const samples = [
      'HTTP 429 rate limit exceeded, please retry',
      'invalid api key provided',
      'connection reset by peer',
      'model not found',
      undefined
    ]
    for (const s of samples) expect(isContextOverflowError(s), String(s)).toBe(false)
  })
})

describe('parseOverflowTokens', () => {
  it('extracts the requested size the provider measured', () => {
    expect(
      parseOverflowTokens("maximum context length is 8192 tokens, however you requested 12500 tokens")
    ).toBe(12_500)
    expect(parseOverflowTokens('prompt is too long: 210000 tokens > 200000 maximum')).toBe(210_000)
  })

  it('handles thousands separators', () => {
    expect(parseOverflowTokens('you requested 1,048,576 tokens')).toBe(1_048_576)
  })

  it('ignores implausible figures and returns undefined when there is nothing usable', () => {
    expect(parseOverflowTokens('HTTP 400 error')).toBeUndefined()
    expect(parseOverflowTokens('no numbers here')).toBeUndefined()
    expect(parseOverflowTokens(undefined)).toBeUndefined()
  })
})

describe('the estimated no-usage fallback must NOT feed the adaptive window (F4 guard)', () => {
  /**
   * Behavioural coverage of the fallback→window path would need a full
   * ProviderService stream harness (config + profiles + gateway preflight +
   * fetch) — disproportionate for a one-line invariant. So pin it structurally,
   * the same way `ui-preservation.test.ts` locks live-data bindings by reading
   * the source.
   *
   * THE INVARIANT: acceptance evidence must be a size the PROVIDER MEASURED. The
   * no-usage fallback emits an `estimated` usage for the meter, but feeding that
   * estimate to `observeAccepted` would ratchet the learned window ABOVE the real
   * limit (a blind upward probe `adaptiveWindow.ts` forbids) and overflow the very
   * next request — exactly on the no-usage bridges the fallback targets.
   */
  const providerSrc = readFileSync(
    fileURLToPath(new URL('../main/provider/ProviderService.ts', import.meta.url)),
    'utf8'
  )

  it('the estimated-usage fallback block emits usage but never calls observeAccepted', () => {
    const start = providerSrc.indexOf('const estimateUsage =')
    expect(start, 'fallback-usage block not found — did the anchor move?').toBeGreaterThan(-1)
    const end = providerSrc.indexOf("logEvent('provider', 'parsed'", start)
    expect(end, 'end anchor not found').toBeGreaterThan(start)
    const fallbackBlock = providerSrc.slice(start, end)
    // The block still emits an estimated usage so the context meter keeps moving…
    expect(fallbackBlock).toContain('estimated: true')
    // …but must NOT teach the adaptive window from that local estimate.
    expect(fallbackBlock).not.toContain('observeAccepted(')
  })

  it('every real observeAccepted call site reads a provider-reported usage figure', () => {
    // Primary and forced responses now share one measured observation path.
    // provider-tool-escalation.test.ts also exercises both paths behaviorally.
    const callSites = providerSrc.split('observeAccepted(').length - 1
    expect(callSites, 'expected a single provider-reported acceptance site').toBe(1)
    expect(providerSrc).toContain('const prompt = item.usage.inputTokens')
  })
})

/**
 * SERVED-MODEL HONESTY — a gateway that answers with a DIFFERENT model must not
 * be filed under the model that was requested.
 *
 * THE BUG THIS GUARDS (observed 2026-11-13, 22:46 IST):
 *
 *   A turn asked for `oc/inkling-2-small-free` with an 82k-token conversation
 *   and a screenshot. The gateway served the turn from `mimo-v2.6-flash-free`
 *   with a prompt TRIMMED to ~46k tokens — the head of the conversation. The
 *   answering model therefore saw only the FIRST request of the session
 *   ("Wrap up — help me close today cleanly") and dutifully answered that,
 *   abandoning the Instagram/stickman task that was actually in flight. To the
 *   user it looked like a hallucination; it was a silent model swap on a
 *   truncated context.
 *
 * WHY NOTHING CAUGHT IT:
 *
 *   • the request body carried the REQUESTED model, and every log line, the
 *     usage row, the ledger and the metrics echoed that same id back — the
 *     response's own `model` field was never read;
 *   • so `usage.model` (documented as "the resolved model id that produced
 *     this response") was OVERWRITTEN with the requested one;
 *   • and the one numeric guard (the calibration outlier band) skips
 *     image-carrying requests — the very class of request that broke.
 *
 * THE CONTRACT NOW:
 *   • the adapters surface the model the SERVER named;
 *   • the usage event is attributed to the SERVED model;
 *   • a served-vs-requested mismatch is logged AND surfaced to the user.
 */
import { describe, expect, it } from 'vitest'
import { parseOpenAIStream } from '../main/provider/openai'
import { parseAnthropicStream } from '../main/provider/anthropic'
import { sameModelId } from '../main/provider/modelRegistry'
import { ProviderService } from '../main/provider/ProviderService'
import { defaultSettings, type ProviderSettings } from '@shared/settings'
import type { IConfigService, ProviderStreamEvent } from '../main/contracts'

// ── wire helpers ────────────────────────────────────────────────────────────

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  let i = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) {
        controller.enqueue(enc.encode(chunks[i] as string))
        i++
      } else {
        controller.close()
      }
    }
  })
}

async function collect(gen: AsyncIterable<ProviderStreamEvent>): Promise<ProviderStreamEvent[]> {
  const out: ProviderStreamEvent[] = []
  for await (const ev of gen) out.push(ev)
  return out
}

const sse = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n`

// ── 1. the adapters surface the served model ────────────────────────────────

describe('the wire adapters surface the SERVED model', () => {
  it('OpenAI: the usage event carries the model the server named', async () => {
    const evs = await collect(
      parseOpenAIStream(
        streamOf([
          sse({ model: 'mimo-v2.6-flash-free', choices: [{ delta: { content: 'hi' } }] }),
          sse({ model: 'mimo-v2.6-flash-free', choices: [], usage: { prompt_tokens: 120, completion_tokens: 7 } }),
          'data: [DONE]\n'
        ])
      )
    )
    const usage = evs.find((e) => e.type === 'usage')
    expect(usage?.servedModel).toBe('mimo-v2.6-flash-free')
  })

  it('OpenAI: the served model survives a response with NO usage block', async () => {
    // A gateway that drops the usage chunk must still be caught when it swaps
    // the model — so the id rides on the terminal event too.
    const evs = await collect(
      parseOpenAIStream(
        streamOf([sse({ model: 'mimo-v2.6-flash-free', choices: [{ delta: { content: 'hi' } }] }), 'data: [DONE]\n'])
      )
    )
    const stop = evs.find((e) => e.type === 'stop')
    expect(stop?.servedModel).toBe('mimo-v2.6-flash-free')
  })

  it('OpenAI: a normal response names the model and nothing else changes', async () => {
    const evs = await collect(
      parseOpenAIStream(
        streamOf([
          sse({ model: 'oc/inkling-2-small-free', choices: [{ delta: { content: 'hi' } }] }),
          'data: [DONE]\n'
        ])
      )
    )
    expect(evs.find((e) => e.type === 'stop')?.servedModel).toBe('oc/inkling-2-small-free')
  })

  it('Anthropic: message_start carries the served model', async () => {
    const evs = await collect(
      parseAnthropicStream(
        streamOf([
          sse({ type: 'message_start', message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 10 } } }),
          sse({ type: 'message_stop' })
        ])
      )
    )
    expect(evs.find((e) => e.type === 'usage')?.servedModel).toBe('claude-sonnet-5-5')
  })
})

// ── 2. cosmetic id differences are not swaps ───────────────────────────────

describe('sameModelId — cosmetic differences are not swaps', () => {
  it('treats a provider-prefix difference as the SAME model', () => {
    // `oc/` is the app's short prefix; the upstream names the same model
    // `opencode/…`. Flagging that would bury the real case in false alarms.
    expect(sameModelId('oc/inkling-2-small-free', 'opencode/inkling-2-small-free')).toBe(true)
  })

  it('treats the free-tier suffix as the SAME model', () => {
    expect(sameModelId('oc/mimo-v2.6-flash-free', 'mimo-v2.6-flash')).toBe(true)
  })

  it('recognises a REAL swap', () => {
    expect(sameModelId('oc/inkling-2-small-free', 'mimo-v2.6-flash-free')).toBe(false)
  })
})

// ── 3. ProviderService: the mismatch is logged and surfaced ────────────────

function streamConfig(providerOverrides: Partial<ProviderSettings>): IConfigService {
  const base = defaultSettings()
  const settings = {
    ...base,
    provider: { ...base.provider, apiKey: 'test-key', model: 'vendor/model', ...providerOverrides },
    limits: { ...base.limits, providerMaxConcurrent: 0, providerMaxRetries: 1 }
  }
  return {
    get: () => settings,
    redacted: () => settings,
    save: () => settings,
    lastChange: () => null
  } as unknown as IConfigService
}

async function streamAgainst(servedModel: string): Promise<ProviderStreamEvent[]> {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input)
    if (url.includes('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'vendor/model', context_length: 200_000 }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    const body = [
      sse({ model: servedModel, choices: [{ delta: { content: 'hello' } }] }),
      sse({ model: servedModel, choices: [], usage: { prompt_tokens: 120, completion_tokens: 7 } }),
      'data: [DONE]\n'
    ].join('')
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as unknown as typeof fetch
  try {
    const svc = new ProviderService(streamConfig({ model: 'vendor/model', baseURL: 'https://p.test/v1' }))
    await svc.listModels()
    const ctrl = new AbortController()
    return await collect(svc.stream([{ role: 'user', content: 'hi' }], [], ctrl.signal))
  } finally {
    globalThis.fetch = originalFetch
  }
}

describe('ProviderService — a served model that is not the requested one', () => {
  it('attributes the usage to the SERVED model, not the requested one', async () => {
    // Hardened contract: ProviderService rejects responses from a substituted
    // model instead of accepting/attributing poisoned usage under the requested model.
    const evs = await streamAgainst('mimo-v2.6-flash-free')
    expect(evs.find((e) => e.type === 'usage')).toBeUndefined()
    const err = evs.find((e) => e.type === 'error')
    expect(err?.kind).toBe('model_mismatch')
    expect(err?.message).toContain('mimo-v2.6-flash-free')
    expect(err?.message).toContain('vendor/model')
  })

  it('surfaces a warning notice naming the served model', async () => {
    const evs = await streamAgainst('mimo-v2.6-flash-free')
    const notice = evs.find((e) => e.type === 'notice')
    expect(notice?.message).toContain('mimo-v2.6-flash-free')
    expect(notice?.message).toContain('vendor/model')
  })

  it('stays silent when the served model IS the requested one', async () => {
    const evs = await streamAgainst('vendor/model')
    expect(evs.find((e) => e.type === 'notice')).toBeUndefined()
    expect(evs.find((e) => e.type === 'usage')?.usage?.model).toBe('vendor/model')
  })
})

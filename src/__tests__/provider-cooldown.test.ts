/**
 * Shared account-wide provider cooldown — the reliability keystone that stops
 * ONE malformed request from breaking the provider for EVERY workspace.
 *
 * A strict gateway (Bedrock/CodeWhisperer/Kiro proxy) answers a rejected body
 * with a multi-minute account COOLDOWN and then replays the SAME error to every
 * request until it expires; sending into that window can EXTEND it. Because one
 * ProviderService is shared by every workspace/subagent/channel (and the same
 * cooldown instance is shared with the embeddings path), recording the lockout
 * once lets every entry point fast-fail locally so the account can recover.
 *
 * These tests cover the pure {@link ProviderCooldown} value object AND the
 * end-to-end guarantee in `ProviderService.stream()`:
 *   • while a cooldown is active, a stream is fast-failed WITHOUT any network
 *     call (nothing is sent to extend the lockout);
 *   • a provider cooldown RESPONSE records the shared lockout, so the very next
 *     request — from any workspace — fast-fails instead of hammering the gateway.
 */
import { describe, expect, it, vi, afterEach } from 'vitest'
import { ProviderCooldown } from '../main/provider/ProviderCooldown'
import { ProviderGateway } from '../main/provider/gateway'
import { ProviderService } from '../main/provider/ProviderService'
import { defaultSettings } from '../shared/settings'
import type { IConfigService, ProviderStreamEvent } from '../main/contracts'
import type { ChatMessage } from '@shared/types'

describe('ProviderCooldown', () => {
  it('is inactive by default', () => {
    const cd = new ProviderCooldown()
    expect(cd.active()).toBe(false)
    expect(cd.remainingMs()).toBe(0)
  })

  it('records a lockout from the provider reset hint and reports the remaining time', () => {
    const cd = new ProviderCooldown()
    const now = 1_000_000
    cd.enter(120_000, 'a rejected request', now)
    expect(cd.active(now)).toBe(true)
    expect(cd.remainingMs(now)).toBe(120_000)
    // Lifts once the window elapses.
    expect(cd.active(now + 120_001)).toBe(false)
    expect(cd.remainingMs(now + 120_001)).toBe(0)
  })

  it('applies a conservative default when the provider gives no reset hint', () => {
    const cd = new ProviderCooldown()
    const now = 5_000
    cd.enter(undefined, '', now)
    expect(cd.remainingMs(now)).toBe(60_000)
  })

  it('never SHORTENS an existing longer cooldown (the later deadline wins)', () => {
    const cd = new ProviderCooldown()
    const now = 0
    cd.enter(120_000, 'first', now)
    cd.enter(5_000, 'second', now) // a smaller hint must not unlock early
    expect(cd.remainingMs(now)).toBe(120_000)
  })

  it('clamps an absurd reset hint to the 10-minute ceiling', () => {
    const cd = new ProviderCooldown()
    const now = 0
    cd.enter(999 * 60_000, '', now) // "reset after 999m"
    expect(cd.remainingMs(now)).toBe(10 * 60_000)
  })

  it('clear() lifts the cooldown immediately (used on a provider switch)', () => {
    const cd = new ProviderCooldown()
    const now = 0
    cd.enter(120_000, '', now)
    cd.clear()
    expect(cd.active(now)).toBe(false)
  })

  it('surfaces a clear, workspace-agnostic message while active', () => {
    const cd = new ProviderCooldown()
    const now = 0
    cd.enter(30_000, 'a rejected image', now)
    const msg = cd.message(now)
    expect(msg).toMatch(/cooling down/i)
    expect(msg).toMatch(/rejected image/)
    expect(msg).toMatch(/~30s/)
    expect(msg).toMatch(/nothing was sent/i)
  })
})

// ── End-to-end: ProviderService.stream() honors the shared cooldown ──────────

function stubConfig(): IConfigService {
  const s = defaultSettings()
  const settings = {
    ...s,
    provider: {
      ...s.provider,
      type: 'custom',
      baseURL: 'https://example.test/api/v1',
      apiKey: 'test-key',
      model: 'vendor/model',
      wireFormat: 'openai'
    },
    // Disable the concurrency semaphore + retries so the test is deterministic.
    limits: { ...s.limits, providerMaxConcurrent: 0, providerMaxRetries: 0, providerRetryBudgetMs: 0 }
  }
  return {
    get: () => settings,
    redacted: () => settings,
    save: () => settings,
    lastChange: () => null
  } as unknown as IConfigService
}

async function collect(it: AsyncIterable<ProviderStreamEvent>): Promise<ProviderStreamEvent[]> {
  const out: ProviderStreamEvent[] = []
  for await (const v of it) out.push(v)
  return out
}

const HELLO: ChatMessage[] = [{ role: 'user', content: 'hi' }]

describe('ProviderGateway per-model cooldown', () => {
  it('isolates cooldowns per model — a rejected model never blocks a working one', () => {
    const g = new ProviderGateway(() => 0)
    g.recordCooldown('vendor/rejected', 120_000, 'a rejected request')
    expect(g.cooldownActive('vendor/rejected')).toBe(true)
    // A DIFFERENT model is completely unaffected — the fix for "one bad model
    // knocked out every workspace".
    expect(g.cooldownActive('vendor/working')).toBe(false)
    expect(g.cooldownMessage('vendor/rejected')).toMatch(/cooling down/i)
  })

  it('clearCooldowns() lifts every model at once (used on a provider switch)', () => {
    const g = new ProviderGateway(() => 0)
    g.recordCooldown('a', 120_000, 'x')
    g.recordCooldown('b', 120_000, 'x')
    g.clearCooldowns()
    expect(g.cooldownActive('a')).toBe(false)
    expect(g.cooldownActive('b')).toBe(false)
  })
})

describe('ProviderService.stream cooldown gate', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('fast-fails WITHOUT any network call while the model is cooling down', async () => {
    const fetchSpy = vi.fn(async () => new Response('should not be called', { status: 200 }))
    vi.stubGlobal('fetch', fetchSpy)

    const gateway = new ProviderGateway(() => 0)
    gateway.recordCooldown('vendor/model', 120_000, 'a rejected request')
    const svc = new ProviderService(stubConfig(), gateway)

    const events = await collect(svc.stream(HELLO, [], new AbortController().signal))

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(events).toHaveLength(1)
    expect(events[0]!.type).toBe('error')
    expect(events[0]!.message).toMatch(/cooling down/i)
  })

  it('records the model lockout from a cooldown response, so the NEXT request for it fast-fails', async () => {
    // The upstream answers every request with a 400 + cooldown replay.
    const fetchSpy = vi.fn(
      async () => new Response('REQUEST_BODY_INVALID: improperly formed request. reset after 2m', { status: 400 })
    )
    vi.stubGlobal('fetch', fetchSpy)

    const gateway = new ProviderGateway(() => 0)
    const svc = new ProviderService(stubConfig(), gateway)

    // First request reaches the provider, gets the cooldown, and records it.
    const first = await collect(svc.stream(HELLO, [], new AbortController().signal))
    expect(first.some((e) => e.type === 'error')).toBe(true)
    expect(gateway.cooldownActive('vendor/model')).toBe(true)

    // The lockout is recorded for THIS model: the next request for it must NOT
    // touch the network — it fast-fails locally so it can't extend the window.
    fetchSpy.mockClear()
    const second = await collect(svc.stream(HELLO, [], new AbortController().signal))
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(second).toHaveLength(1)
    expect(second[0]!.type).toBe('error')
    expect(second[0]!.message).toMatch(/cooling down/i)
  })

  it('a cooled-down model does NOT block a different model (per-model isolation)', async () => {
    const fetchSpy = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.includes('/models')) return new Response(JSON.stringify({ data: [] }), { status: 200 })
      // A minimal valid OpenAI SSE stream so the healthy model's turn succeeds.
      const sse =
        'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}\n\n' +
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
        'data: [DONE]\n\n'
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    vi.stubGlobal('fetch', fetchSpy)

    const gateway = new ProviderGateway(() => 0)
    gateway.recordCooldown('vendor/model', 120_000, 'a rejected request') // the configured model is down
    const svc = new ProviderService(stubConfig(), gateway)

    // A per-call override to a HEALTHY model must reach the network, not fast-fail.
    const events = await collect(
      svc.stream(HELLO, [], new AbortController().signal, { model: 'vendor/healthy' })
    )
    expect(fetchSpy).toHaveBeenCalled()
    expect(events.some((e) => e.type === 'text')).toBe(true)
  })
})

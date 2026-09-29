import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProviderHostBreaker } from '../main/provider/hostBreaker'
import { ProviderGateway } from '../main/provider/gateway'
import { ProviderService } from '../main/provider/ProviderService'
import { ProviderBusyError } from '../main/provider/semaphore'
import { ProviderStreamStallError } from '../main/provider/stream'
import { streamReadFailureKind } from '../main/provider/errorKind'
import { isServerFailure, parseRetryAfter, serverDirectedDelayMs, MAX_RETRY_AFTER_MS } from '../main/provider/wire'
import { Orchestrator, classifyProviderError } from '../main/agent/Orchestrator'
import { EventBus } from '../main/core/EventBus'
import { defaultSettings } from '../shared/settings'
import type { IConfigService, IProviderService, IToolRegistry, ProviderStreamEvent } from '../main/contracts'
import type { AgentEvent, ChatMessage } from '@shared/types'

/**
 * Provider resilience when the endpoint itself is failing.
 *
 * Observed against a local proxy answering 502: every stream (the turn, each
 * subagent, the background knowledge bridge) ran its own retry ladder, held its
 * concurrency slot through every backoff sleep, and after giving up was
 * auto-resumed by the Orchestrator into another full ladder.
 */

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// ── the shared breaker (pure) ────────────────────────────────────────────────

describe('ProviderHostBreaker', () => {
  const clock = (): { now: () => number; advance: (ms: number) => void } => {
    let t = 1_000_000
    return { now: () => t, advance: (ms) => void (t += ms) }
  }

  it('stays closed below the threshold and opens at it', () => {
    const c = clock()
    const b = new ProviderHostBreaker({ openAfter: 3, baseOpenMs: 8_000, now: c.now })
    b.recordFailure('h', '502')
    b.recordFailure('h', '502')
    expect(b.admit(['h'])).toEqual({ ok: true, probe: false })
    b.recordFailure('h', '502')
    const a = b.admit(['h'])
    expect(a.ok).toBe(false)
    if (!a.ok) {
      expect(a.waitMs).toBe(8_000)
      expect(a.probing).toBe(false)
      expect(a.failures).toBe(3)
      expect(a.reason).toBe('502')
    }
  })

  it('lets exactly ONE probe through once the open period ends', () => {
    const c = clock()
    const b = new ProviderHostBreaker({ openAfter: 1, baseOpenMs: 5_000, probePollMs: 1_000, now: c.now })
    b.recordFailure('h')
    c.advance(5_000)
    expect(b.admit(['h'])).toEqual({ ok: true, probe: true })
    const second = b.admit(['h'])
    expect(second.ok).toBe(false)
    if (!second.ok) {
      expect(second.probing).toBe(true)
      expect(second.waitMs).toBe(1_000) // a short poll, not a new outage
    }
  })

  it('closes on a successful probe', () => {
    const c = clock()
    const b = new ProviderHostBreaker({ openAfter: 1, baseOpenMs: 5_000, now: c.now })
    b.recordFailure('h')
    c.advance(5_000)
    b.admit(['h'])
    b.recordSuccess(['h'])
    expect(b.admit(['h'])).toEqual({ ok: true, probe: false })
    expect(b.snapshot()).toEqual([])
  })

  it('re-opens for twice as long when the probe fails, up to the ceiling', () => {
    const c = clock()
    const b = new ProviderHostBreaker({ openAfter: 1, baseOpenMs: 5_000, maxOpenMs: 12_000, now: c.now })
    const waits: number[] = []
    b.recordFailure('h')
    for (let i = 0; i < 3; i++) {
      const blocked = b.admit(['h'])
      if (!blocked.ok) waits.push(blocked.waitMs)
      c.advance(blocked.ok ? 0 : blocked.waitMs)
      expect(b.admit(['h'])).toEqual({ ok: true, probe: true })
      b.recordFailure('h')
    }
    const last = b.admit(['h'])
    if (!last.ok) waits.push(last.waitMs)
    expect(waits).toEqual([5_000, 10_000, 12_000, 12_000])
  })

  it('does not extend the period for failures that were already in flight when it opened', () => {
    const c = clock()
    const b = new ProviderHostBreaker({ openAfter: 1, baseOpenMs: 5_000, now: c.now })
    b.recordFailure('h')
    c.advance(1_000)
    b.recordFailure('h')
    b.recordFailure('h')
    const a = b.admit(['h'])
    expect(!a.ok && a.waitMs).toBe(4_000)
  })

  it('isolates keys: a failing route never blocks another route on the same host', () => {
    const b = new ProviderHostBreaker({ openAfter: 1 })
    b.recordFailure('host|model-a', '502')
    expect(b.admit(['host', 'host|model-a']).ok).toBe(false)
    expect(b.admit(['host', 'host|model-b'])).toEqual({ ok: true, probe: false })
  })

  it('an unreachable HOST blocks every route on it', () => {
    const b = new ProviderHostBreaker({ openAfter: 1 })
    b.recordFailure('host', 'ECONNREFUSED')
    expect(b.admit(['host', 'host|model-a']).ok).toBe(false)
    expect(b.admit(['host', 'host|model-b']).ok).toBe(false)
  })

  it('hands the probe to the next caller when the prober is cancelled', () => {
    const c = clock()
    const b = new ProviderHostBreaker({ openAfter: 1, baseOpenMs: 1_000, probeLeaseMs: 60_000, now: c.now })
    b.recordFailure('h')
    c.advance(1_000)
    expect(b.admit(['h']).ok).toBe(true)
    b.abandonProbe(['h'])
    expect(b.admit(['h'])).toEqual({ ok: true, probe: true })
  })

  it('lets another caller probe once a stuck probe lease expires', () => {
    const c = clock()
    const b = new ProviderHostBreaker({ openAfter: 1, baseOpenMs: 1_000, probeLeaseMs: 10_000, now: c.now })
    b.recordFailure('h')
    c.advance(1_000)
    b.admit(['h'])
    c.advance(10_000)
    expect(b.admit(['h'])).toEqual({ ok: true, probe: true })
  })
})

// ── wire helpers ─────────────────────────────────────────────────────────────

describe('Retry-After handling', () => {
  it('parses delay-seconds and HTTP-dates', () => {
    const now = Date.parse('2026-09-26T12:00:00Z')
    expect(parseRetryAfter('7', now)).toBe(7_000)
    expect(parseRetryAfter('1.5', now)).toBe(1_500)
    expect(parseRetryAfter('Sat, 26 Sep 2026 12:00:30 GMT', now)).toBe(30_000)
    expect(parseRetryAfter('Sat, 26 Sep 2026 11:59:00 GMT', now)).toBe(0) // already past
    expect(parseRetryAfter('soon', now)).toBeUndefined()
    expect(parseRetryAfter('', now)).toBeUndefined()
    expect(parseRetryAfter(null, now)).toBeUndefined()
  })

  it('never retries sooner than the server asked, and caps a hostile value', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999)
    expect(serverDirectedDelayMs(2_000)).toBeGreaterThanOrEqual(2_000)
    expect(serverDirectedDelayMs(2_000)).toBeLessThanOrEqual(2_400)
    expect(serverDirectedDelayMs(10 * 60_000)).toBeLessThanOrEqual(MAX_RETRY_AFTER_MS * 1.2)
    vi.spyOn(Math, 'random').mockReturnValue(0)
    expect(serverDirectedDelayMs(0)).toBe(500) // "Retry-After: 0" must not become a hot loop
  })

  it('counts 5xx/408/425 as the endpoint failing, but not a 429', () => {
    for (const s of [500, 502, 503, 504, 529, 408, 425]) expect(isServerFailure(s), String(s)).toBe(true)
    for (const s of [429, 400, 401, 404, 200]) expect(isServerFailure(s), String(s)).toBe(false)
  })
})

describe('streamReadFailureKind', () => {
  it('reports a stall and a dropped socket as network failures', () => {
    expect(streamReadFailureKind(new ProviderStreamStallError('provider stream stalled — no data for 90s'))).toBe('network')
    const undici = Object.assign(new TypeError('terminated'), {
      cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
    })
    expect(streamReadFailureKind(undici)).toBe('network')
    expect(streamReadFailureKind(Object.assign(new Error('read'), { code: 'ECONNRESET' }))).toBe('network')
  })

  it('leaves anything else unclassified', () => {
    expect(streamReadFailureKind(new Error('Unexpected token < in JSON'))).toBeUndefined()
    expect(streamReadFailureKind('boom')).toBeUndefined()
  })
})

// ── ProviderService.stream() end to end ─────────────────────────────────────

function config(limits: Partial<ReturnType<typeof defaultSettings>['limits']>): IConfigService {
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
    limits: { ...s.limits, providerMaxConcurrent: 0, providerMaxRetries: 0, providerRetryBudgetMs: 0, ...limits }
  }
  return {
    get: () => settings,
    redacted: () => settings,
    save: () => settings,
    lastChange: () => null
  } as unknown as IConfigService
}

const HELLO: ChatMessage[] = [{ role: 'user', content: 'hi' }]
const modelsOk = (): Response => new Response(JSON.stringify({ data: [] }), { status: 200 })
const sseOk = (): Response =>
  new Response(
    'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}\n\n' +
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
      'data: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  )

async function collect(it: AsyncIterable<ProviderStreamEvent>): Promise<ProviderStreamEvent[]> {
  const out: ProviderStreamEvent[] = []
  for await (const v of it) out.push(v)
  return out
}

/** Stub fetch: /models always answers; chat requests go to `chat`. */
function stubFetch(chat: (n: number) => Response | Promise<Response>): { chatCalls: () => number; chatTimes: number[] } {
  let n = 0
  const chatTimes: number[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => {
      if (String(input).includes('/models')) return modelsOk()
      n++
      chatTimes.push(Date.now())
      return chat(n)
    })
  )
  return { chatCalls: () => n, chatTimes }
}

describe('ProviderService.stream — retries under a failing endpoint', () => {
  it('gives the concurrency slot back while it waits to retry', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5) // no jitter: the first backoff is exactly 3s
    const f = stubFetch((n) => (n === 1 ? new Response('upstream down', { status: 502, statusText: 'Bad Gateway' }) : sseOk()))
    const gateway = new ProviderGateway(() => 1) // ONE slot app-wide
    const svc = new ProviderService(config({ providerMaxConcurrent: 1, providerMaxRetries: 3, providerRetryBudgetMs: 60_000 }), gateway)

    const a = collect(svc.stream(HELLO, [], new AbortController().signal))
    await vi.advanceTimersByTimeAsync(100)
    expect(f.chatCalls()).toBe(1) // A failed once and is sleeping
    expect(gateway.inFlight).toBe(0) // …without holding the only slot

    // So another request gets the slot at once and finishes while A waits.
    const bPending = collect(svc.stream(HELLO, [], new AbortController().signal))
    await vi.advanceTimersByTimeAsync(100)
    const b = await bPending
    expect(b.filter((e) => e.type === 'text').map((e) => e.text)).toEqual(['hi'])

    await vi.advanceTimersByTimeAsync(5_000)
    const events = await a
    expect(events.some((e) => e.type === 'notice' && /provider error 502 — retrying \(1\/3\) in 3s/.test(e.message ?? ''))).toBe(true)
    expect(events.filter((e) => e.type === 'text').map((e) => e.text)).toEqual(['hi'])
    expect(gateway.inFlight).toBe(0)
  })

  it('surfaces a full queue as an error EVENT instead of throwing out of the stream', async () => {
    stubFetch(() => sseOk())
    class BusyGateway extends ProviderGateway {
      override acquire(): Promise<() => void> {
        return Promise.reject(new ProviderBusyError('too many provider requests are queued (32 waiting, 6 in flight).'))
      }
    }
    const svc = new ProviderService(config({}), new BusyGateway(() => 6))
    const events = await collect(svc.stream(HELLO, [], new AbortController().signal))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'error', kind: 'busy' })
    expect(events[0]!.message).toMatch(/queued/)
    expect(classifyProviderError(events[0]!.message, events[0]!.kind)).toBe('error') // terminal, never auto-resumed
  })

  it("honors a 503's Retry-After instead of the backoff ladder", async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0) // no upward jitter; the ladder would give 2.4s
    const f = stubFetch((n) =>
      n === 1 ? new Response('warming up', { status: 503, statusText: 'Service Unavailable', headers: { 'retry-after': '7' } }) : sseOk()
    )
    const svc = new ProviderService(config({ providerMaxRetries: 3, providerRetryBudgetMs: 60_000 }), new ProviderGateway(() => 0))
    const pending = collect(svc.stream(HELLO, [], new AbortController().signal))
    await vi.advanceTimersByTimeAsync(10_000)
    const events = await pending
    expect(f.chatCalls()).toBe(2)
    expect(f.chatTimes[1]! - f.chatTimes[0]!).toBe(7_000)
    expect(events.some((e) => e.type === 'notice' && /503 — retrying \(1\/3\) in 7s/.test(e.message ?? ''))).toBe(true)
  })

  it('bounds retries by WALL-CLOCK time, not just the time spent sleeping', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5) // ladder: 3s, 10s
    // Each failure takes 5s to come back. With a 14s budget, sleep-only
    // accounting (3s + 10s = 13s) allowed a third attempt starting at 28s.
    const f = stubFetch(() => new Promise<Response>((r) => setTimeout(() => r(new Response('slow', { status: 502 })), 5_000)))
    const svc = new ProviderService(config({ providerMaxRetries: 10, providerRetryBudgetMs: 14_000 }), new ProviderGateway(() => 0))
    const pending = collect(svc.stream(HELLO, [], new AbortController().signal))
    await vi.advanceTimersByTimeAsync(60_000)
    const events = await pending
    expect(f.chatCalls()).toBe(2)
    const last = events.at(-1)!
    expect(last).toMatchObject({ type: 'error', status: 502, retriesExhausted: true })
    expect(last.message).toMatch(/Gave up after 2 attempt\(s\)/)
  })

  it('does not mark a first-attempt permanent error as retries-exhausted', async () => {
    stubFetch(() => new Response('bad request', { status: 400 }))
    const svc = new ProviderService(config({ providerMaxRetries: 3, providerRetryBudgetMs: 60_000 }), new ProviderGateway(() => 0))
    const events = await collect(svc.stream(HELLO, [], new AbortController().signal))
    expect(events.at(-1)).toMatchObject({ type: 'error', status: 400 })
    expect(events.at(-1)!.retriesExhausted).toBeUndefined()
  })

  it('shares what one stream learns: concurrent streams probe a dead endpoint instead of each hammering it', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const f = stubFetch(() => new Response('upstream down', { status: 502, statusText: 'Bad Gateway' }))
    const gateway = new ProviderGateway(() => 0)
    const svc = new ProviderService(config({ providerMaxRetries: 10, providerRetryBudgetMs: 60_000 }), gateway)

    const runs = Array.from({ length: 4 }, () => collect(svc.stream(HELLO, [], new AbortController().signal)))
    await vi.advanceTimersByTimeAsync(130_000)
    const results = await Promise.all(runs)

    // Four independent ladders over a 60s budget sent ~20 requests (5 each).
    // Shared, it is the first round plus one probe per open period.
    expect(f.chatCalls()).toBeLessThanOrEqual(8)
    for (const events of results) {
      const last = events.at(-1)!
      expect(last.type).toBe('error')
      expect(last.retriesExhausted).toBe(true)
    }
    // At least one stream was held back by the breaker and said so.
    const held = results.flat().filter((e) => e.type === 'notice' && /holding requests/.test(e.message ?? ''))
    expect(held.length).toBeGreaterThan(0)
  })

  it('a healthy route on the same host keeps working while another route is failing', async () => {
    const f = stubFetch(() => sseOk())
    const gateway = new ProviderGateway(() => 0)
    for (let i = 0; i < 5; i++) gateway.recordFailure('example.test|vendor/model', '502 Bad Gateway')
    const svc = new ProviderService(config({ providerMaxRetries: 3, providerRetryBudgetMs: 60_000 }), gateway)
    const events = await collect(svc.stream(HELLO, [], new AbortController().signal, { model: 'vendor/other' }))
    expect(f.chatCalls()).toBe(1)
    expect(events.filter((e) => e.type === 'text').map((e) => e.text)).toEqual(['hi'])
  })
})

// ── Orchestrator: no second ladder after the provider gave up ───────────────

describe('Orchestrator auto-resume after the provider exhausted its retries', () => {
  const noTools = (): IToolRegistry =>
    ({ listFor: () => [], has: () => false, execute: async () => ({ text: '' }) }) as unknown as IToolRegistry

  function countingProvider(event: ProviderStreamEvent): { provider: IProviderService; calls: () => number } {
    let calls = 0
    const provider = {
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000,
      stream: async function* () {
        calls++
        yield event
      }
    } as unknown as IProviderService
    return { provider, calls: () => calls }
  }

  async function run(provider: IProviderService): Promise<AgentEvent[]> {
    const bus = new EventBus()
    const seen: AgentEvent[] = []
    bus.on('agent:event', (e) => seen.push(e as AgentEvent))
    const orch = new Orchestrator(
      provider,
      noTools(),
      bus,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => ({ maxSteps: 8, autoResumeMax: 2 })
    )
    await orch.run({ taskId: 't', workspace: 'assistant', prompt: 'go', signal: new AbortController().signal })
    return seen
  }

  it('does not resume into the same failing endpoint', async () => {
    const { provider, calls } = countingProvider({
      type: 'error',
      message: 'Provider request failed: 502 Bad Gateway — upstream down Gave up after 4 attempt(s).',
      kind: 'overloaded',
      status: 502,
      retriesExhausted: true
    })
    const seen = await run(provider)
    expect(calls()).toBe(1)
    expect(seen.some((e) => e.type === 'notice' && /Not auto-resuming/.test((e as { text?: string }).text ?? ''))).toBe(true)
  })

  it('still resumes a transient failure the provider did not retry (e.g. a mid-stream drop)', async () => {
    const { provider, calls } = countingProvider({ type: 'error', message: 'terminated', kind: 'network' })
    await run(provider)
    expect(calls()).toBe(3) // the first attempt plus autoResumeMax (2)
  })
})

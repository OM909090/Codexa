import { describe, expect, it } from 'vitest'
import { Orchestrator } from '../main/agent/Orchestrator'
import { EventBus } from '../main/core/EventBus'
import { ErrorLogRegistry, MetricsRegistry } from '../main/core/diagnostics'
import type { IProviderService, IToolRegistry, ProviderStreamEvent } from '../main/contracts'
import type { AgentEvent } from '@shared/types'

/**
 * F2 — provider failures must reach the fail-loud diagnostics spine.
 *
 * A provider failure (bad/absent key, cooldown, 429, dead proxy, or a mid-stream
 * error) used to surface ONLY inline in the chat (agent:event 'error') and never
 * reached `ErrorLogRegistry` / `MetricsRegistry` — so "the provider keeps 429ing"
 * was invisible in diagnostics despite being the most common real failure. The
 * Orchestrator now ALSO records it on the spine at the single point every
 * provider error funnels through, with `notify:false` so it is counted + retained
 * WITHOUT a duplicate global toast (the inline chat row is the user-facing one).
 */

const noTools = (): IToolRegistry =>
  ({ listFor: () => [], has: () => false, execute: async () => ({ text: '' }) }) as unknown as IToolRegistry

/** A provider double that yields a single terminal error, then stops. */
function erroringProvider(message: string): IProviderService {
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000,
    stream: async function* () {
      yield { type: 'error', message } as ProviderStreamEvent
      yield { type: 'stop' } as ProviderStreamEvent
    }
  } as unknown as IProviderService
}

/** `autoResumeMax: 0` → no auto-resume, so exactly one provider call → one
 *  report (deterministic + fast, no backoff sleep). getLimits is the 12th ctor arg. */
function makeOrch(bus: EventBus, provider: IProviderService): Orchestrator {
  return new Orchestrator(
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
    () => ({ maxSteps: 8, autoResumeMax: 0 })
  )
}

describe('provider failures reach the fail-loud diagnostics spine (F2)', () => {
  it('a 429 is retained + counted as provider.rate_limited (notify:false) and still shown inline', async () => {
    const bus = new EventBus()
    const errorLog = new ErrorLogRegistry(bus)
    const metrics = new MetricsRegistry(bus)
    const inline: AgentEvent[] = []
    bus.on('agent:event', (e) => {
      const ev = e as AgentEvent
      if (ev.type === 'error') inline.push(ev)
    })

    await makeOrch(bus, erroringProvider('failed: 429 rate limit exceeded, please retry')).run({
      taskId: 'e1',
      workspace: 'assistant',
      prompt: 'go',
      signal: new AbortController().signal
    })

    // The inline surfacing (the chat's error row) is unchanged — not regressed.
    expect(inline.length).toBeGreaterThanOrEqual(1)

    // …AND the failure is now on the diagnostics spine (previously it was not).
    const errs = errorLog.snapshot().filter((e) => e.source === 'provider')
    expect(errs).toHaveLength(1)
    expect(errs[0]?.code).toBe('provider.rate_limited')
    expect(errs[0]?.notify).toBe(false) // no global toast → no double-surface
    expect(errs[0]?.recoverable).toBe(true)
    // Counted, so a retry storm reads as `provider.rate_limited ×N` in metrics.
    expect(metrics.snapshot().errorsByCode.find((c) => c.key === 'provider.rate_limited')?.count).toBe(1)

    errorLog.dispose()
    metrics.dispose()
  })

  it('a permanent image-content rejection is classified provider.error and not recoverable', async () => {
    const bus = new EventBus()
    const errorLog = new ErrorLogRegistry(bus)

    await makeOrch(bus, erroringProvider('The provider could not process image content')).run({
      taskId: 'e2',
      workspace: 'assistant',
      prompt: 'go',
      signal: new AbortController().signal
    })

    const errs = errorLog.snapshot().filter((e) => e.source === 'provider')
    expect(errs).toHaveLength(1)
    expect(errs[0]?.code).toBe('provider.error')
    expect(errs[0]?.recoverable).toBe(false)

    errorLog.dispose()
  })
})

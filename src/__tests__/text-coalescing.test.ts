import { describe, expect, it } from 'vitest'
import { Orchestrator } from '../main/agent/Orchestrator'
import { EventBus } from '../main/core/EventBus'
import type { IProviderService, IToolRegistry, ProviderStreamEvent } from '../main/contracts'
import type { AgentEvent } from '@shared/types'

/**
 * Streamed-text coalescing (Orchestrator.streamTurn hot path).
 *
 * To avoid one IPC broadcast + one immutable renderer rebuild PER token (which
 * is ~quadratic on long replies), streamed text is buffered and flushed at most
 * every ~50ms. That optimization carries two CORRECTNESS invariants the audit
 * (Section 17/18) must not let regress silently:
 *
 *   1. DROP-FREE — the concatenation of every emitted `text_delta` equals the
 *      full streamed text. This guards the final `flushText()` AFTER the stream
 *      loop: without it, the last sub-50ms tail is buffered and never emitted,
 *      so the live view silently loses the end of the reply.
 *   2. ORDER-PRESERVING — buffered text is flushed BEFORE any non-text event
 *      (thought/notice/error), so narration that preceded a thought is shown
 *      before that thought rather than after it.
 *
 * The test drives the REAL Orchestrator with a fake provider (existing harness
 * shape), so it exercises the actual buffer/flush code — not a re-implementation.
 * It asserts only the two timing-independent invariants (never the exact number
 * of deltas, which depends on wall-clock and would be flaky).
 */

const noTools = (): IToolRegistry =>
  ({ listFor: () => [], has: () => false, execute: async () => ({ text: '' }) }) as unknown as IToolRegistry

/** A provider double that streams: text "A", text "B", a reasoning event, text "C". */
function narratingProvider(): IProviderService {
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000,
    stream: async function* () {
      yield { type: 'text', text: 'A' } as ProviderStreamEvent
      yield { type: 'text', text: 'B' } as ProviderStreamEvent
      yield { type: 'reasoning', text: 'R' } as ProviderStreamEvent
      yield { type: 'text', text: 'C' } as ProviderStreamEvent
      yield { type: 'stop' } as ProviderStreamEvent
    }
  } as unknown as IProviderService
}

/** getLimits is the 12th ctor arg; autoResumeMax:0 keeps it to one deterministic turn. */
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

describe('streamed-text coalescing preserves the reply (Section 17/18)', () => {
  it('emits every character exactly once and flushes text before a thought', async () => {
    const bus = new EventBus()
    const stream: AgentEvent[] = []
    bus.on('agent:event', (e) => {
      const ev = e as AgentEvent
      if (ev.type === 'text_delta' || ev.type === 'thought') stream.push(ev)
    })

    await makeOrch(bus, narratingProvider()).run({
      taskId: 'coalesce-1',
      workspace: 'assistant',
      prompt: 'go',
      signal: new AbortController().signal
    })

    const deltas = stream.filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta')
    const thoughts = stream.filter((e): e is Extract<AgentEvent, { type: 'thought' }> => e.type === 'thought')

    // (1) DROP-FREE: nothing buffered is lost — including the sub-50ms tail "C"
    // that only the post-loop flush emits.
    expect(deltas.map((d) => d.text).join('')).toBe('ABC')

    // (2) ORDER-PRESERVING: the thought is emitted, and every character streamed
    // BEFORE it ("A" and "B") appears in the delta stream before the thought.
    expect(thoughts.map((t) => t.text).join('')).toBe('R')
    const thoughtIdx = stream.findIndex((e) => e.type === 'thought')
    const preThoughtText = stream
      .slice(0, thoughtIdx)
      .filter((e) => e.type === 'text_delta')
      .map((e) => (e as Extract<AgentEvent, { type: 'text_delta' }>).text)
      .join('')
    expect(preThoughtText).toBe('AB')
  })
})

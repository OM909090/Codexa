import { describe, expect, it } from 'vitest'
import { summarizeForCompaction } from '../main/agent/context/compactionSummarizer'
import type { IProviderService, ProviderCallOptions, ProviderStreamEvent } from '../main/contracts'
import type { ChatMessage } from '@shared/types'

/**
 * Regression cover for the "LLM compaction never triggers" defect.
 *
 * THE BUG: the summarizer called the provider WITHOUT overriding reasoning effort,
 * so it inherited the session's (commonly `high`). On a thinking model the output
 * allowance was then spent on THINKING tokens and no `text` came back, the
 * function fell through its minimum-length guard and returned null — and because
 * every failure silently keeps the deterministic digest, the UI reported
 * `heuristic` forever with nothing logged and no reason surfaced.
 *
 * THE FIX: run the summary at reduced effort, retry once with reasoning OFF, and
 * return a typed outcome carrying the reason so it can be logged + shown.
 */

/** Minimal provider double that records the per-call options it was given. */
function fakeProvider(
  script: (attempt: number) => ProviderStreamEvent[]
): { provider: IProviderService; efforts: (string | undefined)[]; calls: () => number } {
  const efforts: (string | undefined)[] = []
  let attempt = 0
  const provider = {
    async *stream(
      _messages: ChatMessage[],
      _tools: unknown[],
      _signal: AbortSignal,
      opts?: ProviderCallOptions
    ): AsyncIterable<ProviderStreamEvent> {
      efforts.push(opts?.reasoningEffort)
      const events = script(attempt++)
      for (const ev of events) yield ev
    }
  } as unknown as IProviderService
  return { provider, efforts, calls: () => attempt }
}

const EVICTED: ChatMessage[] = [
  { role: 'user', content: 'Refactor the provider layer so retries are typed.' },
  { role: 'assistant', content: 'Read ProviderService.ts and split the retry ladder out.' }
]

const INPUT = { priorDigest: '', evicted: EVICTED, targetTokens: 1_200, contextWindow: 1_000_000 }

describe('compaction summary — reasoning effort + failure reporting', () => {
  it('does NOT inherit high effort: the first attempt runs at reduced effort', async () => {
    const { provider, efforts } = fakeProvider(() => [
      { type: 'text', text: '**Session intent:** typed provider retries. **Next steps:** finish the ladder.' },
      { type: 'stop' }
    ])
    const out = await summarizeForCompaction(provider, INPUT, new AbortController().signal)
    expect(out.ok).toBe(true)
    expect(efforts[0]).toBe('low')
    expect(efforts[0]).not.toBe('high')
  })

  it('retries with reasoning OFF when a thinking model returns thinking but no text', async () => {
    // Attempt 0 mimics the real failure: only `reasoning`, no `text`.
    const { provider, efforts, calls } = fakeProvider((attempt) =>
      attempt === 0
        ? [{ type: 'reasoning', text: 'thinking about the summary…'.repeat(50) }, { type: 'stop' }]
        : [{ type: 'text', text: '**Session intent:** typed provider retries.' }, { type: 'stop' }]
    )
    const out = await summarizeForCompaction(provider, INPUT, new AbortController().signal)
    expect(calls()).toBe(2)
    expect(efforts).toEqual(['low', 'off'])
    expect(out.ok).toBe(true)
    if (out.ok) expect(out.summary).toContain('Session intent')
  })

  it('reports a REASON (not a bare null) when every attempt yields only thinking', async () => {
    const { provider } = fakeProvider(() => [
      { type: 'reasoning', text: 'still thinking' },
      { type: 'stop' }
    ])
    const out = await summarizeForCompaction(provider, INPUT, new AbortController().signal)
    expect(out.ok).toBe(false)
    if (!out.ok) {
      expect(out.reason).toMatch(/thinking/i)
      expect(out.reason).toMatch(/no summary text/i)
    }
  })

  it('surfaces a provider error as the reason and does not burn a second call on it', async () => {
    const { provider, calls } = fakeProvider(() => [{ type: 'error', message: 'HTTP 429 rate limited' }])
    const out = await summarizeForCompaction(provider, INPUT, new AbortController().signal)
    expect(out.ok).toBe(false)
    if (!out.ok) expect(out.reason).toContain('429')
    expect(calls()).toBe(1)
  })

  it('reports cancellation rather than silently degrading', async () => {
    const ctl = new AbortController()
    ctl.abort()
    const { provider, calls } = fakeProvider(() => [{ type: 'text', text: 'unused' }])
    const out = await summarizeForCompaction(provider, INPUT, ctl.signal)
    expect(out.ok).toBe(false)
    if (!out.ok) expect(out.reason).toMatch(/cancel/i)
    expect(calls()).toBe(0)
  })

  it('rejects a refusal instead of writing it into the durable digest', async () => {
    const { provider } = fakeProvider(() => [
      { type: 'text', text: 'I cannot summarize this conversation.' },
      { type: 'stop' }
    ])
    const out = await summarizeForCompaction(provider, INPUT, new AbortController().signal)
    expect(out.ok).toBe(false)
    if (!out.ok) expect(out.reason).toMatch(/declined|empty|char/i)
  })

  it('reports the no-input case instead of attempting a pointless call', async () => {
    const { provider, calls } = fakeProvider(() => [])
    const out = await summarizeForCompaction(
      provider,
      { priorDigest: '', evicted: [], targetTokens: 1_200, contextWindow: 200_000 },
      new AbortController().signal
    )
    expect(out.ok).toBe(false)
    if (!out.ok) expect(out.reason).toMatch(/nothing to summarize/i)
    expect(calls()).toBe(0)
  })
})

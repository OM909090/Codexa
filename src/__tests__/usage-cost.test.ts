import { describe, expect, it } from 'vitest'
import { usageCostUsd, CACHE_READ_RATE, CACHE_WRITE_RATE } from '../main/provider/cost'
import { parseAnthropicStream } from '../main/provider/anthropic'
import type { ProviderStreamEvent } from '../main/contracts'

/**
 * Wave 3.7 — cost accounting was wrong in OPPOSITE directions per provider, and
 * Anthropic's cache-write tokens were billed as free.
 *
 * The old formula was `inputTokens * prompt + outputTokens * completion`:
 *  - OpenAI's `prompt_tokens` INCLUDES cache reads → charged at the full rate,
 *    over-stating a long cached thread (i.e. every agent conversation).
 *  - Anthropic's `input_tokens` EXCLUDES cache reads AND `cache_creation_input_tokens`
 *    → the most expensive tokens in the request were counted as zero.
 */

const PRICING = { prompt: 0.00001, completion: 0.00003 }

describe('usageCostUsd (Wave 3.7)', () => {
  it('reduces to the simple formula when no cache is reported', () => {
    const cost = usageCostUsd({ inputTokens: 1_000, outputTokens: 500 }, PRICING)
    expect(cost).toBeCloseTo(1_000 * PRICING.prompt + 500 * PRICING.completion, 12)
  })

  it('discounts cache READS instead of charging them as fresh input', () => {
    // 1000 total prompt tokens of which 800 came from the cache.
    const cost = usageCostUsd({ inputTokens: 1_000, outputTokens: 0, cachedTokens: 800 }, PRICING)
    const expected = 200 * PRICING.prompt + 800 * PRICING.prompt * CACHE_READ_RATE
    expect(cost).toBeCloseTo(expected, 12)
    // Must be strictly cheaper than billing everything at the full rate.
    expect(cost).toBeLessThan(1_000 * PRICING.prompt)
  })

  it('charges cache WRITES at a premium instead of free', () => {
    const withWrite = usageCostUsd(
      { inputTokens: 1_000, outputTokens: 0, cacheWriteTokens: 400 },
      PRICING
    )
    const expected = 600 * PRICING.prompt + 400 * PRICING.prompt * CACHE_WRITE_RATE
    expect(withWrite).toBeCloseTo(expected, 12)
    // The old behaviour ignored the field entirely, under-stating the bill.
    expect(withWrite).toBeGreaterThan(1_000 * PRICING.prompt)
  })

  it('partitions the input exactly once across the three tiers', () => {
    const cost = usageCostUsd(
      { inputTokens: 1_000, outputTokens: 0, cachedTokens: 600, cacheWriteTokens: 100 },
      PRICING
    )
    const expected =
      300 * PRICING.prompt +
      600 * PRICING.prompt * CACHE_READ_RATE +
      100 * PRICING.prompt * CACHE_WRITE_RATE
    expect(cost).toBeCloseTo(expected, 12)
  })

  it('never returns a credit when a provider reports inconsistent subsets', () => {
    // Subsets exceeding the reported total must not drive the base tier negative.
    const cost = usageCostUsd(
      { inputTokens: 100, outputTokens: 0, cachedTokens: 900, cacheWriteTokens: 900 },
      PRICING
    )
    expect(cost).toBeGreaterThanOrEqual(0)
    expect(Number.isFinite(cost)).toBe(true)
  })

  it('ignores negative / NaN token counts', () => {
    expect(usageCostUsd({ inputTokens: Number.NaN, outputTokens: -5 }, PRICING)).toBe(0)
  })
})

/** Feed pre-split SSE lines as a byte stream. */
function streamOf(lines: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const l of lines) controller.enqueue(enc.encode(l))
      controller.close()
    }
  })
}

async function collect(it: AsyncIterable<ProviderStreamEvent>): Promise<ProviderStreamEvent[]> {
  const out: ProviderStreamEvent[] = []
  for await (const e of it) out.push(e)
  return out
}

describe('anthropic usage normalization (Wave 3.7)', () => {
  it('reports inputTokens as the TOTAL with cache tiers as subsets', async () => {
    const events = await collect(
      parseAnthropicStream(
        streamOf([
          'data: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":700,"cache_creation_input_tokens":200}}}\n',
          'data: {"type":"message_delta","usage":{"input_tokens":100,"output_tokens":50,"cache_read_input_tokens":700}}\n',
          'data: {"type":"message_stop"}\n'
        ])
      )
    )
    const usage = events.find((e) => e.type === 'usage')?.usage
    expect(usage).toBeDefined()
    // Anthropic reports these three DISJOINT; the contract wants a total.
    expect(usage?.inputTokens).toBe(1_000)
    expect(usage?.cachedTokens).toBe(700)
    expect(usage?.cacheWriteTokens).toBe(200)
    expect(usage?.outputTokens).toBe(50)
  })

  it('still emits usage when a response is served ENTIRELY from cache', async () => {
    // input_tokens can be 0 on a full cache hit; the old guard
    // `if (inputTokens || outputTokens)` would then drop the usage event and the
    // cache read would be invisible.
    const events = await collect(
      parseAnthropicStream(
        streamOf([
          'data: {"type":"message_start","message":{"usage":{"input_tokens":0,"cache_read_input_tokens":5000}}}\n',
          'data: {"type":"message_stop"}\n'
        ])
      )
    )
    const usage = events.find((e) => e.type === 'usage')?.usage
    expect(usage?.inputTokens).toBe(5_000)
    expect(usage?.cachedTokens).toBe(5_000)
  })

  it('degrades to plain input/output when no cache fields are present', async () => {
    const events = await collect(
      parseAnthropicStream(
        streamOf([
          'data: {"type":"message_start","message":{"usage":{"input_tokens":42}}}\n',
          'data: {"type":"message_delta","usage":{"input_tokens":42,"output_tokens":7}}\n',
          'data: {"type":"message_stop"}\n'
        ])
      )
    )
    const usage = events.find((e) => e.type === 'usage')?.usage
    expect(usage?.inputTokens).toBe(42)
    expect(usage?.outputTokens).toBe(7)
    expect(usage?.cachedTokens).toBe(0)
    expect(usage?.cacheWriteTokens).toBe(0)
  })
})

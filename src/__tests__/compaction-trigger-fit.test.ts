import { describe, expect, it } from 'vitest'
import { compactTriggerFor, compactThresholdFor, COMPACT_TRIGGER_RATIO } from '../main/agent/context/ContextAssembler'
import { effectiveMaxTokens } from '../main/provider/wire'
import { fitToContext } from '../main/provider/conversation'
import { estimateMessageTokens } from '../main/provider/TokenService'
import type { ChatMessage } from '@shared/types'

/**
 * REGRESSION: the compaction trigger must land BELOW the wire's fitting ceiling.
 *
 * The context engine and the wire were measuring two different things. Compaction
 * fired when the live history reached `window * 0.9`, but the wire fits history
 * into `window − outputReserve − systemPrompt − toolSchemas − safetyMargin`
 * (`fitToContext`). On the Anthropic wire — which reserves up to 32k for output —
 * those two numbers are ~30k apart on a 200K model, and in that band
 * `fitToContext` was silently dropping the oldest turns on every request: they
 * never reached `compactToTokenBudget`, so they were never folded into the durable
 * digest. Turns were lost outright, and the compaction report that eventually
 * fired described history the model had not been sent for a while.
 *
 * The invariant these tests pin: for every plausible window, compaction fires
 * while the history still FITS, so eviction always goes through the digest.
 */

/** Fixed prompt-side overhead (system prompt + volatile memory + tool schemas),
 *  in the range the `code` workspace actually measures at. */
const OVERHEAD = [10_000, 16_400, 25_000, 40_000] as const

const WINDOWS = [8_192, 16_000, 32_000, 128_000, 200_000, 1_000_000, 2_000_000] as const

describe('compactTriggerFor — fires before the wire trims', () => {
  it('never exceeds the history budget fitToContext will allow', () => {
    for (const win of WINDOWS) {
      for (const overhead of OVERHEAD) {
        // Both wires: Anthropic reserves output up front, OpenAI omits the cap.
        for (const format of ['anthropic', 'openai'] as const) {
          const output = effectiveMaxTokens(format, 0, win)
          const trigger = compactTriggerFor(win, overhead, output)
          // What fitToContext will actually give history for this exact request.
          const fitBudget = win - output - overhead - 2_000
          if (fitBudget <= 0) continue // window too small to hold the overhead at all
          expect(
            trigger,
            `window=${win} format=${format} overhead=${overhead}: trigger ${trigger} > fit budget ${fitBudget}`
          ).toBeLessThanOrEqual(fitBudget)
        }
      }
    }
  })

  it('a history at the trigger survives fitToContext untrimmed', () => {
    // End-to-end: build history sized just under the trigger and confirm the wire
    // keeps ALL of it. If the trigger were above the fit ceiling this would trim.
    const win = 200_000
    const overhead = 16_400
    const output = effectiveMaxTokens('anthropic', 0, win)
    const trigger = compactTriggerFor(win, overhead, output)

    const msgs: ChatMessage[] = []
    let tokens = 0
    let i = 0
    while (tokens < trigger) {
      const m: ChatMessage = { role: i % 2 === 0 ? 'user' : 'assistant', content: `turn ${i} ${'x'.repeat(2_000)}` }
      const cost = estimateMessageTokens(m)
      if (tokens + cost > trigger) break
      msgs.push(m)
      tokens += cost
      i++
    }
    expect(msgs.length).toBeGreaterThan(10) // the scenario is non-trivial

    const fitted = fitToContext(msgs, win, output, overhead)
    expect(fitted).toHaveLength(msgs.length)
    expect(fitted[0]?.content).not.toContain('[CONTEXT NOTICE:')
  })

  it('still keeps most of the available room (hysteresis is preserved)', () => {
    // The fix must not turn hysteresis into trim-every-turn: the LIVE-CONTEXT
    // threshold sits at COMPACT_TRIGGER_RATIO (85%) of the usable capacity, and the
    // history-side trigger is that minus the fixed overhead.
    const win = 200_000
    const overhead = 16_400
    const output = effectiveMaxTokens('anthropic', 0, win)
    const usable = win - output - 2_000

    expect(compactThresholdFor(win, output)).toBe(Math.floor(usable * COMPACT_TRIGGER_RATIO))
    expect(compactTriggerFor(win, overhead, output)).toBe(Math.floor(usable * COMPACT_TRIGGER_RATIO) - overhead)
  })

  it('floors at the verbatim-history floor instead of collapsing to 0', () => {
    // A window whose fixed overhead exceeds it must not produce a 0/negative
    // trigger — that would compact on literally every turn.
    expect(compactTriggerFor(4_096, 20_000, 1_024)).toBe(2_000)
    expect(compactTriggerFor(0, 0, 0)).toBeGreaterThan(0)
    expect(compactTriggerFor(Number.NaN, Number.NaN, Number.NaN)).toBeGreaterThan(0)
  })
})

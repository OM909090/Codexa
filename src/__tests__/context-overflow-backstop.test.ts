import { describe, it, expect } from 'vitest'
import { ContextAssembler } from '../main/agent/context/ContextAssembler'
import { digestBudgetFor } from '../main/agent/context/volatileBudget'
import type { IProviderService } from '../main/contracts'
import type { ChatMessage } from '../shared/types'

/**
 * The provider-reported overflow backstop must NOT fire on a transient payload.
 *
 * The backstop exists for one job: when the LOCAL estimate under-counts badly
 * (wrong tokenizer, mis-measured tools, a prompt larger than we think), a
 * request that reports a real input near capacity proves the persistent-context
 * decisions were optimistic and must tighten. That is a signal about PERSISTENT
 * context, not about payloads a call carries once (full tool outputs, screenshots).
 *
 * What it used to do: `reportedInput >= usableContext` alone triggered
 * `reason = 'overflow'`, which called `compactToTokenBudget` and folded real
 * history. A single 900k-token tool result (or a screenshot session) inflated
 * the PERSISTENT measure and destroyed turns the user never asked to drop. The
 * one-off is invisible to the durable window — the next turn would fit fine —
 * but the fold already happened, and `AnnounceCompaction` recorded a
 * "compacted from X%" that matched nothing real. This is the "unnecessary
 * context / unusual compaction state" symptom.
 *
 * Pinned behaviour:
 *   • persistent estimate BELOW the threshold AND realInput at capacity → the
 *     backstop does NOT fold history
 *   • persistent estimate ALSO at/over the threshold → fold as before
 *   • `force` always wins (a real overflow must never be suppressed)
 */

function provider(window: number): IProviderService {
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => window,
    fitReserveFor: () => 32_000,
    outputReserveFor: () => 32_000,
    stream: async function* () {
      yield { type: 'stop' as const }
    }
  } as unknown as IProviderService
}

function memoryDouble(callSpy: { compaction: number }) {
  return {
    remember: () => undefined,
    recall: (): ChatMessage[] => [
      { role: 'user', content: 'small persistent history' },
      { role: 'assistant', content: 'tiny reply' }
    ],
    estimatedTokensFor: () => 1_000, // persistent context stays SMALL
    digest: () => '',
    clear: () => undefined,
    reset: () => undefined,
    compactToTokenBudget: () => {
      callSpy.compaction += 1
      return { compactedMessages: 1, estimatedTokens: 2_000 }
    }
  }
}

async function assemble(args: {
  lastInputTokens?: number
  force?: 'mid_run' | 'context_exhausted'
  onCompact: { compaction: number }
}) {
  const window = 200_000
  const assembler = new ContextAssembler(provider(window), {
    memory: memoryDouble(args.onCompact) as never,
    getDigestTokenBudget: () => digestBudgetFor(window, 0)
  })
  return assembler.assemble({
    workspace: 'assistant',
    memKey: 'assistant#k',
    prompt: 'continue',
    voice: false,
    island: false,
    voiceTurn: false,
    toolReserve: 0,
    ...(args.lastInputTokens !== undefined ? { lastInputTokens: args.lastInputTokens } : {}),
    ...(args.force ? { force: args.force } : {}),
    signal: new AbortController().signal
  })
}

describe('assemble — overflow backstop respects transients', () => {
  it('does NOT fold history when only the transient payload is at capacity', async () => {
    const onCompact = { compaction: 0 }
    const ctx = await assemble({ lastInputTokens: 200_000, onCompact })
    expect(onCompact.compaction).toBe(0)
    expect(ctx.compaction).toBeUndefined()
  })

  it('does NOT fold history when persistent context is under the threshold', async () => {
    const onCompact = { compaction: 0 }
    // A one-off that exceeds capacity, but the persistent estimate is healthy.
    const ctx = await assemble({ lastInputTokens: 250_000, onCompact })
    expect(onCompact.compaction).toBe(0)
    expect(ctx.compaction).toBeUndefined()
  })

  it('still folds when persistent context is genuinely at/over threshold', async () => {
    const onCompact = { compaction: 0 }
    // Uncalibrated ratio 1; construction below inflates the persistent estimate past the
    // trigger, so the backstop cannot be the sole trigger.
    const assembler = new ContextAssembler(provider(200_000), {
      memory: {
        ...memoryDouble(onCompact),
        estimatedTokensFor: () => 250_000
      } as never,
      getDigestTokenBudget: () => digestBudgetFor(200_000, 0)
    })
    const ctx = await assembler.assemble({
      workspace: 'assistant',
      memKey: 'assistant#k',
      prompt: 'continue',
      voice: false,
      island: false,
      voiceTurn: false,
      toolReserve: 0,
      signal: new AbortController().signal
    })
    expect(onCompact.compaction).toBe(1)
    expect(ctx.compaction?.reason).toBe('threshold')
  })

  it('force always folds, even with a healthy persistent estimate', async () => {
    const onCompact = { compaction: 0 }
    const ctx = await assemble({ force: 'context_exhausted', onCompact })
    expect(onCompact.compaction).toBe(1)
    expect(ctx.compaction?.reason).toBe('context_exhausted')
  })
})

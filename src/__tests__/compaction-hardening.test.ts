import { describe, expect, it, vi } from 'vitest'
import { Orchestrator } from '../main/agent/Orchestrator'
import { EventBus } from '../main/core/EventBus'
import { MemoryService } from '../main/memory/MemoryService'
import { SessionService } from '../main/chat/SessionService'
import { ChatService } from '../main/chat/ChatService'
import { ProviderService } from '../main/provider/ProviderService'
import { compactTriggerFor } from '../main/agent/context/ContextAssembler'
import { fitToContext } from '../main/provider/conversation'
import { estimateMessageTokens } from '../main/provider/TokenService'
import type { IConfigService } from '../main/contracts'
import type { AgentEvent, ChatMessage, WorkspaceId } from '../shared/types'

/**
 * Compaction hardening — the three defects behind "the meter never fills on a
 * 1M window" + "the LLM compaction UI never triggers":
 *
 *  1. The LLM summary was tied to the TURN's AbortSignal. The refinement runs
 *     concurrently with the ReAct loop, and that signal aborts on cancel / a
 *     superseding prompt / task end — so the summary died mid-flight almost
 *     every time and the dropdown sat on the heuristic digest forever.
 *  2. The compaction trigger was sized from `outputReserveFor`, but the wires
 *     fit history against a LARGER reserve (the OpenAI `maxOut || 8192`
 *     fallback; native-Anthropic thinking headroom). In that band
 *     `fitToContext` silently trimmed turns with no digest fold, below the
 *     trigger — the meter read low while history was already being lost.
 *  3. A reset/new session left the per-scope runtime (input high-water,
 *     tool-group runs) and the cached compaction report in place, so the next
 *     session inherited the previous session's meter peak and dropdown entry.
 */

interface BusRecord {
  event: string
  payload: unknown
}

function makeBus(sink: BusRecord[]): {
  emit: (event: string, payload: unknown) => void
  on: () => () => void
  removeAllListeners: () => void
} {
  return {
    emit: (event: string, payload: unknown) => {
      sink.push({ event, payload })
    },
    on: () => () => {},
    removeAllListeners: () => {}
  }
}

const tools = {
  listFor: () => [],
  has: () => false,
  execute: async () => ({ text: '' })
}

/** Deferred gate so the test can abort mid-summary, then let it finish. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

/** Memory double that always compacts with real evicted turns + a digest. */
class CompactingMemory {
  appliedDigest: string | null = null
  reports: unknown[] = []
  constructor(
    private readonly estimatedTokens = 4_321,
    private readonly compactedMessages = 2
  ) {}
  remember(): void {}
  recall(): ChatMessage[] {
    return []
  }
  /** Report a live window far over any plausible 90% ceiling, so the assembler's
   *  compact-or-not decision always says YES — which is what "always compacts"
   *  now requires. The decision moved out of `compactToTokenBudget` and into the
   *  seam, so a double that wants to force a cycle states its SIZE here. */
  estimatedTokensFor(): number {
    return 10_000_000
  }
  digest(): string {
    return 'DETERMINISTIC DIGEST'
  }
  clear(): void {}
  reset(): void {}
  compactToTokenBudget(): {
    compactedMessages: number
    estimatedTokens: number
    evicted: ChatMessage[]
    priorDigest: string
  } {
    return {
      compactedMessages: this.compactedMessages,
      estimatedTokens: this.estimatedTokens,
      evicted: [
        { role: 'user', content: 'old turn one' },
        { role: 'assistant', content: 'old turn two' }
      ],
      priorDigest: 'PRIOR DIGEST'
    }
  }
  applyLlmDigest(_key: string, text: string): void {
    this.appliedDigest = text
  }
  recordCompactionReport(report: unknown): void {
    this.reports.push(report)
  }
}

function compactionReports(events: BusRecord[]): AgentEvent[] {
  return events
    .filter((e) => e.event === 'agent:event')
    .map((e) => e.payload as AgentEvent)
    .filter((p) => p.type === 'compaction_report')
}

async function waitFor(
  cond: () => boolean,
  timeoutMs = 2_000,
  stepMs = 25
): Promise<boolean> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) return false
    await new Promise((r) => setTimeout(r, stepMs))
  }
  return true
}

describe('LLM compaction refinement survives the turn ending', () => {
  it('upgrades to the LLM summary even when the turn signal aborts mid-summary', async () => {
    const events: BusRecord[] = []
    const gate = deferred()
    let summarySignal: AbortSignal | null = null

    // NOTE: the refinement calls provider.stream(messages, tools, signal) with
    // three args — capture the signal it actually receives.
    const capturingProvider = {
      modelVision: () => 'unknown' as const,
      contextWindowFor: () => 200_000,
      listModels: async () => [],
      stream: (messages: ChatMessage[], _tools: unknown[], signal: AbortSignal) => {
        const first = messages[0]?.content ?? ''
        if (first.includes('compaction summarizer')) {
          summarySignal = signal
          return (async function* () {
            await gate.promise
            yield { type: 'text' as const, text: 'LLM SUMMARY BODY' }
          })()
        }
        return (async function* () {
          yield { type: 'text' as const, text: 'All done.' }
          yield { type: 'stop' as const }
        })()
      }
    }

    const memory = new CompactingMemory()
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const orchestrator = new Orchestrator(
      capturingProvider as any,
      tools as any,
      makeBus(events) as any,
      undefined,
      memory as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => ({ maxSteps: 5 })
    )
    /* eslint-enable @typescript-eslint/no-explicit-any */

    const ctl = new AbortController()
    const run = orchestrator.run({
      taskId: 't-detach',
      workspace: 'assistant',
      prompt: 'do the thing',
      signal: ctl.signal
    })

    // Wait until the summarizer is in flight, then kill the TURN — the old code
    // tied the summary to this signal and the upgrade never landed.
    expect(await waitFor(() => summarySignal !== null)).toBe(true)
    ctl.abort()
    gate.resolve()
    await run

    const upgraded = await waitFor(() =>
      compactionReports(events).some((r) => r.type === 'compaction_report' && r.llm === true)
    )
    expect(upgraded).toBe(true)
    // The summary ran on a detached signal, not the aborted turn signal.
    expect(summarySignal).not.toBeNull()
    expect(summarySignal!.aborted).toBe(false)
    expect(memory.appliedDigest).toBe('LLM SUMMARY BODY')
  })

  it('BLOCKS the turn on the LLM summary, then reports it as the llm summary', async () => {
    const events: BusRecord[] = []
    const gate = deferred()
    const provider = {
      modelVision: () => 'unknown' as const,
      contextWindowFor: () => 200_000,
      listModels: async () => [],
      stream: (messages: ChatMessage[]) => {
        if ((messages[0]?.content ?? '').includes('compaction summarizer')) {
          return (async function* () {
            await gate.promise
            yield { type: 'text' as const, text: 'LLM SUMMARY BODY' }
          })()
        }
        return (async function* () {
          yield { type: 'text' as const, text: 'All done.' }
          yield { type: 'stop' as const }
        })()
      }
    }
    const memory = new CompactingMemory()
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const orchestrator = new Orchestrator(
      provider as any,
      tools as any,
      makeBus(events) as any,
      undefined,
      memory as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => ({ maxSteps: 5 })
    )
    /* eslint-enable @typescript-eslint/no-explicit-any */

    const run = orchestrator.run({
      taskId: 't-pending',
      workspace: 'assistant',
      prompt: 'do the thing',
      signal: new AbortController().signal
    })
    // THE RACE THIS PINS: the summary is produced INSIDE the compaction seam, so
    // while it is gated the turn has not proceeded and NO report is out yet. The
    // old behaviour emitted a deterministic `pending` report and let the turn run
    // immediately — which is exactly how the agent ended up working from the
    // pre-compaction context while the real summary was still being written.
    await new Promise((r) => setTimeout(r, 50))
    expect(compactionReports(events).length, 'no report before the summary lands').toBe(0)

    gate.resolve()
    await run

    // Once it lands the turn completes and the report is the LLM summary itself —
    // one report per cycle, never a heuristic placeholder.
    const reports = compactionReports(events)
    expect(reports.some((r) => r.type === 'compaction_report' && r.llm === true)).toBe(true)
    expect(
      reports.some((r) => (r as { pending?: boolean }).pending === true),
      'no pending placeholder stage'
    ).toBe(false)
  })
})

describe('context_breakdown exposes the local history numbers', () => {
  it('carries historyTokens/historyTrigger so the meter can show what trips compaction', async () => {
    const events: BusRecord[] = []
    const provider = {
      modelVision: () => 'unknown' as const,
      contextWindowFor: () => 200_000,
      listModels: async () => [],
      stream: async function* () {
        yield { type: 'text' as const, text: 'All done.' }
        yield { type: 'stop' as const }
      }
    }
    const memory = new CompactingMemory(4_321, 2)
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const orchestrator = new Orchestrator(
      provider as any,
      tools as any,
      makeBus(events) as any,
      undefined,
      memory as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => ({ maxSteps: 5 })
    )
    /* eslint-enable @typescript-eslint/no-explicit-any */

    await orchestrator.run({
      taskId: 't-breakdown',
      workspace: 'assistant',
      prompt: 'do the thing',
      signal: new AbortController().signal
    })

    const breakdown = events
      .filter((e) => e.event === 'agent:event')
      .map((e) => e.payload as AgentEvent)
      .find((p) => p.type === 'context_breakdown')
    expect(breakdown).toBeDefined()
    if (breakdown?.type !== 'context_breakdown') throw new Error('unreachable')
    expect(breakdown.historyTokens).toBe(4_321)
    const historyTrigger = breakdown.historyTrigger ?? 0
    expect(historyTrigger).toBeGreaterThan(0)
    expect(breakdown.compactionThreshold).toBeGreaterThan(historyTrigger)
  })
})

/** Minimal IConfigService stub (same shape as provider-registry.test.ts). */
function stubConfig(provider: Record<string, unknown>): IConfigService {
  const settings = {
    provider,
    limits: { providerMaxConcurrent: 0 }
  }
  return {
    get: () => settings,
    redacted: () => settings,
    save: () => settings,
    lastChange: () => null
  } as unknown as IConfigService
}

describe('fitReserveFor mirrors the wire fitting reserve', () => {
  it('OpenAI auto reserves 8192 (the builder fallback outputReserveFor omits)', () => {
    const svc = new ProviderService(
      stubConfig({
        type: 'openai',
        wireFormat: 'openai',
        baseURL: 'https://api.openai.com/v1',
        apiKey: 'k',
        model: 'test-model',
        maxTokens: 0,
        modelOverrides: { 'test-model': { contextWindow: 200_000 } }
      })
    )
    expect(svc.contextWindowFor('test-model')).toBe(200_000)
    expect(svc.outputReserveFor('test-model')).toBe(0)
    expect(svc.fitReserveFor('test-model')).toBe(8192)
    // An explicit cap still wins verbatim.
    const explicit = new ProviderService(
      stubConfig({
        type: 'openai',
        wireFormat: 'openai',
        baseURL: 'https://api.openai.com/v1',
        apiKey: 'k',
        model: 'test-model',
        maxTokens: 4_000,
        modelOverrides: { 'test-model': { contextWindow: 200_000 } }
      })
    )
    expect(explicit.fitReserveFor('test-model')).toBe(4_000)
  })

  it('native Anthropic thinking adds the thinking headroom the wire fits against', () => {
    const svc = new ProviderService(
      stubConfig({
        type: 'anthropic',
        wireFormat: 'anthropic',
        baseURL: 'https://api.anthropic.com',
        apiKey: 'k',
        model: 'tiny',
        maxTokens: 0,
        reasoningEffort: 'high',
        modelOverrides: { tiny: { contextWindow: 16_000 } }
      })
    )
    // Output cap alone would be 4000 (16k/4); the wire fits against
    // max(4000, 16384 + 1024) = 17408 — the trigger must use the same number.
    expect(svc.outputReserveFor('tiny')).toBe(4_000)
    expect(svc.fitReserveFor('tiny')).toBe(17_408)
  })

  it('the trigger sits below the REAL wire ceiling on the OpenAI small-window path', () => {
    // 32k window, 16.4k of prompt+tools: the old reserve-0 trigger (12240) sat
    // ~7k ABOVE what the wire actually allows (5408), so fitToContext trimmed
    // turns with no digest fold while the meter read ~17%.
    const win = 32_000
    const overhead = 16_400
    const reserve = 8_192
    const trigger = compactTriggerFor(win, overhead, reserve)
    const fitBudget = win - reserve - overhead - 2_000
    expect(trigger).toBeLessThanOrEqual(fitBudget)

    // End-to-end: history sized to the trigger survives the wire untrimmed.
    const msgs: ChatMessage[] = []
    let tokens = 0
    let i = 0
    while (tokens < trigger) {
      const m: ChatMessage = {
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `turn ${i} ${'x'.repeat(2_000)}`
      }
      const cost = estimateMessageTokens(m)
      if (tokens + cost > trigger) break
      msgs.push(m)
      tokens += cost
      i++
    }
    expect(msgs.length).toBeGreaterThan(2)
    const fitted = fitToContext(msgs, win, reserve, overhead)
    expect(fitted).toHaveLength(msgs.length)
  })
})

describe('resetConversation drops the previous session scope + report', () => {
  function harness(): {
    chat: ChatService
    memory: MemoryService
    forgetScope: ReturnType<typeof vi.fn>
  } {
    const bus = new EventBus()
    const store = {
      insertSession: () => {},
      bindConversation: () => {},
      getSession: () => undefined
    }
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const sessions = new SessionService(null, bus, store as any)
    const memory = new MemoryService(null)
    const forgetScope = vi.fn()
    const orchestrator = { run: async () => undefined, forgetScope }
    const chat = new ChatService(orchestrator as any, memory, sessions, bus)
    /* eslint-enable @typescript-eslint/no-explicit-any */
    return { chat, memory, forgetScope }
  }

  it('forgets the orchestrator scope and clears the cached compaction report', () => {
    const { chat, memory, forgetScope } = harness()
    memory.recordCompactionReport?.({
      workspace: 'code',
      at: 1,
      compactedMessages: 5,
      tokensAfter: 100,
      contextWindow: 200_000,
      llm: false,
      summary: 'old session summary'
    })
    expect(memory.getCompactionReport?.('code')).not.toBeNull()

    chat.resetConversation('code')

    expect(forgetScope).toHaveBeenCalledWith('code')
    expect(memory.getCompactionReport?.('code')).toBeNull()
  })

  it('does not crash when the doubles lack the new optional methods', () => {
    const bus = new EventBus()
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const sessions = new SessionService(
      null,
      bus,
      { insertSession: () => {}, bindConversation: () => {}, getSession: () => undefined } as any
    )
    const bareMemory = {
      remember: () => {},
      recall: () => [],
      digest: () => '',
      clear: () => {},
      reset: () => {},
      compactToTokenBudget: () => ({ compactedMessages: 0, estimatedTokens: 0 })
    }
    const chat = new ChatService({ run: async () => undefined } as any, bareMemory as any, sessions, bus)
    /* eslint-enable @typescript-eslint/no-explicit-any */
    expect(() => chat.resetConversation('assistant' as WorkspaceId)).not.toThrow()
  })
})

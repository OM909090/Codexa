/**
 * WhatsApp item 4 — compaction-only context (no truncation/drop).
 *
 * For non-privileged WhatsApp runs NOTHING except compaction may shrink
 * context. Pins, in one file:
 *   (a) per-step history windowing — a WhatsApp run keeps the FULL durable
 *       history at step 1+ (the Orchestrator call-site guard); the
 *       owner-privileged wa-master and other workspaces still window;
 *   (b) fitToContext — with `preserveHistory` the wire fitter never drops
 *       oldest turns; without the flag it still drops to fit;
 *   (c) pruneOldImages — with `keepAllImages` a WhatsApp turn's images all
 *       survive in the live turn; without it only the most recent three
 *       image-bearing turns keep theirs;
 *   (d) deferred compaction — a WhatsApp compaction defers its LLM summary
 *       (deterministic digest immediately, summary detached, next turn picks
 *       it up via the generation guard), exactly like voice; wa-master and
 *       typed turns still await the summary in-seam;
 *   (e) shouldPromptNewSession — WhatsApp is deliberately excluded from the
 *       fresh-session prompt (documented in ContextAssembler): auto-compaction
 *       IS its session management, so there is no manual-session nudge.
 *
 * What is NOT pinned here (unchanged by this batch, covered elsewhere):
 * the 20M session budget + context_exhausted hard stop, the 85%/10%
 * compaction trigger/target, the deterministic digest, and the generation
 * guard.
 *
 * Sizing note: the estimator counts prose at ~4 chars/token, so a 40_000-char
 * turn is ~10k tokens. Fixtures that must exceed the 32k tail budget (or a
 * 16k fit budget) use several of those; assertions stay relative (presence /
 * absence of a verbatim turn, flag values) so a small estimator drift cannot
 * flip them.
 *
 * NOT run here (no `node_modules` in this copy): `vitest run
 * src/__tests__/whatsapp-item4-compaction-only-context.test.ts` once
 * dependencies are installed.
 */
import { describe, expect, it } from 'vitest'
import { fitToContext, normalizeConvo } from '../main/provider/conversation'
import { ContextAssembler } from '../main/agent/context/ContextAssembler'
import { Orchestrator } from '../main/agent/Orchestrator'
import type { ChatMessage } from '../shared/types'

/** Prose filler of roughly `chars` characters (~chars/4 tokens). */
const filler = (chars: number): string => 'lorem ipsum dolor sit amet '.repeat(Math.ceil(chars / 27)).slice(0, chars)

/** One ReAct step: an assistant tool_use turn + its user results turn. */
function reactStep(step: number, resultChars: number, tool = 'read_file', file = 'src/a.ts'): ChatMessage[] {
  const id = `call-${step}`
  return [
    { role: 'assistant', content: '', toolUses: [{ id, name: tool, input: { path: file } }] },
    {
      role: 'user',
      content: '',
      toolResults: [{ toolUseId: id, content: filler(resultChars) }]
    }
  ]
}

// ── (b) fitToContext preserveHistory ───────────────────────────────────────

describe('fitToContext preserveHistory (WhatsApp compaction-only)', () => {
  /** Six plain turns, ~10k tokens each (~60k total) — far over a 16k budget. */
  function bigHistory(): ChatMessage[] {
    const out: ChatMessage[] = []
    for (let i = 0; i < 6; i++) {
      out.push({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `turn ${i}: ${filler(40_000)}`
      })
    }
    return out
  }

  it('drops oldest turns to fit WITHOUT the flag (historical behaviour)', () => {
    const history = bigHistory()
    const fitted = fitToContext(history, 20_000, 1_000, 1_000)
    expect(fitted.length).toBeLessThan(history.length)
    expect(fitted.some((m) => (m.content ?? '').startsWith('turn 0:'))).toBe(false)
  })

  it('keeps the FULL history WITH preserveHistory — no drop, no trim notice', () => {
    const history = bigHistory()
    const fitted = fitToContext(history, 20_000, 1_000, 1_000, { preserveHistory: true })
    expect(fitted).toHaveLength(history.length)
    expect(fitted[0]?.content).toContain('turn 0:')
    expect(fitted.some((m) => (m.content ?? '').startsWith('[CONTEXT NOTICE:'))).toBe(false)
    // Every original turn is present verbatim, in order.
    for (let i = 0; i < history.length; i++) {
      expect(fitted[i]?.content).toBe(history[i]?.content)
    }
  })

  it('preserveHistory keeps a history that already fits byte-identical', () => {
    const history: ChatMessage[] = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi there' }
    ]
    const fitted = fitToContext(history, 200_000, 1_000, 1_000, { preserveHistory: true })
    expect(fitted).toHaveLength(2)
    expect(fitted[0]?.content).toBe('hello')
  })

  it('preserveHistory prepends the synthetic boundary instead of stripping a leading assistant turn', () => {
    const history: ChatMessage[] = [
      { role: 'assistant', content: `leading assistant: ${filler(40_000)}` },
      { role: 'user', content: `user reply: ${filler(40_000)}` },
      { role: 'assistant', content: `more work: ${filler(40_000)}` }
    ]
    const fitted = fitToContext(history, 20_000, 1_000, 1_000, { preserveHistory: true })
    expect(fitted).toHaveLength(history.length + 1)
    expect(fitted[0]?.role).toBe('user')
    expect(fitted[0]?.content).toContain('Continuing the task')
    for (let i = 0; i < history.length; i++) {
      expect(fitted[i + 1]?.content).toBe(history[i]?.content)
    }
  })
})

// ── (c) pruneOldImages via normalizeConvo keepAllImages ────────────────────

describe('normalizeConvo keepAllImages (WhatsApp live-turn media)', () => {
  /** Five image-bearing user turns, separated by assistant turns so the
   *  same-role merge in normalizeConvo never folds them together. */
  function imageHistory(): ChatMessage[] {
    const out: ChatMessage[] = []
    for (let i = 0; i < 5; i++) {
      out.push({ role: 'user', content: `photo ${i}`, images: [`data:image/png;base64,IMG${i}`] })
      out.push({ role: 'assistant', content: `noted photo ${i}` })
    }
    return out
  }

  it('WITHOUT the flag only the 3 most recent image-bearing turns keep images', () => {
    const kept = normalizeConvo(imageHistory())
    const withImages = kept.filter((m) => (m.images?.length ?? 0) > 0)
    expect(withImages).toHaveLength(3)
    expect(withImages.map((m) => m.content)).toEqual(['photo 2', 'photo 3', 'photo 4'])
  })

  it('WITH keepAllImages every image-bearing turn keeps its images', () => {
    const kept = normalizeConvo(imageHistory(), { keepAllImages: true })
    const withImages = kept.filter((m) => (m.images?.length ?? 0) > 0)
    expect(withImages).toHaveLength(5)
    expect(withImages.map((m) => m.content)).toEqual(['photo 0', 'photo 1', 'photo 2', 'photo 3', 'photo 4'])
    expect(withImages.map((m) => m.images?.[0])).toEqual([
      'data:image/png;base64,IMG0',
      'data:image/png;base64,IMG1',
      'data:image/png;base64,IMG2',
      'data:image/png;base64,IMG3',
      'data:image/png;base64,IMG4'
    ])
  })
})

// ── (a) Orchestrator: WhatsApp run does not window history ─────────────────

interface BusEvent {
  event: string
  payload: unknown
}

function makeBus(sink: BusEvent[]): {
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

interface StreamCall {
  messages: ChatMessage[]
  opts?: Record<string, unknown>
}

/**
 * Fake provider that records every stream call's messages + call options.
 * First call: one tool call (so the ReAct loop reaches step 1). Later calls:
 * a plain text answer (the run ends).
 */
function makeRecordingProvider(calls: StreamCall[]): {
  modelVision: () => 'unknown'
  contextWindowFor: () => number
  listModels: () => Promise<never[]>
  stream: (
    messages: ChatMessage[],
    tools: unknown[],
    signal: AbortSignal,
    opts?: Record<string, unknown>
  ) => AsyncGenerator<Record<string, unknown>>
} {
  let n = 0
  return {
    modelVision: () => 'unknown' as const,
    contextWindowFor: () => 200_000,
    listModels: async () => [],
    stream: async function* (messages: ChatMessage[], _tools: unknown[], _signal: AbortSignal, opts?: Record<string, unknown>) {
      calls.push({ messages: [...messages], opts: opts ? { ...opts } : undefined })
      n++
      if (n === 1) {
        yield { type: 'tool_use', toolId: 'call-0', toolName: 'read_file' }
        yield { type: 'tool_input', toolId: 'call-0', inputJson: '{"path":"src/a.ts"}' }
        yield { type: 'stop' }
      } else {
        yield { type: 'text', text: 'done' }
        yield { type: 'stop' }
      }
    }
  }
}

const toolsStub = {
  listFor: () => [],
  has: () => true,
  execute: async () => ({ text: 'ok' })
}

/**
 * Fake memory with NO compactToTokenBudget (no compaction can fire — the test
 * is about windowing, not the seam) and a long verbatim history: ~50k tokens,
 * well over the 32k per-step tail budget.
 */
class LongHistoryMemory {
  constructor(private readonly history: ChatMessage[]) {}
  remember(): void {}
  recall(): ChatMessage[] {
    return this.history
  }
  estimatedTokensFor(): number {
    return 45_000
  }
  digest(): string {
    return ''
  }
  clear(): void {}
  reset(): void {}
}

/** Long history: an old prompt + old work + the current prompt + 4 large steps. */
function longHistory(): ChatMessage[] {
  const promptTurn: ChatMessage = { role: 'user', content: 'fix the login bug' }
  return [
    { role: 'user', content: 'earliest request: add tests' },
    ...reactStep(90, 40_000),
    promptTurn,
    ...reactStep(0, 40_000),
    ...reactStep(1, 40_000),
    ...reactStep(2, 40_000),
    ...reactStep(3, 40_000)
  ]
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function newOrchestrator(provider: unknown, memory: unknown, bus: unknown): Orchestrator {
  return new Orchestrator(provider as any, toolsStub as any, bus as any, undefined, memory as any)
}
/* eslint-enable @typescript-eslint/no-explicit-any */

describe('Orchestrator per-step windowing on WhatsApp runs', () => {
  it('WhatsApp (non-privileged): step 1+ keeps the FULL history, verbatim', async () => {
    const calls: StreamCall[] = []
    const events: BusEvent[] = []
    const orch = newOrchestrator(makeRecordingProvider(calls), new LongHistoryMemory(longHistory()), makeBus(events))
    await orch.run({
      taskId: 'wa-full-history',
      workspace: 'whatsapp',
      memoryKey: 'whatsapp#123@c.us',
      prompt: 'fix the login bug',
      signal: new AbortController().signal
    })
    expect(calls.length).toBeGreaterThanOrEqual(2)
    // The step-1 request (second stream call) still carries the earliest turn
    // as its own message — exact-content match, so the CONTEXT NOTICE manifest
    // (which quotes the intent) can never false-positive this.
    const step1 = calls[1]!.messages
    expect(step1.some((m) => m.content === 'earliest request: add tests')).toBe(true)
    // …and the wire was told never to shrink this run at the provider layer.
    expect(calls[0]!.opts?.preserveHistory).toBe(true)
    expect(calls[0]!.opts?.keepAllImages).toBe(true)
  })

  it('wa-master (owner-privileged): still windows at step 1+, like any owner turn', async () => {
    const calls: StreamCall[] = []
    const events: BusEvent[] = []
    const orch = newOrchestrator(makeRecordingProvider(calls), new LongHistoryMemory(longHistory()), makeBus(events))
    await orch.run({
      taskId: 'wa-master-windowed',
      workspace: 'whatsapp',
      memoryKey: 'whatsapp#wa-master',
      prompt: 'fix the login bug',
      signal: new AbortController().signal
    })
    expect(calls.length).toBeGreaterThanOrEqual(2)
    const step1 = calls[1]!.messages
    expect(step1.some((m) => m.content === 'earliest request: add tests')).toBe(false)
    // …and the wire was NOT told to preserve history for the owner turn.
    expect(calls[0]!.opts?.preserveHistory).toBeUndefined()
    expect(calls[0]!.opts?.keepAllImages).toBeUndefined()
  })

  it('assistant workspace: still windows at step 1+ (no behaviour change)', async () => {
    const calls: StreamCall[] = []
    const events: BusEvent[] = []
    const orch = newOrchestrator(makeRecordingProvider(calls), new LongHistoryMemory(longHistory()), makeBus(events))
    await orch.run({
      taskId: 'assistant-windowed',
      workspace: 'assistant',
      prompt: 'fix the login bug',
      signal: new AbortController().signal
    })
    expect(calls.length).toBeGreaterThanOrEqual(2)
    const step1 = calls[1]!.messages
    expect(step1.some((m) => m.content === 'earliest request: add tests')).toBe(false)
    expect(calls[0]!.opts?.preserveHistory).toBeUndefined()
  })
})

// ── (d) + (e) ContextAssembler: deferred summary + no new-session prompt ───

/** Fake provider for the assembler: counts stream calls (the in-seam summary). */
function makeSummaryCountingProvider(streamCalls: unknown[]): {
  modelVision: () => 'unknown'
  contextWindowFor: () => number
  stream: () => AsyncGenerator<Record<string, unknown>>
} {
  return {
    modelVision: () => 'unknown' as const,
    contextWindowFor: () => 200_000,
    stream: async function* () {
      streamCalls.push(true)
      yield { type: 'text', text: 'Summary of the folded turns.' }
      yield { type: 'stop' }
    }
  }
}

/**
 * Fake memory whose compaction returns a FIXED post-compaction size: the
 * seam fires (live history is over the 85% trigger) but the post-compaction
 * size is whatever the test needs — small (sheds fine) or huge (cannot shed
 * below the 90% hard line).
 */
class CompactingMemory {
  constructor(
    private readonly liveTokens: number,
    private readonly postTokens: number
  ) {}
  remember(): void {}
  recall(): ChatMessage[] {
    return []
  }
  estimatedTokensFor(): number {
    return this.liveTokens
  }
  digest(): string {
    return ''
  }
  compactToTokenBudget(
    _key: string,
    _maxTokens: number
  ): {
    compactedMessages: number
    estimatedTokens: number
    evicted: ChatMessage[]
    priorDigest: string
    generation: number
  } {
    return {
      compactedMessages: 3,
      estimatedTokens: this.postTokens,
      evicted: [
        { role: 'user', content: 'evicted turn one' },
        { role: 'assistant', content: 'evicted turn two' },
        { role: 'user', content: 'evicted turn three' }
      ],
      priorDigest: 'old digest',
      generation: 1
    }
  }
  applyLlmDigest(): boolean {
    return true
  }
  clear(): void {}
  reset(): void {}
}

describe('ContextAssembler WhatsApp deferred compaction + no new-session prompt', () => {
  it('(d) WhatsApp compaction DEFERS the LLM summary — digest now, summary detached, no in-seam wait', async () => {
    const streamCalls: unknown[] = []
    const assembler = new ContextAssembler(
      makeSummaryCountingProvider(streamCalls) as any,
      { memory: new CompactingMemory(180_000, 15_000) as any } as any
    )
    const ctx = await assembler.assemble({
      workspace: 'whatsapp',
      memKey: 'whatsapp#123@c.us',
      prompt: 'hello',
      voice: false,
      island: false,
      voiceTurn: false,
      signal: new AbortController().signal
    })
    expect(ctx.compaction).toBeDefined()
    expect(ctx.compaction!.compactedMessages).toBe(3)
    expect(ctx.compaction!.summaryDeferred).toBe(true)
    // The 90s in-seam summary wait never ran: the provider stream was not
    // called during assembly at all.
    expect(streamCalls).toHaveLength(0)
  })

  it('(d) voice still defers (pre-existing behaviour, unchanged)', async () => {
    const streamCalls: unknown[] = []
    const assembler = new ContextAssembler(
      makeSummaryCountingProvider(streamCalls) as any,
      { memory: new CompactingMemory(180_000, 15_000) as any } as any
    )
    const ctx = await assembler.assemble({
      workspace: 'assistant',
      memKey: 'assistant',
      prompt: 'hello',
      voice: true,
      island: false,
      voiceTurn: true,
      signal: new AbortController().signal
    })
    expect(ctx.compaction?.summaryDeferred).toBe(true)
    expect(streamCalls).toHaveLength(0)
  })

  it('(d) wa-master (owner-privileged) still AWAITS the summary in-seam', async () => {
    const streamCalls: unknown[] = []
    const assembler = new ContextAssembler(
      makeSummaryCountingProvider(streamCalls) as any,
      { memory: new CompactingMemory(180_000, 15_000) as any } as any
    )
    const ctx = await assembler.assemble({
      workspace: 'whatsapp',
      memKey: 'whatsapp#wa-master',
      prompt: 'hello',
      voice: false,
      island: false,
      voiceTurn: false,
      signal: new AbortController().signal
    })
    expect(ctx.compaction?.summaryDeferred).not.toBe(true)
    expect(streamCalls.length).toBeGreaterThan(0)
  })

  it('(d) typed assistant turn still AWAITS the summary in-seam (no behaviour change)', async () => {
    const streamCalls: unknown[] = []
    const assembler = new ContextAssembler(
      makeSummaryCountingProvider(streamCalls) as any,
      { memory: new CompactingMemory(180_000, 15_000) as any } as any
    )
    const ctx = await assembler.assemble({
      workspace: 'assistant',
      memKey: 'assistant',
      prompt: 'hello',
      voice: false,
      island: false,
      voiceTurn: false,
      signal: new AbortController().signal
    })
    expect(ctx.compaction?.summaryDeferred).not.toBe(true)
    expect(streamCalls.length).toBeGreaterThan(0)
  })

  it('(e) WhatsApp NEVER prompts for a new session, even over the hard line after compaction', async () => {
    const streamCalls: unknown[] = []
    const assembler = new ContextAssembler(
      makeSummaryCountingProvider(streamCalls) as any,
      // Live 180k (over the 85% trigger) AND post-compaction 190k (still over
      // the 90% hard line of ~178k on a 200k window): a single-session channel
      // would prompt here. WhatsApp must not — auto-compaction is its session
      // management, and there is no manual session to prompt for.
      { memory: new CompactingMemory(180_000, 190_000) as any } as any
    )
    const ctx = await assembler.assemble({
      workspace: 'whatsapp',
      memKey: 'whatsapp#123@c.us',
      prompt: 'hello',
      voice: false,
      island: false,
      voiceTurn: false,
      signal: new AbortController().signal
    })
    expect(ctx.compaction).toBeDefined()
    expect(ctx.shouldPromptNewSession).toBe(false)
  })

  it('(e) Telegram DOES prompt over the same hard line (control: the prompt still exists where it belongs)', async () => {
    const streamCalls: unknown[] = []
    const assembler = new ContextAssembler(
      makeSummaryCountingProvider(streamCalls) as any,
      { memory: new CompactingMemory(180_000, 190_000) as any } as any
    )
    const ctx = await assembler.assemble({
      workspace: 'telegram',
      memKey: 'telegram',
      prompt: 'hello',
      voice: false,
      island: false,
      voiceTurn: false,
      signal: new AbortController().signal
    })
    expect(ctx.compaction).toBeDefined()
    expect(ctx.shouldPromptNewSession).toBe(true)
  })
})

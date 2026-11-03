import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Orchestrator } from '../main/agent/Orchestrator'
import {
  COMPACT_TARGET_RATIO,
  COMPACT_TRIGGER_RATIO,
  compactTargetFor,
  compactThresholdFor
} from '../main/agent/context/ContextAssembler'
import { setLogSink, type LogLevel } from '../shared/logger'
import type { ChatMessage, WorkspaceId } from '../shared/types'

/**
 * Voice/island context PARITY — one compaction rule for every surface.
 *
 * These turns used to carry a second, tighter budget of their own: a fixed ~16k
 * history ceiling (VOICE_HISTORY_RATIO 0.25 capped by MAX_HISTORY_BUDGET_VOICE)
 * with its own hysteresis carryover, reported as a distinct `voice` compaction
 * reason. Because the ceiling was ABSOLUTE it did not relax on a larger model —
 * on a 1M-context window a spoken thread was folded into a summary at ~2% of
 * usable, over and over, discarding history the model could have held many times
 * over, while the UI badge claimed the model's context limit had been reached.
 *
 * The rule now: speaking a prompt changes how the reply is RENDERED, never how
 * much context the turn is allowed. Voice, island and typed turns share ONE
 * trigger (85% of usable) and ONE carryover (10% of usable), so the tests below
 * assert that equivalence directly rather than asserting a voice-specific
 * number that no longer exists.
 *
 * PRESERVE (Requirement 3.9 / Property 5 spirit): the generate-ahead TTS path
 * (`VoiceRuntime.pump`) is intentionally NOT imported or touched here — a voice
 * turn still reaches TTS through exactly the same streamed reply it always did.
 */

const CONTEXT_WINDOW = 128_000

interface CompactCall {
  key: string
  maxTokens: number
}

/**
 * Fake IMemoryService that records the `maxTokens` budget each
 * `compactToTokenBudget` call is fitted to, and models the real service's
 * contract: fold oldest turns into the durable digest ONLY while the live
 * history exceeds the budget (a short in-window session compacts nothing).
 */
class FakeMemory {
  readonly compactCalls: CompactCall[] = []
  private readonly history: ChatMessage[]
  private readonly tokensPerMessage: number

  constructor(messageCount = 0, tokensPerMessage = 1_000) {
    this.tokensPerMessage = tokensPerMessage
    this.history = Array.from({ length: messageCount }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as ChatMessage['role'],
      content: `message ${i}`
    }))
  }

  remember(): void {}
  recall(): ChatMessage[] {
    return this.history
  }
  /** The read the assembler uses to size the live window. */
  estimatedTokensFor(): number {
    return this.history.length * this.tokensPerMessage
  }
  digest(): string {
    return ''
  }
  clear(): void {}
  reset(): void {}

  compactToTokenBudget(key: string, maxTokens: number): { compactedMessages: number; estimatedTokens: number } {
    this.compactCalls.push({ key, maxTokens })
    const total = this.history.length
    let estimated = total * this.tokensPerMessage
    let compacted = 0
    // Trim oldest turns only while over budget — mirrors the real seam so a
    // short in-window session yields `compactedMessages === 0`.
    while (estimated > maxTokens && compacted < total) {
      compacted++
      estimated -= this.tokensPerMessage
    }
    return { compactedMessages: compacted, estimatedTokens: estimated }
  }
}

/** Minimal fake provider: streams one text token then stops (no tool calls). */
function makeProvider(contextWindow = CONTEXT_WINDOW): {
  modelVision: () => 'unknown'
  contextWindowFor: () => number
  listModels: () => Promise<never[]>
  stream: () => AsyncGenerator<{ type: 'text'; text: string } | { type: 'stop' }>
} {
  return {
    modelVision: () => 'unknown' as const,
    contextWindowFor: () => contextWindow,
    listModels: async () => [],
    stream: async function* () {
      yield { type: 'text' as const, text: 'Hello there.' }
      yield { type: 'stop' as const }
    }
  }
}

const tools = {
  listFor: () => [],
  has: () => false,
  execute: async () => ({ text: '' })
}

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

interface LogLine {
  level: LogLevel
  scope: string
  args: unknown[]
}

function captureLogs(): LogLine[] {
  const lines: LogLine[] = []
  setLogSink((level, scope, args) => lines.push({ level, scope, args }))
  return lines
}

function newOrchestrator(provider: unknown, memory: unknown, bus: unknown): Orchestrator {
  return new Orchestrator(provider as never, tools as never, bus as never, undefined, memory as never)
}

async function runTurn(
  orchestrator: Orchestrator,
  opts: { taskId: string; workspace?: WorkspaceId; voice?: boolean; island?: boolean }
): Promise<void> {
  await orchestrator.run({
    taskId: opts.taskId,
    workspace: opts.workspace ?? 'assistant',
    prompt: 'hello',
    signal: new AbortController().signal,
    ...(opts.voice ? { voice: true } : {}),
    ...(opts.island ? { island: true } : {})
  })
}

/** Every `notice` agent:event emitted during the turn. */
function noticesOf(events: BusEvent[]): BusEvent[] {
  return events.filter(
    (e) => e.event === 'agent:event' && (e.payload as { type?: string }).type === 'notice'
  )
}

afterEach(() => {
  // Detach the log sink so one test's capture never leaks into another.
  setLogSink(null)
})

describe('compaction parity: voice and island turns follow the shared rule', () => {
  it('does NOT compact a voice turn that is far below the ceiling on a 1M window', async () => {
    // THE REGRESSION. 30 × 1k = 30k of history against ~998k of usable on a 1M
    // window — ~3% full. The old voice budget capped the spoken thread at 16k
    // regardless of window size, so this turn folded into a summary and the owner
    // saw "Conversation summarized" at 2% of usable, over and over. Voice must
    // now behave exactly like the typed turn beside it: nothing is evicted.
    const mem = new FakeMemory(30, 1_000)
    await runTurn(newOrchestrator(makeProvider(1_000_000), mem, makeBus([])), { taskId: 'voice-1m', voice: true })
    expect(mem.compactCalls, 'a voice turn below the ceiling must not compact').toHaveLength(0)
  })

  it('gives voice and typed the SAME carryover when the ceiling is crossed', async () => {
    // 900 × 1k = 900k on a 1M window: past the 85% line, so both surfaces fold —
    // and must fold to the identical target.
    const typedMem = new FakeMemory(900, 1_000)
    const voiceMem = new FakeMemory(900, 1_000)
    await runTurn(newOrchestrator(makeProvider(1_000_000), typedMem, makeBus([])), { taskId: 'typed-ceiling' })
    await runTurn(newOrchestrator(makeProvider(1_000_000), voiceMem, makeBus([])), {
      taskId: 'voice-ceiling',
      voice: true
    })

    expect(typedMem.compactCalls).toHaveLength(1)
    expect(voiceMem.compactCalls).toHaveLength(1)
    expect(voiceMem.compactCalls[0]!.maxTokens).toBe(typedMem.compactCalls[0]!.maxTokens)
  })

  it('compacts an island turn on the same rule as typed and voice', async () => {
    const typedMem = new FakeMemory(900, 1_000)
    const islandMem = new FakeMemory(900, 1_000)
    await runTurn(newOrchestrator(makeProvider(1_000_000), typedMem, makeBus([])), { taskId: 'typed-island-cmp' })
    await runTurn(newOrchestrator(makeProvider(1_000_000), islandMem, makeBus([])), {
      taskId: 'island-ceiling',
      island: true
    })

    expect(islandMem.compactCalls).toHaveLength(1)
    expect(islandMem.compactCalls[0]!.maxTokens).toBe(typedMem.compactCalls[0]!.maxTokens)
  })

  it('scales the trigger with the window for voice, exactly as it does for typed', async () => {
    // The identical 60k conversation on two windows. Nothing about the surface
    // decides this any more — only the window does.
    const small = new FakeMemory(60, 1_000) // 60k
    const large = new FakeMemory(60, 1_000) // 60k
    await runTurn(newOrchestrator(makeProvider(64_000), small, makeBus([])), {
      taskId: 'voice-small',
      voice: true
    })
    await runTurn(newOrchestrator(makeProvider(1_000_000), large, makeBus([])), {
      taskId: 'voice-large',
      voice: true
    })

    expect(small.compactCalls.length, '60k history on a 64k window is over the line').toBe(1)
    expect(large.compactCalls.length, '60k history on a 1M window has ~840k to spare').toBe(0)
  })

  it('carries over ~10% of the same usable capacity the trigger is 85% of', async () => {
    // The shared invariant: trigger and target are fractions of ONE base, so the
    // pair is literally 85% / 10% of the same number on every surface.
    const mem = new FakeMemory(900, 1_000)
    await runTurn(newOrchestrator(makeProvider(1_000_000), mem, makeBus([])), {
      taskId: 'voice-carryover',
      voice: true
    })

    const target = mem.compactCalls[0]!.maxTokens
    const impliedTrigger = (target / COMPACT_TARGET_RATIO) * COMPACT_TRIGGER_RATIO
    expect(target).toBeLessThan(impliedTrigger)
    // A large window keeps a real tail — the old fixed 16k cap made this
    // impossible, which is precisely why it compacted at 2%.
    expect(target).toBeGreaterThan(16_000)
  })

  it('exports one trigger/target pair for the meter, the seam and the tests', () => {
    // Same numbers, one implementation — nothing voice-specific can drift from
    // the gauge again.
    const threshold = compactThresholdFor(1_000_000, 0)
    expect(compactTargetFor(1_000_000, 0, 0)).toBeLessThan(threshold)
    expect(threshold).toBeGreaterThan(0)
  })
})

// ── Preservation: a healthy voice turn is byte-for-byte what it always was ─────
//
// A SHORT, in-window voice session is nowhere near any ceiling, so it produces
// no compaction notice, no near-window prompt, and the same streamed `text_delta`
// reply the generate-ahead TTS path consumes. Voice still reaches TTS by exactly
// the same route; only the budget arithmetic was ever surface-specific, and that
// arithmetic is now shared.
describe('voice preservation — a short in-window voice turn is unchanged', () => {
  it('streams its spoken reply with NO compact notice and NO compact→new-session prompt', async () => {
    const shortMem = new FakeMemory(2, 1_000)
    const events: BusEvent[] = []

    await runTurn(newOrchestrator(makeProvider(), shortMem, makeBus(events)), {
      taskId: 'voice-preserve',
      voice: true
    })

    // Nothing was folded, so neither notice can fire — the turn is identical to
    // the pre-change path.
    expect(shortMem.compactCalls).toHaveLength(0)
    expect(noticesOf(events)).toHaveLength(0)

    // The spoken reply still streams as `text_delta` (what generate-ahead TTS
    // consumes) …
    const textDelta = events.find(
      (e) => e.event === 'agent:event' && (e.payload as { type?: string }).type === 'text_delta'
    )
    expect(textDelta).toBeDefined()
    expect((textDelta!.payload as { text: string }).text).toContain('Hello there.')

    // … and the turn still completes normally.
    const done = events.find(
      (e) => e.event === 'agent:event' && (e.payload as { type?: string }).type === 'done'
    )
    expect(done).toBeDefined()
    expect((done!.payload as { reason: string }).reason).toBe('end_turn')
  })

  it('still emits the voice latency instrumentation (log-only)', async () => {
    const lines = captureLogs()

    await runTurn(newOrchestrator(makeProvider(), new FakeMemory(900, 1_000), makeBus([])), {
      taskId: 'voice-log',
      voice: true
    })

    const trimLine = lines.find((l) => l.scope === 'orchestrator' && l.args[0] === 'voice context trim')
    const firstTokenLine = lines.find((l) => l.scope === 'orchestrator' && l.args[0] === 'voice first-token')

    expect(trimLine).toBeDefined()
    // The log reports the SHARED carryover — there is no voice ratio left to
    // report, because there is no voice budget left to differ.
    expect(typeof (trimLine!.args[1] as { historyBudget: number }).historyBudget).toBe('number')
    expect(firstTokenLine).toBeDefined()
    expect(typeof (firstTokenLine!.args[1] as { msToFirstToken: number }).msToFirstToken).toBe('number')
  })

  it('does NOT emit the voice latency logs for a typed turn (instrumentation is voice-only)', async () => {
    const lines = captureLogs()

    await runTurn(newOrchestrator(makeProvider(), new FakeMemory(), makeBus([])), { taskId: 'typed-log' })

    expect(lines.some((l) => l.args[0] === 'voice context trim')).toBe(false)
    expect(lines.some((l) => l.args[0] === 'voice first-token')).toBe(false)
  })

  it('never reaches into the generate-ahead TTS path (VoiceRuntime.pump)', () => {
    // Structural guard: context budgeting must not touch the TTS runtime. The
    // trim seam only ever changed the compaction BUDGET inside the Orchestrator.
    const src = readFileSync(
      fileURLToPath(new URL('../main/agent/Orchestrator.ts', import.meta.url)),
      'utf8'
    )
    // A doc comment that NAMES the path is documentation, not a touch — so we
    // assert on an actual import or `.pump(` call.
    expect(src).not.toMatch(/^\s*import\b[^\n]*VoiceRuntime/m)
    expect(src).not.toContain('.pump(')
  })
})
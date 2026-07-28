import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Orchestrator } from '../main/agent/Orchestrator'
import { MAX_HISTORY_BUDGET, MAX_HISTORY_BUDGET_VOICE } from '../main/agent/context/ContextAssembler'
import { setLogSink, type LogLevel } from '../shared/logger'
import type { ChatMessage, WorkspaceId } from '../shared/types'

/**
 * Task 4.4 — Voice per-turn context trim (behind a flag).
 *
 * Headless coverage of the trim LOGIC only: the Orchestrator fits a TIGHTER
 * history budget for voice/island turns (VOICE_HISTORY_RATIO 0.25) than for
 * typed turns (0.5) through the EXISTING `memory.compactToTokenBudget` seam,
 * keeps the `Math.max(2_000, …)` floor, and emits log-only latency
 * instrumentation. The actual first-token latency WIN needs audio/runtime and
 * is staged on the manual-QA checklist (Task 11).
 *
 * PRESERVE (Requirement 3.9 / Property 5 spirit): the generate-ahead TTS path
 * (`VoiceRuntime.pump`) is intentionally NOT imported or touched here — this
 * suite exercises the Orchestrator's budget seam only. Typed turns and short
 * in-window voice turns behave exactly as before.
 *
 * **Validates: Requirements 2.9**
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

/* eslint-disable @typescript-eslint/no-explicit-any */
function newOrchestrator(provider: unknown, memory: unknown, bus: unknown): Orchestrator {
  return new Orchestrator(provider as any, tools as any, bus as any, undefined, memory as any)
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
/* eslint-enable @typescript-eslint/no-explicit-any */

afterEach(() => {
  // Detach the log sink so one test's capture never leaks into another.
  setLogSink(null)
})

describe('voice per-turn context trim (Task 4.4)', () => {
  it('fits a SMALLER history budget for a voice turn than a typed turn (0.25 vs 0.5)', async () => {
    const typedMem = new FakeMemory()
    const voiceMem = new FakeMemory()

    await runTurn(newOrchestrator(makeProvider(), typedMem, makeBus([])), { taskId: 'typed-1' })
    await runTurn(newOrchestrator(makeProvider(), voiceMem, makeBus([])), { taskId: 'voice-1', voice: true })

    expect(typedMem.compactCalls).toHaveLength(1)
    expect(voiceMem.compactCalls).toHaveLength(1)

    const typedBudget = typedMem.compactCalls[0]!.maxTokens
    const voiceBudget = voiceMem.compactCalls[0]!.maxTokens

    // Ratios still apply, now CLAMPED to the absolute per-turn history ceilings
    // (typed MAX_HISTORY_BUDGET, voice MAX_HISTORY_BUDGET_VOICE) so a large model
    // window can't re-send hundreds of thousands of tokens of history every step.
    expect(typedBudget).toBe(Math.min(Math.floor(CONTEXT_WINDOW * 0.5), MAX_HISTORY_BUDGET))
    expect(voiceBudget).toBe(Math.min(Math.floor(CONTEXT_WINDOW * 0.25), MAX_HISTORY_BUDGET_VOICE))
    // The core property: the voice turn's per-turn context is tighter.
    expect(voiceBudget).toBeLessThan(typedBudget)
  })

  it('applies the same tighter budget to island turns (voice || island)', async () => {
    const islandMem = new FakeMemory()

    await runTurn(newOrchestrator(makeProvider(), islandMem, makeBus([])), { taskId: 'island-1', island: true })

    expect(islandMem.compactCalls[0]!.maxTokens).toBe(Math.min(Math.floor(CONTEXT_WINDOW * 0.25), MAX_HISTORY_BUDGET_VOICE))
  })

  it('keeps the Math.max(2_000, …) floor for a tiny model window', async () => {
    const tinyWindow = 4_000 // voice ratio → 1_000, must clamp up to the 2_000 floor
    const typedMem = new FakeMemory()
    const voiceMem = new FakeMemory()

    await runTurn(newOrchestrator(makeProvider(tinyWindow), typedMem, makeBus([])), { taskId: 'typed-floor' })
    await runTurn(newOrchestrator(makeProvider(tinyWindow), voiceMem, makeBus([])), { taskId: 'voice-floor', voice: true })

    // floor(4000*0.5)=2000, floor(4000*0.25)=1000→clamped to 2000. Both hit the floor.
    expect(typedMem.compactCalls[0]!.maxTokens).toBe(2_000)
    expect(voiceMem.compactCalls[0]!.maxTokens).toBe(2_000)
  })

  it('does NOT over-trim a short in-window voice session (compaction only fires over budget)', async () => {
    // 2 messages ≈ 2_000 tokens, far under the voice budget (16_000) → no trim.
    const shortMem = new FakeMemory(2, 1_000)
    const events: BusEvent[] = []

    await runTurn(newOrchestrator(makeProvider(), shortMem, makeBus(events)), { taskId: 'voice-short', voice: true })

    // It STILL fits to the tighter voice budget…
    expect(shortMem.compactCalls[0]!.maxTokens).toBe(Math.min(Math.floor(CONTEXT_WINDOW * 0.25), MAX_HISTORY_BUDGET_VOICE))
    // …but nothing was compacted, so no "Context compacted" notice is emitted —
    // a short in-window session is byte-for-byte the same experience as before.
    const compactNotice = events.find(
      (e) =>
        e.event === 'agent:event' &&
        (e.payload as { type?: string; text?: string }).type === 'notice' &&
        String((e.payload as { text?: string }).text ?? '').includes('Context compacted')
    )
    expect(compactNotice).toBeUndefined()
  })

  it('trims a LONG voice session harder than a typed session (smaller fitted context)', async () => {
    // 100 messages ≈ 100_000 tokens — over both budgets, so both compact, but
    // the tighter voice budget folds more away, leaving a smaller live context.
    const typedMem = new FakeMemory(100, 1_000)
    const voiceMem = new FakeMemory(100, 1_000)

    await runTurn(newOrchestrator(makeProvider(), typedMem, makeBus([])), { taskId: 'typed-long' })
    await runTurn(newOrchestrator(makeProvider(), voiceMem, makeBus([])), { taskId: 'voice-long', voice: true })

    const typedResult = typedMem.compactToTokenBudget('probe', typedMem.compactCalls[0]!.maxTokens)
    const voiceResult = voiceMem.compactToTokenBudget('probe', voiceMem.compactCalls[0]!.maxTokens)

    expect(voiceResult.compactedMessages).toBeGreaterThan(typedResult.compactedMessages)
    expect(voiceResult.estimatedTokens).toBeLessThan(typedResult.estimatedTokens)
  })

  it('instruments the fitted budget + first-token latency (log-only) for voice turns', async () => {
    const lines = captureLogs()

    await runTurn(newOrchestrator(makeProvider(), new FakeMemory(), makeBus([])), { taskId: 'voice-log', voice: true })

    const trimLine = lines.find((l) => l.scope === 'orchestrator' && l.args[0] === 'voice context trim')
    const firstTokenLine = lines.find((l) => l.scope === 'orchestrator' && l.args[0] === 'voice first-token')

    expect(trimLine).toBeDefined()
    expect((trimLine!.args[1] as { historyBudget: number }).historyBudget).toBe(Math.min(Math.floor(CONTEXT_WINDOW * 0.25), MAX_HISTORY_BUDGET_VOICE))
    expect((trimLine!.args[1] as { ratio: number }).ratio).toBe(0.25)
    expect((trimLine!.args[1] as { trimEnabled: boolean }).trimEnabled).toBe(true)

    // The latency measurement point exists and records a numeric ms-to-first-token.
    expect(firstTokenLine).toBeDefined()
    expect(typeof (firstTokenLine!.args[1] as { msToFirstToken: number }).msToFirstToken).toBe('number')
  })

  it('does NOT emit the voice latency logs for a typed turn (instrumentation is voice-only)', async () => {
    const lines = captureLogs()

    await runTurn(newOrchestrator(makeProvider(), new FakeMemory(), makeBus([])), { taskId: 'typed-log' })

    expect(lines.some((l) => l.args[0] === 'voice context trim')).toBe(false)
    expect(lines.some((l) => l.args[0] === 'voice first-token')).toBe(false)
  })

  it('preserves the normal streamed-reply path a voice turn feeds to TTS (text_delta still flows)', async () => {
    // The generate-ahead TTS path (VoiceRuntime.pump) consumes the SAME streamed
    // reply the orchestrator emits as `text_delta`. Assert the trim did not
    // disturb that stream — a voice turn still emits its spoken reply text.
    const events: BusEvent[] = []

    await runTurn(newOrchestrator(makeProvider(), new FakeMemory(), makeBus(events)), { taskId: 'voice-tts', voice: true })

    const textDelta = events.find(
      (e) => e.event === 'agent:event' && (e.payload as { type?: string }).type === 'text_delta'
    )
    expect(textDelta).toBeDefined()
    expect((textDelta!.payload as { text: string }).text).toContain('Hello there.')
  })
})

// ── Property 10 preservation (voice spirit + Requirement 3.9) — Task 4.7 ──────
//
// Property 10 — Preservation: a NON-BUGGY voice turn behaves exactly as before.
//   ¬C(X): a SHORT, in-window voice session (nothing to trim, nowhere near the
//   context window). The Domain C voice additions (4.4 per-turn trim, 4.6
//   compact→new-session prompt) are both ADDITIVE + threshold-gated, so a
//   healthy short voice turn produces IDENTICAL output: no "Context compacted"
//   notice, no compact→new-session prompt, and the streamed `text_delta` reply
//   (which the generate-ahead TTS path consumes) still flows unchanged.
//
// PRESERVE (Requirement 3.9): the generate-ahead TTS path (`VoiceRuntime.pump`)
// is never imported or touched. The trim seam lives ENTIRELY in the Orchestrator
// and only changes the compaction BUDGET — so this suite drives the Orchestrator
// budget seam alone and asserts the Orchestrator never reaches into the TTS
// runtime. Runs on the FIXED code and MUST PASS.
//
// **Validates: Requirements 3.9**  **Properties: 10**
describe('voice Property 10 preservation — a non-buggy voice turn is unchanged (Task 4.7)', () => {
  it('a short in-window voice turn streams its spoken reply with NO compact notice and NO compact→new-session prompt', async () => {
    // 2 messages ≈ 2_000 tokens — far under the voice budget (32_000) AND far
    // under the compact→new-session line (0.9 × 128_000 = 115_200), so NEITHER
    // the compaction notice nor the near-window prompt can fire.
    const shortMem = new FakeMemory(2, 1_000)
    const events: BusEvent[] = []

    await runTurn(newOrchestrator(makeProvider(), shortMem, makeBus(events)), {
      taskId: 'voice-preserve',
      voice: true
    })

    const notices = events.filter(
      (e) => e.event === 'agent:event' && (e.payload as { type?: string }).type === 'notice'
    )
    // (a) No "Context compacted" notice — nothing was trimmed on a short session.
    expect(
      notices.some((e) => String((e.payload as { text?: string }).text ?? '').includes('Context compacted'))
    ).toBe(false)
    // (b) No compact→new-session prompt — the fitted context is nowhere near the
    //     window, so the (level:'warn') near-window prompt never fires.
    expect(
      notices.some((e) => String((e.payload as { text?: string }).text ?? '').includes('near the model'))
    ).toBe(false)
    // A healthy short turn emits NO notice at all — identical to the pre-fix path.
    expect(notices).toHaveLength(0)

    // (c) The spoken reply still streams as `text_delta` (what generate-ahead
    //     TTS consumes) — the trim never disturbed the reply stream.
    const textDelta = events.find(
      (e) => e.event === 'agent:event' && (e.payload as { type?: string }).type === 'text_delta'
    )
    expect(textDelta).toBeDefined()
    expect((textDelta!.payload as { text: string }).text).toContain('Hello there.')

    // (d) The turn still completes normally (done / end_turn) — unchanged shape.
    const done = events.find(
      (e) => e.event === 'agent:event' && (e.payload as { type?: string }).type === 'done'
    )
    expect(done).toBeDefined()
    expect((done!.payload as { reason: string }).reason).toBe('end_turn')
  })

  it('the voice context-trim seam lives in the Orchestrator and never touches the generate-ahead TTS path (VoiceRuntime.pump)', () => {
    // Requirement 3.9 preservation, structural guard: the trim only changes the
    // compaction BUDGET inside the Orchestrator; it must not reach into the TTS
    // runtime. Assert the Orchestrator source neither imports `VoiceRuntime` nor
    // calls its generate-ahead `pump` — so a voice turn's streamed reply reaches
    // TTS by exactly the same path as before the fix. (This suite likewise never
    // imports the TTS runtime — it drives only the Orchestrator budget seam.)
    const src = readFileSync(
      fileURLToPath(new URL('../main/agent/Orchestrator.ts', import.meta.url)),
      'utf8'
    )
    // The trim seam must not IMPORT the TTS runtime …
    expect(src).not.toMatch(/^\s*import\b[^\n]*VoiceRuntime/m)
    // … nor CALL the generate-ahead pump. A doc comment that NAMES the path
    //   (e.g. "…the generate-ahead TTS path (VoiceRuntime.pump) is untouched")
    //   is documentation, not a touch — so we assert on an actual `.pump(` call.
    expect(src).not.toContain('.pump(')
  })
})

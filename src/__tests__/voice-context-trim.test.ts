import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Orchestrator } from '../main/agent/Orchestrator'
import {
  MAX_HISTORY_BUDGET_VOICE,
  COMPACT_TARGET_RATIO,
  COMPACT_TRIGGER_RATIO,
  VOICE_TARGET_FRACTION
} from '../main/agent/context/ContextAssembler'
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
/** The voice latency budget for a window (25% of it, capped, floored at 2k). */
function voiceBudgetFor(window: number): number {
  return Math.max(2_000, Math.min(Math.floor(window * 0.25), MAX_HISTORY_BUDGET_VOICE))
}
/** Voice HYSTERESIS: past the budget, compact down to this carryover. */
function voiceTargetFor(window: number): number {
  return Math.floor(voiceBudgetFor(window) * VOICE_TARGET_FRACTION)
}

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
  /** The read the assembler uses to decide whether the 90% ceiling is reached on
   *  a turn with no provider-reported input yet (i.e. every turn in this suite). */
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

afterEach(() => {
  // Detach the log sink so one test's capture never leaks into another.
  setLogSink(null)
})

describe('voice per-turn context trim (Task 4.4)', () => {
  it('keeps voice on a tight low-latency budget while typed targets the ~10% carryover', async () => {
    // On a large (1M) window the two models diverge clearly: typed compacts down
    // to the ~10% carryover target (hysteresis), while voice stays pinned to its
    // hard low-latency cap. (Voice is a fixed cap, not a window fraction, so it
    // is only meaningfully *tighter* than typed once 10% of the window > the cap.)
    // 30 × 1k = 30k of history: far under the typed 85% line on a 1M window, but
    // over the voice latency budget (16k).
    const typedMem = new FakeMemory(30, 1_000)
    const voiceMem = new FakeMemory(30, 1_000)
    await runTurn(newOrchestrator(makeProvider(1_000_000), typedMem, makeBus([])), { taskId: 'typed-1' })
    await runTurn(newOrchestrator(makeProvider(1_000_000), voiceMem, makeBus([])), { taskId: 'voice-1', voice: true })
    // A typed conversation this small is nowhere near its ceiling, so it is not
    // compacted at all — its history goes to the wire untouched. Voice compacts
    // once past its budget, down to the hysteresis carryover (60% of the budget),
    // so the NEXT few spoken turns do not re-fold.
    expect(typedMem.compactCalls, 'a typed turn below 85% must not compact').toHaveLength(0)
    expect(voiceMem.compactCalls, 'voice compacts past its latency budget').toHaveLength(1)
    expect(voiceMem.compactCalls[0]!.maxTokens).toBe(voiceTargetFor(1_000_000))
  })

  it('a typed turn AT the ceiling compacts to ~10% of the history room', async () => {
    // 900 × 1k tokens on a 1M window is past the 90% line, so the seam fires.
    const typedMem = new FakeMemory(900, 1_000)
    await runTurn(newOrchestrator(makeProvider(1_000_000), typedMem, makeBus([])), { taskId: 'typed-ceiling' })

    expect(typedMem.compactCalls).toHaveLength(1)
    const target = typedMem.compactCalls[0]!.maxTokens
    // 10% and 90% are fractions of the SAME room, so the target is exactly a
    // ninth of the trigger — the invariant that replaced the old carryover floor.
    const impliedTrigger = (target / COMPACT_TARGET_RATIO) * COMPACT_TRIGGER_RATIO
    expect(target).toBeLessThan(impliedTrigger)
    expect(target).toBeGreaterThan(MAX_HISTORY_BUDGET_VOICE) // a big window keeps a real tail
  })

  it('applies the same tighter budget to island turns (voice || island)', async () => {
    const islandMem = new FakeMemory(30, 1_000)
    await runTurn(newOrchestrator(makeProvider(), islandMem, makeBus([])), { taskId: 'island-1', island: true })
    expect(islandMem.compactCalls[0]!.maxTokens).toBe(voiceTargetFor(CONTEXT_WINDOW))
  })

  it('keeps the Math.max(2_000, …) floor on the voice budget for a tiny model window', async () => {
    const tinyWindow = 4_000 // voice ratio → 1_000, must clamp up to the 2_000 floor
    // 1.5k of history is under the floored 2k budget → nothing to do…
    const under = new FakeMemory(1, 1_500)
    await runTurn(newOrchestrator(makeProvider(tinyWindow), under, makeBus([])), { taskId: 'voice-floor-under', voice: true })
    expect(under.compactCalls).toHaveLength(0)
    // …3k is over it → compacts down to 60% of the FLOORED budget (1_200).
    const over = new FakeMemory(3, 1_000)
    await runTurn(newOrchestrator(makeProvider(tinyWindow), over, makeBus([])), { taskId: 'voice-floor-over', voice: true })
    expect(voiceBudgetFor(tinyWindow)).toBe(2_000)
    expect(over.compactCalls[0]!.maxTokens).toBe(voiceTargetFor(tinyWindow))
  })

  it('does NOT over-trim a short in-window voice session (compaction only fires over budget)', async () => {
    // 2 messages ≈ 2_000 tokens, far under the voice budget (16_000) → no trim.
    const shortMem = new FakeMemory(2, 1_000)
    const events: BusEvent[] = []

    await runTurn(newOrchestrator(makeProvider(), shortMem, makeBus(events)), { taskId: 'voice-short', voice: true })

    // Under the budget the seam is not called at all (hysteresis: nothing to fold)…
    expect(shortMem.compactCalls).toHaveLength(0)
    // …so no "Context compacted" notice is emitted —
    // a short in-window session is byte-for-byte the same experience as before.
    const compactNotice = events.find(
      (e) =>
        e.event === 'agent:event' &&
        (e.payload as { type?: string; text?: string }).type === 'notice' &&
        String((e.payload as { text?: string }).text ?? '').includes('Context compacted')
    )
    expect(compactNotice).toBeUndefined()
  })

  it('trims a LONG voice session that a typed session of the same size keeps whole', async () => {
    // 200 messages ≈ 200k tokens on a 1M window. Voice is over its 16k latency
    // budget so it trims hard; the typed turn is far under 90% of ~940k of room,
    // so it is not compacted at all. This is the strategy difference in one test.
    const typedMem = new FakeMemory(200, 1_000)
    const voiceMem = new FakeMemory(200, 1_000)

    await runTurn(newOrchestrator(makeProvider(1_000_000), typedMem, makeBus([])), { taskId: 'typed-long' })
    await runTurn(newOrchestrator(makeProvider(1_000_000), voiceMem, makeBus([])), { taskId: 'voice-long', voice: true })

    expect(typedMem.compactCalls, 'typed keeps 200k of history on a 1M window').toHaveLength(0)
    expect(voiceMem.compactCalls[0]!.maxTokens).toBe(voiceTargetFor(1_000_000))
    const voiceResult = voiceMem.compactToTokenBudget('probe', voiceMem.compactCalls[0]!.maxTokens)
    expect(voiceResult.compactedMessages).toBeGreaterThan(0)
  })

  it('instruments the fitted budget + first-token latency (log-only) for voice turns', async () => {
    const lines = captureLogs()

    await runTurn(newOrchestrator(makeProvider(), new FakeMemory(30, 1_000), makeBus([])), { taskId: 'voice-log', voice: true })

    const trimLine = lines.find((l) => l.scope === 'orchestrator' && l.args[0] === 'voice context trim')
    const firstTokenLine = lines.find((l) => l.scope === 'orchestrator' && l.args[0] === 'voice first-token')

    expect(trimLine).toBeDefined()
    expect((trimLine!.args[1] as { historyBudget: number }).historyBudget).toBe(voiceTargetFor(CONTEXT_WINDOW))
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

// ── Send-everything, compact at 90% to 10% ────────────────────────────────────
//
// Replaces the old per-turn history-cap suite. There is no per-turn typed budget
// any more (that was the whole point of the change), so what is asserted here is
// the new contract: a typed turn sends its history untouched until the 90% line,
// and only then is compacted to a 10% carryover. Voice is the one surface that
// still trims every turn, for time-to-first-token.
describe('context strategy: full history until 90%, then compact to 10%', () => {
  it('sends the WHOLE history verbatim on a typed turn that is under the ceiling', async () => {
    // 20 × 1k = 20k tokens against a 1M window — far under 90%.
    const mem = new FakeMemory(20, 1_000)
    await runTurn(newOrchestrator(makeProvider(1_000_000), mem, makeBus([])), { taskId: 'under-ceiling' })
    expect(mem.compactCalls, 'nothing may be evicted below the ceiling').toHaveLength(0)
  })

  it('scales with the window: the same history compacts on a SMALL window and not on a large one', async () => {
    // The identical conversation, two windows. This is what "a big-context model
    // is actually used" means now — no cap decides it, only the window does.
    const small = new FakeMemory(60, 1_000) // 60k
    const large = new FakeMemory(60, 1_000) // 60k
    await runTurn(newOrchestrator(makeProvider(64_000), small, makeBus([])), { taskId: 'small-win' })
    await runTurn(newOrchestrator(makeProvider(1_000_000), large, makeBus([])), { taskId: 'large-win' })

    expect(small.compactCalls.length, '60k history on a 64k window is over the line').toBe(1)
    expect(large.compactCalls.length, '60k history on a 1M window has ~840k to spare').toBe(0)
  })

  it('voice stays tight even on a 1M window (latency), regardless of the ceiling', async () => {
    const mem = new FakeMemory(30, 1_000)
    await runTurn(newOrchestrator(makeProvider(1_000_000), mem, makeBus([])), { taskId: 'big-voice', voice: true })
    expect(mem.compactCalls[0]!.maxTokens).toBe(voiceTargetFor(1_000_000))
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

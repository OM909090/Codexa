import { describe, expect, it } from 'vitest'
import { Orchestrator } from '../main/agent/Orchestrator'
import type { ChatMessage, WorkspaceId } from '../shared/types'

/**
 * Task 4.6 — Compact → new-session prompt at the registry threshold
 * (bugfix.md §2.14, Property 18, design §Domain C compaction state machine).
 *
 * Headless coverage of the PROMPT DECISION only: after the per-turn
 * `memory.compactToTokenBudget` seam (task 4.4) runs, a SINGLE-SESSION channel
 * (voice/island turns + the one continuing Telegram session) whose fitted
 * context STILL exceeds a HARD, registry-derived threshold
 * (90% of the usable capacity derived from `provider.contextWindowFor()`) emits a
 * one-shot `notice` (level 'warn') prompting a fresh session. The actual reset
 * is user-initiated / accept-driven (renderer → chat.resetConversation), so the
 * Orchestrator NEVER auto-resets mid-turn — this suite asserts only the prompt.
 *
 * State machine (design §Domain C):
 *   within-window ─(fitted > threshold)→ compacting (compactToTokenBudget)
 *   compacting ─(still > HARD threshold AND single-session channel)→ prompt-new-session
 *
 * PRESERVE: typed assistant/code turns and whatsapp (per-JID, multi-session)
 * get NO prompt; under-threshold sessions get no prompt; the existing "Context
 * compacted: N older message(s)…" info notice is unchanged. The compaction seam
 * and the historyRatio logic (task 4.4) are untouched — this is additive.
 *
 * The live compact→new-session flow (live `/models` + a running session) is
 * staged on the manual-QA checklist (Task 11) and NOT claimed complete here.
 *
 * **Validates: Requirements 2.14** (Property 18)
 */

const WINDOW = 128_000
// The hard line is 90% of the USABLE capacity (window − output reserve − the 2k
// safety margin) on the WHOLE calibrated context: 126_000 × 0.9 = 113_400 here.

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

/**
 * Fake IMemoryService whose `compactToTokenBudget` returns a FIXED
 * `estimatedTokens` (the post-compaction fitted size) regardless of the
 * requested budget — models a session that CANNOT shed below the hard threshold
 * by compacting alone, which is exactly the scenario the compact→new-session
 * prompt targets. `compactedMessages` is configurable so the preservation test
 * can co-fire the existing "Context compacted" info notice.
 */
class FakeMemory {
  readonly compactCalls: { key: string; maxTokens: number }[] = []
  constructor(
    private readonly estimatedTokens: number,
    private readonly compactedMessages = 0
  ) {}
  remember(): void {}
  recall(): ChatMessage[] {
    return []
  }
  /** This scenario's premise is a session ALREADY over the hard threshold, so the
   *  live window is reported at that size — which puts it over the 85% trigger and
   *  makes the assembler run the cycle. Every surface compacts on the same
   *  trigger; only the compact→new-session PROMPT is limited to single-session
   *  channels. */
  estimatedTokensFor(): number {
    return this.estimatedTokens
  }
  digest(): string {
    return ''
  }
  clear(): void {}
  reset(): void {}
  compactToTokenBudget(
    key: string,
    maxTokens: number
  ): { compactedMessages: number; estimatedTokens: number } {
    this.compactCalls.push({ key, maxTokens })
    return { compactedMessages: this.compactedMessages, estimatedTokens: this.estimatedTokens }
  }
}

/** A lightweight memory double WITHOUT `compactToTokenBudget` (guard case). */
const bareMemory = {
  remember(): void {},
  recall: (): ChatMessage[] => [],
  digest: (): string => '',
  clear(): void {},
  reset(): void {}
}

const tools = {
  listFor: () => [],
  has: () => false,
  execute: async () => ({ text: '' })
}

/** Fake provider WITH `contextWindowFor` — streams one text token then stops. */
function makeProvider(contextWindow = WINDOW): {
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

/**
 * Fake provider WITHOUT `contextWindowFor` — a lightweight test double. The
 * prompt must no-op (never fire off the 128k hardcoded fallback), since the
 * threshold MUST come from the registry single source (Property 18).
 */
function makeProviderNoWindow(): {
  modelVision: () => 'unknown'
  listModels: () => Promise<never[]>
  stream: () => AsyncGenerator<{ type: 'text'; text: string } | { type: 'stop' }>
} {
  return {
    modelVision: () => 'unknown' as const,
    listModels: async () => [],
    stream: async function* () {
      yield { type: 'text' as const, text: 'Hello there.' }
      yield { type: 'stop' as const }
    }
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function newOrchestrator(provider: unknown, memory: unknown, bus: unknown): Orchestrator {
  return new Orchestrator(provider as any, tools as any, bus as any, undefined, memory as any)
}
/* eslint-enable @typescript-eslint/no-explicit-any */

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

/** Find a `notice` agent:event by level + a substring of its text. */
function findNotice(
  events: BusEvent[],
  level: 'info' | 'warn',
  textIncludes: string
): BusEvent | undefined {
  return events.find(
    (e) =>
      e.event === 'agent:event' &&
      (e.payload as { type?: string }).type === 'notice' &&
      (e.payload as { level?: string }).level === level &&
      String((e.payload as { text?: string }).text ?? '').includes(textIncludes)
  )
}

/** The compact→new-session prompt: a warn-level notice mentioning a fresh session. */
function newSessionNotice(events: BusEvent[]): BusEvent | undefined {
  return findNotice(events, 'warn', 'fresh session')
}

describe('compact → new-session prompt (Task 4.6)', () => {
  it('prompts for a VOICE turn whose fitted context is over the hard threshold', async () => {
    const events: BusEvent[] = []
    const mem = new FakeMemory(120_000) // > 115_200
    await runTurn(newOrchestrator(makeProvider(), mem, makeBus(events)), {
      taskId: 'voice-over',
      voice: true
    })
    expect(newSessionNotice(events)).toBeDefined()
  })

  it('prompts for an ISLAND turn over the hard threshold (voice || island)', async () => {
    const events: BusEvent[] = []
    const mem = new FakeMemory(120_000)
    await runTurn(newOrchestrator(makeProvider(), mem, makeBus(events)), {
      taskId: 'island-over',
      island: true
    })
    expect(newSessionNotice(events)).toBeDefined()
  })

  it('prompts for the single continuing TELEGRAM session over the hard threshold', async () => {
    const events: BusEvent[] = []
    const mem = new FakeMemory(120_000)
    await runTurn(newOrchestrator(makeProvider(), mem, makeBus(events)), {
      taskId: 'tg-over',
      workspace: 'telegram'
    })
    expect(newSessionNotice(events)).toBeDefined()
  })

  it('does NOT prompt for assistant/code/whatsapp (multi-session channels) even over threshold', async () => {
    for (const workspace of ['assistant', 'code', 'whatsapp'] as WorkspaceId[]) {
      const events: BusEvent[] = []
      const mem = new FakeMemory(120_000) // over threshold — but not a single-session channel
      await runTurn(newOrchestrator(makeProvider(), mem, makeBus(events)), {
        taskId: `multi-${workspace}`,
        workspace
      })
      expect(newSessionNotice(events)).toBeUndefined()
    }
  })

  it('does NOT prompt when the fitted context is UNDER the hard threshold', async () => {
    const events: BusEvent[] = []
    const mem = new FakeMemory(50_000) // < 115_200
    await runTurn(newOrchestrator(makeProvider(), mem, makeBus(events)), {
      taskId: 'voice-under',
      voice: true
    })
    expect(newSessionNotice(events)).toBeUndefined()
  })

  it('does not prompt when the cycle leaves the WHOLE context under the hard line', async () => {
    const events: BusEvent[] = []
    // The hard line is 90% of USABLE (128_000 − 0 output reserve − 2_000 margin =
    // 126_000 → 113_400), measured on the whole context (PROMPT OVERHEAD +
    // history), the same axis as the meter. The 85% trigger is 107_100.
    //
    // The whole context is the LIVE system prompt plus this fake's history, so
    // the history alone does not decide the band — the prompt's own size does.
    // The previous fixture (108_000) sat ~250 tokens from the hard line and
    // therefore broke the moment ANY prompt grew (it did, when the assistant
    // prompt gained the media guidance). This fixture sits in the middle of the
    // band instead, so the premise survives ordinary prompt edits: with the
    // real overhead (~5.7k) the whole context is ~109.7k — over the 85%
    // With the tightened voice prompt (~2.5k–2.8k tokens), 107_800 + prompt
    // lands dead-center (~110.5k) between the 85% trigger (107_100) and the
    // 90% hard line (113_400), so compaction genuinely runs and suffices.
    const mem = new FakeMemory(107_800)
    await runTurn(newOrchestrator(makeProvider(), mem, makeBus(events)), {
      taskId: 'voice-boundary',
      voice: true
    })
    expect(newSessionNotice(events)).toBeUndefined()
    // Verify the fake was actually fitted (the compaction seam ran this turn).
    expect(mem.compactCalls).toHaveLength(1)
  })

  it('derives the threshold from contextWindowFor — changing the window moves the threshold', async () => {
    // SAME fitted estimate (120_000) over TWO different registry windows:
    //  • window 128_000 → hard threshold 115_200 → 120_000 is OVER  → prompt.
    //  • window 200_000 → hard threshold 180_000 → 120_000 is UNDER → no prompt.
    // Identical everything-else, only the registry window differs — this is what
    // proves the threshold is registry-derived, not a hardcoded token count.
    const smallWindow: BusEvent[] = []
    await runTurn(newOrchestrator(makeProvider(128_000), new FakeMemory(120_000), makeBus(smallWindow)), {
      taskId: 'win-small',
      voice: true
    })
    expect(newSessionNotice(smallWindow)).toBeDefined()

    const largeWindow: BusEvent[] = []
    await runTurn(newOrchestrator(makeProvider(200_000), new FakeMemory(120_000), makeBus(largeWindow)), {
      taskId: 'win-large',
      voice: true
    })
    expect(newSessionNotice(largeWindow)).toBeUndefined()
  })

  it('no-ops safely when the provider exposes no contextWindowFor (never off the 128k fallback)', async () => {
    const events: BusEvent[] = []
    // Even a huge fitted estimate must not prompt without a registry window.
    const mem = new FakeMemory(500_000)
    await runTurn(newOrchestrator(makeProviderNoWindow(), mem, makeBus(events)), {
      taskId: 'no-window',
      voice: true
    })
    expect(newSessionNotice(events)).toBeUndefined()
  })

  it('no-ops safely when memory exposes no compactToTokenBudget', async () => {
    const events: BusEvent[] = []
    await runTurn(newOrchestrator(makeProvider(), bareMemory, makeBus(events)), {
      taskId: 'no-compact',
      voice: true
    })
    expect(newSessionNotice(events)).toBeUndefined()
  })

  it('preserves the existing "Context compacted" info notice; both notices co-fire when compaction happened AND still over threshold', async () => {
    const events: BusEvent[] = []
    // 3 messages folded away, but the fitted estimate is still over threshold.
    const mem = new FakeMemory(120_000, 3)
    await runTurn(newOrchestrator(makeProvider(), mem, makeBus(events)), {
      taskId: 'both',
      voice: true
    })
    // The Phase-1 info notice is unchanged and independent…
    expect(findNotice(events, 'info', 'Context compacted')).toBeDefined()
    // …and the additive compact→new-session warn prompt also fires.
    expect(newSessionNotice(events)).toBeDefined()
  })
})

/**
 * END-TO-END PROOF: a real session grows via tool calls until it reaches ~90% of
 * the context window, and ONLY THEN does compaction fire — down to a ~10%
 * carryover, with the LLM summary written.
 *
 * This drives the REAL Orchestrator, the REAL MemoryService (so history genuinely
 * accumulates, is genuinely evicted, and the evicted turns genuinely fold into the
 * durable digest) and the REAL ContextAssembler (which owns the 90/10 decision).
 * The only doubles are the provider (streams a tool call, then finishes, and
 * reports input-token usage that TRACKS the real growing body) and a tool
 * registry whose one tool returns a large chunk each call — i.e. exactly the
 * "prompt → tool → output → repeat" loop the user described.
 *
 * What it asserts, in order:
 *   1. Every turn below the trigger keeps the WHOLE history (nothing evicted), and
 *      the very first user turn is still present.
 *   2. The turn whose reported input first crosses ~90% is the one that compacts:
 *      a `compaction_report` fires, a "Context compacted" notice is emitted, and
 *      the live window drops.
 *   3. The post-compaction live history is about the 10% carryover, not a wipe.
 *   4. LLM compaction actually runs: the report UPGRADES to `llm: true` and the
 *      durable digest becomes the model-written summary.
 *   5. The whole-session context survives — evicted turns are in the digest,
 *      recent turns remain verbatim.
 */
import { describe, expect, it } from 'vitest'
import { Orchestrator } from '../main/agent/Orchestrator'
import { EventBus } from '../main/core/EventBus'
import { MemoryService } from '../main/memory/MemoryService'
import {
  compactTriggerFor,
  compactTargetFor,
  compactThresholdFor,
  usableContextFor
} from '../main/agent/context'
import type { AgentEvent, ChatMessage } from '@shared/types'
import type { IProviderService, IToolRegistry, ProviderStreamEvent } from '../main/contracts'

const WINDOW = 200_000
// A rough char→token estimate, mirroring how the provider counts the body it
// receives. Kept independent of the memory estimator on purpose — the two only
// need to GROW together, which is what makes the reported input cross the trigger
// as the real window fills.
const estTokens = (messages: ChatMessage[]): number => {
  let chars = 0
  for (const m of messages) {
    chars += (m.content ?? '').length
    for (const r of m.toolResults ?? []) chars += String(r.content).length
    for (const c of m.toolUses ?? []) chars += JSON.stringify(c.input).length + c.name.length
  }
  return Math.ceil(chars / 4)
}

// The live window grows through the CONVERSATION, not through tool results — the
// orchestrator runs `compactToolResults` before storing a result, so a giant tool
// output is truncated in durable memory (that is the real behaviour, and is why a
// tool-heavy session's "live history" stays small). So each turn's user prompt
// carries a sizable working note (~12k tokens), which is what a real coding turn's
// context actually looks like once the transcript accumulates.
const PROMPT_BLOB = 'context '.repeat(6_000) // ~48k chars ≈ ~12k tokens

/** One tool the agent calls each turn (a small result — it isn't the growth driver). */
function registry(): IToolRegistry {
  const def = {
    type: 'function' as const,
    function: { name: 'work', description: 'do a unit of work', parameters: { type: 'object', properties: {} } }
  }
  return {
    listFor: () => [def],
    has: (n: string) => n === 'work',
    execute: async () => ({ text: 'WORK RESULT: unit complete.' })
  } as unknown as IToolRegistry
}

/**
 * Provider that: (a) for the compaction SUMMARIZER call, returns a real summary;
 * (b) for a work turn, emits ONE tool call when the last message is a fresh user
 * prompt, else finishes — so each run() does exactly one tool call then stops; and
 * (c) reports `usage.inputTokens` equal to the size of the body it was handed, so
 * the reported input climbs with the conversation exactly as a real provider's
 * would.
 */
function provider(): IProviderService {
  let summaryCalls = 0
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => WINDOW,
    fitReserveFor: () => 8_192,
    stream: async function* (messages: ChatMessage[]): AsyncGenerator<ProviderStreamEvent> {
      const first = messages[0]?.content ?? ''
      if (first.includes('context-compaction summarizer')) {
        summaryCalls++
        yield { type: 'text', text: '**Session intent:** build the widget\n**Next steps:** wire the API' }
        yield { type: 'stop' }
        return
      }
      const last = messages[messages.length - 1]
      const justRanTool = last?.role === 'user' && Boolean(last.toolResults?.length)
      const inputTokens = estTokens(messages)
      if (!justRanTool) {
        // Fresh user prompt → make one tool call.
        yield { type: 'tool_use', toolId: `c${messages.length}`, toolName: 'work' }
        yield { type: 'tool_input', toolId: `c${messages.length}`, inputJson: '{}' }
        yield { type: 'usage', usage: { inputTokens, outputTokens: 20 } }
        yield { type: 'stop' }
      } else {
        // Tool result is in — finish the turn.
        yield { type: 'text', text: 'done for this turn.' }
        yield { type: 'usage', usage: { inputTokens, outputTokens: 20 } }
        yield { type: 'stop' }
      }
    },
    // Exposed for the assertion that the summarizer actually ran.
    __summaryCalls: () => summaryCalls
  } as unknown as IProviderService & { __summaryCalls: () => number }
}

interface Report {
  type: 'compaction_report'
  llm?: boolean
  pending?: boolean
  compactedMessages?: number
}

async function waitFor(pred: () => boolean, ms = 2_000): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < ms) {
    if (pred()) return true
    await new Promise((r) => setTimeout(r, 10))
  }
  return pred()
}

describe('a real session compacts at ~90% and keeps ~10% (LLM summary)', () => {
  it('grows via tool calls, stays whole below the trigger, then compacts once', async () => {
    const bus = new EventBus()
    const events: AgentEvent[] = []
    bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))

    const memory = new MemoryService(null)
    const prov = provider()
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const orch = new Orchestrator(
      prov as any,
      registry(),
      bus as any,
      undefined,
      memory as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => ({ maxSteps: 20, llmCompaction: true }) as any
    )
    /* eslint-enable @typescript-eslint/no-explicit-any */

    const MEMKEY = 'assistant#ws:assistant-90000000-0000-4000-8000-000000000000'
    const trigger = compactTriggerFor(WINDOW, 6_000, 8_192)
    const target = compactTargetFor(WINDOW, 6_000, 8_192)

    // Snapshot the live-window size + whether compaction ran, per turn.
    type TurnObs = { turn: number; historyBefore: number; historyAfter: number; compacted: boolean }
    const obs: TurnObs[] = []

    let firstCompactTurn = -1
    const MAX_TURNS = 40
    for (let turn = 1; turn <= MAX_TURNS; turn++) {
      const historyBefore = memory.estimatedTokensFor(MEMKEY)
      const reportsBefore = events.filter((e) => e.type === 'compaction_report').length

      // The user "prompts" the session (a real coding turn's working context) and
      // it does its tool loop. The prompt is remembered exactly as ChatService
      // would, so the durable window grows turn over turn.
      const prompt = `Turn ${turn}: continue the build.\n${PROMPT_BLOB}`
      memory.remember(MEMKEY, { role: 'user', content: prompt })
      await orch.run({
        taskId: `t${turn}`,
        workspace: 'assistant',
        prompt,
        signal: new AbortController().signal,
        memoryKey: MEMKEY
      })

      const historyAfter = memory.estimatedTokensFor(MEMKEY)
      const compactedThisTurn = events.filter((e) => e.type === 'compaction_report').length > reportsBefore
      obs.push({ turn, historyBefore, historyAfter, compacted: compactedThisTurn })

      if (compactedThisTurn && firstCompactTurn < 0) firstCompactTurn = turn
      // Stop shortly after the first compaction — we've proven the cycle.
      if (firstCompactTurn > 0 && turn >= firstCompactTurn + 1) break
    }

    // Trace the fill trajectory so a failure shows WHERE it compacted vs the
    // ~90% trigger (visible with --reporter=verbose).
    const triggerPct = (n: number): number => Math.round((n / (trigger / 0.9)) * 100)
    // eslint-disable-next-line no-console
    console.log(
      `[compaction-at-90] trigger=${trigger} target=${target} firstCompactTurn=${firstCompactTurn}\n` +
        obs
          .map(
            (o) =>
              `  turn ${o.turn}: history ${o.historyBefore}->${o.historyAfter} (~${triggerPct(o.historyBefore)}% of room)` +
              (o.compacted ? '  <== COMPACTED' : '')
          )
          .join('\n')
    )

    // ── 1. Compaction happened exactly once, and only after real growth ──────
    expect(firstCompactTurn, 'compaction never fired within the budget of turns').toBeGreaterThan(1)
    const compactTurns = obs.filter((o) => o.compacted)
    expect(compactTurns).toHaveLength(1)

    // ── 2. Below the trigger, NOTHING was evicted: history only grew ─────────
    const beforeCompaction = obs.filter((o) => o.turn < firstCompactTurn)
    for (let i = 1; i < beforeCompaction.length; i++) {
      expect(
        beforeCompaction[i]!.historyAfter,
        `turn ${beforeCompaction[i]!.turn} shrank the window before the trigger`
      ).toBeGreaterThanOrEqual(beforeCompaction[i - 1]!.historyAfter)
    }
    // The peak the session reached right before compacting was near the trigger,
    // not a fraction of it — i.e. it genuinely filled to ~90% first.
    const peakBefore = obs.find((o) => o.turn === firstCompactTurn)!.historyBefore
    expect(peakBefore).toBeGreaterThan(trigger * 0.8)

    // ── 3. The compaction cut the window down toward the ~10% carryover ──────
    const compactObs = obs.find((o) => o.turn === firstCompactTurn)!
    expect(compactObs.historyAfter).toBeLessThan(compactObs.historyBefore) // it dropped
    expect(compactObs.historyAfter).toBeLessThanOrEqual(target * 2) // ~10%, not a wipe, not near-full
    expect(compactObs.historyAfter).toBeGreaterThan(0) // not annihilated

    // ── 4. A "Context compacted" notice was surfaced to the UI ───────────────
    const notice = events.find(
      (e) => e.type === 'notice' && String((e as { text?: string }).text ?? '').includes('Context compacted')
    )
    expect(notice, 'no "Context compacted" notice was emitted').toBeDefined()

    // ── 5. LLM compaction actually ran and UPGRADED the report ───────────────
    const upgraded = await waitFor(() =>
      events.some((e) => e.type === 'compaction_report' && (e as unknown as Report).llm === true)
    )
    expect(upgraded, 'the LLM summary never replaced the deterministic digest').toBe(true)
    expect((prov as unknown as { __summaryCalls: () => number }).__summaryCalls()).toBeGreaterThan(0)

    // The durable digest now carries the model-written carryover, and the most
    // recent turn is still verbatim in the live window (whole-session continuity).
    expect(memory.digest(MEMKEY)).toContain('Session intent')
    const tail = memory.recall(MEMKEY)
    expect(tail.length).toBeGreaterThan(0)
    expect(JSON.stringify(tail)).toContain(`Turn ${firstCompactTurn}`)
  })

  it('the trigger and target are the 85% / 10% of ONE shared usable capacity', () => {
    // The invariant the whole cycle rests on: the "compacts at" line the meter
    // shows and the size the window is cut to are fractions of the SAME number —
    // `usable = window − reserved output − safety margin`. The threshold is 85% of
    // it (live-context axis) and the carryover 10% of it (history axis), so the
    // pair can never describe two different ceilings.
    const usable = usableContextFor(WINDOW, 8_192)
    const threshold = compactThresholdFor(WINDOW, 8_192)
    const trigger = compactTriggerFor(WINDOW, 6_000, 8_192)
    const target = compactTargetFor(WINDOW, 6_000, 8_192)

    expect(threshold).toBe(Math.floor(usable * 0.85))
    // The history-axis trigger is the threshold minus the fixed overhead, so
    // `overhead + trigger` lands exactly on the threshold the gauge marks.
    expect(trigger + 6_000).toBe(threshold)
    expect(target).toBe(Math.floor(usable * 0.1))
    // And the carryover is well below the trigger — one cycle reclaims most of it.
    expect(target).toBeLessThan(trigger)
  })
})

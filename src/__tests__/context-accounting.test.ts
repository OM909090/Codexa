/**
 * END-TO-END: the live-context accounting across compaction.
 *
 * Drives the REAL Orchestrator + MemoryService + ContextAssembler. The provider
 * double reports `inputTokens` = 1.2 × the local estimate of exactly what it was
 * sent — a tokenizer that counts 20% more than the heuristic, which is the gap
 * the ledger's calibration exists to close. Asserts the three consumers agree:
 *
 *   • the meter reading (`context_state.contextTokens`) is calibrated from REAL
 *     usage, and compaction fires when THAT number reaches the 85% line — while
 *     the raw local estimate is still below it (the old trigger fired late);
 *   • the reading right after the fold is the post-compaction BASELINE
 *     (overhead + summary + verbatim tail) and the report carries before/after
 *     on the same axis;
 *   • a single long run compacts MID-RUN when it crosses the line between steps,
 *     and the rebuilt request carries the new summary;
 *   • a provider context overflow goes through the same pipeline and resumes.
 */
import { describe, expect, it } from 'vitest'
import { Orchestrator } from '../main/agent/Orchestrator'
import { EventBus } from '../main/core/EventBus'
import { MemoryService, type DigestStore } from '../main/memory/MemoryService'
import { compactThresholdFor, usableContextFor } from '../main/agent/context'
import { estimateMessageTokens, estimateToolTokens } from '../main/provider/TokenService'
import type { AgentEvent, ChatMessage, ContextState } from '@shared/types'
import type { IProviderService, IToolRegistry, ProviderStreamEvent } from '../main/contracts'

const WINDOW = 100_000
const RESERVE = 8_192
const RATIO = 1.2
const USABLE = usableContextFor(WINDOW, RESERVE)
const THRESHOLD = compactThresholdFor(WINDOW, RESERVE)

class Digests implements DigestStore {
  readonly files = new Map<string, string>()
  getSummary(s: string): string {
    return this.files.get(s) ?? ''
  }
  saveSummary(s: string, t: string): void {
    if (t.trim()) this.files.set(s, t)
  }
  deleteSummary(s: string): void {
    this.files.delete(s)
  }
}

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

interface ProviderOpts {
  /** Tool steps before the final answer: per RUN when `perRun`, else in total
   *  (counted by the double itself — a compaction's anchor must not reset it). */
  steps: number
  perRun?: boolean
  /** Visible text the assistant writes each tool step (grows the durable window). */
  stepText?: string
  /** Reject (context_overflow) any request whose REAL input exceeds this. */
  overflowAbove?: number
}

interface Captured {
  requests: ChatMessage[][]
  summaries: number
}

function provider(opts: ProviderOpts, cap: Captured): IProviderService {
  let stepsTaken = 0
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => WINDOW,
    fitReserveFor: () => RESERVE,
    stream: async function* (messages: ChatMessage[], tools: unknown[]): AsyncGenerator<ProviderStreamEvent> {
      const sent = messages.reduce((n, m) => n + estimateMessageTokens(m), 0) + estimateToolTokens(tools)
      const inputTokens = Math.round(sent * RATIO)
      if ((messages[0]?.content ?? '').includes('context-compaction summarizer')) {
        cap.summaries++
        yield { type: 'text', text: '**Session intent:** build the widget\n**Next steps:** SUMMARY-MARKER wire the API' }
        yield { type: 'usage', usage: { inputTokens, outputTokens: 40, model: 'm1' } }
        yield { type: 'stop' }
        return
      }
      cap.requests.push(messages)
      if (opts.overflowAbove !== undefined && inputTokens > opts.overflowAbove) {
        yield {
          type: 'error',
          message: `prompt is too long: ${inputTokens} tokens > ${opts.overflowAbove} maximum`,
          kind: 'context_overflow'
        }
        return
      }
      const last = messages[messages.length - 1]
      const justRanTool = last?.role === 'user' && Boolean(last.toolResults?.length)
      const callTool = opts.perRun ? !justRanTool : ++stepsTaken <= opts.steps
      if (callTool) {
        const id = `c${cap.requests.length}`
        if (opts.stepText) yield { type: 'text', text: opts.stepText }
        yield { type: 'tool_use', toolId: id, toolName: 'work' }
        yield { type: 'tool_input', toolId: id, inputJson: '{}' }
      } else {
        yield { type: 'text', text: 'done for this turn.' }
      }
      yield { type: 'usage', usage: { inputTokens, outputTokens: 20, model: 'm1' } }
      yield { type: 'stop' }
    }
  } as unknown as IProviderService
}

function harness(opts: ProviderOpts) {
  const bus = new EventBus()
  const events: AgentEvent[] = []
  bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))
  const memory = new MemoryService(null, new Digests(), () => 5_000)
  const cap: Captured = { requests: [], summaries: 0 }
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const orch = new Orchestrator(
    provider(opts, cap) as any,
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
    () => ({ maxSteps: 60, llmCompaction: true, autoResumeMax: 2 }) as any
  )
  /* eslint-enable @typescript-eslint/no-explicit-any */
  return { orch, memory, events, cap }
}

const states = (events: AgentEvent[]): ContextState[] =>
  events.filter((e): e is Extract<AgentEvent, { type: 'context_state' }> => e.type === 'context_state')
const reports = (events: AgentEvent[]) =>
  events.filter((e): e is Extract<AgentEvent, { type: 'compaction_report' }> => e.type === 'compaction_report')

const KEY = 'assistant#ws:assistant-acc00000-0000-4000-8000-000000000000'
const BLOB = 'context '.repeat(3_000) // ~6k tokens per prompt

describe('live-context accounting across compaction', () => {
  it('calibrates from real usage, compacts on the calibrated number, and restarts from the baseline', async () => {
    const { orch, memory, events, cap } = harness({ steps: 1, perRun: true })
    let compactTurn = -1
    for (let turn = 1; turn <= 30 && compactTurn < 0; turn++) {
      const prompt = `Turn ${turn}: continue.\n${BLOB}`
      memory.remember(KEY, { role: 'user', content: prompt })
      const before = reports(events).length
      await orch.run({ taskId: `t${turn}`, workspace: 'assistant', prompt, signal: new AbortController().signal, memoryKey: KEY })
      if (reports(events).length > before) compactTurn = turn
    }
    expect(compactTurn, 'the session must compact once it fills').toBeGreaterThan(1)

    const all = states(events)
    const last = all[all.length - 1]!
    // Calibrated from REAL usage (the provider counts 20% more than the heuristic).
    expect(last.calibrated).toBe(true)
    expect(last.calibration).toBeGreaterThan(1.15)
    expect(last.calibration).toBeLessThan(1.25)
    // Same denominator + tick everywhere.
    expect(last.usableContext).toBe(USABLE)
    expect(last.compactionThreshold).toBe(THRESHOLD)

    const report = reports(events).find((r) => r.llm === true)!
    expect(report, 'the typed turn awaited and reported the LLM summary').toBeDefined()
    expect(report.reason).toBe('threshold')
    // It fired on the CALIBRATED whole context reaching 85% of usable…
    expect(report.contextBefore!).toBeGreaterThanOrEqual(THRESHOLD)
    // …while the RAW local estimate was still under the line: an uncalibrated
    // trigger would have let the real context run ~20% past it.
    expect(report.contextBefore! / 1.25).toBeLessThan(THRESHOLD)

    // The reading right after the fold IS the post-compaction baseline: neither
    // 0 nor the pre-compaction peak, and on the same axis as the report.
    const after = all.find((s) => s.lastCompaction && s.compactions === 1)!
    expect(after.lastCompaction!.beforeTokens).toBe(report.contextBefore)
    expect(after.contextTokens).toBe(report.contextAfter)
    expect(after.contextTokens).toBeGreaterThan(0)
    expect(after.contextTokens).toBeLessThan(report.contextBefore! * 0.5)
    expect(after.peakContextTokens).toBeGreaterThanOrEqual(report.contextBefore!)

    // The summarizer's own call is real spend, tagged so it is never a turn.
    const summaryUsage = events.find((e) => e.type === 'usage' && e.purpose === 'compaction')
    expect(summaryUsage).toBeDefined()
    expect(cap.summaries).toBe(1)
  })

  it('compacts MID-RUN when one long run crosses the line between steps', async () => {
    // One prompt, many steps, each writing ~2.5k tokens of visible text into the
    // durable window — the run itself fills the context.
    const { orch, memory, events, cap } = harness({ steps: 40, stepText: 'progress '.repeat(1_250) })
    const prompt = 'Migrate every module to the new API.'
    memory.remember(KEY, { role: 'user', content: prompt })
    await orch.run({ taskId: 'long', workspace: 'assistant', prompt, signal: new AbortController().signal, memoryKey: KEY })

    const mid = reports(events).filter((r) => r.reason === 'mid_run')
    expect(mid.length, 'the run compacted between steps').toBeGreaterThan(0)
    expect(events.some((e) => e.type === 'done' && e.reason === 'end_turn')).toBe(true)

    // The request right after the mid-run fold carries the NEW summary in the
    // system prompt and opens on a clean user turn that restates the task.
    const idx = cap.requests.findIndex((msgs) =>
      msgs.some((m) => m.role === 'system' && (m.content ?? '').includes('SUMMARY-MARKER'))
    )
    expect(idx, 'a rebuilt request carries the summary').toBeGreaterThan(0)
    const rebuilt = cap.requests[idx]!
    const firstConvo = rebuilt.find((m) => m.role !== 'system')!
    expect(firstConvo.role).toBe('user')
    expect(firstConvo.toolResults?.length ?? 0).toBe(0)
    expect(firstConvo.content).toContain(prompt)

    // No reading after the fold exceeds the usable capacity (the old path let a
    // long run grow until the wire trimmed or the provider rejected it).
    for (const s of states(events)) expect(s.contextTokens).toBeLessThan(USABLE)
  })

  it('a provider context OVERFLOW compacts through the same pipeline and resumes', async () => {
    // Every request whose real input is above 60% of usable is rejected.
    const { orch, memory, events } = harness({ steps: 1, perRun: true, overflowAbove: Math.floor(USABLE * 0.6) })
    for (let i = 0; i < 10; i++) {
      memory.remember(KEY, { role: 'user', content: `old ${i}\n${BLOB}` })
      memory.remember(KEY, { role: 'assistant', content: `ack ${i}` })
    }
    const prompt = 'Now finish the task.'
    memory.remember(KEY, { role: 'user', content: prompt })
    await orch.run({ taskId: 'ovf', workspace: 'assistant', prompt, signal: new AbortController().signal, memoryKey: KEY })

    const exhausted = reports(events).filter((r) => r.reason === 'context_exhausted')
    expect(exhausted.length, 'the overflow ran a real compaction cycle').toBe(1)
    expect(exhausted[0]!.llm).toBe(true)
    expect(events.some((e) => e.type === 'notice' && e.text.startsWith('Context compacted:'))).toBe(true)
    expect(events.some((e) => e.type === 'done' && e.reason === 'end_turn')).toBe(true)
  }, 15_000)
})

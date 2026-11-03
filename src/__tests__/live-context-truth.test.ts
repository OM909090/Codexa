import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Orchestrator } from '../main/agent/Orchestrator'
import { estimateMessageTokens } from '../main/provider/TokenService'
import type { AgentEvent, ChatMessage } from '@shared/types'

/**
 * THE LIVE CONTEXT — what the meter shows and what the compaction trigger
 * fires on must be the SAME quantity, and it must be the quantity the request
 * ACTUALLY carries.
 *
 * THE BUG: the meter (and the trigger, which is wired to it) measured the
 * DURABLE memory window — the compacted copy of every turn, where one tool
 * result is capped at 192k characters. The request carries the FULL-FIDELITY
 * copy (400k characters per result). So the meter under-reported the request by
 * up to ~2x. Measured on a live session: the meter read 600k while the
 * provider's real input for the same turn was 932k on a 1M window — so the 85%
 * trigger (841k) never fired, the wire silently trimmed the oldest turns to
 * fit, and those turns never reached the durable digest.
 *
 * These tests pin the LIVE measurement: the number the ledger reports must
 * follow the request, not the compacted window.
 */

const readSource = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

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

/** The durable cap the real MemoryService applies to a stored tool result. */
const DURABLE_RESULT_CAP = 192_000

/**
 * A memory double that behaves like the real one on the ONE axis that matters
 * here: it stores a CAPPED copy of every tool result, so its window is much
 * smaller than what the request carries.
 */
class CappingMemory {
  private readonly window: ChatMessage[] = []
  remember(_key: string, m: ChatMessage): void {
    if (m.toolResults?.length) {
      this.window.push({
        ...m,
        toolResults: m.toolResults.map((r) => ({ ...r, content: r.content.slice(0, DURABLE_RESULT_CAP) }))
      })
      return
    }
    this.window.push(m)
  }
  recall(): ChatMessage[] {
    return this.window
  }
  estimatedTokensFor(): number {
    return this.window.reduce((n, m) => n + estimateMessageTokens(m), 0)
  }
  digest(): string {
    return ''
  }
  clear(): void {}
  reset(): void {}
  compactToTokenBudget(): { compactedMessages: number; estimatedTokens: number; evicted: ChatMessage[]; priorDigest: string } {
    return { compactedMessages: 0, estimatedTokens: this.estimatedTokensFor(), evicted: [], priorDigest: '' }
  }
}

function contextStates(events: BusRecord[]): Extract<AgentEvent, { type: 'context_state' }>[] {
  return events
    .filter((e) => e.event === 'agent:event')
    .map((e) => e.payload as AgentEvent)
    .filter((p): p is Extract<AgentEvent, { type: 'context_state' }> => p.type === 'context_state')
}

describe('the measured context follows the REQUEST, not the compacted window', () => {
  it('reports the live (full-fidelity) history, not the durable one', async () => {
    const events: BusRecord[] = []
    // A tool result far bigger than the durable cap: the request carries all
    // of it, the durable window keeps only the first 192k characters.
    const huge = 'x'.repeat(400_000)
    let call = 0
    const provider = {
      modelVision: () => 'unknown' as const,
      contextWindowFor: () => 1_000_000,
      listModels: async () => [],
      stream: async function* () {
        call++
        if (call === 1) {
          yield { type: 'tool_use' as const, toolName: 'read_file', toolId: 'call_1' }
          yield { type: 'tool_input' as const, toolId: 'call_1', inputJson: '{"path":"big.txt"}' }
          yield { type: 'stop' as const }
          return
        }
        yield { type: 'text' as const, text: 'All done.' }
        yield { type: 'stop' as const }
      }
    }
    const memory = new CappingMemory()
    const registry = {
      listFor: () => [],
      has: () => true,
      execute: async () => ({ text: huge })
    }
    const orchestrator = new Orchestrator(
      provider as never,
      registry as never,
      makeBus(events) as never,
      undefined,
      memory as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => ({ maxSteps: 5 })
    )

    await orchestrator.run({
      taskId: 't-live',
      workspace: 'code',
      prompt: 'read the big file',
      signal: new AbortController().signal
    })

    const states = contextStates(events)
    expect(states.length).toBeGreaterThan(0)
    const last = states[states.length - 1]!

    // The DURABLE window only kept the capped copy…
    const durable = memory.estimatedTokensFor()
    expect(durable).toBeLessThan(estimateMessageTokens({ role: 'user', content: huge }))
    // …and the meter must NOT be reading that.
    expect(last.historyTokens, 'the meter must follow the request').toBeGreaterThan(durable)
    // The live size: the full tool result the request carried.
    expect(last.historyTokens).toBeGreaterThanOrEqual(estimateMessageTokens({ role: 'user', content: huge }))
  })

  it('the trigger and the meter read the same number (one axis)', () => {
    const orchestrator = readSource('../main/agent/Orchestrator.ts')
    // The ledger measurement takes the LIVE history when the request has been
    // built — the durable window is only the turn-start baseline.
    expect(orchestrator).toMatch(/historyTokens:\s*\n\s*liveHistoryTokens > 0 \? liveHistoryTokens :/)
    // …and the live counter is fed by the request's own turns.
    expect(orchestrator).toMatch(/liveHistoryTokens \+= estimateMessageTokens\(resultsTurn\)/)
    expect(orchestrator).toMatch(/liveHistoryTokens \+= estimateMessageTokens\(assistantTurn\)/)
    // The durable window is NOT what the meter reads any more.
    expect(orchestrator).not.toMatch(/historyTokens: this\.memory\?\.estimatedTokensFor/)
  })

  it('every gauge instance hydrates the SAME session on mount (no second answer)', () => {
    // The hook is mounted three times for one workspace (composer gauge, sidebar
    // meter, usage strip). Each one learned the shown session from the
    // `session:history` EVENT — so an instance mounted after that event (the
    // composer is) never learned it and showed no reading at all, while the
    // other instance showed the real numbers: two meters, one workspace, two
    // answers.
    const hook = readSource('../renderer/main/hooks/useContextWindow.ts')
    expect(hook).toMatch(/listSessionState/)
    expect(hook).toMatch(/await hydrate\(active\.sessionId\)/)
  })
})

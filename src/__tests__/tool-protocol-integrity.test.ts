import { describe, expect, it } from 'vitest'
import { Orchestrator } from '../main/agent/Orchestrator'
import { EventBus } from '../main/core/EventBus'
import type { IMemoryService, IProviderService, IToolRegistry, ProviderStreamEvent } from '../main/contracts'
import type { ChatMessage } from '@shared/types'

/**
 * Wave 3.1 + 3.3 — the two defects that corrupt a conversation PERMANENTLY.
 *
 * 3.1  The orchestrator persists the assistant turn (with its `tool_use` blocks)
 *      to durable memory and the transcript BEFORE running the tools. Several
 *      paths then return without ever writing the matching `tool_result` turn:
 *      the pre-execution token-budget stop, and the abort checks around the tool
 *      batch. What was persisted is therefore an assistant turn claiming to have
 *      called tools, followed by nothing.
 *
 *      `normalizeConvo` heals the WIRE request by dropping the unmatched
 *      `tool_use`, so this no longer 400s — but the model then has no record that
 *      it called the tool at all. It re-plans from scratch, and may repeat an
 *      action it already performed. The fix seals the debt with an explicit
 *      "did not complete" result, so the history states what actually happened.
 *
 * 3.3  `LoopDetector` and `TokenBudget` were constructed INSIDE the single-attempt
 *      ReAct loop, which the auto-resume driver re-enters. Every resume therefore
 *      handed back a fresh full token allowance and forgot every repetition it had
 *      already seen — so the real ceiling was `(autoResumeMax + 1) × the budget`,
 *      and a loop-broken agent was un-stuck again on resume.
 */

/** A provider that replays one scripted turn per call, then ends. */
function scriptedProvider(turns: ProviderStreamEvent[][]): { provider: IProviderService; calls: () => number } {
  let call = 0
  return {
    calls: () => call,
    provider: {
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000,
      stream: async function* () {
        const script = turns[Math.min(call, turns.length - 1)] ?? []
        call++
        for (const e of script) yield e
      }
    } as IProviderService
  }
}

function noTools(): IToolRegistry {
  return { listFor: () => [], has: () => false, execute: async () => ({ text: '' }) }
}

/**
 * Capture everything the orchestrator writes to DURABLE memory.
 *
 * Only `remember` is under test; the rest of `IMemoryService` is stubbed to the
 * empty answer so the context assembler runs without a database.
 */
function memorySpy(): { memory: IMemoryService; written: ChatMessage[] } {
  const written: ChatMessage[] = []
  const memory: IMemoryService = {
    remember: (_k, m) => {
      written.push(m)
    },
    // `recall` deliberately returns [] rather than `written`: the orchestrator
    // rebuilds the request from it, and replaying the seal we are asserting on
    // would make the test observe its own output.
    recall: () => [],
    digest: () => '',
    clear: () => undefined,
    reset: () => undefined,
    compactToTokenBudget: () => ({ compactedMessages: 0, estimatedTokens: 0 })
  }
  return { memory, written }
}

/**
 * Assert the persisted history is balanced: every assistant turn carrying
 * `toolUses` is followed by a turn answering EXACTLY those ids.
 */
function assertBalanced(msgs: ChatMessage[]): void {
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]!
    if (m.role !== 'assistant' || !m.toolUses?.length) continue
    const next = msgs[i + 1]
    expect(next, `assistant tool_use turn at ${i} has no following results turn`).toBeDefined()
    const answered = new Set((next?.toolResults ?? []).map((r) => r.toolUseId))
    for (const t of m.toolUses) {
      expect(answered.has(t.id), `tool_use ${t.id} was never answered in durable memory`).toBe(true)
    }
  }
}

describe('tool-protocol integrity in durable memory (Wave 3.1)', () => {
  it('seals the tool_use turn when the token budget stops the run before execution', async () => {
    const { memory, written } = memorySpy()
    const { provider } = scriptedProvider([
      [
        // Usage far above DEFAULT_MAX_TOKENS (2M), plus a tool call — so the
        // pre-execution budget check fires AFTER the assistant turn is persisted.
        { type: 'usage', usage: { inputTokens: 2_500_000, outputTokens: 0 } },
        { type: 'tool_use', toolId: 'call_1', toolName: 'read_file' },
        { type: 'tool_input', toolId: 'call_1', inputJson: '{"path":"a.ts"}' },
        { type: 'stop' }
      ]
    ])
    const orch = new Orchestrator(provider, noTools(), new EventBus(), undefined, memory)
    await orch.run({ taskId: 't1', workspace: 'assistant', prompt: 'read a.ts', signal: new AbortController().signal })

    // The assistant turn WAS persisted (that part is intentional).
    const assistant = written.find((m) => m.role === 'assistant' && m.toolUses?.length)
    expect(assistant).toBeDefined()
    // ...and so is its answer, which is the fix.
    assertBalanced(written)
    const sealed = written.find((m) => m.role === 'user' && m.toolResults?.length)
    expect(sealed?.toolResults?.[0]?.toolUseId).toBe('call_1')
    expect(sealed?.toolResults?.[0]?.isError).toBe(true)
    // The reason is recorded, not just the failure — the model needs to know it
    // was stopped rather than that the tool itself was broken.
    expect(sealed?.toolResults?.[0]?.content).toMatch(/token budget/i)
  })

  it('seals the tool_use turn when the turn is cancelled mid-batch', async () => {
    const { memory, written } = memorySpy()
    const controller = new AbortController()
    const { provider } = scriptedProvider([
      [
        { type: 'tool_use', toolId: 'call_x', toolName: 'slow_tool' },
        { type: 'tool_input', toolId: 'call_x', inputJson: '{}' },
        { type: 'stop' }
      ]
    ])
    // A registry whose tool aborts the task while it runs — the supersede case.
    const tools: IToolRegistry = {
      listFor: () => [],
      has: () => true,
      execute: async () => {
        controller.abort()
        return { text: 'partial' }
      }
    }
    const orch = new Orchestrator(provider, tools, new EventBus(), undefined, memory)
    await orch.run({ taskId: 't2', workspace: 'assistant', prompt: 'go', signal: controller.signal })

    assertBalanced(written)
    const sealed = written.find((m) => m.role === 'user' && m.toolResults?.length)
    expect(sealed?.toolResults?.[0]?.toolUseId).toBe('call_x')
    expect(sealed?.toolResults?.[0]?.content).toMatch(/cancel|supersed/i)
  })

  it('does not seal anything when the results turn was written normally', async () => {
    const { memory, written } = memorySpy()
    const { provider } = scriptedProvider([
      [
        { type: 'tool_use', toolId: 'call_ok', toolName: 'echo' },
        { type: 'tool_input', toolId: 'call_ok', inputJson: '{}' },
        { type: 'stop' }
      ],
      // Second turn: no tool calls → end_turn.
      [{ type: 'text', text: 'done' }, { type: 'stop' }]
    ])
    const tools: IToolRegistry = {
      listFor: () => [],
      has: () => true,
      execute: async () => ({ text: 'real result' })
    }
    const orch = new Orchestrator(provider, tools, new EventBus(), undefined, memory)
    await orch.run({ taskId: 't3', workspace: 'assistant', prompt: 'go', signal: new AbortController().signal })

    assertBalanced(written)
    // Exactly ONE results turn for the one call — the seal must not duplicate it.
    const results = written.filter((m) => m.role === 'user' && m.toolResults?.length)
    expect(results).toHaveLength(1)
    expect(results[0]?.toolResults?.[0]?.content).toContain('real result')
  })

  it('writes nothing durable for an ephemeral prompt, sealed or otherwise', async () => {
    const { memory, written } = memorySpy()
    const { provider } = scriptedProvider([
      [
        { type: 'usage', usage: { inputTokens: 2_500_000, outputTokens: 0 } },
        { type: 'tool_use', toolId: 'call_e', toolName: 'read_file' },
        { type: 'tool_input', toolId: 'call_e', inputJson: '{}' },
        { type: 'stop' }
      ]
    ])
    const orch = new Orchestrator(provider, noTools(), new EventBus(), undefined, memory)
    await orch.run({
      taskId: 't4',
      workspace: 'assistant',
      prompt: 'cue',
      signal: new AbortController().signal,
      ephemeralPrompt: true
    })
    // An ephemeral turn has no matching user message in memory, so persisting
    // either half would leave an asymmetric history. Neither is written.
    expect(written).toHaveLength(0)
  })
})

describe('auto-resume rebuilds a balanced request from sealed memory (resume-side of Wave 3.1)', () => {
  /**
   * The seal (above) balances DURABLE memory on every exit. But the auto-resume
   * driver reused the in-memory `messages` closure for non-context_exhausted
   * stops — and that array is NOT sealed. So a crash mid-tool-batch left the
   * resumed request ending on a dangling assistant `tool_use`; `normalizeConvo`
   * then dropped it and the model, with no record it ran the tool, could repeat a
   * side-effecting call. The fix rebuilds `messages` from the (sealed, balanced)
   * memory on every recoverable resume.
   */

  /** Memory whose `recall` returns the real written history (so a rebuild
   *  reconstructs the sealed, balanced conversation — the point of the fix). */
  function replayMemory(): { memory: IMemoryService; written: ChatMessage[] } {
    const written: ChatMessage[] = []
    const memory: IMemoryService = {
      remember: (_k, m) => { written.push(m) },
      recall: () => written,
      digest: () => '',
      clear: () => undefined,
      reset: () => undefined,
      compactToTokenBudget: () => ({ compactedMessages: 0, estimatedTokens: 0 })
    }
    return { memory, written }
  }

  it('a crash mid-tool-batch resumes with the sealed tool_result, not a dangling tool_use', async () => {
    const { memory } = replayMemory()
    // Snapshot the message array handed to the provider on each call.
    const seen: ChatMessage[][] = []
    let call = 0
    const provider: IProviderService = {
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000,
      stream: async function* (messages: ChatMessage[]) {
        seen.push(messages.map((m) => ({ ...m })))
        const n = call++
        if (n === 0) {
          // A side-effecting tool call; the batch crashes before it can complete.
          yield { type: 'tool_use', toolId: 'call_1', toolName: 'write_file' }
          yield { type: 'tool_input', toolId: 'call_1', inputJson: '{"path":"a.ts","content":"x"}' }
          yield { type: 'stop' }
        } else {
          yield { type: 'text', text: 'recovered' }
          yield { type: 'stop' }
        }
      }
    } as unknown as IProviderService

    // `isParallelSafe` throws → the crash lands INSIDE the tool batch, i.e. AFTER
    // the assistant tool_use turn is pushed/persisted but BEFORE the results turn:
    // the exact window that leaves the in-memory `messages` unbalanced.
    const tools = {
      listFor: () => [],
      has: () => true,
      execute: async () => ({ text: 'must not run' }),
      isParallelSafe: () => { throw new Error('boom: crash inside the tool batch') }
    } as unknown as IToolRegistry

    const orch = new Orchestrator(provider, tools, new EventBus(), undefined, memory)
    await orch.run({ taskId: 'r1', workspace: 'assistant', prompt: 'edit a.ts', signal: new AbortController().signal })

    // Turn 1 (the crash) + one resume attempt.
    expect(seen.length).toBeGreaterThanOrEqual(2)
    const resumeReq = seen[seen.length - 1]!
    // The whole point: the resumed request is BALANCED — the seal was carried in.
    assertBalanced(resumeReq)
    const assistant = resumeReq.find((m) => m.role === 'assistant' && m.toolUses?.some((t) => t.id === 'call_1'))
    expect(assistant, 'resume must still know it called the tool').toBeDefined()
    const sealed = resumeReq.find((m) => m.role === 'user' && m.toolResults?.some((r) => r.toolUseId === 'call_1'))
    expect(sealed, 'resume must carry the sealed tool_result, not a dangling tool_use').toBeDefined()
    // Before the fix the resume reused the unbalanced closure, so the request
    // ENDED on the assistant tool_use with no answer — assertBalanced would throw.
    const last = resumeReq[resumeReq.length - 1]!
    expect(last.role === 'assistant' && (last.toolUses?.length ?? 0) > 0).toBe(false)
  })

  it('a memory-less run is unaffected (keeps reusing its only record)', async () => {
    // With no memory service, `rebuildMessages()` would collapse to just the
    // prompt, so the fix is guarded off — the run must still complete normally.
    const seen: ChatMessage[][] = []
    let call = 0
    const provider: IProviderService = {
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000,
      stream: async function* (messages: ChatMessage[]) {
        seen.push(messages.map((m) => ({ ...m })))
        const n = call++
        if (n === 0) { yield { type: 'text', text: '' }; yield { type: 'error', message: '503 upstream, temporarily unavailable' } }
        else { yield { type: 'text', text: 'ok' }; yield { type: 'stop' } }
      }
    } as unknown as IProviderService
    const orch = new Orchestrator(provider, noTools(), new EventBus())
    await orch.run({ taskId: 'r2', workspace: 'assistant', prompt: 'go', signal: new AbortController().signal })
    // It recovered (model_error is recoverable) and produced a second call without
    // a memory service to rebuild from — i.e. the guard held and nothing threw.
    expect(seen.length).toBeGreaterThanOrEqual(2)
  })
})

describe('per-task loop + token ceilings (Wave 3.3)', () => {
  it('does not grant a fresh token budget on auto-resume', async () => {
    // Every turn blows the 2M budget, so the run stops with `context_exhausted`,
    // which the auto-resume driver treats as recoverable. With a PER-ATTEMPT
    // budget it would resume and re-stream; with a per-TASK budget the ceiling is
    // already spent, so it must stop instead of spending the resume allowance.
    const { provider, calls } = scriptedProvider([
      [
        { type: 'usage', usage: { inputTokens: 2_500_000, outputTokens: 0 } },
        { type: 'tool_use', toolId: 'c', toolName: 'read_file' },
        { type: 'tool_input', toolId: 'c', inputJson: '{}' },
        { type: 'stop' }
      ]
    ])
    const bus = new EventBus()
    const notices: string[] = []
    bus.on('agent:event', (e: unknown) => {
      const ev = e as { type: string; text?: string }
      if (ev.type === 'notice' && ev.text) notices.push(ev.text)
    })
    const orch = new Orchestrator(provider, noTools(), bus)
    await orch.run({ taskId: 't5', workspace: 'assistant', prompt: 'go', signal: new AbortController().signal })

    // Exactly one provider turn: the budget is spent, so there is nothing to
    // resume INTO. Previously each resume reset the budget and streamed again.
    expect(calls()).toBe(1)
    expect(notices.some((n) => /token budget is spent/i.test(n))).toBe(true)
    // And it did NOT actually attempt a recovery pass.
    expect(notices.some((n) => /^Recovering after/.test(n))).toBe(false)
  })
})

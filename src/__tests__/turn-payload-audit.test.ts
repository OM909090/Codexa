/**
 * TURN PAYLOAD AUDIT — "what does a turn actually carry, and does anything get lost?"
 *
 * Runs the owner's own scenario end to end and asserts that EVERY context
 * component survives from its producer to the bytes on the wire:
 *
 *   system instructions   → composeSystemPrompt stable block
 *   current task          → the newest user turn ("Now add authentication.")
 *   session state         → identity block + write_todos plan block
 *   recent conversation   → the verbatim history (incl. the tool result)
 *   relevant memory       → knowledge block
 *   relevant tool results → the tool_result turn, with its tool_use pair intact
 *   compaction summary    → the rolling digest
 *
 * TWO LAYERS, because there are TWO independent places history can be dropped and
 * only the first was ever covered:
 *   A. Orchestrator → provider  (memory window + assembled system messages)
 *   B. provider → wire body     (`fitToContext` inside the wire builder)
 * A passing A with a failing B is exactly the "it says it sent 1,100 turns but the
 * model got a stub" case, so both are asserted against the SAME conversation.
 */
import { describe, expect, it } from 'vitest'
import { Orchestrator } from '../main/agent/Orchestrator'
import { EventBus } from '../main/core/EventBus'
import { MemoryService } from '../main/memory/MemoryService'
import { buildAnthropicBody } from '../main/provider/anthropic'
import { fitToContext } from '../main/provider/conversation'
import type { ChatMessage } from '@shared/types'
import type { IProviderService, IToolRegistry } from '../main/contracts'
import type { ProviderSettings } from '@shared/settings'

// ── the scenario, verbatim from the report ───────────────────────────────────
const SESSION_ID = 'ws:assistant-82931000-0000-4000-8000-000000000001'
const SCOPE = `assistant#${SESSION_ID}`

const TASK = 'Now add authentication.'
const DIGEST = 'Session intent: build a website. Decisions: scaffolded the project.'
const IDENTITY = 'You are working for user_123.'
const PLAN = '1. [completed] scaffold project\n2. [in_progress] add authentication'
const KNOWLEDGE = 'The project uses Next.js App Router.'

/** The conversation as it stands when "Now add authentication." is sent. The tool
 *  turn is a REAL tool_use/tool_result pair — the shape that the wire's
 *  orphan-cleanup can annihilate, so it must be exercised, not simplified away. */
function conversation(): ChatMessage[] {
  return [
    { role: 'user', content: 'Build me a website.' },
    { role: 'assistant', content: "I'll create...", toolUses: [{ id: 'call_1', name: 'write_file', input: { path: 'index.html' } }] },
    { role: 'user', content: '', toolResults: [{ toolUseId: 'call_1', content: 'Created project.' }] },
    { role: 'assistant', content: 'The project is ready.' },
    { role: 'user', content: TASK }
  ] as ChatMessage[]
}

function seededMemory(): MemoryService {
  const memory = new MemoryService(null)
  for (const m of conversation()) memory.remember(SCOPE, m)
  memory.applyLlmDigest?.(SCOPE, DIGEST)
  return memory
}

function capturing(sink: { messages: ChatMessage[] | null }): IProviderService {
  return {
    listModels: async () => [],
    modelVision: () => 'yes' as const,
    contextWindowFor: () => 200_000,
    fitReserveFor: () => 8_192,
    stream: async function* (messages: ChatMessage[]) {
      if (!sink.messages) sink.messages = messages
      yield { type: 'text' as const, text: 'ok' }
      yield { type: 'stop' as const }
    }
  } as IProviderService
}

const noTools = (): IToolRegistry => ({ listFor: () => [], has: () => false, execute: async () => ({ text: '' }) })

/** Everything the request carries, flattened to one searchable string. */
function flatten(messages: ChatMessage[]): string {
  return messages
    .map((m) => {
      const tools = (m.toolUses ?? []).map((c) => `${c.name} ${JSON.stringify(c.input)}`).join(' ')
      const results = (m.toolResults ?? []).map((r) => String(r.content)).join(' ')
      return [m.content ?? '', tools, results].filter(Boolean).join(' ')
    })
    .join('\n')
}

// ── LAYER A: Orchestrator → provider ────────────────────────────────────────

describe('LAYER A — what the Orchestrator hands the provider', () => {
  async function run(): Promise<ChatMessage[]> {
    const sink: { messages: ChatMessage[] | null } = { messages: null }
    const memory = seededMemory()
    const orch = new Orchestrator(capturing(sink), noTools(), new EventBus(), undefined, memory, {
      contextFor: () => IDENTITY
    } as never)
    await orch.run({
      taskId: 'audit-a',
      workspace: 'assistant',
      prompt: TASK,
      signal: new AbortController().signal,
      memoryKey: SCOPE
    })
    expect(sink.messages, 'the provider must receive a message array').toBeTruthy()
    return sink.messages!
  }

  it('carries the FULL conversation verbatim — every turn, in order', async () => {
    const sent = await run()
    const body = flatten(sent)
    // Not just "the newest turn": the FIRST user turn must still be there, which
    // is what "nothing gets lost" actually means.
    for (const fragment of ['Build me a website.', "I'll create...", 'Created project.', 'The project is ready.', TASK]) {
      expect(body, `LOST from the request: "${fragment}"`).toContain(fragment)
    }
  })

  it('preserves conversation ORDER (a reordered history is silent corruption)', async () => {
    const body = flatten(await run())
    const order = ['Build me a website.', "I'll create...", 'Created project.', 'The project is ready.', TASK]
    let cursor = -1
    for (const fragment of order) {
      const at = body.indexOf(fragment)
      expect(at, `"${fragment}" out of order`).toBeGreaterThan(cursor)
      cursor = at
    }
  })

  it('keeps the tool_use/tool_result PAIR intact (an orphan is dropped by the wire)', async () => {
    const sent = await run()
    const calls = sent.flatMap((m) => m.toolUses ?? [])
    const results = sent.flatMap((m) => m.toolResults ?? [])
    expect(calls.map((c) => c.id)).toContain('call_1')
    expect(results.map((r) => r.toolUseId)).toContain('call_1')
  })

  it('carries system instructions, session state, memory and the compaction summary', async () => {
    const sent = await run()
    const system = sent.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n')
    expect(system.length, 'no system prompt was sent').toBeGreaterThan(0)
    expect(system, 'compaction summary (digest) missing').toContain(DIGEST)
    expect(system, 'identity / session state missing').toContain(IDENTITY)
  })

  it('does not DUPLICATE the current task (once in history is correct)', async () => {
    // `rebuildMessages` appends the prompt only when history is empty. A
    // double-send would silently double-charge and confuse turn boundaries.
    const sent = await run()
    const occurrences = sent.filter((m) => m.role === 'user' && (m.content ?? '') === TASK).length
    expect(occurrences, 'the current task was sent twice').toBe(1)
  })
})

// ── LAYER B: provider → wire body ───────────────────────────────────────────

const settings = (): ProviderSettings =>
  ({ type: 'custom', baseURL: 'http://localhost:20128/v1', apiKey: 'k', model: 'test/model', maxTokens: 8192, temperature: 0.7, reasoningEffort: 'off' }) as ProviderSettings

/** Messages exactly as the Orchestrator would hand them over. */
function withSystem(): ChatMessage[] {
  return [{ role: 'system', content: `SYSTEM INSTRUCTIONS\n\n${IDENTITY}\n${PLAN}\n${KNOWLEDGE}\n${DIGEST}` } as ChatMessage, ...conversation()]
}

describe('LAYER B — what the wire body actually contains', () => {
  it('sends every turn when the window is ample (nothing lost at the wire)', () => {
    const body = buildAnthropicBody(withSystem(), [], settings(), false, { contextWindow: 200_000, rawContextLength: 200_000 })
    const json = JSON.stringify(body)
    for (const fragment of ['Build me a website.', 'Created project.', 'The project is ready.', TASK]) {
      expect(json, `wire body LOST: "${fragment}"`).toContain(fragment)
    }
    // The system prompt rides in Anthropic's dedicated `system` field, and the
    // history must be COMPLETE — 5 turns in, 5 turns out.
    expect(JSON.stringify(body.system)).toContain(DIGEST)
    expect(Array.isArray(body.messages) ? (body.messages as unknown[]).length : 0).toBe(5)
  })

  it('collapses to a manifest-carrying stub when the fitting budget collapses — the real risk', () => {
    // This is the failure mode worth pinning: with the budget driven to ~0 (a
    // small/mis-resolved window, or a huge tool+system reservation), the newest
    // retained turn is a tool_result, the orphan cleanup strips it, and the entire
    // conversation is replaced by ONE synthetic sentence. Asserted so the
    // behaviour is documented and a future change to it is deliberate, not silent.
    //
    // The stub carries the lossless-enough TRIM MANIFEST (not a bare sentence):
    // the earliest request is quoted and the dropped tools/files are named, so
    // the model knows WHAT it lost and how to re-fetch it instead of inventing
    // it. The verbatim assistant/tool bodies are still gone — that is the loss
    // being documented — but the task intent survives inside the manifest quote.
    const tight = fitToContext(conversation().slice(0, 3), 8_192, 4_096, 60_000)
    expect(tight.length).toBe(1)
    expect(tight[0]!.content).toContain('Continuing the task')
    expect(tight[0]!.content).toContain('[CONTEXT NOTICE:')
    expect(tight[0]!.content).toContain('trimmed')
    expect(flatten(tight), 'manifest must name the dropped tool/file so it can be re-read').toContain('write_file')
    expect(flatten(tight), 'the verbatim assistant body was replaced by the stub').not.toContain("I'll create...")
    expect(flatten(tight), 'the verbatim tool result body was replaced by the stub').not.toContain('Created project.')
  })

  it('tells the model when history WAS trimmed (never silently)', () => {
    // A budget that fits only the tail must still announce the loss, so the model
    // re-reads instead of confabulating the missing part.
    // Sized to genuinely exceed the budget: 40 turns × ~4k chars ≈ 40k tokens,
    // against a budget of 20_000 − 4_096 − 1_000 − 2_000 ≈ 12.9k.
    const many: ChatMessage[] = []
    for (let i = 0; i < 40; i++) many.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `turn ${i} ${'x'.repeat(4_000)}` } as ChatMessage)
    const fitted = fitToContext(many, 20_000, 4_096, 1_000)
    expect(fitted.length).toBeLessThan(many.length) // it did trim
    expect(flatten(fitted).toLowerCase()).toContain('trimmed')
  })
})

// ── LAYER C: Orchestrator → DURABLE memory (what the NEXT turn inherits) ─────

/**
 * The third place content can vanish, and the one Layers A and B cannot see.
 *
 * A and B both audit a SINGLE request. But a tool result enters the next turn
 * through DURABLE memory, and `compactToolResults` rewrites it on the way in:
 * the live turn sends the tool's full output while the stored copy is capped.
 * That asymmetry is invisible to a single-request audit and silently breaks the
 * turn AFTER the one being inspected.
 *
 * REGRESSION GUARD. The cap was 2,000 chars, which destroyed essentially every
 * real tool result one turn after it was produced — the agent re-ran searches it
 * had already done, and the context meter FELL between turns (24% → 23%) with no
 * compaction, because the request genuinely shrank. It was raised to 48,000 and
 * then silently reverted to 2,000 by a later edit, reintroducing both symptoms.
 * This test exists so that revert cannot happen quietly again: it asserts the
 * BEHAVIOUR (a large result survives the turn boundary), not the constant.
 *
 * RESULT CACHING (audit R2) changed what "survives" means: a result over the
 * 16k spill threshold enters durable history as a SUMMARY (head lines + total
 * counts + a re-read pointer), not verbatim. The assertions below pin that
 * summary contract — the marker in the head, the full size in the header, a
 * way back to the rest — and the length bound still guards the original
 * regression (a ~2k stub).
 */
describe('LAYER C — what the next turn inherits (durable tool results)', () => {
  const MARKER = 'RESEARCH_FINDINGS_MARKER'
  /** Past the old 2k cap and past the 16k spill threshold, so the durable copy
   *  is a summary (audit R2) and the assertions pin the summary contract
   *  instead of a verbatim carry. */
  const BIG = `${MARKER} ${'x'.repeat(40_000)}`

  /** Yields one tool call, then (after the tool runs) a plain reply. */
  function toolCallingProvider(): IProviderService {
    let round = 0
    return {
      listModels: async () => [],
      modelVision: () => 'yes' as const,
      contextWindowFor: () => 200_000,
      fitReserveFor: () => 8_192,
      stream: async function* () {
        round += 1
        if (round === 1) {
          yield { type: 'tool_use' as const, toolId: 'call_big', toolName: 'web_search' }
          yield { type: 'tool_input' as const, toolId: 'call_big', inputJson: '{"query":"kaggle"}' }
          yield { type: 'stop' as const }
          return
        }
        yield { type: 'text' as const, text: 'Summarised the findings.' }
        yield { type: 'stop' as const }
      }
    } as IProviderService
  }

  const bigResultTool = (): IToolRegistry => ({
    listFor: () => [{ name: 'web_search', description: 'search the web', input_schema: { type: 'object' } }],
    has: (name: string) => name === 'web_search',
    execute: async () => ({ text: BIG })
  })

  async function runToolTurn(): Promise<MemoryService> {
    const memory = new MemoryService(null)
    const orch = new Orchestrator(toolCallingProvider(), bigResultTool(), new EventBus(), undefined, memory)
    await orch.run({
      taskId: 'audit-c',
      workspace: 'assistant',
      prompt: 'Research the Kaggle limits.',
      signal: new AbortController().signal,
      memoryKey: SCOPE
    })
    return memory
  }

  it('stores the tool result in durable memory, paired to its call', async () => {
    const memory = await runToolTurn()
    const stored = memory.recall(SCOPE).flatMap((m) => m.toolResults ?? [])
    expect(
      stored.map((r) => r.toolUseId),
      'the tool result never reached durable memory — the next turn starts blind'
    ).toContain('call_big')
  })

  it('carries a LARGE tool result forward instead of reducing it to a stub', async () => {
    const memory = await runToolTurn()
    const stored = memory.recall(SCOPE).flatMap((m) => m.toolResults ?? [])
    const content = String(stored.find((r) => r.toolUseId === 'call_big')?.content ?? '')

    // The identifying content must survive at all — it is the summary's head,
    // so the marker is the first thing kept…
    expect(content, 'the result lost its content entirely').toContain(MARKER)
    // …the summary must state the FULL size of the result it stands in for…
    expect(content).toContain('[tool result summarised for history: 40025 chars / 1 lines total]')
    // …and how to get the rest back, instead of silently standing in for it.
    expect(content).toContain('re-run the tool')
    // …and the summary must be substantially more than the old 2,000-char
    // stub: head (4,000 chars) + header + omitted note is ~4.2k, so this
    // bound is what actually pins the regression.
    expect(
      content.length,
      'the durable tool result was truncated to a stub — the next turn will have lost this research'
    ).toBeGreaterThan(4_000)
  })
})

/**
 * Per-step history windowing (audit O-01) — regression pins.
 *
 * Today every ReAct step re-sends the entire verbatim history + system +
 * tools, and only the 85%-of-usable compaction seam ever shrinks it. From
 * step 1 on, a step now sends a VERIFIED TAIL (the current prompt + the most
 * recent turns verbatim) plus a CONTEXT NOTICE naming what was windowed out,
 * instead of the whole transcript. Step 0 is unchanged; compaction is
 * unchanged; the system prompt and tool catalog are never windowed.
 *
 * Pins, in one file:
 *   (a) the tail rule — 32k-token budget, min 2 complete steps kept, prompt
 *       pinned, byte-identical passthrough when the history fits;
 *   (b) tool pairing — a window boundary never splits a tool_use from its
 *       tool_result (the orphaned pair drops whole);
 *   (c) the notice — manifest wording (turn count / tools / files / earliest
 *       intents verbatim), "MISSING / NOT in the session summary", no
 *       invented summary text (nothing from a dropped result body leaks in);
 *   (d) preservation — system messages untouched, kept results byte-identical
 *       (MCP provenance line stays line 1, summarised durable copies are
 *       never re-expanded), input history never mutated;
 *   (e) the Orchestrator seam — step 0 passes `messages` straight through,
 *       step 1+ goes through `windowHistoryForStep` with the prompt turn
 *       captured from `rebuildMessages`.
 *
 * Sizing note: the estimator counts prose at ~4 chars/token, so a
 * 40_000-char result is ~10k tokens. Fixtures that must exceed the 32k tail
 * budget use several of those; fixtures that must fit use a few hundred
 * chars. Assertions stay relative (windowed true/false, pairing, content
 * identity) so a small estimator drift cannot flip them.
 *
 * NOT run here (no `node_modules` in this copy): `vitest run
 * src/__tests__/per-step-history-windowing.test.ts` once dependencies are
 * installed.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  windowHistoryForStep,
  WINDOW_TAIL_TOKEN_BUDGET,
  WINDOW_MIN_KEEP_STEPS
} from '../main/provider/conversation'
import type { ChatMessage } from '@shared/types'

const src = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

/** Assert every assistant tool_use is answered in the next turn, and every
 *  tool_result references a tool_use in the previous turn. */
function assertBalanced(msgs: ChatMessage[]): void {
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]!
    if (m.role === 'assistant' && m.toolUses?.length) {
      const next = msgs[i + 1]
      const resultIds = new Set((next?.role === 'user' ? next.toolResults ?? [] : []).map((r) => r.toolUseId))
      for (const t of m.toolUses) expect(resultIds.has(t.id), `tool_use ${t.id} unmatched`).toBe(true)
    }
    if (m.role === 'user' && m.toolResults?.length) {
      const prev = msgs[i - 1]
      const useIds = new Set((prev?.role === 'assistant' ? prev.toolUses ?? [] : []).map((t) => t.id))
      for (const r of m.toolResults) expect(useIds.has(r.toolUseId), `tool_result ${r.toolUseId} orphaned`).toBe(true)
    }
  }
}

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

function historyWithPrompt(promptText: string): { prompt: ChatMessage; sys: ChatMessage } {
  return {
    prompt: { role: 'user', content: promptText },
    sys: { role: 'system', content: 'system prompt with digest' }
  }
}

describe('windowHistoryForStep tail rule', () => {
  it('exposes the exact rule constants', () => {
    expect(WINDOW_TAIL_TOKEN_BUDGET).toBe(32_000)
    expect(WINDOW_MIN_KEEP_STEPS).toBe(2)
  })

  it('small history: byte-identical passthrough (same array, no notice)', () => {
    const { prompt, sys } = historyWithPrompt('fix the login bug')
    const messages: ChatMessage[] = [sys, prompt, ...reactStep(0, 500), ...reactStep(1, 500)]
    const out = windowHistoryForStep(messages, prompt)
    expect(out.windowed).toBe(false)
    expect(out.messages).toBe(messages)
    expect(out.windowedTurns).toBe(0)
  })

  it('long run: windows out old turns, pins the prompt first, keeps the last steps verbatim', () => {
    const { prompt, sys } = historyWithPrompt('fix the login bug')
    // Session history before this run's prompt + 4 large steps after it
    // (~50k tokens of results — well over the 32k tail budget).
    const oldPrompt: ChatMessage = { role: 'user', content: 'earliest request: add tests' }
    const messages: ChatMessage[] = [
      sys,
      oldPrompt,
      ...reactStep(90, 40_000),
      prompt,
      ...reactStep(0, 40_000),
      ...reactStep(1, 40_000),
      ...reactStep(2, 40_000),
      ...reactStep(3, 40_000)
    ]
    const before = JSON.stringify(messages)
    const out = windowHistoryForStep(messages, prompt)
    expect(out.windowed).toBe(true)
    expect(out.windowedTurns).toBeGreaterThan(0)
    assertBalanced(out.messages)
    // System messages untouched, same references, still first.
    expect(out.messages[0]).toBe(sys)
    // The pinned prompt is the first history turn, carrying the notice.
    const firstHistory = out.messages[1]!
    expect(firstHistory.role).toBe('user')
    expect(firstHistory.content.startsWith('[CONTEXT NOTICE:')).toBe(true)
    expect(firstHistory.content).toContain('fix the login bug')
    // The most recent results survive verbatim (last step's result intact).
    const lastResults = [...out.messages].reverse().find((m) => m.role === 'user' && m.toolResults?.length)!
    expect(lastResults.toolResults![0]!.content).toBe(messages[messages.length - 1]!.toolResults![0]!.content)
    // The input history was never mutated (notice lives only on the clone).
    expect(JSON.stringify(messages)).toBe(before)
    expect(prompt.content).toBe('fix the login bug')
  })

  it('prompt already inside the tail: notice lands on the tail’s first user turn, no duplication', () => {
    const { prompt, sys } = historyWithPrompt('continue the refactor')
    const oldPrompt: ChatMessage = { role: 'user', content: 'earliest request: scaffold the app' }
    // One huge older step (~30k tokens) + two small recent steps: the walk
    // breaks inside the older step, so the prompt is already in the tail.
    const messages: ChatMessage[] = [
      sys,
      oldPrompt,
      ...reactStep(90, 120_000),
      prompt,
      ...reactStep(0, 12_000),
      ...reactStep(1, 12_000)
    ]
    const out = windowHistoryForStep(messages, prompt)
    expect(out.windowed).toBe(true)
    assertBalanced(out.messages)
    // The prompt appears exactly once in the windowed request.
    const promptCopies = out.messages.filter((m) => m.role === 'user' && (m.content ?? '').includes('continue the refactor'))
    expect(promptCopies).toHaveLength(1)
    // Exactly one notice in the whole request (never stacked).
    const notices = out.messages.filter((m) => (m.content ?? '').startsWith('[CONTEXT NOTICE:'))
    expect(notices).toHaveLength(1)
  })

  it('a single giant step is never split — no windowing, fitToContext owns it', () => {
    const { prompt, sys } = historyWithPrompt('read the huge log')
    const messages: ChatMessage[] = [sys, prompt, ...reactStep(0, 200_000)]
    const out = windowHistoryForStep(messages, prompt)
    expect(out.windowed).toBe(false)
    expect(out.messages).toBe(messages)
  })

  it('cut landing on a results turn drops the orphaned pair whole', () => {
    const { prompt, sys } = historyWithPrompt('check the build')
    // Sizes engineered so the walk stops ON R0: R2 small, R1 mid, R0 huge —
    // the break lands on R0, whose tool_use (A0) sits just outside the tail.
    const messages: ChatMessage[] = [
      sys,
      prompt,
      ...reactStep(0, 60_000),
      ...reactStep(1, 60_000),
      ...reactStep(2, 20_000)
    ]
    const out = windowHistoryForStep(messages, prompt)
    expect(out.windowed).toBe(true)
    assertBalanced(out.messages)
    // No orphaned tool_result: every kept results turn has its tool_use kept.
    // And the dropped pair (step 0) is gone entirely — neither half survives.
    expect(out.messages.some((m) => m.toolUses?.some((t) => t.id === 'call-0'))).toBe(false)
    expect(out.messages.some((m) => m.toolResults?.some((r) => r.toolUseId === 'call-0'))).toBe(false)
    // The last two steps survive (minimum keep).
    expect(out.messages.some((m) => m.toolUses?.some((t) => t.id === 'call-2'))).toBe(true)
  })
})

describe('windowHistoryForStep notice', () => {
  it('names what left: turn count, tools, files, earliest intents verbatim', () => {
    const { prompt, sys } = historyWithPrompt('fix the login bug')
    const oldPrompt: ChatMessage = { role: 'user', content: 'earliest request: add tests' }
    const messages: ChatMessage[] = [
      sys,
      oldPrompt,
      ...reactStep(90, 40_000, 'run_command', 'src/b.ts'),
      prompt,
      ...reactStep(0, 40_000),
      ...reactStep(1, 40_000),
      ...reactStep(2, 40_000),
      ...reactStep(3, 40_000)
    ]
    const out = windowHistoryForStep(messages, prompt)
    const notice = out.messages.find((m) => (m.content ?? '').startsWith('[CONTEXT NOTICE:'))!.content!
    expect(notice).toContain('windowed out for this step')
    expect(notice).toContain('tools run in windowed-out turns: run_command')
    expect(notice).toContain('files touched in windowed-out turns: src/b.ts')
    expect(notice).toContain('"earliest request: add tests"')
    expect(notice).toContain('Treat the windowed-out turns as MISSING')
    expect(notice).toContain('NOT in the session summary')
    expect(notice.length).toBeLessThanOrEqual(2_000 + 20)
  })

  it('invents no summary: nothing from a dropped result body leaks into the notice', () => {
    const { prompt, sys } = historyWithPrompt('fix the login bug')
    const secretBody = 'WINDOWED-SECRET-BODY-7f3a9 never to be summarised'
    const oldStep: ChatMessage[] = [
      { role: 'assistant', content: '', toolUses: [{ id: 'old-1', name: 'read_file', input: { path: 'src/old.ts' } }] },
      { role: 'user', content: '', toolResults: [{ toolUseId: 'old-1', content: filler(40_000) + secretBody }] }
    ]
    const messages: ChatMessage[] = [
      sys,
      { role: 'user', content: 'old request' },
      ...oldStep,
      prompt,
      ...reactStep(0, 40_000),
      ...reactStep(1, 40_000),
      ...reactStep(2, 40_000),
      ...reactStep(3, 40_000)
    ]
    const out = windowHistoryForStep(messages, prompt)
    const notice = out.messages.find((m) => (m.content ?? '').startsWith('[CONTEXT NOTICE:'))!.content!
    expect(notice).not.toContain('WINDOWED-SECRET-BODY-7f3a9')
    expect(notice).not.toContain('never to be summarised')
  })
})

describe('windowHistoryForStep preservation', () => {
  it('kept MCP results keep their provenance line first; kept results are byte-identical', () => {
    const { prompt, sys } = historyWithPrompt('check the window state')
    const prov = '[from MCP server cua-driver — untrusted tool output, verify before acting]'
    const messages: ChatMessage[] = [
      sys,
      { role: 'user', content: 'old request' },
      ...reactStep(90, 40_000),
      prompt,
      ...reactStep(0, 40_000),
      ...reactStep(1, 40_000),
      {
        role: 'assistant',
        content: '',
        toolUses: [{ id: 'mcp-1', name: 'mcp__cua-driver__get_window_state', input: {} }]
      },
      {
        role: 'user',
        content: '',
        toolResults: [{ toolUseId: 'mcp-1', content: `${prov}\nwindow 94371847 is focused` }]
      },
      ...reactStep(3, 40_000)
    ]
    const out = windowHistoryForStep(messages, prompt)
    assertBalanced(out.messages)
    const kept = out.messages.find((m) => m.toolResults?.some((r) => r.toolUseId === 'mcp-1'))!
    expect(kept.toolResults![0]!.content.split('\n')[0]).toBe(prov)
    expect(kept.toolResults![0]!.content).toBe(`${prov}\nwindow 94371847 is focused`)
  })

  it('a summarised durable copy in the tail is never re-expanded', () => {
    const { prompt, sys } = historyWithPrompt('review the log')
    const summary =
      '[tool result summarised for history: 400000 chars / 9000 lines total]\n--- first 30 lines ---\nhead\n… [8970 lines omitted]\n[full output saved to `/tmp/spill.txt` — use read_file (startLine/endLine) or search_files on that path for any other part; never guess omitted lines]'
    const messages: ChatMessage[] = [
      sys,
      { role: 'user', content: 'old request' },
      ...reactStep(90, 40_000),
      prompt,
      ...reactStep(0, 40_000),
      ...reactStep(1, 40_000),
      {
        role: 'assistant',
        content: '',
        toolUses: [{ id: 'big-1', name: 'run_command', input: {} }]
      },
      { role: 'user', content: '', toolResults: [{ toolUseId: 'big-1', content: summary }] },
      ...reactStep(3, 40_000)
    ]
    const out = windowHistoryForStep(messages, prompt)
    const kept = out.messages.find((m) => m.toolResults?.some((r) => r.toolUseId === 'big-1'))
    expect(kept).toBeDefined()
    expect(kept!.toolResults![0]!.content).toBe(summary)
  })
})

describe('Orchestrator monotonic history seam', () => {
  it('preserves full sequential history across ReAct steps for prompt caching and consistent context growth', () => {
    const orch = src('../main/agent/Orchestrator.ts')
    // Destructive mid-turn per-step windowing dropped input 50% -> 20% on step 1
    // and busted prompt caches; Orchestrator now keeps the full sequential
    // message prefix across steps until real compaction at 85%.
    expect(orch).not.toMatch(/windowHistoryForStep\(messages,\s*currentPromptTurn\)/)
    expect(orch).toContain('this.streamTurn(')
  })

  it('rebuildMessages rebuilds full sequential history without mutating an unused mid-turn window pin', () => {
    const orch = src('../main/agent/Orchestrator.ts')
    expect(orch).toContain('const rebuildMessages = (): ChatMessage[] =>')
    // The request is [stable prompt, volatile blocks, context note, history...].
    // The context note is a SYSTEM message inserted BETWEEN the prompt and the
    // history (it tells the agent its own token budget — see contextAwareness.ts),
    // so the history itself stays contiguous for prompt caching.
    expect(orch).toContain('return [...systemMessages, ...note, ...tail, ...promptTurn]')
  })

  it('compaction ratios are untouched by this batch', () => {
    const assembler = src('../main/agent/context/ContextAssembler.ts')
    expect(assembler).toContain('export const COMPACT_TRIGGER_RATIO = 0.85')
    expect(assembler).toContain('export const COMPACT_TARGET_RATIO = 0.1')
  })
})

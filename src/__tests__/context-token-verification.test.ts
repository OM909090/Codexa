/**
 * RUNTIME VERIFICATION (headless-faithful): context-window resolution + token
 * consumption bounding on recursive multi-call tool tasks, for EVERY workspace.
 *
 * Why this and not the GUI: with no provider API key/network the Electron app's
 * `/models` returns nothing (contextWindowFor → 128k fallback) and NO real token
 * consumption occurs (there is no provider to call), so clicking the UI measures
 * nothing. Instead this drives the SAME production code paths the app uses:
 *   • the real ProviderService registry warm (`listModels`) + `contextWindowFor`
 *     / `capabilitiesFor` (default "auto" model resolution) — exactly what the
 *     assistant workspace shows by default;
 *   • the real per-workspace system prompt (`composeSystemPrompt`);
 *   • the real per-call request builder `buildBody` → `fitToContext`, which is
 *     the authoritative cap on what is SENT to the provider each turn.
 *
 * The core question — "does a recursive tool task over-consume context as the
 * conversation grows?" — is answered by measuring the input the app would send
 * on each of many recursive tool-call turns and confirming it PLATEAUS (bounded
 * by the model window) instead of growing without limit.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ProviderService } from '../main/provider/ProviderService'
import { composeSystemPrompt } from '../main/agent/Orchestrator'
import { defaultSettings } from '../shared/settings'
import { WORKSPACE_IDS, type ChatMessage, type WorkspaceId } from '@shared/types'
import type { ProviderSettings } from '@shared/settings'
import type { IConfigService } from '../main/contracts'

const DEFAULT_CONTEXT_WINDOW = 200_000

/**
 * Realistic OpenRouter-shaped `/models` registry. The largest context window is
 * the one the "auto/unset" default resolves to (resolveDefaultModel picks the
 * most context-capable), so this is the window the assistant workspace uses by
 * default. Kept at 300k (distinct from the 200k default fallback) so the fit
 * budget is exercised within a manageable number of recursive rounds.
 */
const MODELS = [
  { id: 'meta/llama-3.1-8b', context_length: 8_192, architecture: { input_modalities: ['text'] } },
  { id: 'openai/gpt-4o', context_length: 128_000, architecture: { input_modalities: ['text', 'image'] } },
  { id: 'anthropic/claude-sonnet', context_length: 300_000, architecture: { input_modalities: ['text', 'image'] } }
]
const EXPECTED_DEFAULT_MODEL = 'anthropic/claude-sonnet' // largest context_length
const EXPECTED_DEFAULT_WINDOW = 300_000

/** Config stub: an api key (so listModels/stream don't short-circuit), the
 *  empty "auto" model (so the DEFAULT resolution path runs), OpenRouter base
 *  (→ Anthropic wire format), and the concurrency semaphore disabled. */
function stubConfig(model = ''): IConfigService {
  const base = defaultSettings()
  const settings = {
    ...base,
    provider: { ...base.provider, baseURL: 'https://openrouter.ai/api/v1', apiKey: 'test-key', model },
    limits: { ...base.limits, providerMaxConcurrent: 0 }
  }
  return {
    get: () => settings,
    redacted: () => settings,
    save: () => settings,
    lastChange: () => null
  } as unknown as IConfigService
}

type BuildBody = (
  messages: ChatMessage[],
  tools: unknown[],
  p: ProviderSettings,
  stripImages: boolean
) => Record<string, unknown>

function buildBodyOf(svc: ProviderService): BuildBody {
  return (svc as unknown as { buildBody: BuildBody }).buildBody.bind(svc) as BuildBody
}

/** ~4 chars/token — the SAME heuristic ProviderService.estimateTokens uses, so
 *  our measurement matches how the app itself accounts for context. */
function toTokens(chars: number): number {
  return Math.ceil(chars / 4)
}

/** Estimated input tokens of a built request body (system blocks + messages) —
 *  i.e. what the app would actually send to the provider on this turn. */
function bodyInputTokens(body: Record<string, unknown>): number {
  const sysChars = typeof body.system === 'string' ? body.system.length : JSON.stringify(body.system ?? '').length
  const msgChars = JSON.stringify(body.messages ?? []).length
  return toTokens(sysChars + msgChars)
}

/** A representative built-in tool set (~24 tools) so the tool-schema token
 *  reservation in buildBody is realistic. */
function representativeTools(): unknown[] {
  const names = [
    'read_file', 'read_files', 'write_file', 'edit_file', 'list_dir', 'run_command',
    'search_workspace', 'parallel_web_search', 'web_extract', 'browser_navigate',
    'browser_snapshot', 'browser_extract_text', 'browser_click_ref', 'browser_fill',
    'desktop_screenshot', 'desktop_click', 'desktop_key', 'remember', 'forget',
    'write_todos', 'spawn_subagents', 'run_swarm', 'read_artifact', 'write_artifact'
  ]
  return names.map((name) => ({
    type: 'function',
    function: {
      name,
      description: `Tool ${name}. ${'Detailed description of behavior, arguments, and safety notes. '.repeat(3)}`,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'A filesystem path relative to the workspace root.' },
          query: { type: 'string', description: 'A query string.' },
          content: { type: 'string', description: 'Content payload.' }
        },
        required: ['path']
      }
    }
  }))
}

/** Build the real per-workspace system messages (stable + volatile), mirroring
 *  Orchestrator.run(). Uses a non-trivial identity/knowledge/digest so the
 *  system reservation is realistic. */
function systemMessagesFor(workspace: WorkspaceId): ChatMessage[] {
  const { stable, volatile } = composeSystemPrompt({
    workspace,
    voice: false,
    island: false,
    cwd: '/home/user/project',
    vision: 'no',
    identityBlock: 'OWNER: a developer. Prefers concise answers.',
    knowledgeBlock: 'KNOWLEDGE:\n- Uses vitest.\n- Electron + React + TS.',
    experienceBlock: '',
    digest: 'Earlier: scaffolded the project and added tests.'
  })
  const msgs: ChatMessage[] = [{ role: 'system', content: stable }]
  if (volatile) msgs.push({ role: 'system', content: volatile })
  return msgs
}

/** Provider settings for a turn against the resolved default model. */
function turnSettings(model: string): ProviderSettings {
  return { ...defaultSettings().provider, baseURL: 'https://openrouter.ai/api/v1', model, reasoningEffort: 'off', promptCache: true }
}

describe('Runtime verification — context window + token consumption per workspace', () => {
  let svc: ProviderService

  beforeEach(async () => {
    vi.stubGlobal('fetch', async (input: unknown) => {
      const url = String(input)
      if (url.includes('/models')) {
        return { ok: true, json: async () => ({ data: MODELS }) } as unknown as Response
      }
      return { ok: false, status: 400, statusText: 'Bad Request', text: async () => 'unused' } as unknown as Response
    })
    svc = new ProviderService(stubConfig()) // model '' → auto/default
    await svc.listModels() // warm the registry exactly as the running app does
  })
  afterEach(() => vi.unstubAllGlobals())

  it('fetches the DEFAULT model + its real context window from the registry (assistant workspace default)', () => {
    const caps = svc.capabilitiesFor() // no arg → the default the assistant uses
    const window = svc.contextWindowFor()

    // eslint-disable-next-line no-console
    console.log(`\n[default-model] resolved=${caps.model} contextWindow=${window} (fallback would be ${DEFAULT_CONTEXT_WINDOW})`)

    expect(caps.model).toBe(EXPECTED_DEFAULT_MODEL)
    expect(window).toBe(EXPECTED_DEFAULT_WINDOW)
    // Proves the value came from the fetched registry, not the offline fallback.
    expect(window).not.toBe(DEFAULT_CONTEXT_WINDOW)
    // capabilitiesFor().contextLength must agree with contextWindowFor().
    expect(caps.contextLength).toBe(window)
  })

  // The core check, run for EVERY workspace: simulate a recursive tool task and
  // confirm the per-call input the app sends is BOUNDED by the model window and
  // PLATEAUS, instead of growing linearly with the accumulating conversation.
  for (const workspace of WORKSPACE_IDS) {
    it(`bounds per-call context across a recursive tool task — workspace: ${workspace}`, () => {
      const model = svc.capabilitiesFor().model // the default this workspace uses
      const window = svc.contextWindowFor(model)
      const settings = turnSettings(model)
      const tools = representativeTools()
      const system = systemMessagesFor(workspace)
      const buildBody = buildBodyOf(svc)

      // A recursive ReAct conversation: each round adds an assistant tool_use
      // turn + a LARGE tool_result (a ~48k-char "file read" ≈ 12k tokens), so
      // the raw conversation grows fast and would blow past the window if sent
      // whole — exactly the "recursive tool calls" over-consumption scenario.
      const BIG = 'x'.repeat(48_000)
      // Enough recursive rounds that the raw conversation grows FAR past the
      // (300k) window, so the linear "bounded per call" cost is demonstrably
      // less than the quadratic unbounded cost (assertion 7). At the larger
      // window a handful of rounds only just exceeds it; 60 keeps the gap wide.
      const ROUNDS = 60
      const conversation: ChatMessage[] = [{ role: 'user', content: 'Refactor the project; work step by step.' }]

      const perCallInput: number[] = []
      const rawConversation: number[] = []
      let lastBody: Record<string, unknown> | undefined

      for (let round = 1; round <= ROUNDS; round++) {
        conversation.push({
          role: 'assistant',
          content: `Step ${round}: reading a file to decide the next edit.`,
          toolUses: [{ id: `t${round}`, name: 'read_file', input: { path: `src/module_${round}.ts` } }]
        })
        conversation.push({
          role: 'user',
          content: '',
          toolResults: [{ toolUseId: `t${round}`, content: `contents of module_${round}.ts\n${BIG}` }]
        })

        const body = buildBody([...system, ...conversation], tools, settings, false)
        lastBody = body
        perCallInput.push(bodyInputTokens(body))
        rawConversation.push(toTokens(JSON.stringify(conversation).length))
      }

      const peak = Math.max(...perCallInput)
      const last = perCallInput[perCallInput.length - 1]!
      const rawPeak = rawConversation[rawConversation.length - 1]!
      const tail = perCallInput.slice(-6)
      const tailMin = Math.min(...tail)
      const tailMax = Math.max(...tail)
      const cumulativeSent = perCallInput.reduce((a, b) => a + b, 0)
      // What the cost WOULD have been with no fitting: sum of the full raw
      // conversation each round (quadratic growth) — the over-consumption case.
      const cumulativeUnbounded = rawConversation.reduce((a, b) => a + b, 0)

      // eslint-disable-next-line no-console
      console.log(
        `\n[${workspace}] window=${window} peakSent=${peak} lastSent=${last} rawConvAtEnd=${rawPeak}` +
          `\n  per-call sent (tokens): ${perCallInput.join(', ')}` +
          `\n  cumulative SENT=${cumulativeSent} vs unbounded-would-be=${cumulativeUnbounded} ` +
          `(saved ${Math.round((1 - cumulativeSent / cumulativeUnbounded) * 100)}%)`
      )

      // 1) HARD INVARIANT: what we send NEVER exceeds the model window.
      expect(peak).toBeLessThanOrEqual(window)

      // 2) The scenario is real: the raw conversation grew well past the window,
      //    so without fitting the app WOULD over-consume / 400.
      expect(rawPeak).toBeGreaterThan(window)

      // 3) NO OVER-CONSUMPTION: the last call sends far less than the raw
      //    conversation it was built from (fitToContext trimmed the history).
      expect(last).toBeLessThan(rawPeak)

      // 4) NO CONTEXT COLLAPSE (the bug this test caught): once the budget is
      //    exceeded the app must still send a SUBSTANTIAL recent window — NOT
      //    collapse to system-only. Before the fix `last` was ~2.7k (system
      //    prompt alone, empty conversation); it must retain most of the window.
      expect(last).toBeGreaterThan(window * 0.4)

      // 5) BOUNDED / PLATEAU: after the budget is exceeded, per-call input stops
      //    growing — the last several rounds sit in a tight band even as the raw
      //    conversation keeps growing (a sliding recent window, ±~one tool turn).
      expect(tailMax - tailMin).toBeLessThanOrEqual(Math.ceil(tailMax * 0.2))

      // 6) RECENT CONTEXT RETAINED: the newest step's work is present in what is
      //    actually sent — the agent keeps its latest context, not a stale head.
      const lastWire = JSON.stringify(lastBody?.messages ?? [])
      expect(lastWire).toContain(`Step ${ROUNDS}`)
      expect(lastWire).toContain(`module_${ROUNDS}.ts`)

      // 7) Total tokens sent grow ~linearly (bounded per call), massively less
      //    than the quadratic unbounded case.
      expect(cumulativeSent).toBeLessThan(cumulativeUnbounded * 0.75)
    })
  }
})

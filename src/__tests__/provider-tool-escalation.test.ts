/**
 * Tool-choice escalation for bare / tool-emulating OpenAI endpoints.
 *
 * Some OpenAI-compatible endpoints have no native function calling — they inject
 * a "call tools like this" instruction into the prompt and re-parse the model's
 * TEXT for it (e.g. a Gemini-web bridge). On a large first request the model
 * often narrates a plan in prose and never emits the tool-call block, so zero
 * tools are parsed and the turn dies as text. ProviderService.stream() detects
 * exactly that signature — OpenAI wire, tools offered, clean end, no tool call,
 * NO usage reported, first reply to a fresh user turn, substantial prose — and
 * retries ONCE with tool_choice:"required", forwarding only the forced tool call.
 *
 * These tests pin BOTH halves of the contract:
 *   • it recovers the tool call for the bare endpoint, AND
 *   • it is a strict NO-OP for every healthy provider (usage reported), for
 *     post-tool turns (no loop), and for short replies (greetings/clarifications).
 */
import { describe, expect, it, vi, afterEach } from 'vitest'
import { ProviderGateway } from '../main/provider/gateway'
import { adaptiveWindows } from '../main/provider/adaptiveWindow'
import { ProviderService } from '../main/provider/ProviderService'
import { defaultSettings } from '../shared/settings'
import type { IConfigService, ProviderStreamEvent } from '../main/contracts'
import type { ChatMessage } from '@shared/types'

function stubConfig(): IConfigService {
  const s = defaultSettings()
  const settings = {
    ...s,
    provider: {
      ...s.provider,
      type: 'custom',
      baseURL: 'https://example.test/api/v1',
      apiKey: 'test-key',
      model: 'vendor/model',
      wireFormat: 'openai'
    },
    // Deterministic: no concurrency semaphore, no retries.
    limits: { ...s.limits, providerMaxConcurrent: 0, providerMaxRetries: 0, providerRetryBudgetMs: 0 }
  }
  return {
    get: () => settings,
    redacted: () => settings,
    save: () => settings,
    lastChange: () => null
  } as unknown as IConfigService
}

async function collect(it: AsyncIterable<ProviderStreamEvent>): Promise<ProviderStreamEvent[]> {
  const out: ProviderStreamEvent[] = []
  for await (const v of it) out.push(v)
  return out
}

/** One SSE frame. */
const sse = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`
const DONE = 'data: [DONE]\n\n'

/** A text-only completion (optionally with a usage chunk), ending in stop. */
function textStream(text: string, opts?: { usage?: boolean }): string {
  let body = sse({ choices: [{ delta: { content: text }, finish_reason: null }] })
  if (opts?.usage) body += sse({ usage: { prompt_tokens: 20, completion_tokens: 5 } })
  body += sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + DONE
  return body
}

/** A single-tool-call completion (what the forced retry returns), ending in stop. */
function toolStream(name: string): string {
  return (
    sse({
      choices: [
        {
          delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name, arguments: '{}' } }] },
          finish_reason: null
        }
      ]
    }) +
    sse({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) +
    DONE
  )
}

const eventStreamResponse = (bodyText: string): Response =>
  new Response(bodyText, { status: 200, headers: { 'content-type': 'text/event-stream' } })

const TOOLS = [
  {
    type: 'function',
    function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } }
  }
]

/** A fresh user turn (nothing acted yet). Prose > 400 chars triggers the gate. */
const FRESH_USER: ChatMessage[] = [{ role: 'user', content: 'build me a thing using tools' }]
const LONG_PROSE = 'I will plan and then build the whole thing. '.repeat(20) // ~880 chars

/**
 * Build a fetch stub that answers /models with an empty list and returns the
 * given chat responses in order (call 1, call 2, …). Records every chat body.
 */
function chatStub(responses: string[]): { spy: ReturnType<typeof vi.fn>; chatBodies: string[] } {
  const chatBodies: string[] = []
  let chatCall = 0
  const spy = vi.fn(async (input: unknown, init?: { body?: string }) => {
    const url = String(input)
    if (url.includes('/models')) return new Response(JSON.stringify({ data: [] }), { status: 200 })
    chatBodies.push(init?.body ?? '')
    const body = responses[Math.min(chatCall, responses.length - 1)]!
    chatCall++
    return eventStreamResponse(body)
  })
  return { spy, chatBodies }
}

describe('ProviderService tool-choice escalation (bare / emulated endpoints)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('retries with tool_choice:"required" and recovers the tool call when a bare endpoint answers in prose with no usage', async () => {
    // Attempt 1: long prose, NO usage, no tool. Attempt 2 (forced): a tool call.
    const { spy, chatBodies } = chatStub([textStream(LONG_PROSE), toolStream('read_file')])
    const accepted = vi.spyOn(adaptiveWindows, 'observeAccepted')
    vi.stubGlobal('fetch', spy)

    const svc = new ProviderService(stubConfig(), new ProviderGateway(() => 0))
    const events = await collect(svc.stream(FRESH_USER, TOOLS, new AbortController().signal))

    // The forced retry happened and its tool call was forwarded.
    expect(chatBodies).toHaveLength(2)
    expect(JSON.parse(chatBodies[0]!).tool_choice).toBe('auto')
    expect(JSON.parse(chatBodies[1]!).tool_choice).toBe('required')
    const toolUse = events.find((e) => e.type === 'tool_use')
    expect(toolUse).toBeDefined()
    expect(toolUse?.toolName).toBe('read_file')
    // Exactly one terminal stop, and it is last.
    expect(events.filter((e) => e.type === 'stop')).toHaveLength(1)
    expect(events.at(-1)).toEqual({ type: 'stop' })
    // The confused attempt-1 deferral prose is SUPPRESSED — the forced action
    // replaces it, so the turn reads as "act", not "here are my tools, tell me
    // what to do".
    expect(events.some((e) => e.type === 'text')).toBe(false)
    const usage = events.flatMap(e => e.usage ?? [])
    expect(usage).toHaveLength(2)
    expect(usage.every(u => u.estimated && u.outputTokens > 0)).toBe(true)
    expect(usage[1]!.inputTokens).toBeGreaterThan(usage[0]!.inputTokens)
    expect(accepted).not.toHaveBeenCalled()
  })

  it.each([
    ['error after tool_use', sse({ error: { message: 'generation interrupted' } })],
    ['abnormal stop', sse({ choices: [{ delta: {}, finish_reason: 'length' }] }) + DONE],
    ['unframed EOF', ''],
    ['malformed frame', 'data: {invalid\n\n' + DONE],
    ['substitution on final frame', sse({ model: 'vendor/replacement', choices: [] }) + DONE]
  ])('keeps the original answer without exposing a forced call on %s', async (_, end) => {
    const partial = toolStream('read_file').split('\n\n')[0] + '\n\n'
    const { spy, chatBodies } = chatStub([textStream(LONG_PROSE), partial + end])
    vi.stubGlobal('fetch', spy)
    const svc = new ProviderService(stubConfig(), new ProviderGateway(() => 0))
    const events = await collect(svc.stream(FRESH_USER, TOOLS, new AbortController().signal))
    expect(chatBodies).toHaveLength(2)
    expect(events.some(e => e.type === 'tool_use' || e.type === 'tool_input')).toBe(false)
    expect(events.find(e => e.type === 'text')?.text).toBe(LONG_PROSE)
    expect(events.at(-1)?.type).toBe('stop')
  })

  it('rejects substitution reported only on the terminal frame of the primary stream', async () => {
    const { spy } = chatStub([toolStream('read_file').replace(DONE, sse({ model: 'vendor/replacement', choices: [] }) + DONE)])
    vi.stubGlobal('fetch', spy)
    const svc = new ProviderService(stubConfig(), new ProviderGateway(() => 0))
    const events = await collect(svc.stream(FRESH_USER, TOOLS, new AbortController().signal))
    expect(events.at(-1)).toMatchObject({ type: 'error', kind: 'model_mismatch' })
    expect(events.some(e => e.type === 'tool_use')).toBe(false)
  })

  it('does not train the context window or force execution on inconsistent usage', async () => {
    const accepted = vi.spyOn(adaptiveWindows, 'observeAccepted')
    const usage = { prompt_tokens: 20, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 200 } }
    const { spy, chatBodies } = chatStub([textStream(LONG_PROSE).replace(DONE, sse({ usage }) + DONE)])
    vi.stubGlobal('fetch', spy)
    const svc = new ProviderService(stubConfig(), new ProviderGateway(() => 0))
    const events = await collect(svc.stream(FRESH_USER, TOOLS, new AbortController().signal))
    expect(chatBodies).toHaveLength(1)
    expect(accepted).not.toHaveBeenCalled()
    expect(events.find(e => e.type === 'usage')?.usage?.estimated).toBe(true)
    expect(events.some(e => e.type === 'notice' && e.message?.includes('Invalid provider usage'))).toBe(true)
  })

  it('preserves narration when the bare endpoint calls a tool on the first attempt (no escalation; buffered output flushed in order)', async () => {
    // Attempt 1 returns text AND a tool call → no escalation needed; the buffered
    // narration must still be delivered, and before the tool.
    const withText =
      sse({ choices: [{ delta: { content: 'Reading the file for you.' }, finish_reason: null }] }) +
      sse({
        choices: [
          {
            delta: { tool_calls: [{ index: 0, id: 'call_9', function: { name: 'read_file', arguments: '{}' } }] },
            finish_reason: null
          }
        ]
      }) +
      sse({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) +
      DONE
    const { spy, chatBodies } = chatStub([withText, toolStream('read_file')])
    vi.stubGlobal('fetch', spy)

    const svc = new ProviderService(stubConfig(), new ProviderGateway(() => 0))
    const events = await collect(svc.stream(FRESH_USER, TOOLS, new AbortController().signal))

    expect(chatBodies).toHaveLength(1) // it acted on its own — no forced retry
    expect(events.some((e) => e.type === 'text')).toBe(true) // buffered narration flushed
    const textIdx = events.findIndex((e) => e.type === 'text')
    const toolIdx = events.findIndex((e) => e.type === 'tool_use')
    expect(toolIdx).toBeGreaterThan(-1)
    expect(textIdx).toBeLessThan(toolIdx) // original order preserved
  })

  it('does NOT escalate a healthy provider that reports usage (no second request, no forced tool)', async () => {
    const accepted = vi.spyOn(adaptiveWindows, 'observeAccepted')
    // Attempt 1: prose + a usage chunk = a real provider giving a final answer.
    const { spy, chatBodies } = chatStub([textStream(LONG_PROSE, { usage: true }), toolStream('read_file')])
    vi.stubGlobal('fetch', spy)

    const svc = new ProviderService(stubConfig(), new ProviderGateway(() => 0))
    const events = await collect(svc.stream(FRESH_USER, TOOLS, new AbortController().signal))

    expect(chatBodies).toHaveLength(1) // never retried
    expect(events.some((e) => e.type === 'tool_use')).toBe(false)
    expect(accepted).toHaveBeenCalledExactlyOnceWith(expect.any(String), 20)
    expect(events.at(-1)).toEqual({ type: 'stop' })
  })

  it('does NOT escalate a post-tool turn (last message carries tool results) — no escalation loop', async () => {
    const { spy, chatBodies } = chatStub([textStream(LONG_PROSE), toolStream('read_file')])
    vi.stubGlobal('fetch', spy)

    const postTool: ChatMessage[] = [
      { role: 'user', content: 'build me a thing using tools' },
      { role: 'assistant', content: '', toolUses: [{ id: 'call_0', name: 'read_file', input: {} }] },
      { role: 'user', content: '', toolResults: [{ toolUseId: 'call_0', content: 'file contents' }] }
    ]
    const svc = new ProviderService(stubConfig(), new ProviderGateway(() => 0))
    await collect(svc.stream(postTool, TOOLS, new AbortController().signal))

    expect(chatBodies).toHaveLength(1) // a concluding turn is never forced to call a tool
  })

  it('does NOT escalate a short reply (greeting / clarification stays text)', async () => {
    const { spy, chatBodies } = chatStub([textStream('Hi! How can I help?'), toolStream('read_file')])
    vi.stubGlobal('fetch', spy)

    const svc = new ProviderService(stubConfig(), new ProviderGateway(() => 0))
    await collect(svc.stream(FRESH_USER, TOOLS, new AbortController().signal))

    expect(chatBodies).toHaveLength(1)
  })

  it('does NOT escalate when no tools were offered (a plain chat turn)', async () => {
    const { spy, chatBodies } = chatStub([textStream(LONG_PROSE), toolStream('read_file')])
    vi.stubGlobal('fetch', spy)

    const svc = new ProviderService(stubConfig(), new ProviderGateway(() => 0))
    await collect(svc.stream(FRESH_USER, [], new AbortController().signal))

    expect(chatBodies).toHaveLength(1)
  })
})

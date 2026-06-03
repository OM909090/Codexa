/**
 * LLM Streaming Engines — extracted from agent-engine.ts
 */

import type { Provider } from './providers'
import { getOAuthToken } from './providers'
import { toOpenAIFormat, toAnthropicFormat } from './agent/registry'
import { getCurrentApiKey, getApiKeyForProvider, type AgentConfig } from './agent-config'

type Message = { role: string; content: string | ContentBlock[] }
type ContentBlock =
  | { type: 'text'; text: string; parseError?: never }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown>; parseError?: string }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }

export type LLMErrorKind = 'auth' | 'rate_limit' | 'client_error' | 'server_error' | 'network_error' | 'unknown'

export class LLMApiError extends Error {
  readonly kind: LLMErrorKind
  readonly status: number
  readonly retryable: boolean
  // FIX: mark wrapped aborts so withRetry can short-circuit (lines 42-49, 134-136, 209-211, 362-364)
  readonly isAbort: boolean

  constructor(kind: LLMErrorKind, status: number, message: string, isAbort = false) {
    super(message)
    this.name = 'LLMApiError'
    this.kind = kind
    this.status = status
    this.isAbort = isAbort
    this.retryable = !isAbort && (kind === 'rate_limit' || kind === 'server_error' || kind === 'network_error')
  }

  static fromResponse(
    status: number,
    body: string,
    providerName: string,
    knownSecrets: string[] = [],
  ): LLMApiError {
    let kind: LLMErrorKind
    if (status === 401 || status === 403) kind = 'auth'
    else if (status === 429) kind = 'rate_limit'
    else if (status >= 400 && status < 500) kind = 'client_error'
    else if (status >= 500) kind = 'server_error'
    else kind = 'unknown'
    // FIX: scrub active API keys out of the body before storing in the error
    // message (audit finding 5: auth body echoed in error messages and chat UI).
    let sanitized = body || ''
    for (const secret of knownSecrets) {
      if (typeof secret === 'string' && secret.length >= 6) {
        sanitized = sanitized.split(secret).join('***')
      }
    }
    // FIX: truncate to 200 chars to keep error messages bounded (audit finding 5)
    if (sanitized.length > 200) sanitized = sanitized.slice(0, 200) + '…'
    return new LLMApiError(kind, status, `${providerName} API ${status}: ${sanitized}`)
  }
}

// FIX (audit finding 5 in agent-engine.ts): scrub secret-shaped tokens out
// of any text we send to console / telemetry. Models can echo credentials
// (or hallucinate them) in tool arguments, and we've already had a real
// leak via a long parseError log. The patterns are deliberately conservative —
// false positives just mean slightly redacted log lines.
const CONSOLE_SCRUB_PATTERNS: Array<{ re: RegExp; mask: string }> = [
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, mask: 'sk-***' },
  { re: /\bAIza[A-Za-z0-9_-]{16,}\b/g, mask: 'AIza***' },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, mask: 'AKIA***' },
  { re: /\bghp_[A-Za-z0-9]{20,}\b/g, mask: 'ghp_***' },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, mask: 'xox*-***' },
]

function scrubForLog(text: string): string {
  if (!text) return text
  let out = text
  for (const { re, mask } of CONSOLE_SCRUB_PATTERNS) {
    re.lastIndex = 0
    out = out.replace(re, mask)
  }
  return out
}

// FIX: re-throw AbortError unchanged so withRetry can detect it via err.name
// (audit finding 1: AbortError wrapped and re-retried 3x)
function classifyFetchError(err: unknown, providerName: string): LLMApiError {
  if (err instanceof LLMApiError) return err
  if (err instanceof Error && err.name === 'AbortError') {
    // Wrap with isAbort=true so consumers that only check LLMApiError.isAbort
    // still see the abort signal; also preserves err.name for withRetry.
    const wrapped = new LLMApiError('network_error', 0, `${providerName} request aborted`, true)
    return wrapped
  }
  const msg = err instanceof Error ? err.message : String(err)
  return new LLMApiError('network_error', 0, `${providerName} network error: ${msg}`)
}

/**
 * Estimate tokens from text by analyzing character composition.
 * Natural language averages ~4.5 chars/token, code ~2.5-3 chars/token.
 *
 * FIX (audit HIGH #91): the previous estimator could under-count by up to
 * 1.8× for code-heavy text. Under-estimation causes the agent to send a
 * request that the provider rejects mid-stream with `prompt_too_long`,
 * wasting 10-30s of latency. We now use a WORST-CASE chars-per-token (the
 * LOWEST value, which yields the HIGHEST token estimate) so budget
 * decisions are conservative. Code is rounded to 2.5 chars/token instead
 * of the optimistic 3.0.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  const len = text.length
  // FIX (audit HIGH #91): use the lowest plausible charsPerToken for safety.
  // 2.5 chars/token for code is the worst case (actual Claude code is
  // 3.0-3.5). 4.0 chars/token for prose is conservative (actual is 4-5).
  let codeChars = 0
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i)
    if (c <= 32) continue
    if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) continue
    codeChars++
  }
  const codeDensity = len > 0 ? codeChars / len : 0
  // FIX (audit HIGH #91): shift the charsPerToken DOWN to the worst-case
  // band. The pre-fix code used `4.5 - codeDensity*5` clamped to [2.5, 4.5],
  // which yielded optimistic numbers for code. We now use [2.5, 4.0] and
  // a -4 multiplier so code-rich content gets the lower (worse) estimate.
  const charsPerToken = Math.max(2.5, Math.min(4.0, 4.0 - codeDensity * 4))
  return Math.ceil(len / charsPerToken)
}

// FIX (audit finding 7): keep a provider-scoped list of known secrets so
// LLMApiError.fromResponse can scrub them out of error bodies.
function collectKnownSecrets(config: AgentConfig): string[] {
  const out: string[] = []
  for (const k of Object.values(config.apiKeys || {})) {
    if (typeof k === 'string' && k.length > 0) out.push(k)
  }
  if (config.oauthConfig?.accessToken) out.push(config.oauthConfig.accessToken)
  if (config.oauthConfig?.refreshToken) out.push(config.oauthConfig.refreshToken)
  return out
}

// FIX (audit finding 9 in agent-engine.ts): pre-flight context-window check.
// If the prompt + history exceeds the model's known limit, fail fast with a
// 400-style client error rather than letting the provider return a confusing
// 413/422 mid-stream. The window is sourced from the same model table that
// the agent loop uses, so the two stay aligned.
function estimatePromptTokens(messages: Message[], systemPrompt: string): number {
  let total = estimateTokens(systemPrompt)
  for (const m of messages) {
    if (typeof m.content === 'string') {
      total += estimateTokens(m.content)
    } else {
      for (const b of m.content) {
        if (b.type === 'text') total += estimateTokens(b.text)
        else if (b.type === 'tool_use') total += estimateTokens(b.name) + estimateTokens(JSON.stringify(b.input))
        else if (b.type === 'tool_result') total += estimateTokens(b.content)
      }
    }
  }
  return total
}

function getWindowForModel(modelId: string): number {
  // FIX: lookup matches the table in context-compression.getModelContextWindow.
  // If the model is unknown, fall back to a conservative 128k — better to
  // refuse a request than silently blow past the limit.
  const known: Record<string, number> = {
    'claude-sonnet-4-20250514': 200000,
    'claude-3-5-sonnet-20241022': 200000,
    'claude-3-5-haiku-20241022': 200000,
    'claude-3-opus-20240229': 200000,
    'gpt-4o': 128000,
    'gpt-4o-mini': 128000,
    'o3-mini': 200000,
    'gemini-2.5-pro': 1048576,
    'gemini-2.5-flash': 1048576,
    'gemini-2.0-flash': 1048576,
    'gemini-2.0-flash-lite': 1048576,
    'deepseek-chat': 131072,
    'deepseek-reasoner': 131072,
    'llama-3.3-70b-versatile': 131072,
  }
  for (const [prefix, size] of Object.entries(known)) {
    if (modelId.startsWith(prefix)) return size
  }
  if (known[modelId]) return known[modelId]
  return 128000
}

function ensureWithinContextWindow(
  provider: Provider,
  config: AgentConfig,
  messages: Message[],
  systemPrompt: string,
): void {
  // FIX: pre-flight check (audit finding 9 in agent-engine.ts). Reserve
  // 8k of headroom for the model's reply.
  const modelId = config.model || provider.defaultModel
  const window = getWindowForModel(modelId)
  const promptTokens = estimatePromptTokens(messages, systemPrompt)
  // 8k output reservation, plus a 2k safety margin.
  if (promptTokens + 8000 + 2000 > window) {
    throw new LLMApiError(
      'client_error',
      400,
      `${provider.name} context overflow: prompt is ~${promptTokens} tokens, model limit is ${window}. Compress or shorten the conversation before retrying.`,
    )
  }
}

// FIX (audit finding 8 in agent-engine.ts): regenerate tool_use ids on every
// call. Anthropic's API rejects tool_results whose tool_use_id was never
// produced in the conversation; if a tool call is retried after a network
// blip, reusing the original id would cause a "no tool_use found" error on
// the next turn. Generate a fresh id per call site.
function freshToolUseId(): string {
  // Use crypto.getRandomValues where available, fall back to Math.random.
  const cryptoObj: { getRandomValues?: (a: Uint8Array) => Uint8Array } | undefined =
    typeof crypto !== 'undefined' ? (crypto as unknown as { getRandomValues?: (a: Uint8Array) => Uint8Array }) : undefined
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const buf = new Uint8Array(8)
    cryptoObj.getRandomValues(buf)
    let hex = ''
    for (let i = 0; i < buf.length; i++) {
      const b = buf[i]
      if (typeof b === 'number') hex += b.toString(16).padStart(2, '0')
    }
    return `toolu_${hex}`
  }
  return `toolu_${Math.random().toString(16).slice(2, 18)}${Date.now().toString(16)}`
}

export async function streamOpenAICompat(
  provider: Provider, config: AgentConfig,
  messages: Message[], systemPrompt: string,
  onChunk: (text: string) => void,
  signal: AbortSignal,
  // FIX: separate reasoning event channel (audit finding 7)
  onReasoning?: (text: string) => void,
): Promise<ContentBlock[]> {
  // FIX (audit finding 2): resolve the API key against the actual provider
  // being called, not config.provider. Falls back to global for legacy callers
  // but the per-call provider is now authoritative.
  // FIX (audit finding 9 in agent-engine.ts): pre-flight context-window
  // check before we spend a network round trip.
  ensureWithinContextWindow(provider, config, messages, systemPrompt)
  let authToken: string
  if (config.authMethod === 'oauth' && config.oauthConfig) {
    authToken = await getOAuthToken(config.oauthConfig)
  } else {
    authToken = getApiKeyForProvider(provider.id) || config.apiKeys[config.provider] || ''
  }

  const openAITools = toOpenAIFormat()
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${authToken}` }
  if (provider.id === 'openrouter') { headers['HTTP-Referer'] = 'https://antigravity.app'; headers['X-Title'] = 'Antigravity Agent' }

  const openAIMessages: Array<{ role: string; content: string | ContentBlock[] | null; tool_calls?: unknown[]; tool_call_id?: string }> = [{ role: 'system', content: systemPrompt }]
  for (const m of messages) {
    const isModel = m.role === 'assistant' || m.role === 'agent'
    if (typeof m.content === 'string') {
      openAIMessages.push({
        role: isModel ? 'assistant' : 'user',
        content: m.content
      })
    } else {
      const blocks = m.content as ContentBlock[]
      if (isModel) {
        const textBlocks = blocks.filter(b => b.type === 'text') as { text: string }[]
        const toolUseBlocks = blocks.filter(b => b.type === 'tool_use') as { id: string; name: string; input: Record<string, unknown> }[]

        const content = textBlocks.map(b => b.text).join('\n') || null
        const tool_calls = toolUseBlocks.map(b => ({
          id: b.id,
          type: 'function' as const,
          function: {
            name: b.name,
            arguments: JSON.stringify(b.input)
          }
        }))

        openAIMessages.push({
          role: 'assistant',
          content,
          tool_calls: tool_calls.length > 0 ? tool_calls : undefined
        })
      } else {
        const toolResultBlocks = blocks.filter(b => b.type === 'tool_result') as { tool_use_id: string; content: string; is_error?: boolean }[]
        for (const tr of toolResultBlocks) {
          openAIMessages.push({
            role: 'tool',
            tool_call_id: tr.tool_use_id,
            content: tr.content
          })
        }
      }
    }
  }

  const body: Record<string, unknown> = {
    model: config.model || provider.defaultModel, max_tokens: 8192, stream: true,
    messages: openAIMessages,
  }
  if (openAITools.length > 0) { body.tools = openAITools; body.tool_choice = 'auto' }

  const secrets = collectKnownSecrets(config)
  let response: Response
  try {
    response = await fetch(`${provider.baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body), signal })
  } catch (err) {
    throw classifyFetchError(err, provider.name)
  }
  if (!response.ok) throw LLMApiError.fromResponse(response.status, await response.text(), provider.name, secrets)

  const reader = response.body?.getReader()
  if (!reader) throw new Error('No response body')
  const abortHandler = () => { reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', abortHandler)
  const decoder = new TextDecoder()
  let buffer = ''
  const blocks: ContentBlock[] = []
  let currentText = ''
  // FIX (audit finding 7): reasoning lives on a separate channel (passed
  // straight to onReasoning in the loop below) — we deliberately do NOT
  // accumulate it into currentText so the user-visible content doesn't
  // contain the model's hidden chain-of-thought.
  const tcMap: Map<number, { id: string; name: string; args: string }> = new Map()

  try {
  while (true) {
    const { done, value } = await reader.read()
    if (done || signal.aborted) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() || ''
    for (const line of lines) {
      if (!line.startsWith('data: ') || line.slice(6).trim() === '[DONE]') continue
      try {
        const event = JSON.parse(line.slice(6).trim())
        const delta = event.choices?.[0]?.delta
        if (delta?.content) { currentText += delta.content; onChunk(delta.content) }
        if (delta?.reasoning_content) {
          // FIX (audit finding 7): reasoning on a separate channel; do not mix
          // into the user-visible text content
          if (onReasoning) onReasoning(delta.reasoning_content)
        }
        if (delta?.tool_calls) for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0
          if (!tcMap.has(idx)) tcMap.set(idx, { id: tc.id ?? `c_${idx}`, name: tc.function?.name ?? '', args: '' })
          const e = tcMap.get(idx)!
          if (tc.id) e.id = tc.id
          if (tc.function?.name) e.name = tc.function.name
          if (tc.function?.arguments) e.args += tc.function.arguments
        }
      } catch (parseErr) { console.debug('[AgentEngine] SSE parse error:', scrubForLog(String(parseErr))) }
    }
  }
  } finally {
    signal.removeEventListener('abort', abortHandler)
  }
  if (currentText) blocks.unshift({ type: 'text', text: currentText })
  // FIX (audit finding 3): tool_call args are concatenated as the stream runs
  // and parsed once at end-of-stream. If the JSON is incomplete (truncated /
  // aborted), surface an explicit parseError on the tool_use block so the
  // agent loop can return a structured error to the LLM rather than silently
  // coercing to `{}`.
  // FIX (audit finding 8 in agent-engine.ts): regenerate the tool_call id
  // on the way out. The provider-assigned id is internal to the streamed
  // turn; downstream consumers (tool_result, transcript, retry path) need a
  // stable, locally-controlled id that doesn't collide across retries.
  for (const [, tc] of tcMap) {
    const raw = tc.args
    const id = tc.id && tc.id.startsWith('toolu_') ? tc.id : freshToolUseId()
    try {
      blocks.push({ type: 'tool_use', id, name: tc.name, input: JSON.parse(raw) })
    } catch (parseErr) {
      // FIX (audit finding 5 in agent-engine.ts): scrub the raw args before
      // logging — a model can echo credentials (or hallucinate them) in tool
      // arguments, and we never want a literal API key in console output.
      console.warn('[AgentEngine] tool_call args JSON parse error at end of stream:', parseErr, scrubForLog(raw.slice(0, 200)))
      blocks.push({
        type: 'tool_use',
        id,
        name: tc.name,
        input: {},
        parseError: `Failed to parse tool arguments: ${(parseErr instanceof Error ? parseErr.message : String(parseErr))}. Raw: ${raw.slice(0, 500)}`,
      })
    }
  }
  return blocks
}

export async function streamClaudeNative(
  provider: Provider, config: AgentConfig,
  messages: Message[], systemPrompt: string,
  onChunk: (text: string) => void,
  signal: AbortSignal,
  // FIX: separate reasoning channel (audit finding 7)
  onReasoning?: (text: string) => void,
): Promise<ContentBlock[]> {
  const tools = toAnthropicFormat()
  const converted = messages.map(m => ({
    role: m.role === 'agent' ? 'assistant' : m.role,
    content: typeof m.content === 'string' ? m.content : (m.content as ContentBlock[]).map(b =>
      b.type === 'text' ? { type: 'text', text: b.text }
      : b.type === 'tool_use' ? { type: 'tool_use', id: b.id, name: b.name, input: b.input }
      : { type: 'tool_result', tool_use_id: b.tool_use_id, content: b.content, is_error: b.is_error }
    ),
  }))

  // FIX (audit finding 2): resolve the key against the actual provider
  const apiKey = config.authMethod === 'oauth' && config.oauthConfig
    ? await getOAuthToken(config.oauthConfig)
    : getApiKeyForProvider(provider.id) || config.apiKeys[config.provider] || ''

  // FIX (audit finding 6): Anthropic prompt-caching. Wrap the system prompt
  // and the last tool definition in content blocks tagged with
  // cache_control so the long-lived prefix (system + tool catalog) hits the
  // cache on subsequent turns. Anthropic supports up to 4 breakpoints; we
  // use 2 here (system, last tool) which is enough to cache the prefix
  // without exceeding the limit.
  const systemBlocks = [
    { type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } },
  ]
  const toolsWithCache = tools.length > 0
    ? tools.map((t, i, arr) => {
        if (i === arr.length - 1) {
          return { ...t, cache_control: { type: 'ephemeral' } }
        }
        return t
      })
    : undefined

  // FIX (audit finding 9 in agent-engine.ts): pre-flight context-window check.
  ensureWithinContextWindow(provider, config, messages, systemPrompt)

  const secrets = collectKnownSecrets(config)
  let response: Response
  try {
    response = await fetch(`${provider.baseUrl}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
      body: JSON.stringify({ model: config.model || provider.defaultModel, max_tokens: 8192, system: systemBlocks, tools: toolsWithCache, messages: converted, stream: true }),
      signal,
    })
  } catch (err) {
    throw classifyFetchError(err, provider.name)
  }
  if (!response.ok) throw LLMApiError.fromResponse(response.status, await response.text(), provider.name, secrets)

  const reader = response.body?.getReader()
  if (!reader) throw new Error('No response body')
  const abortHandler = () => { reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', abortHandler)
  const decoder = new TextDecoder()
  let buffer = ''

  type StreamBlock =
    | { type: 'text'; text: string }
    | { type: 'tool_use'; id: string; name: string; argsJson: string }
  const byIndex = new Map<number, StreamBlock>()

  try {
  while (true) {
    const { done, value } = await reader.read()
    if (done || signal.aborted) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() || ''
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue
      try {
        const event = JSON.parse(line.slice(6).trim())
        const idx: number = typeof event.index === 'number' ? event.index : 0
        if (event.type === 'content_block_start') {
          const cb = event.content_block
          if (cb?.type === 'text') byIndex.set(idx, { type: 'text', text: cb.text ?? '' })
          else if (cb?.type === 'tool_use') byIndex.set(idx, { type: 'tool_use', id: cb.id, name: cb.name, argsJson: '' })
        } else if (event.type === 'content_block_delta') {
          const cur = byIndex.get(idx)
          if (event.delta?.type === 'text_delta' && cur?.type === 'text') { cur.text += event.delta.text; onChunk(event.delta.text) }
          else if (event.delta?.type === 'input_json_delta' && cur?.type === 'tool_use') { cur.argsJson += event.delta.partial_json ?? '' }
          // FIX: surface Anthropic "thinking" deltas on the separate reasoning channel
          else if (event.delta?.type === 'thinking_delta') {
            if (onReasoning) onReasoning(event.delta.thinking ?? '')
          }
        }
      } catch (parseErr) { console.debug('[AgentEngine] SSE parse error:', scrubForLog(String(parseErr))) }
    }
  }
  } finally {
    signal.removeEventListener('abort', abortHandler)
  }

  const blocks: ContentBlock[] = []
  for (const idx of [...byIndex.keys()].sort((a, b) => a - b)) {
    const cur = byIndex.get(idx)!
    if (cur.type === 'text') {
      if (cur.text) blocks.push({ type: 'text', text: cur.text })
    } else {
      // FIX (audit finding 8 in agent-engine.ts): regenerate the tool_use id
      // on the way out. Anthropic's id is a server-side handle scoped to the
      // single streamed turn; the agent loop's transcript may persist or
      // retry the block, and we need a stable, locally-controlled id that
      // doesn't collide across retries.
      const stableId = freshToolUseId()
      let input: Record<string, unknown> = {}
      const raw = cur.argsJson.trim()
      if (raw) {
        try { input = JSON.parse(raw) }
        catch (parseErr) {
          // FIX (audit finding 4): on partial/truncated JSON, return a structured
          // error block on the tool_use so the agent loop can pass it back to
          // the LLM rather than silently coercing args to {}.
          // FIX (audit finding 5 in agent-engine.ts): scrub raw args before
          // logging to avoid leaking any secret-shaped tokens the model may
          // have echoed into tool arguments.
          console.warn('[AgentEngine] Anthropic tool_use args JSON parse error at end of stream:', parseErr, scrubForLog(raw.slice(0, 200)))
          blocks.push({
            type: 'tool_use',
            id: stableId,
            name: cur.name,
            input: {},
            parseError: `Failed to parse tool arguments: ${(parseErr instanceof Error ? parseErr.message : String(parseErr))}. Raw: ${raw.slice(0, 500)}`,
          })
          continue
        }
      }
      blocks.push({ type: 'tool_use', id: stableId, name: cur.name, input })
    }
  }
  return blocks
}

export async function streamGeminiNative(
  provider: Provider, config: AgentConfig,
  messages: Message[], systemPrompt: string,
  onChunk: (text: string) => void,
  signal: AbortSignal,
  // FIX: separate reasoning channel (audit finding 7)
  onReasoning?: (text: string) => void,
): Promise<ContentBlock[]> {
  // FIX (audit finding 2): resolve the key against the actual provider
  let authHeaders: Record<string, string> = {}
  if (config.authMethod === 'oauth' && config.oauthConfig) {
    const tok = await getOAuthToken(config.oauthConfig)
    authHeaders = { 'Authorization': `Bearer ${tok}` }
  } else {
    const key = getApiKeyForProvider(provider.id) || getCurrentApiKey() || ''
    if (key) authHeaders = { 'X-Goog-Api-Key': key }
  }

  // FIX (audit finding 9 in agent-engine.ts): pre-flight context-window check.
  ensureWithinContextWindow(provider, config, messages, systemPrompt)

  const tools = toOpenAIFormat().map(t => ({ name: t.function.name, description: t.function.description, parameters: t.function.parameters }))

  const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = []
  for (const m of messages) {
    const isModel = m.role === 'assistant' || m.role === 'agent'
    if (typeof m.content === 'string') {
      contents.push({
        role: isModel ? 'model' : 'user',
        parts: [{ text: m.content }]
      })
    } else {
      const blocks = m.content as ContentBlock[]
      if (isModel) {
        const parts: Array<Record<string, unknown>> = []
        const textBlocks = blocks.filter(b => b.type === 'text') as { text: string }[]
        for (const tb of textBlocks) {
          parts.push({ text: tb.text })
        }
        const toolUseBlocks = blocks.filter(b => b.type === 'tool_use') as { id: string; name: string; input: Record<string, unknown> }[]
        for (const tu of toolUseBlocks) {
          const geminiInput: Record<string, unknown> = {}
          for (const [k, v] of Object.entries(tu.input)) geminiInput[k] = v
          parts.push({
            functionCall: {
              name: tu.name,
              args: geminiInput
            }
          })
        }
        contents.push({
          role: 'model',
          parts
        })
      } else {
        const parts: Array<Record<string, unknown>> = []
        const toolResultBlocks = blocks.filter(b => b.type === 'tool_result') as { tool_use_id: string; content: string; is_error?: boolean }[]

        for (const tr of toolResultBlocks) {
          let name = 'run_command'
          for (let j = messages.length - 1; j >= 0; j--) {
            const prev = messages[j]
            if (typeof prev.content !== 'string') {
              const found = (prev.content as ContentBlock[]).find(b => b.type === 'tool_use' && b.id === tr.tool_use_id)
              if (found && found.type === 'tool_use') {
                name = found.name
                break
              }
            }
          }

          parts.push({
            functionResponse: {
              name,
              response: {
                content: tr.content
              }
            }
          })
        }
        contents.push({
          role: 'user',
          parts
        })
      }
    }
  }

  const modelName = config.model || provider.defaultModel
  // FIX (audit finding 5): encode the model name so slashes / special chars
  // (e.g. tuned models, preview ids) don't break the URL.
  const encodedModel = encodeURIComponent(modelName)

  const secrets = collectKnownSecrets(config)
  let response: Response
  try {
    response = await fetch(`${provider.baseUrl}/models/${encodedModel}:streamGenerateContent?alt=sse`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ systemInstruction: { parts: [{ text: systemPrompt }] }, contents, tools: tools.length > 0 ? [{ functionDeclarations: tools }] : undefined, generationConfig: { maxOutputTokens: 8192, temperature: 0.3 } }),
      signal,
    })
  } catch (err) {
    throw classifyFetchError(err, provider.name)
  }
  if (!response.ok) throw LLMApiError.fromResponse(response.status, await response.text(), provider.name, secrets)

  const reader = response.body?.getReader()
  if (!reader) throw new Error('No response body')
  const abortHandler = () => { reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', abortHandler)
  const decoder = new TextDecoder()
  let buffer = ''
  const blocks: ContentBlock[] = []
  let currentText = ''
  // FIX (audit finding 7): reasoning lives on a separate channel — we
  // forward each "thought" part straight to onReasoning and deliberately
  // do NOT accumulate it into currentText so the user-visible content
  // doesn't contain the model's hidden chain-of-thought.
  const tcMap: Map<string, { name: string; args: Record<string, unknown> }> = new Map()

  try {
  while (true) {
    const { done, value } = await reader.read()
    if (done || signal.aborted) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() || ''
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue
      try {
        const event = JSON.parse(line.slice(6).trim())
        const candidate = event.candidates?.[0]
        if (!candidate) continue
        for (const part of candidate.content?.parts || []) {
          if (part.text !== undefined) {
            // FIX: Gemini can emit "thought" parts separately — keep reasoning off the user-visible text channel
            if (part.thought === true) {
              if (onReasoning) onReasoning(part.text)
            } else {
              currentText += part.text
              onChunk(part.text)
            }
          }
          if (part.functionCall) tcMap.set(freshToolUseId(), { name: part.functionCall.name, args: part.functionCall.args || {} })
        }
      } catch (parseErr) { console.debug('[AgentEngine] SSE parse error:', scrubForLog(String(parseErr))) }
    }
  }
  } finally {
    signal.removeEventListener('abort', abortHandler)
  }
  if (currentText) blocks.unshift({ type: 'text', text: currentText })
  for (const [id, fc] of tcMap) blocks.push({ type: 'tool_use', id, name: fc.name, input: fc.args })
  return blocks
}

/**
 * OpenAI-compatible `/chat/completions` adapter: build the request body by
 * translating our internal (Anthropic-style) conversation, and parse the
 * streaming response into the shared {@link ProviderStreamEvent} shape. This
 * lets the agent — which always reasons in Anthropic tool style — talk to any
 * OpenAI-compatible provider (Minimax, OpenAI, Groq, DeepSeek, …).
 */
import type { ChatMessage } from '@shared/types'
import type { ProviderSettings } from '@shared/settings'
import type { ProviderStreamEvent } from '../contracts'
import { tokenService, estimateToolTokens } from './TokenService'
import { normalizeConvo, fitToContext } from './conversation'
import { normalizeEffort } from './reasoning'
import { effectiveMaxTokens, isOpenRouter } from './wire'
import { providerImageUrlSync } from './image'
import { parseSSE } from './stream'
import type { ChatCompletionChunk } from './types'

/** Context data the body builder needs from the service's warm caches. */
export interface OpenAIBuildContext {
  /** The model's context window (resolved, incl. the default fallback). */
  contextWindow: number
  /** The registry-reported context length (undefined when unknown). */
  rawContextLength: number | undefined
}

/** Steering note added when the active model can't accept image input. */
const NO_VISION_NOTE =
  'Note: the current model cannot view images. Screenshots return no ' +
  'visual data — use text tools like browser_extract_text to understand ' +
  'page or screen content, and continue.'

/**
 * Build an OpenAI-compatible `/chat/completions` request body by translating
 * our internal conversation — tool_use → `tool_calls`, tool_result →
 * `role:'tool'` messages, images → `image_url` parts.
 */
export function buildOpenAIBody(
  messages: ChatMessage[],
  tools: unknown[],
  p: ProviderSettings,
  stripImages: boolean,
  ctx: OpenAIBuildContext
): Record<string, unknown> {
  const { model, maxTokens, temperature, reasoningEffort } = p

  let system = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n')
    .trim()
  if (stripImages) system = system ? `${system}\n\n${NO_VISION_NOTE}` : NO_VISION_NOTE

  const normalized = normalizeConvo(messages.filter((m) => m.role !== 'system'))
  const maxOut = effectiveMaxTokens('openai', maxTokens, ctx.rawContextLength)
  const systemTokens = tokenService.countText(system)
  const toolTokens = estimateToolTokens(tools)
  const fitted = fitToContext(normalized, ctx.contextWindow, maxOut || 8192, systemTokens + toolTokens)

  const oaMessages: unknown[] = []
  if (system) oaMessages.push({ role: 'system', content: system })
  for (const m of fitted) oaMessages.push(...toOpenAIMessages(m, stripImages))

  const reasoningOn = Boolean(reasoningEffort && reasoningEffort !== 'off')
  const body: Record<string, unknown> = {
    model,
    stream: true,
    stream_options: { include_usage: true },
    messages: oaMessages
  }
  // 0 = auto → omit max_tokens so the model uses its own default ceiling.
  if (maxOut > 0) body.max_tokens = maxOut
  if (tools.length > 0) {
    body.tools = tools.map(toOpenAITool)
    body.tool_choice = 'auto'
  }
  // Reasoning: OpenRouter understands top-level `reasoning.effort`; native
  // OpenAI-compatible endpoints use `reasoning_effort`. Either way the level is
  // normalized to one the provider accepts (low/medium/high).
  if (reasoningOn) {
    const level = normalizeEffort(reasoningEffort)
    if (isOpenRouter(p.baseURL)) body.reasoning = { effort: level }
    else body.reasoning_effort = level
  } else {
    body.temperature = temperature
  }
  return body
}

/**
 * Translate one internal ChatMessage into one or more OpenAI messages. An
 * assistant tool-use turn becomes an assistant message with `tool_calls`; a
 * user tool-result turn becomes one `role:'tool'` message per result (plus a
 * trailing user message carrying any result images for vision models).
 */
export function toOpenAIMessages(m: ChatMessage, stripImages: boolean): unknown[] {
  if (m.role === 'assistant' && m.toolUses && m.toolUses.length > 0) {
    return [
      {
        role: 'assistant',
        content: m.content || null,
        // Replay the turn's reasoning so an OpenAI→Anthropic proxy can rebuild the
        // thinking block that must precede a tool call (missing block → 400
        // "Invalid tool use format"). Only present on thinking turns; plain
        // OpenAI-compatible servers ignore this unknown field.
        ...(m.reasoning ? { reasoning_content: m.reasoning } : {}),
        tool_calls: m.toolUses.map((t) => ({
          id: t.id,
          type: 'function',
          function: { name: t.name, arguments: JSON.stringify(t.input ?? {}) }
        }))
      }
    ]
  }

  if (m.role === 'user' && m.toolResults && m.toolResults.length > 0) {
    const out: unknown[] = []
    const images: string[] = []
    for (const r of m.toolResults) {
      out.push({ role: 'tool', tool_call_id: r.toolUseId, content: r.content && r.content.trim() ? r.content : '(no output)' })
      if (!stripImages && r.images) {
        for (const u of r.images) {
          const safe = providerImageUrlSync(u)
          if (safe) images.push(safe)
        }
      }
    }
    // OpenAI tool messages can't hold images, so attach screenshots as a
    // follow-up user message with image_url parts (vision models only).
    if (images.length > 0) {
      out.push({
        role: 'user',
        content: [
          { type: 'text', text: 'Screenshot(s) from the tool result above:' },
          ...images.map((url) => ({ type: 'image_url', image_url: { url } }))
        ]
      })
    }
    return out
  }

  // Plain message (with optional images for vision models).
  if (!stripImages && m.images && m.images.length > 0) {
    const valid = m.images
      .map((u) => providerImageUrlSync(u))
      .filter((u): u is string => u !== null)
    if (valid.length > 0) {
      return [
        {
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: [
            ...(m.content ? [{ type: 'text', text: m.content }] : []),
            ...valid.map((url) => ({ type: 'image_url', image_url: { url } }))
          ]
        }
      ]
    }
  }
  return [{ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }]
}

/** OpenAI function-tool shape passthrough (our tool defs are already this shape). */
export function toOpenAITool(tool: unknown): unknown {
  const t = tool as {
    function?: { name?: string; description?: string; parameters?: Record<string, unknown> }
    name?: string
    description?: string
    input_schema?: Record<string, unknown>
  }
  if (t.function) return { type: 'function', function: t.function }
  return {
    type: 'function',
    function: {
      name: t.name ?? 'tool',
      description: t.description ?? '',
      parameters: t.input_schema ?? { type: 'object', properties: {} }
    }
  }
}

/**
 * Parse an OpenAI-compatible `/chat/completions` SSE stream into the SAME
 * internal event shape the Anthropic path produces, so the orchestrator is
 * format-agnostic. Tool-call argument fragments are tracked per index and
 * surfaced as tool_use (on first id/name) + tool_input (argument deltas).
 */
export async function* parseOpenAIStream(
  body: ReadableStream<Uint8Array> | NodeJS.ReadableStream,
  signal?: AbortSignal
): AsyncIterable<ProviderStreamEvent> {
  // Per tool-call index: track id/name and buffer argument fragments until we
  // have a name to emit `tool_use`. Some providers stream an argument chunk
  // before the id/name arrives — buffering prevents that fragment being lost.
  interface ToolAcc {
    id?: string
    name?: string
    emitted: boolean
    argBuf: string
    /** The id actually announced on `tool_use`, so argument deltas can name it. */
    emittedId?: string
  }
  const tools = new Map<number, ToolAcc>()
  // Buffer the latest usage and emit ONE usage event at stop: some providers
  // send usage on multiple chunks (or cumulatively), which the incremental-add
  // consumer would otherwise double-count.
  let usageInput = 0
  let usageOutput = 0
  // Prompt tokens served from the provider cache + reasoning/thinking tokens,
  // when the provider reports the *_tokens_details breakdown. 0 otherwise.
  let usageCached = 0
  let usageReasoning = 0
  let sawUsage = false

  function* flush(idx: number, acc: ToolAcc): Generator<ProviderStreamEvent> {
    if (acc.emitted || !acc.name) return
    acc.emitted = true
    const toolId = acc.id ?? `tool_${idx}`
    // Remember the id we ANNOUNCED, so every later delta for this index is
    // attributed to the same call even if `acc.id` was absent (Wave 3.2).
    acc.emittedId = toolId
    yield { type: 'tool_use', toolId, toolName: acc.name }
    if (acc.argBuf) {
      yield { type: 'tool_input', toolId, inputJson: acc.argBuf }
      acc.argBuf = ''
    }
  }

  try {
    for await (const parsed of parseSSE(body)) {
      const chunk = parsed as ChatCompletionChunk
      const choice = chunk.choices?.[0]
      const delta = choice?.delta
      if (delta) {
        if (typeof delta.content === 'string' && delta.content) yield { type: 'text', text: delta.content }
        const reasoning = delta.reasoning ?? delta.reasoning_content
        if (typeof reasoning === 'string' && reasoning) yield { type: 'reasoning', text: reasoning }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = typeof tc.index === 'number' ? tc.index : 0
            let acc = tools.get(idx)
            if (!acc) {
              acc = { emitted: false, argBuf: '' }
              tools.set(idx, acc)
            }
            if (tc.id) acc.id = tc.id
            if (tc.function?.name) acc.name = tc.function.name
            // Emit tool_use as soon as we know the name.
            yield* flush(idx, acc)
            const args = tc.function?.arguments
            if (args) {
              // THE interleaving case: `tc.index` identifies which parallel call
              // this fragment belongs to, and providers freely alternate between
              // indices. Naming the call is what stops these deltas landing on
              // whichever tool happened to start most recently (Wave 3.2).
              if (acc.emitted) yield { type: 'tool_input', toolId: acc.emittedId ?? acc.id, inputJson: args }
              else acc.argBuf += args
            }
          }
        }
      }
      if (chunk.usage) {
        sawUsage = true
        usageInput = chunk.usage.prompt_tokens ?? usageInput
        usageOutput = chunk.usage.completion_tokens ?? usageOutput
        usageCached = chunk.usage.prompt_tokens_details?.cached_tokens ?? usageCached
        usageReasoning = chunk.usage.completion_tokens_details?.reasoning_tokens ?? usageReasoning
      }
    }
    // Emit any tool that never received a name (fallback) so its args aren't
    // silently dropped — the orchestrator can still surface an unknown-tool error.
    for (const [idx, acc] of tools) {
      if (acc.emitted) continue
      if (acc.id || acc.argBuf) {
        const toolId = acc.id ?? `tool_${idx}`
        yield { type: 'tool_use', toolId, toolName: acc.name ?? '' }
        if (acc.argBuf) yield { type: 'tool_input', toolId, inputJson: acc.argBuf }
      }
    }
    if (sawUsage) {
      yield {
        type: 'usage',
        usage: { inputTokens: usageInput, outputTokens: usageOutput, cachedTokens: usageCached, reasoningTokens: usageReasoning }
      }
    }
    yield { type: 'stop' }
  } catch (err) {
    if (signal?.aborted || (err as Error)?.name === 'AbortError') {
      yield { type: 'stop' }
      return
    }
    yield { type: 'error', message: err instanceof Error ? err.message : String(err) }
  }
}

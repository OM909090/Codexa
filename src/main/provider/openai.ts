/**
 * OpenAI-compatible `/chat/completions` adapter: build the request body by
 * translating our internal (Anthropic-style) conversation, and parse the
 * streaming response into the shared {@link ProviderStreamEvent} shape. This
 * lets the agent — which always reasons in Anthropic tool style — talk to any
 * OpenAI-compatible provider (Minimax, OpenAI, Groq, DeepSeek, …).
 */
import { MAX_TOOL_CALLS_PER_TURN, MAX_TOOL_INPUT_BYTES, type ChatMessage } from '@shared/types'
import type { ProviderSettings } from '@shared/settings'
import type { ProviderStreamEvent } from '../contracts'
import { tokenService, estimateToolTokens, estimateMessageTokens } from './TokenService'
import { normalizeConvo, fitToContext } from './conversation'
import { effortWireValue } from './reasoning'
import {
  effectiveMaxTokens,
  isOpenRouter,
  isNativeOpenAI,
  isOpenAIReasoningModel,
  isStrictNoTempOpenAIModel
} from './wire'
import { providerImageUrlSync } from './image'
import { parseSSE } from './stream'
import { streamReadFailureKind } from './errorKind'
import type { ChatCompletionChunk } from './types'

/** Context data the body builder needs from the service's warm caches. */
export interface OpenAIBuildContext {
  /** The model's context window (resolved, incl. the default fallback). */
  contextWindow: number
  /** The registry-reported context length (undefined when unknown). */
  rawContextLength: number | undefined
  /** Whether the model supports reasoning/thinking (default: true). */
  supportsReasoning?: boolean
  /** Model's resolved maximum single-response output tokens. */
  maxOutputTokens?: number
  /** Request the model's full maxOutputTokens ceiling on this call (compaction/subagents). */
  requestMaxOutput?: boolean
  /** Stable cache-routing key for OpenAI prompt caching (`prompt_cache_key`). */
  cacheKey?: string
  /** Omit `stream_options` when an older local/compat endpoint rejected it with 400. */
  omitStreamOptions?: boolean
  /**
   * WhatsApp compaction-only context (non-privileged): the wire fitter must
   * never drop oldest turns to fit — see {@link fitToContext}. Absent ⇒ the
   * historical drop-to-fit behaviour (every other workspace).
   */
  preserveHistory?: boolean
  /**
   * WhatsApp compaction-only context (non-privileged): keep every image in
   * the live turn — see {@link normalizeConvo}. Absent ⇒ prune to the most
   * recent image-bearing turns (every other workspace).
   */
  keepAllImages?: boolean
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
    .map((m) => coerceWireString(m.content))
    .join('\n\n')
    .trim()
  if (stripImages) system = system ? `${system}\n\n${NO_VISION_NOTE}` : NO_VISION_NOTE

  const normalized = normalizeConvo(messages.filter((m) => m.role !== 'system'), {
    keepAllImages: ctx.keepAllImages
  })
  const maxOutSetting = effectiveMaxTokens('openai', maxTokens, ctx.rawContextLength, ctx.maxOutputTokens)
  const systemTokens = tokenService.countText(system)
  const toolTokens = estimateToolTokens(tools)
  const fitted = fitToContext(normalized, ctx.contextWindow, maxOutSetting || 8192, systemTokens + toolTokens, {
    preserveHistory: ctx.preserveHistory
  })

  const oaMessages: unknown[] = []
  if (system) oaMessages.push({ role: 'system', content: system })
  for (const m of fitted) oaMessages.push(...toOpenAIMessages(m, stripImages))

  const nativeOpenAI = isNativeOpenAI(p.baseURL)
  const reasoningSupported = ctx.supportsReasoning !== false
  const reasoningOn = Boolean(reasoningSupported && reasoningEffort && reasoningEffort !== 'off')
  const body: Record<string, unknown> = {
    model,
    stream: true,
    ...(ctx.omitStreamOptions ? {} : { stream_options: { include_usage: true } }),
    messages: oaMessages
  }

  // Output token ceiling:
  //  • Explicit user/call maxTokens > 0 is honored (clamped safely to remaining room when huge).
  //  • When requestMaxOutput is set (compaction / subagents) request the model's full
  //    resolved maxOutputTokens (clamped to remaining context room) even when a smaller
  //    explicit setting exists — the same rule as the Anthropic adapter — so subagent
  //    final reports are not cut at the configured chat cap.
  let wireMaxOut = maxOutSetting
  if (ctx.requestMaxOutput) {
    const inputTokens =
      systemTokens + toolTokens + fitted.reduce((n, m) => n + estimateMessageTokens(m), 0)
    const remaining = Math.max(1024, ctx.contextWindow - inputTokens - 512)
    const modelCeil = ctx.maxOutputTokens && ctx.maxOutputTokens > 0 ? ctx.maxOutputTokens : 32_768
    wireMaxOut = Math.min(modelCeil, remaining)
  } else if (wireMaxOut > 0 && ctx.maxOutputTokens && ctx.maxOutputTokens > 0) {
    wireMaxOut = Math.min(wireMaxOut, ctx.maxOutputTokens)
  }
  if (wireMaxOut > 0) {
    if (nativeOpenAI && isOpenAIReasoningModel(model)) {
      body.max_completion_tokens = wireMaxOut
    } else {
      body.max_tokens = wireMaxOut
    }
  }
  // Native OpenAI prompt-cache routing affinity (pins requests for the same
  // session to the same warm cache bucket when promptCache is enabled).
  if (p.promptCache !== false && nativeOpenAI && ctx.cacheKey) {
    body.prompt_cache_key = ctx.cacheKey
  }
  if (tools.length > 0) {
    body.tools = tools.map(toOpenAITool)
    body.tool_choice = 'auto'
  }
  // Reasoning: OpenRouter understands top-level `reasoning.effort`; native
  // OpenAI-compatible endpoints use `reasoning_effort`.
  if (reasoningOn) {
    const level = effortWireValue(reasoningEffort)
    if (isOpenRouter(p.baseURL)) body.reasoning = { effort: level }
    else body.reasoning_effort = level
  } else if (!(nativeOpenAI && isStrictNoTempOpenAIModel(model))) {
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
/** Coerce any persisted/runtime value to a plain wire string (never null/undefined/object). */
function coerceWireString(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  try {
    return JSON.stringify(value)
  } catch (err) {
    void err
    return String(value)
  }
}

export function toOpenAIMessages(m: ChatMessage, stripImages: boolean): unknown[] {
  const text = coerceWireString(m.content)

  if (m.role === 'assistant' && m.toolUses && m.toolUses.length > 0) {
    return [
      {
        role: 'assistant',
        // Use empty string rather than `null` when an assistant turn has no
        // accompanying prose: both OpenAI Chat Completions and translating
        // Chat→Responses proxies accept `""`, whereas some translators fail
        // schema validation on `null`.
        content: text,
        // Replay the turn's reasoning so an OpenAI→Anthropic proxy can rebuild the
        // thinking block that must precede a tool call (missing block → 400
        // "Invalid tool use format"). Only present on thinking turns; plain
        // OpenAI-compatible servers ignore this unknown field.
        ...(m.reasoning ? { reasoning_content: m.reasoning } : {}),
        tool_calls: m.toolUses.map((t) => ({
          id: coerceWireString(t.id),
          type: 'function',
          function: {
            name: coerceWireString(t.name),
            arguments: typeof t.input === 'string' ? t.input : JSON.stringify(t.input ?? {})
          }
        }))
      }
    ]
  }

  if (m.role === 'user' && m.toolResults && m.toolResults.length > 0) {
    const out: unknown[] = []
    const images: string[] = []
    for (const r of m.toolResults) {
      const raw = coerceWireString(r.content)
      out.push({
        role: 'tool',
        tool_call_id: coerceWireString(r.toolUseId),
        content: raw.trim() ? raw : '(no output)'
      })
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
            ...(text ? [{ type: 'text', text }] : []),
            ...valid.map((url) => ({ type: 'image_url', image_url: { url } }))
          ]
        }
      ]
    }
  }
  const fallback = !text.trim() && m.images && m.images.length > 0 ? '(image omitted)' : text
  return [{ role: m.role === 'assistant' ? 'assistant' : 'user', content: fallback }]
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
  // Accumulators keyed by a CANONICAL string, not the raw numeric index.
  //
  // WHY NOT the numeric index: canonical OpenAI streams give every tool-call
  // fragment an `index` (0,1,…) and stream arguments across many fragments. But
  // some OpenAI-COMPATIBLE servers (e.g. a Gemini bridge) send each call complete
  // in ONE fragment carrying only `id` + `name` + full `arguments` and NO
  // `index`. Defaulting an absent index to 0 made every such call collide on key
  // 0: with two parallel calls in one chunk, the second overwrote the first's id,
  // only one `tool_use` was emitted, and the two argument blobs were concatenated
  // into invalid JSON — so parallel tool calls (which agentic turns constantly
  // make) silently failed. Keying by index WHEN PRESENT and otherwise by `id`
  // keeps both worlds correct, and an `id → key` alias lets a later id-only
  // continuation of an index-started call still find its accumulator.
  const tools = new Map<string, ToolAcc & { bytes: number }>()
  const integrity = { done: false, malformed: false }
  const idAlias = new Map<string, string>()
  let lastKey: string | undefined
  const keyFor = (tc: { index?: number; id?: string }): string => {
    if (typeof tc.index === 'number') {
      const k = `i${tc.index}`
      if (tc.id && idAlias.has(tc.id) && idAlias.get(tc.id) !== k) {
        throw new Error('Provider reassigned a tool ID to a different call.')
      }
      if (tc.id) idAlias.set(tc.id, k)
      lastKey = k
      return k
    }
    if (tc.id) {
      const aliased = idAlias.get(tc.id)
      const k = aliased ?? `id:${tc.id}`
      if (!aliased) idAlias.set(tc.id, k)
      lastKey = k
      return k
    }
    if (tools.size > 1) throw new Error('Cannot attribute a parallel tool argument fragment.')
    return lastKey ?? (lastKey = 'i0')
  }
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
  /**
   * The model the SERVER says produced this response (`chunk.model`).
   *
   * The request asked for one model; the response may name another (a gateway
   * re-routing under load). The two disagreeing is the ONLY evidence of a
   * silent swap — and a swap means the reply comes from a different model, on
   * a possibly different context window, so it must never be attributed to the
   * requested one. See {@link ProviderStreamEvent.servedModel}.
   */
  let servedModel: string | undefined
  /** Last `finish_reason` seen. Kept so a turn that did NOT end normally can say
   *  so instead of looking identical to one that did — see the notice at `stop`. */
  let finishReason: string | null = null

  function* flush(key: string, acc: ToolAcc): Generator<ProviderStreamEvent> {
    if (acc.emitted || !acc.name) return
    acc.emitted = true
    const toolId = acc.id ?? `tool_${key}`
    // Remember the id we ANNOUNCED, so every later delta for this call is
    // attributed to the same call even if `acc.id` was absent (Wave 3.2).
    acc.emittedId = toolId
    yield { type: 'tool_use', toolId, toolName: acc.name, ...(servedModel ? { servedModel } : {}) }
    if (acc.argBuf) {
      yield { type: 'tool_input', toolId, inputJson: acc.argBuf, ...(servedModel ? { servedModel } : {}) }
      acc.argBuf = ''
    }
  }

  try {
    for await (const parsed of parseSSE(body, integrity)) {
      const chunk = parsed as ChatCompletionChunk
      // MID-STREAM FAILURE, checked BEFORE anything else in the frame.
      //
      // A gateway that loses its upstream after committing a 200 reports it as a
      // data frame carrying `error`, then usually just closes without `[DONE]`.
      // This was not inspected at all, so the loop fell out of the bottom and
      // yielded `stop` — the orchestrator saw a clean end_turn and treated a
      // failed generation as a successful one. Mirrors the Anthropic reader's
      // `case 'error'`, which has always done this correctly.
      if (chunk.error) {
        const msg = chunk.error.message?.trim()
        const code = chunk.error.code !== undefined ? ` (${chunk.error.code})` : ''
        yield { type: 'error', message: msg ? `${msg}${code}` : `provider stream error${code}` }
        return // terminal: do NOT fall through to `stop`
      }
      const choice = chunk.choices?.[0]
      if (typeof choice?.finish_reason === 'string' && choice.finish_reason) finishReason = choice.finish_reason
      // The served model, as the SERVER names it. If a later chunk or usage chunk
      // reports a downstream model (e.g. gateway swap), update servedModel so
      // silent model substitutions upstream are structurally visible.
      const chunkModel =
        (typeof chunk.model === 'string' && chunk.model.trim() ? chunk.model.trim() : undefined) ??
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (typeof (chunk as any).served_model === 'string' && (chunk as any).served_model.trim() ? (chunk as any).served_model.trim() : undefined) ??
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (typeof (chunk.usage as any)?.model === 'string' && (chunk.usage as any).model.trim() ? (chunk.usage as any).model.trim() : undefined)
      if (chunkModel) {
        servedModel = chunkModel
      }
      const delta = choice?.delta
      if (delta) {
        const reasoning = delta.reasoning ?? delta.reasoning_content ?? delta.thinking
        if (typeof reasoning === 'string' && reasoning) {
          yield { type: 'reasoning', text: reasoning, ...(servedModel ? { servedModel } : {}) }
        }
        if (typeof delta.content === 'string' && delta.content) {
          yield { type: 'text', text: delta.content, ...(servedModel ? { servedModel } : {}) }
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const key = keyFor(tc)
            let acc = tools.get(key)
            if (!acc) {
              if (tools.size >= MAX_TOOL_CALLS_PER_TURN) throw new Error('Too many provider tool calls.')
              acc = { emitted: false, argBuf: '', bytes: 0 }
              tools.set(key, acc)
            }
            if ((tc.id && acc.id && tc.id !== acc.id) ||
                (tc.function?.name && acc.name && tc.function.name !== acc.name)) {
              throw new Error('Provider changed tool identity within a call.')
            }
            if (tc.id) acc.id = tc.id
            if (tc.function?.name) acc.name = tc.function.name
            // Emit tool_use as soon as we know the name.
            yield* flush(key, acc)
            const args = tc.function?.arguments
            if (args) {
              if (typeof args !== 'string') throw new Error('Invalid provider tool argument fragment.')
              acc.bytes += Buffer.byteLength(args)
              if (acc.bytes > MAX_TOOL_INPUT_BYTES) throw new Error('Provider tool arguments exceed the size limit.')
              // THE interleaving case: the call's identity (index or id) tells us
              // which parallel call this fragment belongs to, so alternating
              // fragments never land on whichever tool started most recently.
              if (acc.emitted) {
                yield { type: 'tool_input', toolId: acc.emittedId ?? acc.id, inputJson: args, ...(servedModel ? { servedModel } : {}) }
              } else {
                acc.argBuf += args
              }
            }
          }
        }
      }
      if (chunk.usage) {
        sawUsage = true
        const u = chunk.usage
        usageInput = u.prompt_tokens ?? u.input_tokens ?? usageInput
        usageOutput = u.completion_tokens ?? u.output_tokens ?? usageOutput
        usageCached =
          u.prompt_tokens_details?.cached_tokens ??
          u.prompt_cache_hit_tokens ??
          u.cache_read_input_tokens ??
          usageCached
        usageReasoning =
          u.completion_tokens_details?.reasoning_tokens ??
          u.output_tokens_details?.reasoning_tokens ??
          usageReasoning
      }
    }
    // Emit any tool that never received a name (fallback) so its args aren't
    // silently dropped — the orchestrator can still surface an unknown-tool error.
    for (const [key, acc] of tools) {
      if (acc.emitted) continue
      if (acc.id || acc.argBuf) {
        const toolId = acc.id ?? `tool_${key}`
        yield { type: 'tool_use', toolId, toolName: acc.name ?? '', ...(servedModel ? { servedModel } : {}) }
        if (acc.argBuf) yield { type: 'tool_input', toolId, inputJson: acc.argBuf, ...(servedModel ? { servedModel } : {}) }
      }
    }
    if (sawUsage) {
      yield {
        type: 'usage',
        usage: {
          inputTokens: usageInput,
          outputTokens: usageOutput,
          cachedTokens: usageCached,
          reasoningTokens: usageReasoning,
          ...(servedModel ? { model: servedModel } : {})
        },
        ...(servedModel ? { servedModel } : {})
      }
    }
    // A turn that did not end NORMALLY must say so. `stop` and `tool_calls` are
    // the normal endings; anything else means the output the user is looking at
    // is not what the model would have produced:
    //   • `length`         — cut off at the token ceiling, mid-sentence
    //   • `content_filter` — suppressed by the provider's filter
    // Both previously ended in an unqualified `stop`, indistinguishable from a
    // complete answer, so a truncated reply looked finished.
    const abnormal = finishReason && finishReason !== 'stop' && finishReason !== 'tool_calls'
    if (tools.size && (integrity.malformed || abnormal || (!finishReason && !integrity.done))) {
      yield { type: 'error', kind: 'permanent', message: 'Incomplete or malformed provider tool stream. No call was dispatched.' }
      return
    }
    if (finishReason && abnormal) {
      yield { type: 'notice', message: noticeForFinishReason(finishReason), ...(servedModel ? { servedModel } : {}) }
    }
    // The served model rides on the terminal event too, so it is available even
    // when the provider reports NO usage (a gateway that drops the usage block
    // must still be caught when it swaps the model).
    yield { type: 'stop', ...(servedModel ? { servedModel } : {}) }
  } catch (err) {
    if (signal?.aborted || (err as Error)?.name === 'AbortError') {
      yield { type: 'stop' }
      return
    }
    const kind = streamReadFailureKind(err)
    yield { type: 'error', message: err instanceof Error ? err.message : String(err), ...(kind ? { kind } : {}) }
  }
}

/** Plain-language explanation of an abnormal `finish_reason`, for the user. */
function noticeForFinishReason(reason: string): string {
  switch (reason) {
    case 'length':
      return 'The reply was cut off because it reached the output token limit — it is incomplete. Ask to continue, or raise the output limit in Settings.'
    case 'content_filter':
      return "The provider's content filter stopped this reply, so it is incomplete."
    default:
      return `The reply ended unexpectedly (reason: ${reason}) and may be incomplete.`
  }
}

/**
 * Anthropic Messages API adapter: build the `/messages` request body, translate
 * our internal (Anthropic-style) conversation into wire blocks, and parse the
 * streaming response into the shared {@link ProviderStreamEvent} shape.
 *
 * KV-cache strategy (context-optimization): with prompt caching on, exactly ONE
 * `cache_control` breakpoint sits on the STABLE system prefix and ONE on the
 * LAST tool schema. Volatile per-turn system content (digest, knowledge,
 * capability notes) is emitted as a SEPARATE, uncached system block AFTER the
 * breakpoint, so the cached prefix stays byte-identical across turns and the
 * provider actually reuses it. A single byte change in the cached prefix busts
 * the whole cache, so nothing dynamic may leak into `stableSystem`.
 */
import type { ChatMessage } from '@shared/types'
import type { ProviderSettings } from '@shared/settings'
import type { ProviderStreamEvent } from '../contracts'
import { tokenService, estimateToolTokens } from './TokenService'
import { normalizeConvo, fitToContext } from './conversation'
import { normalizeEffort, thinkingBudget } from './reasoning'
import { effectiveMaxTokens, isNativeAnthropic } from './wire'
import { dataUrlToProviderImage } from './image'
import { parseSSE } from './stream'
import type { AnthropicStreamEvent, AnthropicContentBlock, AnthropicTool } from './types'

/** Context data the body builder needs from the service's warm caches. */
export interface AnthropicBuildContext {
  /** The model's context window (resolved, incl. the default fallback). */
  contextWindow: number
  /** The registry-reported context length (undefined when unknown). */
  rawContextLength: number | undefined
}

/** Steering note added when the active model can't accept image input. */
const NO_VISION_NOTE =
  'Note: the current model cannot view images. Screenshots return no ' +
  'visual data — use text tools like browser_extract_text (or read the ' +
  'tool result text) to understand page or screen content, and continue.'

/**
 * Build the Anthropic `/messages` request body. When `stripImages` is set (the
 * model can't see images) all image blocks are removed and the no-vision note
 * is added to the VOLATILE (uncached) system block, steering the model toward
 * text-extraction tools without disturbing the cached stable prefix.
 */
export function buildAnthropicBody(
  messages: ChatMessage[],
  tools: unknown[],
  p: ProviderSettings,
  stripImages: boolean,
  ctx: AnthropicBuildContext
): Record<string, unknown> {
  const { model, maxTokens, temperature, reasoningEffort } = p

  const systemParts = messages.filter((m) => m.role === 'system').map((m) => m.content)
  const stableSystem = systemParts[0] ?? ''
  let volatileSystem = systemParts.slice(1).join('\n\n')
  if (stripImages) {
    volatileSystem = volatileSystem ? `${volatileSystem}\n\n${NO_VISION_NOTE}` : NO_VISION_NOTE
  }
  const fullSystem = [stableSystem, volatileSystem].filter(Boolean).join('\n\n')

  const normalized = normalizeConvo(messages.filter((m) => m.role !== 'system'))
  const reasoningOn = Boolean(reasoningEffort && reasoningEffort !== 'off')
  const nativeAnthropic = isNativeAnthropic(p.baseURL)

  // Native-Anthropic reasoning bumps max_tokens to (thinking budget + reply
  // headroom). Compute that BUMPED output reservation BEFORE fitting input, so
  // fitToContext trims history against the REAL reservation — otherwise input +
  // max_tokens could exceed the model window (HTTP 400) exactly when reasoning
  // is requested with a small maxTokens.
  const baseMaxOut = effectiveMaxTokens('anthropic', maxTokens, ctx.rawContextLength)
  const thinkBudget = reasoningOn && nativeAnthropic ? Math.max(1024, thinkingBudget(reasoningEffort)) : 0
  const maxOut = thinkBudget > 0 ? Math.max(baseMaxOut, thinkBudget + 1024) : baseMaxOut

  const systemTokens = tokenService.countText(fullSystem)
  const toolTokens = estimateToolTokens(tools)
  const fitted = fitToContext(normalized, ctx.contextWindow, maxOut, systemTokens + toolTokens)
  const convo = fitted.map((m) => toAnthropicMessage(m, stripImages))

  const body: Record<string, unknown> = {
    model,
    max_tokens: maxOut,
    stream: true,
    messages: convo
  }

  // Prompt caching: the cache_control breakpoint caches everything up to and
  // including it, so it goes on the STABLE system block and the LAST tool only.
  // The volatile system block follows, uncached. Gated by the promptCache setting.
  const useCache = p.promptCache !== false
  if (fullSystem) {
    body.system = useCache
      ? [
          { type: 'text', text: stableSystem, cache_control: { type: 'ephemeral' } },
          ...(volatileSystem ? [{ type: 'text', text: volatileSystem }] : [])
        ]
      : fullSystem
  }
  if (tools.length > 0) {
    const anthTools = tools.map(toAnthropicTool) as unknown as Record<string, unknown>[]
    if (useCache && anthTools.length > 0) {
      const last = anthTools.length - 1
      anthTools[last] = { ...anthTools[last], cache_control: { type: 'ephemeral' } }
    }
    body.tools = anthTools
  }

  // Apply reasoning the way THIS endpoint understands it:
  //  • native Anthropic (api.anthropic.com) → `thinking` with a token budget
  //    (maxOut already reserves thinkBudget + reply headroom and the input was
  //    fitted against it, and Anthropic requires budget < max_tokens, which
  //    maxOut ≥ thinkBudget + 1024 holds);
  //  • OpenRouter (and other unified gateways) → top-level `reasoning.effort`.
  // Temperature is omitted while reasoning is on (many reasoning models reject it).
  if (reasoningOn) {
    if (nativeAnthropic) body.thinking = { type: 'enabled', budget_tokens: thinkBudget }
    else body.reasoning = { effort: normalizeEffort(reasoningEffort) }
  } else {
    body.temperature = temperature
  }
  return body
}

/**
 * Map a ChatMessage to an Anthropic message using the real tool protocol:
 *   • assistant turns with tool calls → `[text?, tool_use…]`
 *   • user turns with tool results    → `[tool_result…, text?]`
 *   • plain turns                      → string, or `[text, image…]` for vision
 * `stripImages` drops all image content (model has no vision endpoint).
 */
export function toAnthropicMessage(
  m: ChatMessage,
  stripImages: boolean
): { role: string; content: string | AnthropicContentBlock[] } {
  const role = m.role === 'assistant' ? 'assistant' : 'user'

  // Assistant turn that requested tools.
  if (role === 'assistant' && m.toolUses && m.toolUses.length > 0) {
    const blocks: AnthropicContentBlock[] = []
    if (m.content && m.content.trim()) blocks.push({ type: 'text', text: m.content })
    for (const t of m.toolUses) blocks.push({ type: 'tool_use', id: t.id, name: t.name, input: t.input })
    return { role, content: blocks }
  }

  // User turn carrying tool results.
  if (role === 'user' && m.toolResults && m.toolResults.length > 0) {
    const blocks: AnthropicContentBlock[] = []
    for (const r of m.toolResults) {
      const inner: Array<
        | { type: 'text'; text: string }
        | { type: 'image'; source: { type: 'base64' | 'url'; media_type?: string; data?: string; url?: string } }
      > = []
      inner.push({ type: 'text', text: r.content && r.content.trim() ? r.content : '(no output)' })
      if (!stripImages && r.images) {
        for (const url of r.images) {
          const img = imageBlock(url)
          if (img) inner.push(img)
        }
      }
      blocks.push({ type: 'tool_result', tool_use_id: r.toolUseId, content: inner, is_error: r.isError })
    }
    if (m.content && m.content.trim()) blocks.push({ type: 'text', text: m.content })
    return { role, content: blocks }
  }

  // Plain message (with optional images for vision models).
  if (stripImages || !m.images || m.images.length === 0) {
    return { role, content: m.content }
  }
  const blocks: AnthropicContentBlock[] = []
  if (m.content) blocks.push({ type: 'text', text: m.content })
  for (const url of m.images) {
    const img = imageBlock(url)
    if (img) blocks.push(img)
  }
  return { role, content: blocks }
}

/**
 * Build an Anthropic image block from a data-URL or remote URL. The media type
 * is taken from the ACTUAL bytes (via {@link dataUrlToProviderImage}), never the
 * caller's label — a mismatch (e.g. PNG bytes tagged image/jpeg) is a hard 400
 * on Bedrock and can trip a provider-wide cooldown. Non-PNG/JPEG data URLs are
 * transcoded to PNG up front (see ProviderService image pre-normalization); if
 * one still arrives here undecodable it is dropped rather than risking a 400.
 */
function imageBlock(
  url: string
): { type: 'image'; source: { type: 'base64' | 'url'; media_type?: string; data?: string; url?: string } } | null {
  const img = dataUrlToProviderImage(url)
  if (img) {
    return { type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.base64 } }
  }
  if (/^https?:\/\//.test(url)) {
    return { type: 'image', source: { type: 'url', url } }
  }
  return null
}

/**
 * Convert an OpenAI-style function tool definition
 * (`{type:'function', function:{name, description, parameters}}`) to the
 * Anthropic tool shape (`{name, description, input_schema}`).
 */
export function toAnthropicTool(tool: unknown): AnthropicTool {
  const t = tool as {
    function?: { name?: string; description?: string; parameters?: Record<string, unknown> }
    name?: string
    description?: string
    input_schema?: Record<string, unknown>
  }
  const fn = t.function
  return {
    name: fn?.name ?? t.name ?? 'tool',
    description: fn?.description ?? t.description ?? '',
    input_schema: fn?.parameters ?? t.input_schema ?? { type: 'object', properties: {} }
  }
}

/** Parse an Anthropic Messages SSE stream into internal provider events. */
export async function* parseAnthropicStream(
  body: ReadableStream<Uint8Array> | NodeJS.ReadableStream,
  signal?: AbortSignal
): AsyncIterable<ProviderStreamEvent> {
  let inputTokens = 0
  let outputTokens = 0
  // Prompt tokens served from Anthropic's prompt cache (cache_read_input_tokens),
  // when caching is active. 0 when the provider reports none (degrades cleanly).
  let cachedTokens = 0
  /** Tool id of the content block currently streaming, so its `input_json_delta`
   *  chunks can be attributed explicitly rather than positionally. */
  let blockToolId: string | null = null
  /** Anthropic `cache_creation_input_tokens` — declared in the wire types but
   *  never read before Wave 3.7, so cache WRITES were billed as free. */
  let cacheWriteTokens = 0
  /**
   * Anthropic reports `input_tokens` EXCLUDING both cache reads and cache
   * writes, while the shared `ProviderUsage` contract defines `inputTokens` as
   * the total with `cachedTokens`/`cacheWriteTokens` as subsets. Normalize here
   * so downstream (cost, budget, metrics) can apply one rule to every provider.
   */
  const usageEvent = (): ProviderStreamEvent => ({
    type: 'usage',
    usage: {
      inputTokens: inputTokens + cachedTokens + cacheWriteTokens,
      outputTokens,
      cachedTokens,
      cacheWriteTokens
    }
  })
  try {
    for await (const parsed of parseSSE(body)) {
      const ev = parsed as AnthropicStreamEvent
      switch (ev.type) {
        case 'message_start':
          inputTokens = ev.message?.usage?.input_tokens ?? 0
          if (typeof ev.message?.usage?.cache_read_input_tokens === 'number') {
            cachedTokens = ev.message.usage.cache_read_input_tokens
          }
          // Anthropic reports cache WRITES here (message_start), not in
          // message_delta — reading it only from the delta missed it entirely.
          if (typeof ev.message?.usage?.cache_creation_input_tokens === 'number') {
            cacheWriteTokens = ev.message.usage.cache_creation_input_tokens
          }
          break
        case 'content_block_start':
          if (ev.content_block?.type === 'tool_use') {
            blockToolId = ev.content_block.id ?? `tool_${ev.index ?? 0}`
            yield { type: 'tool_use', toolId: blockToolId, toolName: ev.content_block.name ?? '' }
          } else {
            // A text/thinking block: any input_json_delta that follows would not
            // belong to the previous tool, so forget it rather than mis-attribute.
            blockToolId = null
          }
          break
        case 'content_block_delta': {
          const d = ev.delta
          if (d?.type === 'text_delta' && d.text) yield { type: 'text', text: d.text }
          else if (d?.type === 'thinking_delta' && d.thinking) yield { type: 'reasoning', text: d.thinking }
          // Anthropic streams one content block at a time, so the delta always
          // belongs to the block that most recently started — but the id is
          // carried anyway (Wave 3.2) so the consumer never has to rely on that.
          else if (d?.type === 'input_json_delta' && d.partial_json) {
            yield {
              type: 'tool_input',
              inputJson: d.partial_json,
              ...(blockToolId ? { toolId: blockToolId } : {})
            }
          }
          break
        }
        case 'message_delta':
          // Accumulate the LATEST usage (Anthropic sends cumulative totals and
          // may emit message_delta more than once) and emit ONE usage event at
          // stop, so downstream cost accrual can't double-count.
          if (ev.usage) {
            if (typeof ev.usage.input_tokens === 'number') inputTokens = ev.usage.input_tokens
            if (typeof ev.usage.output_tokens === 'number') outputTokens = ev.usage.output_tokens
            if (typeof ev.usage.cache_read_input_tokens === 'number') cachedTokens = ev.usage.cache_read_input_tokens
            if (typeof ev.usage.cache_creation_input_tokens === 'number') {
              cacheWriteTokens = ev.usage.cache_creation_input_tokens
            }
          }
          break
        case 'error':
          yield { type: 'error', message: ev.error?.message ?? 'provider stream error' }
          return
        case 'message_stop':
          if (inputTokens || outputTokens || cachedTokens || cacheWriteTokens) yield usageEvent()
          yield { type: 'stop' }
          return
        default:
          break
      }
    }
    if (inputTokens || outputTokens || cachedTokens || cacheWriteTokens) yield usageEvent()
    yield { type: 'stop' }
  } catch (err) {
    // A caller abort (user cancel) surfaces here as an AbortError on the body
    // read — a clean stop, not a provider error worth logging/showing.
    if (signal?.aborted || (err as Error)?.name === 'AbortError') {
      yield { type: 'stop' }
      return
    }
    yield { type: 'error', message: err instanceof Error ? err.message : String(err) }
  }
}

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
import { tokenService, estimateToolTokens, estimateMessageTokens } from './TokenService'
import { normalizeConvo, fitToContext } from './conversation'
import { effortWireValue, thinkingBudget } from './reasoning'
import { effectiveMaxTokens, isNativeAnthropic } from './wire'
import { dataUrlToProviderImage } from './image'
import { parseSSE } from './stream'
import { streamReadFailureKind } from './errorKind'
import type { AnthropicStreamEvent, AnthropicContentBlock, AnthropicTool } from './types'

/** Context data the body builder needs from the service's warm caches. */
export interface AnthropicBuildContext {
  /** The model's context window (resolved, incl. the default fallback). */
  contextWindow: number
  /** The registry-reported context length (undefined when unknown). */
  rawContextLength: number | undefined
  /** The model's resolved maximum single-response output tokens. */
  maxOutputTokens?: number
  /** Request the model's full maxOutputTokens ceiling on this call (compaction/subagents). */
  requestMaxOutput?: boolean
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

  const normalized = normalizeConvo(messages.filter((m) => m.role !== 'system'), {
    keepAllImages: ctx.keepAllImages
  })
  const reasoningOn = Boolean(reasoningEffort && reasoningEffort !== 'off')
  const nativeAnthropic = isNativeAnthropic(p.baseURL)

  // Output room RESERVED FOR HISTORY-FITTING — deliberately NOT the wire
  // generation cap (that is computed after fitting, below). Fed the RESOLVED
  // window, never the provider-RAW length: the raw length is `undefined` for any
  // model whose window comes from the curated registry (every Claude/GPT family
  // over a proxy), which pinned this to the 8k floor and truncated long turns
  // mid-work. Kept modest on purpose so history keeps the lion's share of the
  // window; a reasoning turn still reserves its thinking budget + reply headroom
  // BEFORE fitting, so native-Anthropic thinking can't push input past the
  // window. This reservation carries NO artificial ceiling into generation.
  const reserveBase = effectiveMaxTokens('anthropic', maxTokens, ctx.contextWindow, ctx.maxOutputTokens)
  const thinkBudget = reasoningOn && nativeAnthropic ? Math.max(1024, thinkingBudget(reasoningEffort)) : 0
  const fitReserve = thinkBudget > 0 ? Math.max(reserveBase, thinkBudget + 1024) : reserveBase

  const systemTokens = tokenService.countText(fullSystem)
  const toolTokens = estimateToolTokens(tools)
  const fitted = fitToContext(normalized, ctx.contextWindow, fitReserve, systemTokens + toolTokens, {
    preserveHistory: ctx.preserveHistory
  })
  const convo = fitted.map((m) => toAnthropicMessage(m, stripImages))

  // Wire `max_tokens`. Anthropic REQUIRES a positive value:
  //  • Explicit maxTokens > 0 is honored (plus any native thinking headroom).
  //  • On AUTO (0) or requestMaxOutput: use the model's full resolved maxOutputTokens
  //    (e.g. 64K for Claude 4/4.5, 128K for Opus 4.6+/Claude 5), clamped to the
  //    remaining context window room so neither native Anthropic nor strict
  //    gateways reject the request with 400.
  const inputTokens =
    systemTokens + toolTokens + fitted.reduce((n, m) => n + estimateMessageTokens(m), 0)
  const windowRemaining = Math.max(fitReserve, ctx.contextWindow - inputTokens - 1024)
  let maxOut = fitReserve
  if (maxTokens <= 0 || ctx.requestMaxOutput) {
    if (ctx.maxOutputTokens && ctx.maxOutputTokens > 0) {
      maxOut = Math.max(fitReserve, Math.min(ctx.maxOutputTokens, windowRemaining))
    } else if (!nativeAnthropic) {
      // Unknown model maxOutput on a proxy: allow up to 64K (never 990K which
      // causes strict gateways to 400), floored at fitReserve.
      maxOut = Math.max(fitReserve, Math.min(64_000, windowRemaining))
    }
  } else if (ctx.maxOutputTokens && ctx.maxOutputTokens > 0) {
    maxOut = Math.min(maxOut, ctx.maxOutputTokens)
  }

  const body: Record<string, unknown> = {
    model,
    max_tokens: maxOut,
    stream: true,
    messages: convo
  }

  // Prompt caching (max 4 breakpoints allowed by Anthropic):
  //   1. stableSystem (if non-empty)
  //   2. last tool definition (if tools.length > 0)
  //   3. prior conversation anchor (convo.length - 3) — guarantees incremental
  //      prefix cache hits across multi-step tool loops even on retries/edits
  //   4. latest conversation message (convo.length - 1) — extends cache for next step
  const useCache = p.promptCache !== false
  const cacheControl = cacheControlFor(p.promptCacheTtl)
  if (useCache) {
    const fixedBreakpoints = (fullSystem && stableSystem ? 1 : 0) + (tools.length > 0 ? 1 : 0)
    const convoBudget = Math.max(1, 4 - fixedBreakpoints)
    cacheConversationMessages(convo, cacheControl, convoBudget)
  }
  if (fullSystem) {
    body.system = useCache
      ? [
          ...(stableSystem ? [{ type: 'text', text: stableSystem, cache_control: cacheControl }] : []),
          ...(volatileSystem ? [{ type: 'text', text: volatileSystem }] : [])
        ]
      : fullSystem
  }
  if (tools.length > 0) {
    const anthTools = tools.map(toAnthropicTool) as unknown as Record<string, unknown>[]
    if (useCache && anthTools.length > 0) {
      const last = anthTools.length - 1
      anthTools[last] = { ...anthTools[last], cache_control: cacheControl }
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
    else body.reasoning = { effort: effortWireValue(reasoningEffort) }
  } else {
    body.temperature = temperature
  }
  return body
}

/** An Anthropic cache breakpoint. `ttl` is omitted for the 5-minute default so
 *  those requests stay byte-identical to ones that never specified a lifetime. */
type CacheControl = { type: 'ephemeral'; ttl?: '1h' }

/** Build the `cache_control` value for a configured TTL ('5m' ⇒ no `ttl` field). */
function cacheControlFor(ttl: ProviderSettings['promptCacheTtl'] | undefined): CacheControl {
  return ttl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' }
}

/**
 * Add a prompt-cache breakpoint to the LAST conversation message so the growing
 * message prefix is cached across ReAct steps (see the call site in
 * {@link buildAnthropicBody}). Anthropic requires the `cache_control` marker on a
 * content BLOCK, so a bare-string turn (e.g. the live user prompt) is converted
 * to a single cached text block, and an already-structured turn (tool results /
 * images) gets the marker on its last block. `cache_control` isn't in the
 * {@link AnthropicContentBlock} union (it's a wire-only cache hint, exactly like
 * the tool-schema breakpoint above), so the block is widened through `unknown`.
 * Mutates the freshly-mapped `convo` in place — never the caller's persisted
 * history, which `toAnthropicMessage` already cloned away from.
 */
function markMessageCached(
  msg: { role: string; content: string | AnthropicContentBlock[] } | undefined,
  cacheControl: CacheControl
): boolean {
  if (!msg) return false
  const ephemeral = { cache_control: cacheControl }
  if (typeof msg.content === 'string') {
    if (!msg.content.trim()) return false
    msg.content = [{ type: 'text', text: msg.content, ...ephemeral } as unknown as AnthropicContentBlock]
    return true
  }
  const blocks = msg.content
  const i = blocks.length - 1
  if (i < 0) return false
  blocks[i] = { ...blocks[i], ...ephemeral } as unknown as AnthropicContentBlock
  return true
}

/**
 * Add prompt-cache breakpoints to the conversation tail (within Anthropic's
 * 4-breakpoint ceiling):
 *  - Always mark the LAST message so the newest step extends the warm cache.
 *  - When `maxBreakpoints >= 2` and `convo.length >= 4`, also anchor the
 *    previous turn boundary (`convo.length - 3`), guaranteeing prefix cache hits
 *    across consecutive ReAct steps and retries.
 */
function cacheConversationMessages(
  convo: { role: string; content: string | AnthropicContentBlock[] }[],
  cacheControl: CacheControl,
  maxBreakpoints: number
): void {
  if (convo.length === 0 || maxBreakpoints <= 0) return
  if (maxBreakpoints >= 2 && convo.length >= 4) {
    markMessageCached(convo[convo.length - 3], cacheControl)
  }
  markMessageCached(convo[convo.length - 1], cacheControl)
}

/**
 * Map a ChatMessage to an Anthropic message using the real tool protocol:
 *   • assistant turns with tool calls → `[text?, tool_use…]`
 *   • user turns with tool results    → `[tool_result…, text?]`
 *   • plain turns                      → string, or `[text, image…]` for vision
 * `stripImages` drops all image content (model has no vision endpoint).
 */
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

export function toAnthropicMessage(
  m: ChatMessage,
  stripImages: boolean
): { role: string; content: string | AnthropicContentBlock[] } {
  const role = m.role === 'assistant' ? 'assistant' : 'user'
  const text = coerceWireString(m.content)

  // Assistant turn that requested tools.
  if (role === 'assistant' && m.toolUses && m.toolUses.length > 0) {
    const blocks: AnthropicContentBlock[] = []
    if (text.trim()) blocks.push({ type: 'text', text })
    for (const t of m.toolUses) blocks.push({ type: 'tool_use', id: coerceWireString(t.id), name: coerceWireString(t.name), input: t.input })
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
      const raw = coerceWireString(r.content)
      inner.push({ type: 'text', text: raw.trim() ? raw : '(no output)' })
      if (!stripImages && r.images) {
        for (const url of r.images) {
          const img = imageBlock(url)
          if (img) inner.push(img)
        }
      }
      blocks.push({ type: 'tool_result', tool_use_id: coerceWireString(r.toolUseId), content: inner, is_error: r.isError })
    }
    if (text.trim()) blocks.push({ type: 'text', text })
    return { role, content: blocks }
  }

  // Plain message (with optional images for vision models).
  if (stripImages || !m.images || m.images.length === 0) {
    const fallback = !text.trim() && m.images && m.images.length > 0 ? '(image omitted)' : text
    return { role, content: fallback }
  }
  const blocks: AnthropicContentBlock[] = []
  if (text) blocks.push({ type: 'text', text })
  for (const url of m.images) {
    const img = imageBlock(url)
    if (img) blocks.push(img)
  }
  if (blocks.length === 0) return { role, content: text.trim() ? text : '(image omitted)' }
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
  /**
   * Open tool_use content blocks keyed by their wire `index`.
   *
   * WHY PER-INDEX AND NOT A SINGLE MUTABLE PAIR: this used to be one scalar
   * `blockToolId` + one `blockInputComplete`, on the assumption that Anthropic
   * streams exactly one content block at a time. A translating proxy (an
   * OpenAI→Anthropic bridge) does NOT honour that: it interleaves parallel blocks,
   * so `block A start (inline args) → block B start → late input_json_delta for A`
   * stamped A's tail with B's id. One call then received another's arguments and
   * BOTH ended up as invalid JSON — the `{"__parseError": true}` /
   * "arguments were not valid JSON" loop. `ev.index` is the wire's own block
   * identity, so attributing by it is correct for interleaved and sequential
   * streams alike. A block with no index falls back to a single shared slot,
   * which is exactly the old sequential behaviour.
   */
  const openBlocks = new Map<number, { toolId: string; inputComplete: boolean }>()
  /** The most recently opened tool block, used only when a delta carries no index
   *  (a proxy that omits it) — the sequential-stream assumption, scoped to that case. */
  let lastBlockIndex: number | null = null
  const blockKey = (index: number | undefined): number => (typeof index === 'number' ? index : -1)
  /** Anthropic `cache_creation_input_tokens` — declared in the wire types but
   *  never read before Wave 3.7, so cache WRITES were billed as free. */
  let cacheWriteTokens = 0
  /** The turn's `stop_reason` (arrives on `message_delta`). Kept so a turn that
   *  ended ABNORMALLY — cut off at the output ceiling (`max_tokens`) or refused
   *  — can say so, instead of looking identical to a clean `end_turn`. Without
   *  this a truncated Anthropic turn was a SILENT mid-work stop (the OpenAI path
   *  has always surfaced its `finish_reason`). */
  let stopReason: string | null = null
  let sawTool = false
  const integrity = { done: false, malformed: false }
  /**
   * The model the SERVER says produced this response (`message.model`).
   *
   * Same contract as the OpenAI path: the requested model and the served model
   * are different facts, and only the served one says whose brain wrote the
   * reply. See {@link ProviderStreamEvent.servedModel}.
   */
  let servedModel: string | undefined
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
    },
    ...(servedModel ? { servedModel } : {})
  })
  try {
    for await (const parsed of parseSSE(body, integrity)) {
      const ev = parsed as AnthropicStreamEvent
      switch (ev.type) {
        case 'message_start':
          inputTokens = ev.message?.usage?.input_tokens ?? 0
          // The served model, as the server names it (`message.model`).
          if (!servedModel && typeof ev.message?.model === 'string' && ev.message.model.trim()) {
            servedModel = ev.message.model.trim()
          }
          if (typeof ev.message?.usage?.cache_read_input_tokens === 'number') {
            cachedTokens = ev.message.usage.cache_read_input_tokens
          }
          // Anthropic reports cache WRITES here (message_start), not in
          // message_delta — reading it only from the delta missed it entirely.
          if (typeof ev.message?.usage?.cache_creation_input_tokens === 'number') {
            cacheWriteTokens = ev.message.usage.cache_creation_input_tokens
          }
          break
        case 'content_block_start': {
          const startKey = blockKey(ev.index)
          if (ev.content_block?.type === 'tool_use') {
            sawTool = true
            const toolId = ev.content_block.id ?? `tool_${ev.index ?? 0}`
            openBlocks.set(startKey, { toolId, inputComplete: false })
            lastBlockIndex = startKey
            yield { type: 'tool_use', toolId, toolName: ev.content_block.name ?? '', ...(servedModel ? { servedModel } : {}) }
            // Canonical Anthropic sends `input: {}` here and streams the real
            // arguments as `input_json_delta`. But some Anthropic-COMPATIBLE
            // gateways (a Claude-over-proxy /messages endpoint) deliver a tool's
            // COMPLETE arguments INLINE on this block-start `input` object and send
            // NO delta afterward — notably for PARALLEL tool calls. Reading only
            // the deltas dropped the arguments for those blocks, so batched calls
            // arrived empty ("Provide `path`") or, when a stray delta did arrive,
            // as invalid concatenated JSON — while a single (delta-streamed) call
            // worked. Emit a non-empty inline input as the block's arguments and
            // mark the block complete so its (redundant) deltas are ignored.
            const inline = ev.content_block.input
            if (inline !== undefined && (!inline || typeof inline !== 'object' || Array.isArray(inline))) {
              yield { type: 'error', kind: 'permanent', message: 'Invalid inline provider tool arguments.' }
              return
            }
            if (inline && typeof inline === 'object' && !Array.isArray(inline) && Object.keys(inline).length > 0) {
              const entry = openBlocks.get(startKey)
              if (entry) entry.inputComplete = true
              yield { type: 'tool_input', toolId, inputJson: JSON.stringify(inline), ...(servedModel ? { servedModel } : {}) }
            }
          } else {
            // A text/thinking block closes any tool block sharing this index and
            // clears the no-index fallback, so a later stray delta is dropped
            // rather than appended to an unrelated tool's arguments.
            openBlocks.delete(startKey)
            if (lastBlockIndex === startKey) lastBlockIndex = null
          }
          break
        }
        case 'content_block_stop': {
          // Close the block. Without this the previous implementation kept its
          // `blockToolId` live after a block ended, so any stray delta was
          // attributed to a stale tool id.
          const stopKey = blockKey(ev.index)
          openBlocks.delete(stopKey)
          if (lastBlockIndex === stopKey) lastBlockIndex = null
          break
        }
        case 'content_block_delta': {
          const d = ev.delta
          if (d?.type === 'text_delta' && d.text) yield { type: 'text', text: d.text, ...(servedModel ? { servedModel } : {}) }
          else if (d?.type === 'thinking_delta' && d.thinking) yield { type: 'reasoning', text: d.thinking, ...(servedModel ? { servedModel } : {}) }
          // Anthropic streams one content block at a time, so the delta always
          // belongs to the block that most recently started — but the id is
          // carried anyway (Wave 3.2) so the consumer never has to rely on that.
          // Skip when the block already delivered its COMPLETE input inline on
          // content_block_start (see blockInputComplete) — a redundant delta there
          // would concatenate a second copy into invalid JSON.
          else if (d?.type === 'input_json_delta' && d.partial_json) {
            // Attribute by the wire's own block index. Only when the event carries
            // NO index do we fall back to the most recently opened tool block (the
            // sequential-stream assumption), which is the narrow case the old
            // single-scalar implementation applied to EVERY delta.
            const deltaKey = typeof ev.index === 'number' ? ev.index : lastBlockIndex
            const entry = deltaKey === null ? undefined : openBlocks.get(deltaKey)
            // A block that already delivered COMPLETE inline arguments must ignore
            // its (redundant) deltas — appending them would concatenate a second
            // copy into invalid JSON.
            if (entry && !entry.inputComplete) {
              yield { type: 'tool_input', toolId: entry.toolId, inputJson: d.partial_json, ...(servedModel ? { servedModel } : {}) }
            }
          }
          break
        }
        case 'message_delta':
          // The stop_reason rides on message_delta. Capture it so message_stop
          // below can flag an incomplete turn (max_tokens / refusal).
          if (typeof ev.delta?.stop_reason === 'string') stopReason = ev.delta.stop_reason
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
        case 'message_stop': {
          // A turn that did NOT end normally must say so — otherwise a reply cut
          // off at the output ceiling looks finished and the ReAct loop treats
          // it as a clean end_turn (the "auto-stopped mid-work" symptom). Mirror
          // the OpenAI finish_reason notice; `end_turn`/`tool_use`/`stop_sequence`
          // are normal and stay silent.
          const note = noticeForAnthropicStop(stopReason)
          if (inputTokens || outputTokens || cachedTokens || cacheWriteTokens) yield usageEvent()
          if (sawTool && (note || integrity.malformed)) {
            yield { type: 'error', kind: 'permanent', message: 'Incomplete or malformed provider tool stream. No call was dispatched.' }
            return
          }
          if (note) yield { type: 'notice', message: note }
          yield { type: 'stop', ...(servedModel ? { servedModel } : {}) }
          return
        }
        default:
          break
      }
    }
    if (inputTokens || outputTokens || cachedTokens || cacheWriteTokens) yield usageEvent()
    if (sawTool && (integrity.malformed || noticeForAnthropicStop(stopReason) || (!stopReason && !integrity.done))) {
      yield { type: 'error', kind: 'permanent', message: 'Provider tool stream ended without a valid terminal frame.' }
      return
    }
    // The served model rides on the terminal event too, so it survives a
    // response that reports no usage at all.
    yield { type: 'stop', ...(servedModel ? { servedModel } : {}) }
  } catch (err) {
    // A caller abort (user cancel) surfaces here as an AbortError on the body
    // read — a clean stop, not a provider error worth logging/showing.
    if (signal?.aborted || (err as Error)?.name === 'AbortError') {
      yield { type: 'stop' }
      return
    }
    const kind = streamReadFailureKind(err)
    yield { type: 'error', message: err instanceof Error ? err.message : String(err), ...(kind ? { kind } : {}) }
  }
}

/**
 * Plain-language notice for an Anthropic `stop_reason` that means the reply is
 * INCOMPLETE, so a truncated/declined turn is visible in the UI instead of
 * looking like a finished answer. Mirrors the OpenAI `finish_reason` notice.
 * Normal endings (`end_turn`, `tool_use`, `stop_sequence`, null) → no notice.
 */
function noticeForAnthropicStop(reason: string | null): string | undefined {
  switch (reason) {
    case 'max_tokens':
      return 'The reply reached the output token limit and is incomplete. Ask it to continue, or raise the output limit in Settings.'
    case 'refusal':
      return 'The model stopped this reply, so it is incomplete.'
    default:
      return undefined
  }
}

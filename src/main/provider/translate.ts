import type {
  MessageCreateParams,
  MessageParam,
  RawStreamEvent,
  ContentBlock
} from './types'

/**
 * Anthropic ⇄ OpenAI shim. Codexa's whole agent core speaks the Anthropic
 * Messages wire format (text-before-tools). For non-Anthropic models served by
 * OpenRouter we translate the request body to OpenAI Chat Completions and adapt
 * the OpenAI SSE stream back into the *same* {@link RawStreamEvent}s the
 * Anthropic path produces — so ProviderClient and the Orchestrator are unchanged.
 */

/** Models that should use OpenRouter's native Anthropic `/messages` endpoint. */
export function isAnthropicWire(model: string): boolean {
  return model.toLowerCase().startsWith('anthropic/')
}

// ─── Request: Anthropic body → OpenAI Chat Completions body ──────────────────

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | Array<Record<string, unknown>> | null
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
  tool_call_id?: string
}

export function toOpenAIBody(params: MessageCreateParams): Record<string, unknown> {
  const messages: OpenAIMessage[] = []
  if (params.system) messages.push({ role: 'system', content: params.system })
  for (const m of params.messages) messages.push(...translateMessage(m))

  const body: Record<string, unknown> = {
    model: params.model,
    max_tokens: params.max_tokens,
    temperature: params.temperature ?? 0,
    stream: params.stream ?? true,
    stream_options: { include_usage: true },
    messages
  }
  if (params.tools && params.tools.length > 0) {
    body.tools = params.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.input_schema }
    }))
  }
  return body
}

/** A single Anthropic message can fan out into several OpenAI messages
    (each tool_result becomes its own role:'tool' message). */
function translateMessage(m: MessageParam): OpenAIMessage[] {
  if (typeof m.content === 'string') {
    return [{ role: m.role, content: m.content }]
  }

  const blocks = m.content as ContentBlock[]

  // Assistant turn: text + tool_use → one assistant message with tool_calls.
  if (m.role === 'assistant') {
    let text = ''
    const toolCalls: NonNullable<OpenAIMessage['tool_calls']> = []
    for (const b of blocks) {
      if (b.type === 'text') text += b.text
      else if (b.type === 'tool_use') {
        toolCalls.push({
          id: b.id,
          type: 'function',
          function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) }
        })
      }
    }
    const msg: OpenAIMessage = { role: 'assistant', content: text || null }
    if (toolCalls.length > 0) msg.tool_calls = toolCalls
    return [msg]
  }

  // User turn: may carry tool_result blocks (→ role:'tool') and/or text/images.
  const out: OpenAIMessage[] = []
  const userParts: Array<Record<string, unknown>> = []
  for (const b of blocks) {
    if (b.type === 'tool_result') {
      out.push({ role: 'tool', tool_call_id: b.tool_use_id, content: toolResultText(b.content) })
    } else if (b.type === 'text') {
      userParts.push({ type: 'text', text: b.text })
    } else if (b.type === 'image') {
      userParts.push({
        type: 'image_url',
        image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` }
      })
    }
  }
  const onlyPart = userParts[0]
  if (userParts.length === 1 && onlyPart?.type === 'text') {
    out.push({ role: 'user', content: typeof onlyPart.text === 'string' ? onlyPart.text : '' })
  } else if (userParts.length > 0) {
    out.push({ role: 'user', content: userParts })
  }
  return out
}

function toolResultText(content: string | Array<{ type: string; text?: string }>): string {
  if (typeof content === 'string') return content
  return content
    .map((b) => (b.type === 'text' ? b.text ?? '' : '[image]'))
    .join('\n')
}

// ─── Response: OpenAI SSE → Anthropic RawStreamEvent generator ───────────────

interface OpenAIChunk {
  id?: string
  model?: string
  choices?: Array<{
    delta?: {
      content?: string | null
      tool_calls?: Array<{
        index: number
        id?: string
        function?: { name?: string; arguments?: string }
      }>
    }
    finish_reason?: string | null
  }>
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null
}

/**
 * Translate an OpenAI Chat Completions SSE byte stream into the Anthropic
 * RawStreamEvent sequence (message_start → content_block_* → message_delta →
 * message_stop). Text becomes content block 0; each OpenAI tool_call becomes a
 * subsequent tool_use content block, with argument fragments as input_json_delta.
 */
export async function* parseOpenAISSE(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<RawStreamEvent> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  let started = false
  let id = ''
  let model = ''
  let textOpen = false
  let textIndex = -1
  /** OpenAI tool_call array index → Anthropic content block index. */
  const toolBlock = new Map<number, number>()
  const openBlocks = new Set<number>()
  let nextIndex = 0
  let stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence' | null = null
  let usage = { input_tokens: 0, output_tokens: 0 }

  const ensureStart = (): RawStreamEvent | null => {
    if (started) return null
    started = true
    return { type: 'message_start', message: { id: id || 'oai', model: model || 'openai', usage } }
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      let nl: number
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (!data || data === '[DONE]') continue

        let chunk: OpenAIChunk
        try {
          chunk = JSON.parse(data) as OpenAIChunk
        } catch {
          continue
        }

        if (chunk.id) id = chunk.id
        if (chunk.model) model = chunk.model
        if (chunk.usage) {
          usage = {
            input_tokens: chunk.usage.prompt_tokens ?? usage.input_tokens,
            output_tokens: chunk.usage.completion_tokens ?? usage.output_tokens
          }
        }

        const choice = chunk.choices?.[0]
        const delta = choice?.delta

        if (delta?.content) {
          const start = ensureStart()
          if (start) yield start
          if (!textOpen) {
            textOpen = true
            textIndex = nextIndex++
            openBlocks.add(textIndex)
            yield { type: 'content_block_start', index: textIndex, content_block: { type: 'text', text: '' } }
          }
          yield { type: 'content_block_delta', index: textIndex, delta: { type: 'text_delta', text: delta.content } }
        }

        for (const tc of delta?.tool_calls ?? []) {
          const start = ensureStart()
          if (start) yield start
          let blockIdx = toolBlock.get(tc.index)
          if (blockIdx === undefined) {
            blockIdx = nextIndex++
            toolBlock.set(tc.index, blockIdx)
            openBlocks.add(blockIdx)
            yield {
              type: 'content_block_start',
              index: blockIdx,
              content_block: { type: 'tool_use', id: tc.id ?? `call_${blockIdx}`, name: tc.function?.name ?? '', input: {} }
            }
          }
          if (tc.function?.arguments) {
            yield {
              type: 'content_block_delta',
              index: blockIdx,
              delta: { type: 'input_json_delta', partial_json: tc.function.arguments }
            }
          }
        }

        if (choice?.finish_reason) {
          stopReason =
            choice.finish_reason === 'tool_calls'
              ? 'tool_use'
              : choice.finish_reason === 'length'
                ? 'max_tokens'
                : 'end_turn'
        }
      }
    }
  } finally {
    reader.releaseLock()
  }

  const start = ensureStart()
  if (start) yield start
  for (const idx of openBlocks) yield { type: 'content_block_stop', index: idx }
  yield { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage }
  yield { type: 'message_stop' }
}

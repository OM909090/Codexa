import { parseSSE } from './stream'
import { isAnthropicWire, toOpenAIBody, parseOpenAISSE } from './translate'
import type {
  MessageCreateParams,
  AssistantMessage,
  TextBlock,
  ToolUseBlock,
  Usage,
  ProviderStreamEvent,
  RawStreamEvent
} from './types'

export interface ProviderConfig {
  baseURL: string // e.g. https://openrouter.ai/api/v1 (no trailing slash)
  messagesPath: string // e.g. /messages
  apiKey: string
  model: string
  maxTokens: number
  temperature: number
  /** OpenRouter attribution headers + anything else. */
  extraHeaders?: Record<string, string>
  anthropicVersion?: string
}

export function buildProviderConfig(s: { provider: { baseURL: string; apiKey: string; model: string; maxTokens: number; temperature: number } }, model?: string): ProviderConfig {
  return {
    baseURL: s.provider.baseURL,
    messagesPath: '/messages',
    apiKey: s.provider.apiKey,
    model: model ?? s.provider.model,
    maxTokens: s.provider.maxTokens,
    temperature: s.provider.temperature,
    extraHeaders: { 'HTTP-Referer': 'https://codexa.local', 'X-Title': 'Codexa' }
  }
}

type StreamParams = Omit<MessageCreateParams, 'model' | 'max_tokens' | 'stream'> & {
  model?: string
  max_tokens?: number
}

/**
 * Single Anthropic-Messages-protocol client pointed at OpenRouter. No vendor
 * SDK — native fetch + SSE. Streams text first, then tool_use blocks, so the
 * UI can show the assistant's message before any tool runs.
 */
export class ProviderClient {
  constructor(private readonly config: ProviderConfig) {}

  private url(path?: string): string {
    return `${this.config.baseURL.replace(/\/$/, '')}${path ?? this.config.messagesPath}`
  }

  private headers(stream: boolean): Record<string, string> {
    const h: Record<string, string> = {
      'content-type': 'application/json',
      authorization: `Bearer ${this.config.apiKey}`,
      'anthropic-version': this.config.anthropicVersion ?? '2023-06-01',
      ...this.config.extraHeaders
    }
    if (stream) h['accept'] = 'text/event-stream'
    return h
  }

  async *streamMessage(params: StreamParams, signal?: AbortSignal): AsyncGenerator<ProviderStreamEvent> {
    const body: MessageCreateParams = {
      model: params.model ?? this.config.model,
      max_tokens: params.max_tokens ?? this.config.maxTokens,
      temperature: params.temperature ?? this.config.temperature,
      stream: true,
      system: params.system,
      messages: params.messages,
      tools: params.tools
    }

    // Idle timeout: 60s with no events → abort and yield error.
    const idleController = new AbortController()
    const IDLE_TIMEOUT_MS = 60_000
    let idleTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      idleController.abort(new Error('Stream idle timeout — no events received for 60s'))
    }, IDLE_TIMEOUT_MS)
    const resetIdleTimer = (): void => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        idleController.abort(new Error('Stream idle timeout — no events received for 60s'))
      }, IDLE_TIMEOUT_MS)
    }
    const clearIdleTimer = (): void => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
    }

    // Combine caller's signal with idle timeout signal
    const combinedSignal = signal
      ? (typeof AbortSignal.any === 'function'
        ? AbortSignal.any([signal, idleController.signal])
        : signal)
      : idleController.signal

    // Anthropic models use OpenRouter's native /messages; everything else routes
    // through /chat/completions with the translate.ts shim. Both paths yield the
    // identical RawStreamEvent sequence below.
    const anthropic = isAnthropicWire(body.model)
    const url = anthropic ? this.url() : this.url('/chat/completions')
    const requestBody = anthropic ? body : toOpenAIBody(body)

    let res: Response
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: this.headers(true),
        body: JSON.stringify(requestBody),
        signal: combinedSignal
      })
    } catch (e) {
      clearIdleTimer()
      const msg = (e as Error).message
      if (msg.includes('idle timeout')) {
        yield { type: 'error', message: 'Provider stream idle timeout — no data received for 60s' }
      } else {
        yield { type: 'error', message: `Network error: ${msg}` }
      }
      return
    }

    if (!res.ok || !res.body) {
      // V8: Sanitize error — never expose response body which may contain
      // auth headers, internal paths, or other sensitive details.
      yield { type: 'error', message: `Provider error: ${res.status}` }
      return
    }

    const stream: AsyncGenerator<RawStreamEvent> = anthropic ? parseSSE(res.body) : parseOpenAISSE(res.body)

    const blocks: Array<TextBlock | ToolUseBlock> = []
    const partialJson: Record<number, string> = {}
    let messageId = ''
    let model = body.model
    let usage: Usage = { input_tokens: 0, output_tokens: 0 }
    let stopReason: AssistantMessage['stop_reason'] = null
    let emittedStop = false

    for await (const event of stream) {
      // Reset idle timer on each event received
      if (idleTimer) resetIdleTimer()
      switch (event.type) {
        case 'message_start':
          messageId = event.message.id
          model = event.message.model
          usage = { ...usage, ...event.message.usage }
          break

        case 'content_block_start':
          blocks[event.index] =
            event.content_block.type === 'text'
              ? { type: 'text', text: event.content_block.text ?? '' }
              : { type: 'tool_use', id: event.content_block.id, name: event.content_block.name, input: {} }
          if (event.content_block.type === 'tool_use') {
            partialJson[event.index] = ''
            yield {
              type: 'tool_use_start',
              index: event.index,
              id: event.content_block.id,
              name: event.content_block.name
            }
          }
          break

        case 'content_block_delta':
          if (event.delta.type === 'text_delta') {
            const b = blocks[event.index] as TextBlock
            if (b) b.text += event.delta.text
            yield { type: 'text_delta', text: event.delta.text }
          } else if (event.delta.type === 'input_json_delta') {
            partialJson[event.index] = (partialJson[event.index] ?? '') + event.delta.partial_json
            yield { type: 'tool_input_delta', index: event.index, partialJson: event.delta.partial_json }
          }
          break

        case 'content_block_stop': {
          const b = blocks[event.index]
          if (b?.type === 'tool_use') {
            const parsed = safeJSON(partialJson[event.index] ?? '{}')
            if (parsed === null) {
              yield { type: 'error', message: 'Failed to parse tool input' }
              break
            }
            b.input = parsed
          }
          break
        }

        case 'message_delta':
          stopReason = event.delta.stop_reason
          usage = { ...usage, ...event.usage }
          break

        case 'message_stop': {
          const message: AssistantMessage = {
            id: messageId,
            role: 'assistant',
            model,
            content: blocks.filter(Boolean),
            stop_reason: stopReason,
            usage
          }
          emittedStop = true
          yield { type: 'message_stop', message }
          break
        }

        case 'error':
          yield { type: 'error', message: event.error?.message ?? 'stream error' }
          break

        case 'ping':
        default:
          break
      }
    }

    clearIdleTimer()

    // Some endpoints close the stream without an explicit message_stop frame.
    if (!emittedStop) {
      // L-4: if the last block is a tool_use, the model intended to invoke
      // it but the stream ended before sending message_stop. Force
      // stop_reason='tool_use' so the orchestrator enters the tool-execution
      // phase instead of treating the turn as 'end_turn'.
      const lastIsToolUse = blocks.some((b) => b?.type === 'tool_use')
      yield {
        type: 'message_stop',
        message: {
          id: messageId,
          role: 'assistant',
          model,
          content: blocks.filter(Boolean),
          stop_reason: lastIsToolUse ? 'tool_use' : (stopReason ?? 'end_turn'),
          usage
        }
      }
    }
  }
}

function safeJSON(text: string): Record<string, unknown> | null {
  try {
    return JSON.parse(text || '{}')
  } catch {
    return null
  }
}

import Anthropic from '@anthropic-ai/sdk'
import { BaseProvider } from './BaseProvider'
import { llmGateway } from '../LLMGateway'
import type {
  ModelInfo, ChatMessage,
  LLMRequest, LLMStreamCallback,
} from '../types'
import { estimateTokens } from '../../utils/tokens'
import { getThinkingBudgetTokens, isThinkingEnabled } from '../../utils/thinking'

export const ANTHROPIC_MODELS: ModelInfo[] = [
  {
    id: 'claude-opus-4-6',
    name: 'Claude Opus 4.6',
    provider: 'anthropic',
    capabilities: {
      supportsThinking: true, supportsTools: true, supportsVision: true, supportsStreaming: true,
      maxContextTokens: 200_000, maxOutputTokens: 32_000,
      thinkingTokenBudgets: { low: 1024, medium: 8000, high: 32000, max: 32000 },
    },
    pricing: { inputPer1M: 15, outputPer1M: 75, thinkingPer1M: 75 },
  },
  {
    id: 'claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6',
    provider: 'anthropic',
    capabilities: {
      supportsThinking: true, supportsTools: true, supportsVision: true, supportsStreaming: true,
      maxContextTokens: 200_000, maxOutputTokens: 16_000,
      thinkingTokenBudgets: { low: 1024, medium: 5000, high: 16000, max: 16000 },
    },
    pricing: { inputPer1M: 3, outputPer1M: 15, thinkingPer1M: 15 },
  },
  {
    id: 'claude-haiku-4-5-20251001',
    name: 'Claude Haiku 4.5',
    provider: 'anthropic',
    capabilities: {
      supportsThinking: false, supportsTools: true, supportsVision: true, supportsStreaming: true,
      maxContextTokens: 200_000, maxOutputTokens: 8_096,
    },
    pricing: { inputPer1M: 0.8, outputPer1M: 4 },
  },
]

export class AnthropicProvider extends BaseProvider {
  readonly type = 'anthropic' as const
  private client: Anthropic

  constructor(
    apiKey?: string,
    oauthAccessToken?: string,
    baseUrl?: string,
  ) {
    super()
    const credential = apiKey ?? oauthAccessToken ?? ''
    const opts: ConstructorParameters<typeof Anthropic>[0] = { apiKey: credential }
    if (baseUrl) opts.baseURL = baseUrl
    if (oauthAccessToken && !apiKey) opts.authToken = oauthAccessToken
    this.client = new Anthropic(opts)
  }

  async listModels(): Promise<ModelInfo[]> {
    return ANTHROPIC_MODELS
  }

  async validateKey(): Promise<boolean> {
    try {
      await this.client.messages.create({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1,
        messages: [{ role: 'user', content: 'hi' }],
      })
      return true
    } catch (e: any) {
      if (e?.status === 401) return false
      return true
    }
  }

  async countTokens(messages: ChatMessage[], model: ModelInfo): Promise<number> {
    try {
      const convMsgs = messages
        .filter((m) => m.role !== 'system')
        .map((m) => ({
          role: (m.role === 'tool' ? 'user' : m.role) as 'user' | 'assistant',
          content: this.toAnthropicCountContent(m),
        }))
      const result = await (this.client.messages as any).countTokens({
        model: model.id,
        messages: convMsgs,
      })
      return result.input_tokens as number
    } catch {
      return estimateTokens(this.messagesToText(messages))
    }
  }

  private toAnthropicCountContent(m: ChatMessage): any {
    if (m.content && m.content.length > 0) {
      return m.content.map((b) => {
        if (b.type === 'text') return { type: 'text', text: b.text ?? '' }
        if (b.type === 'thinking') return { type: 'text', text: b.text ?? '' }
        if (b.type === 'image' && b.imageBase64) {
          return { type: 'image', source: { type: 'base64', media_type: b.imageMediaType, data: b.imageBase64 } }
        }
        if (b.type === 'tool_use') return { type: 'tool_use', id: b.toolId, name: b.toolName, input: b.toolInput }
        if (b.type === 'tool_result') return { type: 'tool_result', tool_use_id: b.toolResultId, content: b.toolResultContent, is_error: b.toolResultIsError }
        return { type: 'text', text: m.rawText ?? '' }
      })
    }
    return m.rawText
  }

  async chat(request: LLMRequest, onEvent: LLMStreamCallback): Promise<void> {
    // The stream itself is not retryable (we cannot replay partial tokens),
    // but transient connection errors BEFORE the first byte arrive are
    // re-tried by the gateway. We resolve the model first to surface any
    // auth/usage errors before we commit to opening a stream.
    await llmGateway.withRetry(
      () => this.runChatStream(request, onEvent),
      { label: `anthropic:${request.model.id}` },
    )
  }

  private async runChatStream(request: LLMRequest, onEvent: LLMStreamCallback): Promise<void> {
    const conversationMessages = request.messages
      .filter((m) => m.role !== 'system')
      .map((m) => this.toAnthropicMessage(m))

    const thinking = isThinkingEnabled(request.thinkingLevel, request.model)
      ? {
          type: 'enabled' as const,
          budget_tokens: getThinkingBudgetTokens(request.thinkingLevel, request.model) ?? 5000,
        }
      : undefined

    const tools = request.tools?.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema as any,
    }))

    onEvent({ type: 'message_start' })

    // Track cumulative usage across the stream so message_end reports the
    // correct totals (Anthropic sends input tokens on message_start and
    // output tokens on message_delta, and the delta event may fire
    // multiple times for long responses).
    const usageTotals = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }

    const streamParams: any = {
      model: request.model.id,
      max_tokens: request.maxOutputTokens ?? request.model.capabilities.maxOutputTokens,
      system: request.systemPrompt ?? '',
      messages: conversationMessages,
      tools: tools,
      stream: true,
    }

    if (thinking) {
      streamParams.thinking = thinking
    }
    // Prompt caching: mark the system prompt for ephemeral cache (5 min).
    // Anthropic supports up to 4 cache breakpoints — we use system + last 3
    // tools for optimal reuse of large tool schemas.
    if (request.systemPrompt) {
      streamParams.system = [
        { type: 'text', text: request.systemPrompt, cache_control: { type: 'ephemeral' } },
      ]
    }
    if (tools && tools.length > 0) {
      streamParams.tools = tools.map((t: any, i: number) => {
        // Add cache breakpoints to the last 3 tool definitions (or all if fewer)
        const isCacheBreakpoint = i >= tools.length - 3
        return isCacheBreakpoint ? { ...t, cache_control: { type: 'ephemeral' } } : t
      })
    }

    const stream = this.client.messages.stream(streamParams)

    let activeToolId = ''
    let activeToolName = ''
    let lastStopReason: string = 'end_turn'

    for await (const event of stream) {
      switch (event.type) {
        case 'content_block_start': {
          const block = (event as any).content_block
          if (!block) break
          if (block.type === 'thinking') {
            onEvent({ type: 'thinking_start' })
          } else if (block.type === 'redacted_thinking') {
            // Treat as opaque thinking token; emit an end so consumers don't hang
            onEvent({ type: 'thinking_start' })
            onEvent({ type: 'thinking_delta', delta: '[redacted]' })
            onEvent({ type: 'thinking_end' })
          } else if (block.type === 'text') {
            onEvent({ type: 'text_start' })
          } else if (block.type === 'tool_use') {
            activeToolId = block.id
            activeToolName = block.name
            onEvent({ type: 'tool_use_start', toolId: activeToolId, toolName: activeToolName })
          }
          break
        }

        case 'content_block_delta': {
          const delta = (event as any).delta
          if (!delta) break
          if (delta.type === 'thinking_delta') {
            onEvent({ type: 'thinking_delta', delta: delta.thinking })
          } else if (delta.type === 'signature_delta') {
            // sigil for thinking — ignore
          } else if (delta.type === 'text_delta') {
            onEvent({ type: 'text_delta', delta: delta.text })
          } else if (delta.type === 'input_json_delta') {
            onEvent({ type: 'tool_use_delta', toolId: activeToolId, toolName: activeToolName, toolInputDelta: delta.partial_json })
          }
          break
        }

        case 'content_block_stop': {
          const block = (event as any).content_block
          if (block?.type === 'thinking') onEvent({ type: 'thinking_end' })
          else if (block?.type === 'text') onEvent({ type: 'text_end' })
          else if (block?.type === 'tool_use') onEvent({ type: 'tool_use_end', toolId: activeToolId, toolName: activeToolName })
          break
        }

        case 'message_delta': {
          const delta = (event as any).delta
          const usage = (event as any).usage
          if (delta?.stop_reason) lastStopReason = delta.stop_reason
          if (usage) {
            // Accumulate output tokens (Anthropic may emit multiple message_delta
            // events for very long responses)
            usageTotals.outputTokens = Math.max(usageTotals.outputTokens, usage.output_tokens ?? 0)
          }
          break
        }

        case 'message_start': {
          const msg = (event as any).message
          if (msg?.usage) {
            usageTotals.inputTokens = msg.usage.input_tokens ?? 0
            usageTotals.outputTokens = msg.usage.output_tokens ?? 0
            usageTotals.cacheReadTokens = (msg.usage as any).cache_read_input_tokens ?? 0
            usageTotals.cacheWriteTokens = (msg.usage as any).cache_creation_input_tokens ?? 0
            onEvent({
              type: 'message_start',
              usage: {
                inputTokens: usageTotals.inputTokens,
                outputTokens: 0,
                cacheReadTokens: usageTotals.cacheReadTokens,
                cacheWriteTokens: usageTotals.cacheWriteTokens,
              },
            })
          }
          break
        }

        case 'message_stop': {
          // Final event — emit message_end with the cumulative usage so
          // consumers (ChatRunner / Orchestrator) can track token spend.
          onEvent({
            type: 'message_end',
            stopReason: lastStopReason as any,
            usage: {
              inputTokens: usageTotals.inputTokens,
              outputTokens: usageTotals.outputTokens,
              cacheReadTokens: usageTotals.cacheReadTokens,
              cacheWriteTokens: usageTotals.cacheWriteTokens,
            },
          })
          break
        }
      }
    }
  }

  private toAnthropicMessage(msg: ChatMessage): { role: string; content: any } {
    if (msg.content.length === 1 && msg.content[0].type === 'text' && msg.role !== 'tool') {
      return { role: msg.role, content: msg.content[0].text ?? msg.rawText }
    }

    const content: any[] = []
    for (const block of msg.content) {
      if (block.type === 'text') {
        content.push({ type: 'text', text: block.text })
      } else if (block.type === 'thinking') {
        // Skip — the Anthropic API does not accept 'thinking' content blocks
        // in input messages. Thinking is only valid as a server-side response
        // block. Sending it would result in a 400 error from the API.
        continue
      } else if (block.type === 'tool_use') {
        content.push({ type: 'tool_use', id: block.toolId, name: block.toolName, input: block.toolInput })
      } else if (block.type === 'tool_result') {
        content.push({
          type: 'tool_result',
          tool_use_id: block.toolResultId,
          content: block.toolResultContent,
          is_error: block.toolResultIsError ?? false,
        })
      } else if (block.type === 'image' && block.imageBase64) {
        content.push({
          type: 'image',
          source: { type: 'base64', media_type: block.imageMediaType, data: block.imageBase64 },
        })
      }
    }

    // 'system' must not appear here (we filter it out at chat()), but be defensive
    const role = msg.role === 'tool' ? 'user' : (msg.role === 'system' ? 'user' : msg.role)
    return { role, content }
  }
}

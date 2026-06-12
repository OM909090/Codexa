import OpenAI from 'openai'
import { BaseProvider } from './BaseProvider'
import type { ModelInfo, ChatMessage, LLMRequest, LLMStreamCallback, ThinkingLevel } from '../types'
import { estimateTokens } from '../../utils/tokens'
import { reasoningEffortForLevel } from '../../utils/thinking'

export const OPENAI_MODELS: ModelInfo[] = [
  {
    id: 'gpt-4o', name: 'GPT-4o', provider: 'openai',
    capabilities: { supportsThinking: false, supportsTools: true, supportsVision: true, supportsStreaming: true, maxContextTokens: 128_000, maxOutputTokens: 16_384 },
    pricing: { inputPer1M: 2.5, outputPer1M: 10 },
  },
  {
    id: 'o3', name: 'o3', provider: 'openai',
    capabilities: { supportsThinking: true, supportsTools: true, supportsVision: true, supportsStreaming: true, maxContextTokens: 200_000, maxOutputTokens: 100_000, thinkingTokenBudgets: { low: 1024, medium: 8192, high: 50000, max: 50000 } },
    pricing: { inputPer1M: 10, outputPer1M: 40 },
  },
  {
    id: 'o4-mini', name: 'o4-mini', provider: 'openai',
    capabilities: { supportsThinking: true, supportsTools: true, supportsVision: true, supportsStreaming: true, maxContextTokens: 200_000, maxOutputTokens: 100_000, thinkingTokenBudgets: { low: 1024, medium: 4096, high: 20000, max: 20000 } },
    pricing: { inputPer1M: 1.1, outputPer1M: 4.4 },
  },
  {
    id: 'gpt-4o-mini', name: 'GPT-4o mini', provider: 'openai',
    capabilities: { supportsThinking: false, supportsTools: true, supportsVision: true, supportsStreaming: true, maxContextTokens: 128_000, maxOutputTokens: 16_384 },
    pricing: { inputPer1M: 0.15, outputPer1M: 0.6 },
  },
]

export class OpenAIProvider extends BaseProvider {
  readonly type = 'openai' as const
  protected client: OpenAI

  constructor(apiKey?: string, baseUrl?: string, oauthAccessToken?: string) {
    super()
    const credential = apiKey ?? oauthAccessToken ?? ''
    this.client = new OpenAI({ apiKey: credential, ...(baseUrl ? { baseURL: baseUrl } : {}) })
  }

  async listModels(): Promise<ModelInfo[]> {
    return OPENAI_MODELS
  }

  async validateKey(): Promise<boolean> {
    try {
      await this.client.models.list()
      return true
    } catch { return false }
  }

  async countTokens(messages: ChatMessage[], _model: ModelInfo): Promise<number> {
    try {
      const { encodingForModel } = await import('js-tiktoken')
      const enc = encodingForModel('gpt-4o')
      return enc.encode(this.messagesToText(messages)).length
    } catch {
      return estimateTokens(this.messagesToText(messages))
    }
  }

  async chat(request: LLMRequest, onEvent: LLMStreamCallback): Promise<void> {
    const messages: any[] = []
    for (const m of request.messages) {
      if (m.role === 'system') {
        messages.push({ role: 'system', content: m.rawText || (m.content[0]?.text ?? '') })
      } else if (m.role === 'user') {
        const toolResults = m.content.filter((b) => b.type === 'tool_result')
        const textBlocks = m.content.filter((b) => b.type === 'text')
        const imageBlocks = m.content.filter((b) => b.type === 'image' && b.imageBase64)

        // If message contains tool_result blocks, convert each to a separate 'tool' role message
        // (OpenAI format: tool results are separate messages, not embedded in user message)
        if (toolResults.length > 0) {
          for (const b of toolResults) {
            messages.push({
              role: 'tool',
              tool_call_id: b.toolResultId ?? `unknown-${m.id}`,
              content: typeof b.toolResultContent === 'string' ? b.toolResultContent : JSON.stringify(b.toolResultContent),
            })
          }
        }

        // Handle remaining text/image content as a user message
        const hasTextOrImage = textBlocks.length > 0 || imageBlocks.length > 0
        if (hasTextOrImage) {
          const parts: any[] = []
          for (const b of textBlocks) parts.push({ type: 'text', text: b.text })
          for (const b of imageBlocks) {
            parts.push({ type: 'image_url', image_url: { url: `data:${b.imageMediaType};base64,${b.imageBase64}` } })
          }
          messages.push(parts.length > 1 ? { role: 'user', content: parts } : { role: 'user', content: parts[0]?.text ?? m.rawText })
        }
      } else if (m.role === 'assistant') {
        const toolUses = m.content.filter((b) => b.type === 'tool_use')
        const text = m.content.find((b) => b.type === 'text')?.text ?? m.rawText
        if (toolUses.length > 0) {
          messages.push({
            role: 'assistant',
            content: text || null,
            tool_calls: toolUses.map((b: any) => ({ id: b.toolId, type: 'function', function: { name: b.toolName, arguments: JSON.stringify(b.toolInput ?? {}) } })),
          })
        } else {
          messages.push({ role: 'assistant', content: text })
        }
      } else if (m.role === 'tool') {
        for (const b of m.content) {
          if (b.type === 'tool_result') {
            messages.push({ role: 'tool', tool_call_id: b.toolResultId ?? `unknown-${m.id}`, content: typeof b.toolResultContent === 'string' ? b.toolResultContent : JSON.stringify(b.toolResultContent) })
          }
        }
      }
    }

    if (request.systemPrompt && !messages.find((m: any) => m.role === 'system')) {
      messages.unshift({ role: 'system', content: request.systemPrompt })
    }

    const tools = request.tools?.map((t) => ({
      type: 'function' as const,
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }))

    const isReasoningModel = /^o\d|^o-/i.test(request.model.id)
    const reasoningEffort = isReasoningModel && request.model.capabilities.supportsThinking
      ? reasoningEffortForLevel(request.thinkingLevel)
      : undefined

    onEvent({ type: 'message_start' })
    onEvent({ type: 'text_start' })

    const baseParams: any = {
      model: request.model.id,
      messages,
      tools,
      stream: true,
      stream_options: { include_usage: true },
    }
    if (request.maxOutputTokens) baseParams.max_tokens = request.maxOutputTokens
    if (reasoningEffort) baseParams.reasoning_effort = reasoningEffort
    if (request.temperature !== undefined && !isReasoningModel) baseParams.temperature = request.temperature

    let stream: any
    try {
      stream = await this.client.chat.completions.create(baseParams)
    } catch (err: any) {
      if (reasoningEffort && /reasoning_effort|unsupported|unknown/i.test(err?.message ?? '')) {
        delete baseParams.reasoning_effort
        stream = await this.client.chat.completions.create(baseParams)
      } else {
        throw err
      }
    }

    let inputTokens = 0
    let outputTokens = 0
    let inThinking = false
    let stopReason: 'end_turn' | 'tool_use' | 'max_tokens' = 'end_turn'
    const activeToolCalls = new Map<number, { id: string, name: string }>()

    for await (const chunk of stream) {
      const choice = chunk.choices?.[0]
      if (!choice) {
        if (chunk.usage) {
          inputTokens = chunk.usage.prompt_tokens ?? 0
          outputTokens = chunk.usage.completion_tokens ?? 0
        }
        continue
      }

      const delta = choice.delta as any

      if (delta.reasoning_content) {
        if (!inThinking) {
          inThinking = true
          onEvent({ type: 'thinking_start' })
        }
        onEvent({ type: 'thinking_delta', delta: delta.reasoning_content })
      }

      if (delta.content) {
        if (inThinking) {
          onEvent({ type: 'thinking_end' })
          inThinking = false
          onEvent({ type: 'text_start' })
        }
        onEvent({ type: 'text_delta', delta: delta.content })
      }

      if (delta.tool_calls) {
        if (inThinking) {
          onEvent({ type: 'thinking_end' })
          inThinking = false
        }
        for (const tc of delta.tool_calls) {
          if (tc.id) {
            activeToolCalls.set(tc.index, { id: tc.id, name: tc.function?.name ?? '' })
            onEvent({ type: 'tool_use_start', toolId: tc.id, toolName: tc.function?.name })
          }
          const activeTc = activeToolCalls.get(tc.index)
          if (activeTc && tc.function?.arguments) {
            onEvent({ type: 'tool_use_delta', toolId: activeTc.id, toolName: activeTc.name, toolInputDelta: tc.function.arguments })
          }
        }
      }

      if (chunk.usage) {
        inputTokens = chunk.usage.prompt_tokens ?? 0
        outputTokens = chunk.usage.completion_tokens ?? 0
      }

      if (choice.finish_reason) {
        if (inThinking) { onEvent({ type: 'thinking_end' }); inThinking = false }
        onEvent({ type: 'text_end' })
        if (choice.finish_reason === 'tool_calls') stopReason = 'tool_use'
        else if (choice.finish_reason === 'length') stopReason = 'max_tokens'
        else stopReason = 'end_turn'
        onEvent({ type: 'message_end', stopReason, usage: { inputTokens, outputTokens } })
      }
    }
  }
}

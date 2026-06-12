import type { ModelInfo } from '../llm/types'

export const DEFAULT_MODEL: ModelInfo = {
  id: 'claude-haiku-4-5-20251001',
  name: 'Claude Haiku 4.5',
  provider: 'anthropic',
  capabilities: {
    supportsThinking: false,
    supportsTools: true,
    supportsVision: true,
    supportsStreaming: true,
    maxContextTokens: 200_000,
    maxOutputTokens: 8_096,
  },
  pricing: { inputPer1M: 0.8, outputPer1M: 4 },
}

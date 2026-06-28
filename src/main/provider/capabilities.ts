import type { ModelCapabilities } from './types'

/**
 * Static capability map for known OpenRouter model slugs.
 *
 * TEXT-FIRST PRINCIPLE: when in doubt, assume text-only. A text model can
 * drive every workspace (video, 3D, photo, animation, design) because all
 * tool results include structured text representations. Vision is an
 * enhancement, never a requirement.
 *
 * The map is keyed by substring match against the model ID, so
 * "anthropic/claude-sonnet-4" matches the "claude-sonnet" entry.
 */

interface ModelProfile {
  match: string[]
  capabilities: ModelCapabilities
}

const PROFILES: ModelProfile[] = [
  {
    match: ['claude-sonnet', 'claude-opus', 'claude-3-5', 'claude-3'],
    capabilities: { vision: true, audio: false, toolUse: true, maxContextTokens: 200_000 }
  },
  {
    match: ['claude-haiku'],
    capabilities: { vision: true, audio: false, toolUse: true, maxContextTokens: 200_000 }
  },
  {
    match: ['gpt-4o', 'gpt-4-turbo', 'gpt-4-vision'],
    capabilities: { vision: true, audio: false, toolUse: true, maxContextTokens: 128_000 }
  },
  {
    match: ['gpt-4', 'gpt-3.5'],
    capabilities: { vision: false, audio: false, toolUse: true, maxContextTokens: 8_192 }
  },
  {
    match: ['gemini-2', 'gemini-1.5', 'gemini-pro'],
    capabilities: { vision: true, audio: false, toolUse: true, maxContextTokens: 128_000 }
  },
  {
    match: ['llama-3.2', 'llama-3.3-70b', 'llama-3.3-405b'],
    capabilities: { vision: true, audio: false, toolUse: true, maxContextTokens: 128_000 }
  },
  {
    match: ['llama-3', 'llama-2'],
    capabilities: { vision: false, audio: false, toolUse: true, maxContextTokens: 8_192 }
  },
  {
    match: ['qwen-2.5', 'qwen-2-vl', 'qwen-vl'],
    capabilities: { vision: true, audio: false, toolUse: true, maxContextTokens: 32_768 }
  },
  {
    match: ['qwen-2', 'qwen-1.5'],
    capabilities: { vision: false, audio: false, toolUse: true, maxContextTokens: 32_768 }
  },
  {
    match: ['mistral-large', 'mistral-medium'],
    capabilities: { vision: false, audio: false, toolUse: true, maxContextTokens: 32_768 }
  },
  {
    match: ['pixtral'],
    capabilities: { vision: true, audio: false, toolUse: true, maxContextTokens: 128_000 }
  },
  {
    match: ['deepseek-v3', 'deepseek-r1'],
    capabilities: { vision: false, audio: false, toolUse: true, maxContextTokens: 64_000 }
  },
  {
    match: ['grok-2-vision'],
    capabilities: { vision: true, audio: false, toolUse: true, maxContextTokens: 128_000 }
  },
  {
    match: ['grok'],
    capabilities: { vision: false, audio: false, toolUse: true, maxContextTokens: 32_768 }
  }
]

const DEFAULT_CAPABILITIES: ModelCapabilities = {
  vision: false,
  audio: false,
  toolUse: true,
  maxContextTokens: 32_768
}

/**
 * Detect model capabilities from an OpenRouter model slug.
 * Falls back to text-only (safest) for unknown models.
 */
export function detectCapabilities(model: string): ModelCapabilities {
  const lower = model.toLowerCase()
  for (const profile of PROFILES) {
    if (profile.match.some((m) => lower.includes(m))) {
      return profile.capabilities
    }
  }
  return { ...DEFAULT_CAPABILITIES }
}

/**
 * Check if a model can process image content blocks.
 */
export function hasVision(model: string): boolean {
  return detectCapabilities(model).vision
}

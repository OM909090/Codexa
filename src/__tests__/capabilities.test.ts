import { describe, it, expect } from 'vitest'
import { detectCapabilities, hasVision } from '../main/provider/capabilities'

describe('detectCapabilities', () => {
  it('detects Claude models as vision-capable', () => {
    expect(detectCapabilities('anthropic/claude-sonnet-4').vision).toBe(true)
    expect(detectCapabilities('anthropic/claude-opus-4').vision).toBe(true)
    expect(detectCapabilities('anthropic/claude-haiku-4.5').vision).toBe(true)
  })

  it('detects GPT-4o as vision-capable', () => {
    expect(detectCapabilities('openai/gpt-4o').vision).toBe(true)
  })

  it('detects GPT-4 (non-turbo) as text-only', () => {
    expect(detectCapabilities('openai/gpt-4').vision).toBe(false)
  })

  it('detects Llama 3 as text-only (safest default)', () => {
    expect(detectCapabilities('meta-llama/llama-3-70b-instruct').vision).toBe(false)
  })

  it('detects Llama 3.2 as vision-capable', () => {
    expect(detectCapabilities('meta-llama/llama-3.2-90b-vision').vision).toBe(true)
  })

  it('detects Gemini as vision-capable', () => {
    expect(detectCapabilities('google/gemini-2-flash').vision).toBe(true)
  })

  it('detects DeepSeek as text-only', () => {
    expect(detectCapabilities('deepseek/deepseek-v3').vision).toBe(false)
  })

  it('defaults to text-only for unknown models', () => {
    const caps = detectCapabilities('unknown/random-model-v1')
    expect(caps.vision).toBe(false)
    expect(caps.toolUse).toBe(true)
  })

  it('all models have toolUse=true', () => {
    expect(detectCapabilities('anthropic/claude-sonnet-4').toolUse).toBe(true)
    expect(detectCapabilities('meta-llama/llama-3-70b').toolUse).toBe(true)
    expect(detectCapabilities('unknown/model').toolUse).toBe(true)
  })
})

describe('hasVision', () => {
  it('returns true for vision models', () => {
    expect(hasVision('anthropic/claude-sonnet-4')).toBe(true)
    expect(hasVision('openai/gpt-4o')).toBe(true)
  })

  it('returns false for text-only models', () => {
    expect(hasVision('meta-llama/llama-3-70b')).toBe(false)
    expect(hasVision('deepseek/deepseek-v3')).toBe(false)
  })
})

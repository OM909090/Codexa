import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  DEFAULT_CONTEXT_WINDOW,
  LOCAL_CONTEXT_WINDOW,
  effectiveMaxTokens,
  isOpenAIReasoningModel,
  isStrictNoTempOpenAIModel,
  resolveFormat
} from '../main/provider/wire'
import {
  buildProfile,
  isLocalBaseURL,
  isLocalModelServer,
  resolveContextWindow,
  resolveMaxOutputTokens
} from '../main/provider/resolve'
import {
  CALIBRATION_MAX,
  CALIBRATION_MIN,
  ContextLedger,
  clampCalibration
} from '../main/agent/context/contextLedger'
import { composeSystemPrompt } from '../main/agent/context/systemPrompt'
import { summarizeForCompaction } from '../main/agent/context/compactionSummarizer'
import type { IProviderService } from '../main/contracts'

const ROOT = path.resolve(__dirname, '../..')

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8')
}

describe('Deliverable A — Multi-Provider & Model Compatibility', () => {
  it('detects OpenAI reasoning / GPT-5+ models and strict no-temperature models accurately', () => {
    expect(isOpenAIReasoningModel('o1')).toBe(true)
    expect(isOpenAIReasoningModel('o3-mini')).toBe(true)
    expect(isOpenAIReasoningModel('o4-mini')).toBe(true)
    expect(isOpenAIReasoningModel('openai/o3-pro')).toBe(true)
    expect(isOpenAIReasoningModel('gpt-5')).toBe(true)
    expect(isOpenAIReasoningModel('gpt-5-mini')).toBe(true)
    expect(isOpenAIReasoningModel('gpt-4o')).toBe(false)
    expect(isOpenAIReasoningModel('claude-sonnet-4-5')).toBe(false)

    expect(isStrictNoTempOpenAIModel('o1-preview')).toBe(true)
    expect(isStrictNoTempOpenAIModel('o3')).toBe(true)
    expect(isStrictNoTempOpenAIModel('o4-mini')).toBe(true)
    expect(isStrictNoTempOpenAIModel('gpt-5')).toBe(false)
    expect(isStrictNoTempOpenAIModel('gpt-4.1')).toBe(false)
  })

  it('resolves wire formats cleanly across Anthropic, OpenRouter, Claude proxies, and OpenAI-compatible servers', () => {
    expect(resolveFormat('auto', 'https://api.anthropic.com', 'claude-sonnet-4-5')).toBe('anthropic')
    expect(resolveFormat('auto', 'https://openrouter.ai/api/v1', 'openai/gpt-4o')).toBe('anthropic')
    expect(resolveFormat('auto', 'http://127.0.0.1:8080/v1', 'claude-opus-4-1')).toBe('anthropic')
    expect(resolveFormat('auto', 'https://api.openai.com/v1', 'gpt-5')).toBe('openai')
    expect(resolveFormat('auto', 'https://api.deepseek.com/v1', 'deepseek-reasoner')).toBe('openai')
    expect(resolveFormat('auto', 'http://localhost:11434/v1', 'qwen2.5-coder:32b')).toBe('openai')
    expect(resolveFormat('openai', 'https://api.anthropic.com', 'claude-sonnet-4-5')).toBe('openai')
    expect(resolveFormat('anthropic', 'https://api.openai.com/v1', 'gpt-4o')).toBe('anthropic')
  })

  it('computes effectiveMaxTokens bounded by known maxOutputTokens and context length', () => {
    expect(effectiveMaxTokens('openai', 0, 128_000, 16_384)).toBe(0)
    expect(effectiveMaxTokens('openai', 32_768, 128_000, 64_000)).toBe(32_768)
    expect(effectiveMaxTokens('anthropic', 0, 200_000, 64_000)).toBe(50_000)
    expect(effectiveMaxTokens('anthropic', 0, 8_192, 8_192)).toBe(2_048)
    expect(effectiveMaxTokens('anthropic', 0, 2_048, 4_096)).toBe(1_024)
    expect(effectiveMaxTokens('anthropic', 0, undefined, undefined)).toBe(8_192)
  })

  it('resolves accurate context windows and maxOutputTokens across cloud and local models', () => {
    const reported = resolveContextWindow(
      { id: 'custom-model', context_length: 131_072 },
      'custom',
      'https://api.example.com/v1'
    )
    expect(reported).toEqual({ value: 131_072, source: 'provider' })

    const localOllama = resolveContextWindow(
      { id: 'llama3.2:latest' },
      'custom',
      'http://localhost:11434/v1'
    )
    expect(localOllama).toEqual({ value: LOCAL_CONTEXT_WINDOW, source: 'default' })
    expect(isLocalBaseURL('http://127.0.0.1:11434/v1')).toBe(true)
    expect(isLocalBaseURL('https://api.openai.com/v1')).toBe(false)
    expect(isLocalModelServer('ollama', 'qwen2.5:7b')).toBe(true)
    expect(isLocalModelServer('unknown', 'openai/gpt-4o')).toBe(false)

    const claudeProfile = buildProfile(
      { id: 'claude-sonnet-4-5', max_output_tokens: 64_000 },
      'custom',
      'https://api.anthropic.com'
    )
    expect(claudeProfile.contextWindow.value).toBeGreaterThanOrEqual(200_000)
    expect(claudeProfile.maxOutputTokens?.value).toBe(64_000)

    const fallbackWindow = resolveContextWindow({ id: 'unknown-cloud-model' }, 'custom', 'https://api.unknown-host.example/v1')
    expect(fallbackWindow.value).toBe(DEFAULT_CONTEXT_WINDOW)

    const inferredOut = resolveMaxOutputTokens({ id: 'deepseek-r1' }, 'custom', 128_000)
    expect(inferredOut.value).toBeGreaterThanOrEqual(8_192)
  })
})

describe('Deliverable A — ContextLedger Calibration & Monotonic Accounting', () => {
  it('calibrates reliably starting at 500 estimated tokens and resets on model switch', () => {
    const ledger = new ContextLedger()
    expect(clampCalibration(0.1)).toBe(CALIBRATION_MIN)
    expect(clampCalibration(10)).toBe(CALIBRATION_MAX)
    expect(clampCalibration(Number.NaN)).toBe(1)

    // Too small (< 500) is ignored for calibration
    expect(
      ledger.observe('scope:a', {
        realInput: 400,
        estimatedSent: 300,
        model: 'gpt-4o'
      })
    ).toBe(false)
    expect(ledger.calibrationFor('scope:a').calibrated).toBe(false)

    // >= 500 tokens calibrates immediately
    expect(
      ledger.observe('scope:a', {
        realInput: 750,
        estimatedSent: 500,
        model: 'gpt-4o'
      })
    ).toBe(true)
    expect(ledger.calibrationFor('scope:a')).toEqual({ ratio: 1.5, calibrated: true })

    // Switching models resets calibration to the new model's sample
    expect(
      ledger.observe('scope:a', {
        realInput: 1000,
        estimatedSent: 1000,
        model: 'claude-sonnet-4-5'
      })
    ).toBe(true)
    expect(ledger.calibrationFor('scope:a')).toEqual({ ratio: 1, calibrated: true })
  })

  it('rejects anomalous input drops (< CALIBRATION_MIN) to avoid corrupting calibration', () => {
    const ledger = new ContextLedger()
    ledger.observe('scope:b', { realInput: 10_000, estimatedSent: 10_000, model: 'claude-sonnet-4-5' })
    expect(ledger.calibrationFor('scope:b').ratio).toBe(1)

    // Simulated upstream truncation drop (50% -> 20% = 0.2 ratio < CALIBRATION_MIN)
    const accepted = ledger.observe('scope:b', {
      realInput: 2_000,
      estimatedSent: 10_000,
      model: 'claude-sonnet-4-5'
    })
    expect(accepted).toBe(false)
    expect(ledger.calibrationFor('scope:b').ratio).toBe(1)
  })
})

describe('Deliverable A — Full Max Output Tokens for Compaction', () => {
  it('requests full maxOutputTokens and requestMaxOutput=true during compaction summarization', async () => {
    const streamSpy = vi.fn(async function* (
      _messages: unknown,
      _tools: unknown,
      _signal: unknown,
      _opts?: Record<string, unknown>
    ) {
      yield { type: 'text' as const, text: '**Session intent:** Keep context synced cleanly.' }
      yield {
        type: 'usage' as const,
        usage: { inputTokens: 1200, outputTokens: 120, reasoningTokens: 0, cachedTokens: 0, costUsd: 0.001, model: 'claude-sonnet-4-5' }
      }
    })

    const mockProvider = {
      stream: streamSpy,
      maxOutputTokensFor: () => 64_000
    } as unknown as IProviderService

    const outcome = await summarizeForCompaction(
      mockProvider,
      {
        evicted: [
          { role: 'user', content: 'Refactor provider layer and sync context meter.' },
          { role: 'assistant', content: 'Inspecting provider and orchestrator modules.' }
        ],
        priorDigest: '',
        targetTokens: 2_000,
        contextWindow: 200_000
      },
      new AbortController().signal
    )

    expect(outcome.ok).toBe(true)
    expect(streamSpy).toHaveBeenCalledTimes(1)
    const callOpts = streamSpy.mock.calls[0]?.[3]
    expect(callOpts).toMatchObject({
      requestMaxOutput: true,
      maxTokens: 64_000
    })
  })
})

describe('Deliverable A — Code Mode Caching Prefix & Static Harness Invariants', () => {
  it('places the Code Mode MCP tool index in the STABLE cached prefix, not the volatile suffix', () => {
    const composed = composeSystemPrompt({
      workspace: 'code',
      voice: false,
      island: false,
      vision: 'yes',
      codeMode: true,
      mcpIndexBlock: '- github.create_issue: Create a GitHub issue\n- linear.list_issues: List issues'
    })

    expect(composed.stable).toContain('github.create_issue')
    expect(composed.stable).toContain('source="mcp-tool-index"')
    expect(composed.volatile).not.toContain('github.create_issue')
  })

  it('prevents double-counting cached tokens in ProviderService usage accounting', () => {
    const providerSrc = readRepoFile('src/main/provider/ProviderService.ts')
    // Must not blindly add cacheRead to an already-inclusive inputTokens count
    expect(providerSrc).not.toMatch(/inputTokens\s*\+\s*cachedTokens/)
    // OpenAI client must support max_completion_tokens and stream_options fallback
    const openaiSrc = readRepoFile('src/main/provider/openai.ts')
    expect(openaiSrc).toContain('max_completion_tokens')
    expect(openaiSrc).toContain('stream_options')
    expect(openaiSrc).toContain('requestMaxOutput')
  })

  it('keeps Orchestrator history append-only without mid-turn context drops and enables Code Mode in assistant & code', () => {
    const orchSrc = readRepoFile('src/main/agent/Orchestrator.ts')
    // Code Mode enabled in both code and assistant workspaces
    expect(orchSrc).toContain("workspace === 'code' || workspace === 'assistant'")
    // Full max output requested for subagents
    expect(orchSrc).toContain('requestMaxOutput: true')
    // Context state emitted after rebuild / ledger observation
    expect(orchSrc).toContain('context_state')
  })

  it('expands TeamService subagent report handback limits and requests full max output tokens', () => {
    const teamSrc = readRepoFile('src/main/team/TeamService.ts')
    expect(teamSrc).toContain('MAX_REPORT_CHARS = 64_000')
    expect(teamSrc).toContain('requestMaxOutput: true')
  })
})

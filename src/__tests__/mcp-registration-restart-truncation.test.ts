import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  loadAndClearRestartCheckpoint,
  restartCheckpointPath
} from '../main/core/restartResumption'
import {
  normalizeConfigServerId,
  normalizeLaunchCommand
} from '../main/marketplace/mcpConfigFile'
import { createRestartTools } from '../main/agent/tools/builtin/RestartTools'
import { createMcpDiscoveryTools } from '../main/agent/tools/builtin/McpDiscoveryTools'
import { parseOpenAIStream } from '../main/provider/openai'
import { ContextLedger } from '../main/agent/context/contextLedger'
import { sameModelId } from '../main/provider/modelRegistry'
import { Orchestrator } from '../main/agent/Orchestrator'
import type { IChatService, IMarketplaceService } from '../main/contracts'
import type { WorkspaceId } from '@shared/types'
import type { McpDiscoveryService } from '../main/marketplace/McpDiscoveryService'
import { existsSync, unlinkSync } from 'node:fs'
import { Readable } from 'node:stream'

describe('Issue 1: MCP registration, config parsing, and self-restart auto-resumption', () => {
  beforeEach(() => {
    const p = restartCheckpointPath()
    if (existsSync(p)) unlinkSync(p)
  })

  afterEach(() => {
    const p = restartCheckpointPath()
    if (existsSync(p)) unlinkSync(p)
  })

  it('normalizes script commands with shebang and server ids safely', () => {
    expect(normalizeConfigServerId('My Local Server.v1')).toBe('my-local-server-v1')
    expect(normalizeConfigServerId('')).toMatch(/^srv-/)

    // Direct bare command
    const res1 = normalizeLaunchCommand('node', ['server.js'])
    expect(res1).toEqual({ command: 'node', args: ['server.js'] })
  })

  it('register_mcp_server tool validates input and connects custom MCP servers', async () => {
    const mockMarketplace: Partial<IMarketplaceService> = {
      addMcpServerAsync: vi.fn(async (input) => ({
        item: {
          id: input.id ?? 'mcp.custom.test.123',
          type: 'mcp' as const,
          name: input.name,
          category: 'Custom',
          description: 'test description',
          enabled: true,
          installedAt: Date.now(),
          updatedAt: Date.now()
        },
        tools: ['mcp__test__query_data', 'mcp__test__update_data']
      }))
    }

    const mockDiscovery: Partial<McpDiscoveryService> = {}
    const tools = createMcpDiscoveryTools(mockDiscovery as unknown as McpDiscoveryService, mockMarketplace as unknown as IMarketplaceService)
    const registerTool = tools.find((t) => t.name === 'register_mcp_server')
    expect(registerTool).toBeDefined()

    const res = await registerTool!.run({
      id: 'my-db',
      name: 'Database MCP',
      command: 'node',
      args: ['db-mcp.js']
    }, new AbortController().signal)

    expect(res.isError).toBeFalsy()
    expect(res.text).toContain('Successfully registered and connected MCP server "Database MCP"')
    expect(res.text).toContain('mcp__test__query_data')
    expect(mockMarketplace.addMcpServerAsync).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Database MCP',
      command: 'node',
      args: ['db-mcp.js']
    }))
  })

  it('restart_codexa checkpoints active workspace agents and restores them one-shot', async () => {
    const mockChatService: Partial<IChatService> = {
      getActiveConversations: vi.fn(() => [
        { workspace: 'assistant' as WorkspaceId, sessionId: 'sess-1', key: 'assistant', taskId: 'task-1' },
        { workspace: 'code' as WorkspaceId, sessionId: 'sess-2', key: 'code', taskId: 'task-2' }
      ])
    }

    let relaunchCalled = false
    const tools = createRestartTools({
      chatService: mockChatService as unknown as IChatService,
      relaunchApp: () => { relaunchCalled = true }
    })
    const restartTool = tools.find((t) => t.name === 'restart_codexa')
    expect(restartTool).toBeDefined()

    const result = await restartTool!.run({
      reason: 'registered new postgres MCP server'
    }, new AbortController().signal)

    expect(result.text).toContain('Codexa is restarting now')
    expect(result.text).toContain('2')
    expect(relaunchCalled).toBe(false) // Triggered via setTimeout(..., 600)

    // Verify checkpoint was written to disk
    const resumed = loadAndClearRestartCheckpoint()
    expect(resumed.length).toBe(2)
    expect(resumed[0]?.workspace).toBe('assistant')
    expect(resumed[0]?.resumptionPrompt).toContain('registered new postgres MCP server')
    expect(resumed[1]?.workspace).toBe('code')

    // Verify it is one-shot and cleared on read so restarts cannot loop
    const secondRead = loadAndClearRestartCheckpoint()
    expect(secondRead.length).toBe(0)
  })
})

describe('Issue 2: Upstream model-swap and context truncation guards', () => {
  it('parseOpenAIStream captures served model from chunks and usage blocks', async () => {
    const ssePayload = [
      'data: {"id":"1","model":"inkling-2-small-free","choices":[{"delta":{"content":"Hello"}}]}\n\n',
      'data: {"id":"2","model":"mimo-v2.6-flash-free","choices":[{"finish_reason":"stop"}],"usage":{"prompt_tokens":45820,"completion_tokens":20}}\n\n',
      'data: [DONE]\n\n'
    ].join('')

    const stream = Readable.from(Buffer.from(ssePayload))
    const events: any[] = []
    for await (const ev of parseOpenAIStream(stream)) {
      events.push(ev)
    }

    const usageEv = events.find((e) => e.type === 'usage')
    expect(usageEv).toBeDefined()
    expect(usageEv.servedModel).toBe('mimo-v2.6-flash-free')
    expect(usageEv.usage.model).toBe('mimo-v2.6-flash-free')

    const stopEv = events.find((e) => e.type === 'stop')
    expect(stopEv?.servedModel).toBe('mimo-v2.6-flash-free')
  })

  it('contextLedger does not discard image-carrying requests when prompt is large', () => {
    const ledger = new ContextLedger()
    const scope = 'test-scope'

    // When prompt is small, hasImages is skipped to avoid tile variance distortion
    const smallSampleAccepted = ledger.observe(scope, {
      realInput: 3000,
      estimatedSent: 3000,
      hasImages: true
    })
    expect(smallSampleAccepted).toBe(false)

    // When prompt is large (>= 10,000 tokens), text dominates and sample is accepted
    const largeSampleAccepted = ledger.observe(scope, {
      realInput: 45000,
      estimatedSent: 45000,
      hasImages: true
    })
    expect(largeSampleAccepted).toBe(true)

    // When ratio < CALIBRATION_MIN (severe drop), it is rejected from moving EWMA
    const truncatedSampleAccepted = ledger.observe(scope, {
      realInput: 20000,
      estimatedSent: 82000,
      hasImages: false
    })
    expect(truncatedSampleAccepted).toBe(false)
  })

  it('sameModelId correctly distinguishes substitute models', () => {
    expect(sameModelId('inkling-2-small-free', 'mimo-v2.6-flash-free')).toBe(false)
    expect(sameModelId('oc/inkling-2-small-free', 'opencode/inkling-2-small-free')).toBe(true)
  })

  it('Orchestrator rejects response from substituted model and resends request to requested model', async () => {
    const events: any[] = []
    let callCount = 0

    const mockProvider = {
      modelVision: () => 'unknown',
      contextWindowFor: () => 200_000,
      activeModelInfo: () => ({ id: 'inkling-2-small-free', name: 'Inkling 2 Small', contextWindow: 200_000 }),
      warmModel: async () => undefined,
      listModels: async () => [],
      stream: async function* () {
        callCount++
        if (callCount === 1) {
          // Attempt 1: Upstream gateway swaps model to mimo-v2.6-flash-free
          yield { type: 'text', text: 'Wrong model hallucinated output' }
          yield {
            type: 'usage',
            usage: {
              inputTokens: 1000,
              outputTokens: 20,
              cachedTokens: 0,
              model: 'mimo-v2.6-flash-free',
              requestedModel: 'inkling-2-small-free',
              servedModel: 'mimo-v2.6-flash-free'
            }
          }
          yield { type: 'stop', servedModel: 'mimo-v2.6-flash-free' }
        } else {
          // Attempt 2: Resent to requested model inkling-2-small-free
          yield { type: 'text', text: 'Correct output from requested model' }
          yield {
            type: 'usage',
            usage: {
              inputTokens: 8985,
              outputTokens: 20,
              cachedTokens: 0,
              model: 'inkling-2-small-free',
              requestedModel: 'inkling-2-small-free',
              servedModel: 'inkling-2-small-free'
            }
          }
          yield { type: 'stop', servedModel: 'inkling-2-small-free' }
        }
      }
    } as any

    const mockRegistry = {
      has: () => false,
      listFor: () => [],
      execute: async () => ({ text: 'ok' }),
      isDestructive: () => false,
      isParallelSafe: () => true
    } as any

    const mockBus = {
      emit: (ch: string, ev: any) => { if (ch === 'agent:event') events.push(ev) },
      on: () => () => undefined,
      listenerCount: () => 1
    } as any

    const orch = new Orchestrator(mockProvider, mockRegistry, mockBus)
    await orch.run({
      taskId: 't-swap-test',
      workspace: 'code',
      prompt: 'Refactor this code',
      signal: new AbortController().signal
    })

    // Verified that call was retried / resent!
    expect(callCount).toBe(2)

    // Verified that notice was emitted about rejected model substitution
    const notices = events.filter((e) => e.type === 'notice')
    expect(notices.some((n) => n.text?.includes('Rejected response from substituted model'))).toBe(true)

    // Verified that final answer is from the correct model, not the wrong one
    const textDeltas = events.filter((e) => e.type === 'text_delta')
    expect(textDeltas.some((t) => t.text?.includes('Correct output'))).toBe(true)
  })
})

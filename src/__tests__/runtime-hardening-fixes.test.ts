import { describe, it, expect, vi } from 'vitest'
import { buildOpenAIBody } from '../main/provider/openai'
import { IngestionCoordinator } from '../main/knowledge/IngestionCoordinator'
import { MultimodalExtractor } from '../main/knowledge/MultimodalExtractor'
import { ProviderSettings } from '../shared/settings'

describe('Runtime hardening and background worker fixes', () => {
  it('omits reasoning_effort from OpenAI wire body when model does not support reasoning', () => {
    const settings = ProviderSettings.parse({
      model: 'oc/glm-5.3-flash-free',
      baseURL: 'http://localhost:8080/v1',
      apiKey: 'test-key',
      reasoningEffort: 'low',
      maxTokens: 1024,
      temperature: 0.7
    })
    const msgs = [{ role: 'user' as const, content: 'hello' }]
    const body = buildOpenAIBody(msgs, [], settings, false, {
      contextWindow: 128_000,
      rawContextLength: 128_000,
      supportsReasoning: false
    })

    expect(body).not.toHaveProperty('reasoning_effort')
    expect(body).not.toHaveProperty('reasoning')
    expect(body).toHaveProperty('temperature', 0.7)
  })

  it('includes reasoning_effort on OpenAI wire body when model supports reasoning', () => {
    const settings = ProviderSettings.parse({
      model: 'openai/o3-mini',
      baseURL: 'http://localhost:8080/v1',
      apiKey: 'test-key',
      reasoningEffort: 'low',
      maxTokens: 1024,
      temperature: 0.7
    })
    const msgs = [{ role: 'user' as const, content: 'hello' }]
    const body = buildOpenAIBody(msgs, [], settings, false, {
      contextWindow: 128_000,
      rawContextLength: 128_000,
      supportsReasoning: true
    })

    expect(body).toHaveProperty('reasoning_effort', 'low')
  })

  it('registers in-memory chat attachments with valid non-null storageRef and contentHash', () => {
    let capturedAsset: Record<string, unknown> | null = null
    const fakeRepo = {
      upsertAsset: vi.fn((asset: Record<string, unknown>) => {
        capturedAsset = asset
      }),
      asset: vi.fn((_id: string) => capturedAsset)
    }

    const coord = Object.create(IngestionCoordinator.prototype) as IngestionCoordinator
    ;(coord as unknown as { repo: unknown }).repo = fakeRepo

    const extractor = new MultimodalExtractor(coord)

    // Register attachment without explicit storageRef (in-memory dataUrl or text)
    const assetId = extractor.registerChatAttachment(
      {
        name: 'screenshot.png',
        mime: 'image/png',
        kind: 'image',
        dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNiAAAABgADNjd8qAAAAABJRU5ErkJggg=='
      },
      { workspace: 'whatsapp' }
    )

    expect(assetId).toBeTruthy()
    expect(fakeRepo.upsertAsset).toHaveBeenCalledTimes(1)
    expect(capturedAsset).toBeDefined()
    // TS narrows closure-assigned variables to the initializer; re-widen here.
    const asset = capturedAsset as unknown as Record<string, unknown>
    expect(asset.storageRef).toBeDefined()
    expect(typeof asset.storageRef).toBe('string')
    expect((asset.storageRef as string).length).toBeGreaterThan(0)
    expect(asset.contentHash).toBeDefined()
    expect(typeof asset.contentHash).toBe('string')
    expect((asset.contentHash as string).length).toBeGreaterThan(0)
  })
})

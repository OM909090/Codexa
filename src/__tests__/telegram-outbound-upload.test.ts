import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import {
  TelegramBotService,
  describeFetchFailure,
  isTransientFetchError,
  isTransientHttpStatus
} from '../main/services/TelegramBridge'
import { defaultSettings } from '../shared/settings'
import type { Settings, DeepPartialSettings } from '../shared/settings'
import type { IChatService, IConfigService } from '../main/contracts'

/**
 * OUTBOUND media upload resilience (uploadMedia).
 *
 * The bug: uploadMedia did a SINGLE buffered multipart POST with no retry, so any
 * transient blip — surfaced by undici as a bare `fetch failed` wrapping
 * ECONNRESET / EPIPE / socket hang up — failed the whole send, while a plain TEXT
 * reply on the same connection succeeded. Five consecutive "upload failed: fetch
 * failed" errors before the sixth attempt landed.
 *
 * The fix mirrors the inbound download hardening: bounded retry with backoff for
 * TRANSIENT failures, no retry for PERMANENT ones (4xx), `retry_after` honoured on
 * 429, and the real cause unwrapped from undici's cause chain so the reported
 * error is actionable instead of "fetch failed".
 *
 * `undiciFetch` is imported by the module, so the tests mock the `undici` module.
 * The backoff is stubbed via the private `delay` so the suite stays fast.
 */
vi.mock('undici', () => {
  class FakeFormData {
    private readonly parts: Array<[string, unknown]> = []
    append(k: string, v: unknown): void {
      this.parts.push([k, v])
    }
  }
  return { fetch: vi.fn(), FormData: FakeFormData }
})

const undici = await import('undici')
const fetchMock = undici.fetch as unknown as ReturnType<typeof vi.fn>

function makeConfig(botToken = 'TOKEN'): IConfigService {
  const settings = defaultSettings()
  settings.telegram = { enabled: false, botToken, allowedChatIds: [], allowAll: true }
  return {
    get: () => settings,
    redacted: () => settings,
    save: (patch: DeepPartialSettings): Settings => {
      if (patch.telegram) Object.assign(settings.telegram, patch.telegram)
      return settings
    },
    lastChange: () => null
  }
}

class FakeChat implements IChatService {
  async start(): Promise<{ taskId: string }> {
    return { taskId: 't' }
  }
  cancel(): void {}
  cancelWorkspace(): void {}
  isTaskActive(): boolean { return false }
  clearSessionMemory(): void {}
  resetConversation(): string {
    return 'r'
  }
}

interface UploadInternals {
  uploadMedia(
    chatId: number,
    type: 'image' | 'video' | 'document' | 'audio' | 'sticker',
    media: { bytes: Buffer; filename: string; mime: string },
    caption?: string
  ): Promise<void>
  delay(ms: number): Promise<void>
}

/** A bridge with the backoff neutralized; `delays` records what it WOULD wait. */
function makeBridge(botToken = 'TOKEN'): { up: UploadInternals; delays: number[] } {
  const bridge = new TelegramBotService(makeConfig(botToken), new FakeChat(), new EventBus())
  const up = bridge as unknown as UploadInternals
  const delays: number[] = []
  vi.spyOn(up, 'delay').mockImplementation(async (ms: number) => {
    delays.push(ms)
  })
  return { up, delays }
}

const MEDIA = { bytes: Buffer.from([1, 2, 3, 4]), filename: 'pic.png', mime: 'image/png' }
const ok = (): unknown => ({ ok: true, status: 200, json: async () => ({ ok: true }) })
const httpFail = (status: number, body: Record<string, unknown> = {}): unknown => ({
  ok: false,
  status,
  json: async () => ({ ok: false, ...body })
})
/** An undici-style rejection: generic outer message, real cause underneath. */
const fetchFailed = (code = 'ECONNRESET', inner = 'read ECONNRESET'): Error => {
  const cause = Object.assign(new Error(inner), { code })
  return Object.assign(new TypeError('fetch failed'), { cause })
}

afterEach(() => {
  fetchMock.mockReset()
  vi.restoreAllMocks()
})

describe('uploadMedia — transient upload retry (the reported bug)', () => {
  it('RETRIES a transient "fetch failed" and succeeds on a later attempt', async () => {
    const { up, delays } = makeBridge()
    fetchMock
      .mockRejectedValueOnce(fetchFailed())
      .mockRejectedValueOnce(fetchFailed('EPIPE', 'write EPIPE'))
      .mockResolvedValueOnce(ok())

    await expect(up.uploadMedia(42, 'image', MEDIA)).resolves.toBeUndefined()

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(delays).toHaveLength(2) // backed off between attempts
  })

  it('rebuilds the multipart body for each attempt (never re-sends a consumed body)', async () => {
    const { up } = makeBridge()
    fetchMock.mockRejectedValueOnce(fetchFailed()).mockResolvedValueOnce(ok())
    await up.uploadMedia(42, 'image', MEDIA)
    const bodies = fetchMock.mock.calls.map((c) => (c[1] as { body: unknown }).body)
    expect(bodies).toHaveLength(2)
    expect(bodies[0]).not.toBe(bodies[1]) // a distinct FormData per attempt
  })

  it('gives up after 3 attempts and reports the UNWRAPPED cause, not just "fetch failed"', async () => {
    const { up } = makeBridge()
    fetchMock.mockRejectedValue(fetchFailed())

    await expect(up.uploadMedia(42, 'image', MEDIA)).rejects.toThrow(/after 3 attempts/i)
    expect(fetchMock).toHaveBeenCalledTimes(3)

    fetchMock.mockClear()
    fetchMock.mockRejectedValue(fetchFailed())
    const err = await up.uploadMedia(42, 'image', MEDIA).catch((e: Error) => e)
    // The actionable part: the real code surfaces, not only the generic wrapper.
    expect(String(err)).toContain('ECONNRESET')
  })

  it('retries a 5xx server error', async () => {
    const { up } = makeBridge()
    fetchMock.mockResolvedValueOnce(httpFail(502)).mockResolvedValueOnce(ok())
    await expect(up.uploadMedia(42, 'document', MEDIA)).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('retries a 429 and honours Telegram\u2019s retry_after', async () => {
    const { up, delays } = makeBridge()
    fetchMock.mockResolvedValueOnce(httpFail(429, { parameters: { retry_after: 3 } })).mockResolvedValueOnce(ok())
    await expect(up.uploadMedia(42, 'image', MEDIA)).resolves.toBeUndefined()
    expect(delays).toEqual([3000]) // 3s from retry_after, not the default backoff
  })

  it('does NOT retry a permanent 4xx — fails fast with the API description', async () => {
    const { up } = makeBridge()
    fetchMock.mockResolvedValue(httpFail(400, { description: 'Bad Request: chat not found' }))
    await expect(up.uploadMedia(42, 'image', MEDIA)).rejects.toThrow(/chat not found/)
    expect(fetchMock).toHaveBeenCalledTimes(1) // no pointless re-send
  })

  it('succeeds on the first attempt without any delay (no regression for the happy path)', async () => {
    const { up, delays } = makeBridge()
    fetchMock.mockResolvedValue(ok())
    await expect(up.uploadMedia(42, 'image', MEDIA)).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(delays).toEqual([])
  })

  it('fails before any request when the bot token is missing (no retry of a config error)', async () => {
    const { up } = makeBridge('')
    await expect(up.uploadMedia(42, 'image', MEDIA)).rejects.toThrow(/token is not configured/i)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('failure classifiers (pure)', () => {
  it('describeFetchFailure unwraps the cause chain undici hides', () => {
    expect(describeFetchFailure(fetchFailed())).toContain('fetch failed')
    expect(describeFetchFailure(fetchFailed())).toContain('ECONNRESET')
    expect(describeFetchFailure(new Error('plain'))).toBe('plain')
    expect(describeFetchFailure('boom')).toBe('boom')
  })

  it('describeFetchFailure tolerates a cyclic cause chain', () => {
    const a = new Error('a') as Error & { cause?: unknown }
    const b = new Error('b') as Error & { cause?: unknown }
    a.cause = b
    b.cause = a
    expect(() => describeFetchFailure(a)).not.toThrow()
    expect(describeFetchFailure(a)).toBe('a <- b')
  })

  it('isTransientFetchError accepts transport blips and rejects real programming errors', () => {
    for (const e of [fetchFailed(), fetchFailed('EPIPE', 'write EPIPE'), new Error('socket hang up'), new Error('other side closed')]) {
      expect(isTransientFetchError(e)).toBe(true)
    }
    expect(isTransientFetchError(new TypeError('Failed to parse URL from /bad'))).toBe(false)
    expect(isTransientFetchError(new Error('Telegram bot token is not configured'))).toBe(false)
  })

  it('isTransientHttpStatus retries 429 + 5xx only', () => {
    expect(isTransientHttpStatus(429)).toBe(true)
    expect(isTransientHttpStatus(500)).toBe(true)
    expect(isTransientHttpStatus(503)).toBe(true)
    expect(isTransientHttpStatus(400)).toBe(false)
    expect(isTransientHttpStatus(401)).toBe(false)
    expect(isTransientHttpStatus(403)).toBe(false)
    expect(isTransientHttpStatus(404)).toBe(false)
  })
})

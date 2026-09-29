import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { TelegramBotService } from '../main/services/TelegramBridge'
import { defaultSettings } from '../shared/settings'
import type { Settings, DeepPartialSettings } from '../shared/settings'
import type { IChatService, IConfigService } from '../main/contracts'

/**
 * Telegram inbound media download reliability (downloadInbound): a transient
 * getFile/fetch failure is RETRIED up to 3 attempts (with backoff) before giving
 * up, using a 45s fetch timeout — so flaky media downloads succeed instead of
 * dropping to a text label the agent then blindly re-tries. An oversize file is a
 * PERMANENT skip (no download, no retry).
 *
 * downloadInbound is private and uses `this.bot.api.getFile` + the global fetch,
 * so the test primes those on a headlessly-constructed bridge (the same
 * construction the other telegram bridge tests use) and stubs global fetch.
 */
function makeConfig(): IConfigService {
  const settings = defaultSettings()
  settings.telegram = { enabled: false, botToken: '', allowedChatIds: [], allowAll: true }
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

interface DownloadInternals {
  bot: unknown
  activeToken: string
  downloadInbound(
    fileId: string,
    mime: string,
    name: string,
    kind: 'image' | 'file'
  ): Promise<{ name: string; mime: string; kind: string; dataUrl: string } | null>
}

function makeBridge(): DownloadInternals {
  const bridge = new TelegramBotService(makeConfig(), new FakeChat(), new EventBus())
  return bridge as unknown as DownloadInternals
}

afterEach(() => vi.unstubAllGlobals())

describe('TelegramBotService.downloadInbound — inbound media reliability', () => {
  it('retries a transient failure up to 3 attempts, then succeeds — with a 45s fetch timeout', async () => {
    const b = makeBridge()
    const getFile = vi.fn(async () => ({ file_path: 'photos/x.jpg', file_size: 100 }))
    b.bot = { api: { getFile } }
    b.activeToken = 'TOKEN'
    let n = 0
    const fetchMock = vi.fn(async () => {
      n++
      if (n < 3) return { ok: false, status: 500 } as unknown as Response
      return { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]).buffer } as unknown as Response
    })
    vi.stubGlobal('fetch', fetchMock)
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')

    const att = await b.downloadInbound('fid', 'image/jpeg', 'x.jpg', 'image')

    expect(att).not.toBeNull()
    expect(att!.dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true)
    expect(getFile).toHaveBeenCalledTimes(3)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(timeoutSpy).toHaveBeenCalledWith(45_000)
    timeoutSpy.mockRestore()
  }, 15_000)

  it('skips an oversize file without downloading or retrying (permanent skip)', async () => {
    const b = makeBridge()
    const getFile = vi.fn(async () => ({ file_path: 'x', file_size: 20 * 1024 * 1024 }))
    b.bot = { api: { getFile } }
    b.activeToken = 'TOKEN'
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const att = await b.downloadInbound('fid', 'image/jpeg', 'x.jpg', 'image')

    expect(att).toBeNull()
    expect(getFile).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns null after exhausting all 3 attempts on persistent failure', async () => {
    const b = makeBridge()
    b.bot = { api: { getFile: vi.fn(async () => ({ file_path: 'x', file_size: 10 })) } }
    b.activeToken = 'TOKEN'
    const fetchMock = vi.fn(async () => {
      throw new Error('network down')
    })
    vi.stubGlobal('fetch', fetchMock)

    const att = await b.downloadInbound('fid', 'image/jpeg', 'x.jpg', 'image')

    expect(att).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(3)
  }, 15_000)
})

/**
 * Telegram receive-capability verification + self-healing liveness monitor.
 *
 * The bridge used to emit setHealth('connected') the instant the grammy runner
 * launched — proving nothing about INBOUND flow. Two mechanisms now keep the
 * dot truthful:
 *   • verifyReceivable(): getMe() (reachable?) + getWebhookInfo() (a webhook
 *     makes Telegram refuse getUpdates → long-polling receives nothing, so the
 *     polling-only app clears it). It is QUIET on a getMe miss (returns
 *     reachable:false, no error) because boot-time network isn't always ready.
 *   • healthTick(): the periodic monitor that RE-probes, recovers the dot to
 *     connected once reachable again, degrades on a real break, escalates a
 *     persistent outage to ONE error, and defers to the runner supervisor
 *     during a 409 poll-conflict so it can't false-green.
 *
 * Headless harness (mirrors telegram-degradation.test.ts): the bridge is NOT
 * started; we drive the real private methods with a fake grammy `bot.api` and
 * assert the returned health + the reports/health transitions on the bus.
 */
import { describe, expect, it, vi } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { TelegramBotService } from '../main/services/TelegramBridge'
import { defaultSettings } from '../shared/settings'
import type { Settings, DeepPartialSettings } from '../shared/settings'
import type { AppError, ChannelHealth } from '../shared/types'
import type { IChatService, IConfigService } from '../main/contracts'

function makeConfig(): IConfigService {
  const settings = defaultSettings()
  settings.telegram = { enabled: false, botToken: '', allowedChatIds: [], allowAll: false }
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
    return { taskId: 'task-verify' }
  }
  cancel(): void {}
  cancelWorkspace(): void {}
  isTaskActive(): boolean { return false }
  clearSessionMemory(): void {}
  resetConversation(): string {
    return 'reset'
  }
}

function makeBridge(): { bridge: TelegramBotService; bus: EventBus; appErrors: AppError[]; healths: ChannelHealth[] } {
  const bus = new EventBus()
  const appErrors: AppError[] = []
  const healths: ChannelHealth[] = []
  bus.on('app:error', (e) => appErrors.push(e as AppError))
  bus.on('channel:health', (h) => healths.push(h as ChannelHealth))
  const bridge = new TelegramBotService(makeConfig(), new FakeChat(), bus)
  return { bridge, bus, appErrors, healths }
}

interface FakeApi {
  getMe: ReturnType<typeof vi.fn>
  getWebhookInfo: ReturnType<typeof vi.fn>
  deleteWebhook: ReturnType<typeof vi.fn>
}

function goodApi(): FakeApi {
  return {
    getMe: vi.fn().mockResolvedValue({ id: 1, is_bot: true }),
    getWebhookInfo: vi.fn().mockResolvedValue({ url: '' }),
    deleteWebhook: vi.fn()
  }
}

function probe(bridge: TelegramBotService, api: FakeApi): Promise<{ status: ChannelHealth['status']; detail?: string; reachable: boolean }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (bridge as any).verifyReceivable(api)
}

/** Prime the private runtime state healthTick reads (bot.api + runner), without
 *  starting the network runner. */
function prime(bridge: TelegramBotService, api: FakeApi, runnerRunning = true): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const b = bridge as any
  b.bot = { api }
  b.activeEnabled = true
  b.runner = { isRunning: () => runnerRunning }
}

function tick(bridge: TelegramBotService): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (bridge as any).healthTick()
}

describe('TelegramBridge.verifyReceivable', () => {
  it('is QUIET on a getMe miss: returns retrying+reachable:false with no error report (boot blips must not cry wolf)', async () => {
    const { bridge, appErrors } = makeBridge()
    const api: FakeApi = {
      getMe: vi.fn().mockRejectedValue(new Error('Network request failed')),
      getWebhookInfo: vi.fn(),
      deleteWebhook: vi.fn()
    }

    const health = await probe(bridge, api)

    expect(health.status).toBe('retrying')
    expect(health.reachable).toBe(false)
    expect(api.getWebhookInfo).not.toHaveBeenCalled()
    expect(api.deleteWebhook).not.toHaveBeenCalled()
    // The escalation is deferred to the monitor — no immediate error.
    expect(appErrors.some((e) => e.code === 'telegram.unreachable')).toBe(false)
  })

  it('clears a registered webhook and returns connected (reports telegram.webhook_cleared)', async () => {
    const { bridge, appErrors } = makeBridge()
    const api: FakeApi = {
      getMe: vi.fn().mockResolvedValue({ id: 1, is_bot: true, username: 'codexa_bot' }),
      getWebhookInfo: vi.fn().mockResolvedValue({ url: 'https://example.com/tg-hook' }),
      deleteWebhook: vi.fn().mockResolvedValue(true)
    }

    const health = await probe(bridge, api)

    expect(api.deleteWebhook).toHaveBeenCalledTimes(1)
    expect(health.status).toBe('connected')
    expect(health.reachable).toBe(true)
    expect(appErrors.some((e) => e.code === 'telegram.webhook_cleared')).toBe(true)
  })

  it('returns degraded + reports telegram.webhook_conflict when the webhook cannot be deleted', async () => {
    const { bridge, appErrors } = makeBridge()
    const api: FakeApi = {
      getMe: vi.fn().mockResolvedValue({ id: 1, is_bot: true }),
      getWebhookInfo: vi.fn().mockResolvedValue({ url: 'https://example.com/tg-hook' }),
      deleteWebhook: vi.fn().mockRejectedValue(new Error('forbidden'))
    }

    const health = await probe(bridge, api)

    expect(health.status).toBe('degraded')
    expect(health.detail).toContain('webhook')
    expect(appErrors.find((e) => e.code === 'telegram.webhook_conflict')?.recoverable).toBe(false)
  })

  it('returns connected with no webhook set and never calls deleteWebhook', async () => {
    const { bridge, appErrors } = makeBridge()
    const api = goodApi()

    const health = await probe(bridge, api)

    expect(health.status).toBe('connected')
    expect(api.deleteWebhook).not.toHaveBeenCalled()
    expect(appErrors.some((e) => e.code === 'telegram.webhook_cleared' || e.code === 'telegram.webhook_conflict')).toBe(false)
  })

  it('stays connected when getWebhookInfo itself fails (non-fatal — getMe already passed)', async () => {
    const { bridge, appErrors } = makeBridge()
    const api: FakeApi = {
      getMe: vi.fn().mockResolvedValue({ id: 1, is_bot: true }),
      getWebhookInfo: vi.fn().mockRejectedValue(new Error('flaky metadata call')),
      deleteWebhook: vi.fn()
    }

    const health = await probe(bridge, api)

    expect(health.status).toBe('connected')
    expect(api.deleteWebhook).not.toHaveBeenCalled()
    expect(appErrors).toHaveLength(0)
  })
})

describe('TelegramBridge.healthTick (liveness monitor)', () => {
  it('recovers the dot to connected when a probe now succeeds', async () => {
    const { bridge, healths } = makeBridge()
    prime(bridge, goodApi(), true)

    await tick(bridge)

    expect(healths.some((h) => h.status === 'connected')).toBe(true)
  })

  it('escalates a PERSISTENT outage to exactly one telegram.unreachable after the threshold', async () => {
    const { bridge, appErrors } = makeBridge()
    const api: FakeApi = {
      getMe: vi.fn().mockRejectedValue(new Error('down')),
      getWebhookInfo: vi.fn(),
      deleteWebhook: vi.fn()
    }
    prime(bridge, api, true)

    // Ticks 1..3 accumulate; the 3rd crosses UNREACHABLE_ESCALATE_TICKS (=3).
    await tick(bridge)
    await tick(bridge)
    await tick(bridge)
    expect(appErrors.filter((e) => e.code === 'telegram.unreachable')).toHaveLength(1)

    // Further failing ticks must NOT re-report the same outage.
    await tick(bridge)
    expect(appErrors.filter((e) => e.code === 'telegram.unreachable')).toHaveLength(1)
  })

  it('re-arms the outage report after recovery (reports again on a NEW outage)', async () => {
    const { bridge, appErrors } = makeBridge()
    const down = { getMe: vi.fn().mockRejectedValue(new Error('down')), getWebhookInfo: vi.fn(), deleteWebhook: vi.fn() }
    prime(bridge, down, true)
    await tick(bridge); await tick(bridge); await tick(bridge) // → 1 report
    expect(appErrors.filter((e) => e.code === 'telegram.unreachable')).toHaveLength(1)

    // Recover.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(bridge as any).bot = { api: goodApi() }
    await tick(bridge)

    // New outage.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(bridge as any).bot = { api: down }
    await tick(bridge); await tick(bridge); await tick(bridge)
    expect(appErrors.filter((e) => e.code === 'telegram.unreachable')).toHaveLength(2)
  })

  it('DEFERS (no probe) while a poll-conflict restart is pending — must not mask the 409 with a false green', async () => {
    const { bridge } = makeBridge()
    const api = goodApi()
    prime(bridge, api, true)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(bridge as any).restartTimer = setTimeout(() => {}, 100_000)

    await tick(bridge)

    expect(api.getMe).not.toHaveBeenCalled()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    clearTimeout((bridge as any).restartTimer)
  })

  it('downgrades to retrying when the poller is not running even though getMe succeeds', async () => {
    const { bridge, healths } = makeBridge()
    prime(bridge, goodApi(), false) // runner.isRunning() === false

    await tick(bridge)

    expect(healths.some((h) => h.status === 'retrying' && h.detail === 'poller not running')).toBe(true)
    expect(healths.some((h) => h.status === 'connected')).toBe(false)
  })
})

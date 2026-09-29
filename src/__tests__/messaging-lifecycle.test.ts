/**
 * FORENSIC lifecycle tests for the long-lived messaging bridges.
 *
 * Covers the shared connection-lifecycle primitives ({@link ReconnectPolicy},
 * {@link raceWithTimeout}) and the Telegram bridge's receive-capability +
 * polling-recovery + send-backpressure behaviour.
 *
 *  Telegram — "fails to connect while another client/session is active"
 *    • getMe/getWebhookInfo cannot see a competing getUpdates consumer, so start
 *      published a green dot over a dead inbound path;
 *    • every restart re-published that green dot on `run()` returning, giving a
 *      permanent connected↔retrying oscillation with zero throughput;
 *    • a rejected TOKEN was retried forever as a transient error.
 *
 * NOTE: the WhatsApp transport moved off Baileys onto the supervised
 * whatsapp-mcp Go bridge (whatsmeow), so the old Baileys socket lifecycle tests
 * (liveness probe / zombie watchdog / connection generations / send-on-dead-
 * socket / reconnect policy wiring) were removed with the socket they exercised.
 * WhatsApp's reactive workspace behaviour is covered by whatsapp-outbox.test.ts,
 * whatsapp-thinking.test.ts and whatsapp-gates.test.ts; the transport itself is
 * an external process validated by its Go build + smoke test.
 *
 * Harness style mirrors the existing bridge tests: no network, no real sockets —
 * the real private lifecycle methods are driven with fakes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GrammyError } from 'grammy'
import { EventBus } from '../main/core/EventBus'
import { TelegramBotService } from '../main/services/TelegramBridge'
import { ReconnectPolicy, raceWithTimeout } from '../main/services/messaging/lifecycle'
import { defaultSettings } from '../shared/settings'
import type { DeepPartialSettings, Settings } from '../shared/settings'
import type { AppError, ChannelHealth } from '../shared/types'
import type { IChatService, IConfigService } from '../main/contracts'

// ── shared fakes ───────────────────────────────────────────────────────────

class FakeChat implements IChatService {
  async start(): Promise<{ taskId: string }> { return { taskId: 'task-1' } }
  cancel(): void {}
  cancelWorkspace(): void {}
  isTaskActive(): boolean { return false }
  clearSessionMemory(): void {}
  resetConversation(): string { return 'reset' }
}

function tgConfig(): IConfigService {
  const settings = defaultSettings()
  settings.telegram = { enabled: true, botToken: 'test-token', allowedChatIds: [42], allowAll: false }
  return {
    get: () => settings,
    redacted: () => settings,
    save: (p: DeepPartialSettings): Settings => {
      if (p.telegram) Object.assign(settings.telegram, p.telegram)
      return settings
    },
    lastChange: () => null
  }
}

interface Harness<T> {
  bridge: T
  bus: EventBus
  health: ChannelHealth[]
  errors: AppError[]
}

function tgHarness(): Harness<TelegramBotService> {
  const bus = new EventBus()
  const health: ChannelHealth[] = []
  const errors: AppError[] = []
  bus.on('channel:health', (h) => health.push(h as ChannelHealth))
  bus.on('app:error', (e) => errors.push(e as AppError))
  return { bridge: new TelegramBotService(tgConfig(), new FakeChat(), bus), bus, health, errors }
}

/** Untyped view of a bridge's private lifecycle state, for the harness only.
 *  Mirrors the `(bridge as any)` pattern the existing bridge tests use to drive
 *  real private lifecycle methods without a live socket or network. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function internals(bridge: unknown): any {
  return bridge
}

function grammyError(code: number, description: string, parameters: Record<string, number> = {}): GrammyError {
  return new GrammyError(
    'Call to Telegram failed',
    { ok: false, error_code: code, description, parameters },
    'getUpdates',
    {}
  )
}

// ═══════════════════════════════════════════════════════════════════════════
// Shared primitives
// ═══════════════════════════════════════════════════════════════════════════

describe('ReconnectPolicy — bounded recovery that is never terminal', () => {
  it('escalates from exponential fast retries to a slow cooldown, and NEVER stops', () => {
    const p = new ReconnectPolicy({ baseMs: 2_000, maxFastMs: 30_000, fastAttempts: 4, cooldownMs: 300_000, jitter: 0 })

    expect([p.next(), p.next(), p.next(), p.next()].map((d) => d.delayMs)).toEqual([2_000, 4_000, 8_000, 16_000])
    expect(p.inCooldown).toBe(false)

    // The 5th failure crosses into cooldown, and reports the escalation ONCE.
    const fifth = p.next()
    expect(fifth.phase).toBe('cooldown')
    expect(fifth.delayMs).toBe(300_000)
    expect(fifth.escalated).toBe(true)
    expect(p.inCooldown).toBe(true)

    // The core regression guard: WhatsApp used to latch `giveUp` here. A hundred
    // further failures must still yield a scheduled retry, and must not re-report.
    for (let i = 0; i < 100; i++) {
      const d = p.next()
      expect(d.delayMs).toBe(300_000)
      expect(d.escalated).toBe(false)
    }
  })

  it('caps the fast phase instead of growing without bound', () => {
    const p = new ReconnectPolicy({ baseMs: 2_000, maxFastMs: 30_000, fastAttempts: 20, jitter: 0 })
    let last = 0
    for (let i = 0; i < 20; i++) last = p.next().delayMs
    expect(last).toBe(30_000)
  })

  it('only a CONFIRMED recovery clears the schedule', () => {
    const p = new ReconnectPolicy({ baseMs: 1_000, fastAttempts: 2, jitter: 0 })
    p.next()
    p.next()
    p.next()
    expect(p.inCooldown).toBe(true)
    p.reset()
    expect(p.attempts).toBe(0)
    expect(p.inCooldown).toBe(false)
    expect(p.next().delayMs).toBe(1_000)
  })

  it('jitter stays within the configured spread and never returns a non-positive delay', () => {
    const lo = new ReconnectPolicy({ jitter: 0.2, random: () => 0 })
    const hi = new ReconnectPolicy({ jitter: 0.2, random: () => 1 })
    expect(lo.withJitter(10_000)).toBe(9_000)
    expect(hi.withJitter(10_000)).toBe(11_000)
    expect(lo.withJitter(1)).toBeGreaterThan(0)
  })
})

describe('raceWithTimeout — the losing side can never become an unhandled rejection', () => {
  it('absorbs a rejection that arrives AFTER the timeout has already won', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (err: unknown): void => { unhandled.push(err) }
    process.on('unhandledRejection', onUnhandled)
    try {
      let rejectLate: (e: Error) => void = () => undefined
      const slow = new Promise<never>((_, reject) => { rejectLate = reject })
      await expect(raceWithTimeout(slow, 5, 'test.race_loser')).rejects.toThrow(/timed out/)
      rejectLate(new Error('late failure'))
      await new Promise((r) => setTimeout(r, 20))
      expect(unhandled).toHaveLength(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('passes the winner through untouched', async () => {
    await expect(raceWithTimeout(Promise.resolve('ok'), 1_000, 'test.race_loser')).resolves.toBe('ok')
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// Telegram
// ═══════════════════════════════════════════════════════════════════════════

interface TgApi {
  getMe: ReturnType<typeof vi.fn>
  getWebhookInfo: ReturnType<typeof vi.fn>
  deleteWebhook: ReturnType<typeof vi.fn>
  getUpdates: ReturnType<typeof vi.fn>
}

function tgApi(over: Partial<TgApi> = {}): TgApi {
  return {
    getMe: vi.fn().mockResolvedValue({ id: 1, is_bot: true }),
    getWebhookInfo: vi.fn().mockResolvedValue({ url: '' }),
    deleteWebhook: vi.fn().mockResolvedValue(true),
    getUpdates: vi.fn().mockResolvedValue([]),
    ...over
  }
}

describe('Telegram receive-capability — seeing a conflict that getMe cannot see', () => {
  it('detects a competing getUpdates consumer via the pre-probe (409 → conflict, NOT connected)', async () => {
    const { bridge } = tgHarness()
    const api = tgApi({
      getUpdates: vi.fn().mockRejectedValue(grammyError(409, 'Conflict: terminated by other getUpdates request'))
    })

    const check = await internals(bridge).verifyReceivable(api, { probeUpdates: true })

    expect(check.conflict).toBe(true)
    expect(check.status).toBe('retrying')
    expect(check.detail).toBe('polling conflict')
    expect(check.reachable).toBe(true)
  })

  it('NEVER probes getUpdates unless asked, so the liveness monitor cannot conflict with our own poller', async () => {
    const { bridge } = tgHarness()
    const api = tgApi()
    const check = await internals(bridge).verifyReceivable(api)
    expect(api.getUpdates).not.toHaveBeenCalled()
    expect(check.status).toBe('connected')
  })

  it('classifies a rejected TOKEN as unrecoverable instead of a transient outage', async () => {
    const { bridge } = tgHarness()
    const api = tgApi({ getMe: vi.fn().mockRejectedValue(grammyError(401, 'Unauthorized')) })
    const check = await internals(bridge).verifyReceivable(api, { probeUpdates: true })
    expect(check.authFailed).toBe(true)
    expect(check.reachable).toBe(true)
    expect(check.status).toBe('disconnected')
  })

  it('treats an inconclusive pre-probe as "proceed", not as a conflict', async () => {
    const { bridge } = tgHarness()
    const api = tgApi({ getUpdates: vi.fn().mockRejectedValue(new Error('socket hang up')) })
    const check = await internals(bridge).verifyReceivable(api, { probeUpdates: true })
    expect(check.status).toBe('connected')
    expect(check.conflict).toBe(undefined)
  })

  it('stops fighting a webhook another integration keeps re-registering', async () => {
    const { bridge, errors } = tgHarness()
    const b = internals(bridge)
    const api = tgApi({ getWebhookInfo: vi.fn().mockResolvedValue({ url: 'https://other.example/hook' }) })

    // First two encounters clear it — a stray webhook on a polling-only bot.
    await b.verifyReceivable(api)
    b.lastWebhookClearAt = 0 // let the cooldown lapse
    await b.verifyReceivable(api)
    expect(api.deleteWebhook).toHaveBeenCalledTimes(2)

    // Beyond that, deleting it again every monitor tick would just be a tug-of-war
    // over a token we do not exclusively own.
    const check = await b.verifyReceivable(api)
    expect(api.deleteWebhook).toHaveBeenCalledTimes(2)
    expect(check.status).toBe('degraded')
    expect(errors.some((e) => e.code === 'telegram.webhook_conflict' && e.recoverable === false)).toBe(true)
  })
})

describe('Telegram polling recovery — no false green, bounded escalation', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('never reports connected while a conflict persists, and escalates to exactly one report', async () => {
    const { bridge, health, errors } = tgHarness()
    const b = internals(bridge)
    const api = tgApi({
      getUpdates: vi.fn().mockRejectedValue(grammyError(409, 'Conflict: terminated by other getUpdates request'))
    })
    b.bot = { api }
    b.activeEnabled = true
    b.activeToken = 'test-token'

    for (let i = 0; i < 6; i++) {
      b.restartTimer = null
      await b.restartPolling()
    }

    expect(health.some((h) => h.status === 'connected')).toBe(false)
    expect(health.every((h) => h.status === 'retrying')).toBe(true)
    expect(errors.filter((e) => e.code === 'telegram.polling_conflict')).toHaveLength(1)
    expect(errors.find((e) => e.code === 'telegram.polling_conflict')?.recoverable).toBe(false)
    // Still trying — a conflict can clear at any moment when the other process exits.
    expect(b.restartTimer).not.toBe(null)
  })

  it('does not launch a runner it already knows will be rejected', async () => {
    const { bridge, health } = tgHarness()
    const b = internals(bridge)
    b.bot = {
      api: tgApi({
        getUpdates: vi.fn().mockRejectedValue(grammyError(409, 'Conflict: terminated by other getUpdates request'))
      })
    }
    b.activeEnabled = true

    b.restartTimer = null
    await b.restartPolling()

    expect(b.runner).toBe(null)
    expect(b.pollRecovery.attempts).toBe(1)
    expect(health.at(-1)).toMatchObject({ status: 'retrying', detail: 'polling conflict' })
  })

  it('backs off past Telegram\'s long-poll window and keeps growing', () => {
    const { bridge } = tgHarness()
    const b = internals(bridge)
    b.bot = { api: tgApi() }
    b.activeEnabled = true

    const delays: number[] = []
    for (let i = 0; i < 5; i++) {
      b.restartTimer = null
      const armed = vi.spyOn(global, 'setTimeout')
      b.scheduleConflictRestart('polling conflict')
      delays.push(Number(armed.mock.calls.at(-1)?.[1] ?? 0))
      armed.mockRestore()
    }

    // A retry must never land inside the ~30s window Telegram keeps a superseded
    // long-poll alive, or the client collides with its own previous request.
    for (const d of delays) expect(d).toBeGreaterThan(30_000)
    expect(delays[1]).toBeGreaterThan(delays[0] as number)
    expect(delays.at(-1)).toBeGreaterThanOrEqual(delays[2] as number)
  })

  it('stops retrying a rejected token and reports it as unrecoverable', () => {
    const { bridge, health, errors } = tgHarness()
    const b = internals(bridge)
    b.bot = { api: tgApi() }
    b.activeEnabled = true

    b.enterAuthFailed('Unauthorized')

    expect(health.at(-1)).toMatchObject({ status: 'disconnected', detail: 'invalid bot token' })
    expect(errors.filter((e) => e.code === 'telegram.auth_failed')).toHaveLength(1)
    expect(errors.find((e) => e.code === 'telegram.auth_failed')?.recoverable).toBe(false)

    // No further restarts, on any path.
    b.scheduleRestart(1_000, 'retry')
    b.scheduleConflictRestart('retry')
    expect(b.restartTimer).toBe(null)

    // Reported once, not on every subsequent trigger.
    b.enterAuthFailed('Unauthorized')
    expect(errors.filter((e) => e.code === 'telegram.auth_failed')).toHaveLength(1)
  })

  it('the liveness monitor cannot pre-empt a pending poll confirmation with a green dot', async () => {
    const { bridge, health } = tgHarness()
    const b = internals(bridge)
    const api = tgApi()
    b.bot = { api }
    b.activeEnabled = true
    b.runner = { isRunning: () => true }
    b.confirmTimer = setTimeout(() => undefined, 100_000)

    await b.healthTick()

    expect(api.getMe).not.toHaveBeenCalled()
    expect(health.some((h) => h.status === 'connected')).toBe(false)
    clearTimeout(b.confirmTimer)
  })

  it('the liveness monitor stops probing once the token is known-bad', async () => {
    const { bridge } = tgHarness()
    const b = internals(bridge)
    const api = tgApi()
    b.bot = { api }
    b.activeEnabled = true
    b.authFailed = true

    await b.healthTick()

    expect(api.getMe).not.toHaveBeenCalled()
  })

  it('greens the dot only after OBSERVING that the launched poller survived', async () => {
    const { bridge, health } = tgHarness()
    const b = internals(bridge)
    b.bot = { api: tgApi() }
    b.activeEnabled = true
    b.runner = { isRunning: () => true }

    b.schedulePollConfirm()
    expect(health.some((h) => h.status === 'connected')).toBe(false)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(health.some((h) => h.status === 'connected')).toBe(true)
  })

  it('does NOT green the dot when the poller died inside the confirmation window', async () => {
    const { bridge, health } = tgHarness()
    const b = internals(bridge)
    b.bot = { api: tgApi() }
    b.activeEnabled = true
    // grammY flips `running` false the instant the polling task rejects (409/401).
    let running = true
    b.runner = { isRunning: () => running }

    b.schedulePollConfirm()
    running = false
    await vi.advanceTimersByTimeAsync(6_000)

    expect(health.some((h) => h.status === 'connected')).toBe(false)
  })

  it('discards a confirmation whose start generation was superseded', async () => {
    const { bridge, health } = tgHarness()
    const b = internals(bridge)
    b.bot = { api: tgApi() }
    b.activeEnabled = true
    b.runner = { isRunning: () => true }

    b.schedulePollConfirm()
    b.startGen++ // a stop()/restart happened
    await vi.advanceTimersByTimeAsync(6_000)

    expect(health.some((h) => h.status === 'connected')).toBe(false)
  })

  it('recovers to connected once the conflict clears', async () => {
    const { bridge, health } = tgHarness()
    const b = internals(bridge)
    let conflicted = true
    b.bot = {
      api: tgApi({
        getUpdates: vi.fn().mockImplementation(async () => {
          if (conflicted) throw grammyError(409, 'Conflict: terminated by other getUpdates request')
          return []
        })
      })
    }
    b.activeEnabled = true

    b.restartTimer = null
    await b.restartPolling()
    expect(health.at(-1)?.detail).toBe('polling conflict')

    // The other process exits. The next scheduled attempt must actually recover —
    // launching a runner, then confirming it, then going green.
    conflicted = false
    b.restartTimer = null
    b.runner = null
    const launched = { isRunning: () => true }
    b.runner = null
    await b.verifyReceivable(b.bot.api, { probeUpdates: true }).then(async (check: { conflict?: boolean }) => {
      expect(check.conflict).toBe(undefined)
      b.runner = launched
      b.setHealth('retrying', 'verifying poll')
      b.schedulePollConfirm()
      await vi.advanceTimersByTimeAsync(6_000)
    })

    expect(health.at(-1)?.status).toBe('connected')
  })
})

describe('Telegram send — Telegram\'s own backpressure must be honoured', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('waits retry_after on a 429 instead of a fixed backoff that is guaranteed to re-fail', async () => {
    const { bridge } = tgHarness()
    const b = internals(bridge)
    let calls = 0
    const waits: number[] = []
    const sendMessage = vi.fn().mockImplementation(async () => {
      calls++
      if (calls === 1) throw grammyError(429, 'Too Many Requests: retry later', { retry_after: 7 })
      return { message_id: 1 }
    })
    b.bot = { api: { sendMessage } }
    // Run the backoff synchronously and record the delay the bridge asked for.
    const spy = vi.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      waits.push(Number(ms ?? 0))
      fn()
      return 0 as unknown as ReturnType<typeof setTimeout>
    }) as unknown as typeof setTimeout)
    try {
      await expect(b.sendChunk(42, 'hello')).resolves.toBe(true)
    } finally {
      spy.mockRestore()
    }
    // 7 s, not the old fixed 800 ms.
    expect(waits).toContain(7_000)
    expect(calls).toBe(2)
  })

  it('does not burn retries on a PERMANENT 4xx', async () => {
    const { bridge, errors } = tgHarness()
    const b = internals(bridge)
    const sendMessage = vi.fn().mockRejectedValue(grammyError(403, 'Forbidden: bot was blocked by the user'))
    b.bot = { api: { sendMessage } }

    await expect(b.sendChunk(42, 'hello')).resolves.toBe(false)

    expect(sendMessage).toHaveBeenCalledTimes(1)
    // A permanently-rejected reply must not enter the outbox, where it would be
    // retried forever and block everything queued behind it.
    expect(b.outbox.size).toBe(0)
    expect(errors.find((e) => e.code === 'telegram.send_failed')?.recoverable).toBe(false)
  })
})

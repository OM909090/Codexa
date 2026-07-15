import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { TelegramBotService } from '../main/services/TelegramBridge'
import { defaultSettings } from '../shared/settings'
import type { Settings, DeepPartialSettings } from '../shared/settings'
import type { AppError } from '../shared/types'
import type { IChatService, IConfigService } from '../main/contracts'

// ── Telegram bridge hardening fixes ────────────────────────────────────────
//
// Headless harness (mirrors telegram-degradation.test.ts): the bridge is NOT
// started (start() spins up the grammy long-poll runner + hits the network),
// so we wire the REAL onAgentEvent to the bus and drive events / call the real
// private authorize() directly. Covers three fixes:
//   1. allowAll must never be silently wide-open — it logs a SECURITY warning.
//   2. Per-task reply buffer growth is bounded (no unbounded memory).
//   3. Fire-and-forget sends in done/error handlers never leak unhandled
//      rejections.

const CHAT_ID = 4242
const TASK = 'task-tg-fix-1'

// `vi.mock` is hoisted above module-level declarations, so the spy must be
// created inside a hoisted block to be available when the factory runs.
const { warnSpy } = vi.hoisted(() => ({ warnSpy: vi.fn() }))

// Capture the bridge logger's warn() so the allowAll SECURITY warning is
// observable. Other levels are inert no-ops.
vi.mock('@shared/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    debug: vi.fn()
  })
}))

function makeConfig(allowAll: boolean): IConfigService {
  const settings = defaultSettings()
  settings.telegram = { enabled: false, botToken: '', allowedChatIds: [], allowAll }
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
    return { taskId: TASK }
  }
  cancel(): void {}
  cancelWorkspace(): void {}
  clearSessionMemory(): void {}
  resetConversation(): string {
    return 'reset'
  }
  openVoiceSession(): void {}
}

function makeBridge(allowAll = false): {
  bridge: TelegramBotService
  bus: EventBus
  appErrors: AppError[]
} {
  const bus = new EventBus()
  const appErrors: AppError[] = []
  bus.on('app:error', (e) => appErrors.push(e as AppError))
  const bridge = new TelegramBotService(makeConfig(allowAll), new FakeChat(), bus)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  bus.on('agent:event', (ev) => (bridge as any).onAgentEvent(ev))
  return { bridge, bus, appErrors }
}

function bindTask(bridge: TelegramBotService, taskId = TASK, chatId = CHAT_ID): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const b = bridge as any
  b.taskChat.set(taskId, chatId)
  b.taskBuf.set(taskId, '')
}

afterEach(() => {
  warnSpy.mockClear()
})

describe('Telegram bridge hardening fixes', () => {
  it('allowAll authorizes but is never silently wide-open — logs a SECURITY warning', () => {
    const { bridge } = makeBridge(true)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const authorized = (bridge as any).authorize(CHAT_ID) as boolean
    expect(authorized).toBe(true)
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const msg = String(warnSpy.mock.calls[0]?.[0] ?? '')
    expect(msg).toContain('SECURITY')
    expect(msg.toLowerCase()).toContain('allowall')
  })

  it('throttles the allowAll warning so an open bot does not flood the log', () => {
    const { bridge } = makeBridge(true)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b = bridge as any
    b.authorize(CHAT_ID)
    b.authorize(CHAT_ID)
    b.authorize(CHAT_ID)
    // Second/third calls fall inside the 60s throttle window → warn once only.
    expect(warnSpy).toHaveBeenCalledTimes(1)
  })

  it('fail-closed: without allowAll and an empty allowlist, first sender is paired then others rejected', () => {
    const { bridge } = makeBridge(false)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b = bridge as any
    expect(b.authorize(CHAT_ID)).toBe(true) // pairs owner
    expect(b.authorize(CHAT_ID)).toBe(true) // owner recognized
    expect(b.authorize(9999)).toBe(false) // stranger rejected
    // No allowAll → no SECURITY warning path.
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('bounds per-task reply buffer growth and marks the reply truncated', () => {
    const { bridge, bus } = makeBridge()
    bindTask(bridge)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cap = (TelegramBotService as any).MAX_TASK_BUF_CHARS as number
    const chunk = 'x'.repeat(10_000)
    // Stream far beyond the cap.
    for (let i = 0; i < 20; i++) {
      bus.emit('agent:event', { type: 'text_delta', taskId: TASK, workspace: 'telegram', text: chunk })
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const buf = (bridge as any).taskBuf.get(TASK) as string
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const marker = (TelegramBotService as any).TRUNCATION_MARKER as string
    expect(buf.length).toBeLessThanOrEqual(cap + marker.length)
    expect(buf.endsWith(marker)).toBe(true)
  })

  it('does not append the truncation marker more than once', () => {
    const { bridge, bus } = makeBridge()
    bindTask(bridge)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const marker = (TelegramBotService as any).TRUNCATION_MARKER as string
    const chunk = 'y'.repeat(10_000)
    for (let i = 0; i < 30; i++) {
      bus.emit('agent:event', { type: 'text_delta', taskId: TASK, workspace: 'telegram', text: chunk })
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const buf = (bridge as any).taskBuf.get(TASK) as string
    const occurrences = buf.split(marker).length - 1
    expect(occurrences).toBe(1)
  })

  it('done handler: a send failure never surfaces as an unhandled rejection', async () => {
    const { bridge, bus, appErrors } = makeBridge()
    bindTask(bridge)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b = bridge as any
    b.taskBuf.set(TASK, 'here is your answer')
    // Fake bot whose sendMessage always rejects → exercises the retry loop +
    // the dispatchSend rejection backstop without touching the network.
    b.bot = {
      api: { sendMessage: vi.fn().mockRejectedValue(new Error('network down')) }
    }
    // Skip the retry backoff so the test is fast.
    const timeoutSpy = vi
      .spyOn(global, 'setTimeout')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .mockImplementation(((fn: () => void) => {
        fn()
        return 0 as unknown as ReturnType<typeof setTimeout>
      }) as any)

    bus.emit('agent:event', { type: 'done', taskId: TASK, workspace: 'telegram', reason: 'end_turn' })
    // Let the fire-and-forget send promise settle.
    await new Promise((r) => setImmediate(r))
    timeoutSpy.mockRestore()

    // The failure is surfaced through the error contract, not thrown.
    expect(appErrors.some((e) => e.code === 'telegram.send_failed')).toBe(true)
    // Task bookkeeping is cleaned up regardless of the send outcome.
    expect(b.taskChat.has(TASK)).toBe(false)
    expect(b.taskBuf.has(TASK)).toBe(false)
  })
})

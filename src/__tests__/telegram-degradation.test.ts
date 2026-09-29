import { describe, expect, it } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { TelegramBotService } from '../main/services/TelegramBridge'
import { defaultSettings } from '../shared/settings'
import type { Settings, DeepPartialSettings } from '../shared/settings'
import type { AppError } from '../shared/types'
import type { IChatService, IConfigService } from '../main/contracts'

// ── Telegram degradation reproduction-log harness (Property 5 / Requirement 2.10) ─
//
// Headless harness for the harden+repro degradation classifier + report site.
// The bridge is deliberately NOT started — `start()` spins up the grammy
// long-poll runner and hits api.telegram.org, which can't run headlessly.
// Instead we wire the bridge's REAL `onAgentEvent` handler to the bus exactly
// as `start()` does and seed a task→chat mapping (mirroring what the
// `message:text` handler records after `chat.start`), then drive classified
// `agent:event` `error`s and assert a structured `telegram.turn_degraded`
// `AppError` is reported with the right classification label in its
// `technicalDetail`. The live-bot degradation trace is deferred to the Task 11
// manual-QA checklist (§2.10 needs a live account).

const CHAT_ID = 4242
const TASK = 'task-tg-1'

/** Minimal mutable IConfigService over the validated defaults. Telegram stays
 *  disabled with no token — the network runner is never started here. */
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

/** Fake ChatService — inert. The degradation classification lives entirely in
 *  `onAgentEvent`/`reportDegradation`, so no real turn needs to run here. */
class FakeChat implements IChatService {
  async start(): Promise<{ taskId: string }> {
    return { taskId: TASK }
  }
  cancel(): void {}
  cancelWorkspace(): void {}
  isTaskActive(): boolean { return false }
  clearSessionMemory(): void {}
  resetConversation(): string {
    return 'reset'
  }
}

/** Construct a bridge and wire its REAL `onAgentEvent` to the bus exactly as
 *  `start()` does — WITHOUT starting the long-poll runner. Returns the bridge,
 *  the bus, and the collected `app:error` envelopes. */
function makeBridge(): { bridge: TelegramBotService; bus: EventBus; appErrors: AppError[] } {
  const bus = new EventBus()
  const appErrors: AppError[] = []
  bus.on('app:error', (e) => appErrors.push(e as AppError))
  const bridge = new TelegramBotService(makeConfig(), new FakeChat(), bus)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  bus.on('agent:event', (ev) => (bridge as any).onAgentEvent(ev))
  return { bridge, bus, appErrors }
}

/** Bind a taskId → chatId so the bridge owns agent events for `taskId`
 *  (mirrors what the `message:text` handler records after `chat.start`). */
function bindTask(bridge: TelegramBotService, taskId = TASK, chatId = CHAT_ID): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const b = bridge as any
  b.taskChat.set(taskId, chatId)
  b.taskBuf.set(taskId, '')
}

/** The `telegram.turn_degraded` reproduction-log reports, in emit order. */
function degraded(appErrors: AppError[]): AppError[] {
  return appErrors.filter((e) => e.code === 'telegram.turn_degraded')
}

describe('Telegram degradation reproduction log', () => {
  it('classifies a rate-limit turn failure as provider-429 and reports it over the error contract', () => {
    const { bridge, bus, appErrors } = makeBridge()
    bindTask(bridge)

    bus.emit('agent:event', {
      type: 'error',
      taskId: TASK,
      workspace: 'telegram',
      message: 'Provider error: HTTP 429 Too Many Requests (rate limit exceeded)'
    })

    const reports = degraded(appErrors)
    expect(reports).toHaveLength(1)
    // Routed through the unified error contract with the harden+repro shape.
    expect(reports[0]?.source).toBe('telegram')
    expect(reports[0]?.severity).toBe('warning')
    expect(reports[0]?.recoverable).toBe(true)
    // The classification label AND the raw trace are carried for later diagnosis.
    expect(String(reports[0]?.technicalDetail ?? '')).toContain('provider-429')
    expect(String(reports[0]?.technicalDetail ?? '')).toContain('429')
  })

  it('classifies a context-window overflow as context-overflow', () => {
    const { bridge, bus, appErrors } = makeBridge()
    bindTask(bridge)

    bus.emit('agent:event', {
      type: 'error',
      taskId: TASK,
      workspace: 'telegram',
      message: "This model's maximum context length is 128000 tokens; too many tokens in the request"
    })

    const reports = degraded(appErrors)
    expect(reports).toHaveLength(1)
    expect(String(reports[0]?.technicalDetail ?? '')).toContain('context-overflow')
  })

  it('classifies an unrecognized failure into the unknown/other (handle-leak) bucket', () => {
    const { bridge, bus, appErrors } = makeBridge()
    bindTask(bridge)

    bus.emit('agent:event', {
      type: 'error',
      taskId: TASK,
      workspace: 'telegram',
      message: 'ECONNRESET: socket hang up'
    })

    const reports = degraded(appErrors)
    expect(reports).toHaveLength(1)
    expect(String(reports[0]?.technicalDetail ?? '')).toContain('unknown/other')
  })

  it('does NOT report a degradation for a benign successful turn (¬C(X) preserved)', () => {
    const { bridge, bus, appErrors } = makeBridge()
    bindTask(bridge)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(bridge as any).taskBuf.set(TASK, 'all done — here is your answer')

    bus.emit('agent:event', { type: 'done', taskId: TASK, workspace: 'telegram', reason: 'end_turn' })

    expect(degraded(appErrors)).toHaveLength(0)
  })

  it('ignores agent events for a task the bridge does not own (no spurious report)', () => {
    const { bus, appErrors } = makeBridge()
    // No bindTask → the bridge has no chat mapping for this task, so the event
    // is dropped before any classification (preservation for unrelated tasks).
    bus.emit('agent:event', {
      type: 'error',
      taskId: 'someone-elses-task',
      workspace: 'telegram',
      message: 'HTTP 429 too many requests'
    })

    expect(degraded(appErrors)).toHaveLength(0)
  })
})

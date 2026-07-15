import { describe, it, expect } from 'vitest'
import type { BrowserWindow } from 'electron'
import { EventBus } from '../main/core/EventBus'
import { RendererFanout } from '../main/core/RendererFanout'
import { reportError } from '../main/core/ErrorReporter'
import { IPC } from '@shared/ipc'
import type { BusEventName } from '@shared/events'
import type { AppError, AgentEvent, ChannelHealth, ToolFailure, ActivitySnapshot } from '@shared/types'

/**
 * Property 24 (Preservation) — the spine stays ISOLATED and SINGULAR.
 * Validates: Requirements 3.1, 3.2, 3.3.
 *
 * This is a VERIFY/PRESERVATION suite: it asserts the audit-confirmed hardened
 * spine still holds and that every new signal this spec added rides the ONE
 * spine — it does NOT change product behavior.
 *
 * PART 1 — ISOLATION
 *   • 3.1 `EventBus.emit` is isolated per-listener: a throwing subscriber never
 *     stops the others and never propagates out of `emit`; the bus survives.
 *   • 3.2 `RendererFanout` guards per-window: a destroyed/crashed window (or a
 *     `webContents.send` that throws) is skipped and never breaks fan-out to the
 *     other live windows.
 *
 * PART 2 — SINGULAR SPINE (no parallel mechanism)
 *   Every new renderer-facing signal added by this spec — `tool:failed`,
 *   `channel:health`, `activity:changed`, `artifact:changed`,
 *   `browser:clickmap-stale`, the extended abnormal-`done` reasons, and the
 *   error-shaped surfacings — reaches the renderer over the SAME
 *   `BusEvents` → `RendererFanout` → `IPC` path (+ the `AppError`/`app:error`
 *   contract for the error-shaped ones), never a bespoke channel.
 *
 * The `FORWARDS` table in `RendererFanout` is module-private, so each
 * event→IPC entry is asserted BEHAVIORALLY: emitting the event on a bus wired to
 * a live-window fanout must land exactly one `webContents.send` on the mapped
 * IPC channel. If the entry were missing, no send would happen. (A source grep
 * separately confirms these signals are emitted via `bus.emit`/`reportError` and
 * that the ONLY renderer `webContents.send` lives inside `RendererFanout`.)
 */

// ── Fake-window fixtures ─────────────────────────────────────────────────────
// RendererFanout only touches `win.isDestroyed()`, `win.webContents`, and on the
// webContents `isDestroyed()` / `isCrashed()` / `send()`. These fakes implement
// exactly that surface and are cast to BrowserWindow (a type-only import).

interface Sent {
  channel: string
  args: unknown[]
}

/** A live, healthy window that records every IPC send it receives. */
function liveWindow(sink: Sent[]): BrowserWindow {
  const webContents = {
    isDestroyed: () => false,
    isCrashed: () => false,
    send: (channel: string, ...args: unknown[]) => {
      sink.push({ channel, args })
    }
  }
  return { isDestroyed: () => false, webContents } as unknown as BrowserWindow
}

/** A destroyed window — the first guard (`win.isDestroyed()`) must skip it BEFORE
 *  its webContents is even read. `hits` proves its send was never reached. */
function destroyedWindow(hits: { calls: number }): BrowserWindow {
  return {
    isDestroyed: () => true,
    webContents: {
      isDestroyed: () => true,
      isCrashed: () => false,
      send: () => {
        hits.calls += 1
      }
    }
  } as unknown as BrowserWindow
}

/** A window whose webContents is null — the `!wc` guard must skip it (and if the
 *  guard were removed, `wc.isDestroyed()` would throw the fanout's loop). */
function nullWebContentsWindow(): BrowserWindow {
  return { isDestroyed: () => false, webContents: null } as unknown as BrowserWindow
}

/** A crashed window — `webContents.isCrashed()` is true, so the guard must skip
 *  it before send. `hits` proves send was never reached. */
function crashedWindow(hits: { calls: number }): BrowserWindow {
  return {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      isCrashed: () => true,
      send: () => {
        hits.calls += 1
      }
    }
  } as unknown as BrowserWindow
}

/** A window that passes every guard but whose `send` THROWS (a crashed frame
 *  whose send raises). The fanout's try/catch must isolate it and keep going. */
function throwingSendWindow(hits: { calls: number }): BrowserWindow {
  const webContents = {
    isDestroyed: () => false,
    isCrashed: () => false,
    send: () => {
      hits.calls += 1
      throw new Error('webContents.send threw (crashed frame)')
    }
  }
  return { isDestroyed: () => false, webContents } as unknown as BrowserWindow
}

// ── PART 1 · EventBus isolated emit (Requirement 3.1) ────────────────────────

describe('Property 24 · EventBus isolated emit (Requirement 3.1)', () => {
  it('a throwing subscriber neither stops the other subscribers nor propagates out of emit', () => {
    const bus = new EventBus()
    const ran: string[] = []
    bus.on('agent:event', () => ran.push('first'))
    bus.on('agent:event', () => {
      throw new Error('subscriber boom')
    })
    bus.on('agent:event', () => ran.push('third'))

    // The throw is caught per-listener inside emit — emit itself must not throw.
    expect(() => bus.emit('agent:event', { type: 'thought' })).not.toThrow()
    // The good subscribers on BOTH sides of the throwing one still ran.
    expect(ran).toEqual(['first', 'third'])
  })

  it('the bus survives a throwing subscriber across subsequent emits', () => {
    const bus = new EventBus()
    let good = 0
    bus.on('e', () => {
      throw new Error('always throws')
    })
    bus.on('e', () => {
      good += 1
    })

    bus.emit('e')
    bus.emit('e')
    bus.emit('e')

    // Every emit delivered to the good listener despite its neighbor throwing.
    expect(good).toBe(3)
  })
})

// ── PART 1 · RendererFanout per-window guard (Requirement 3.2) ───────────────

describe('Property 24 · RendererFanout per-window guard (Requirement 3.2)', () => {
  it('delivers to every live window exactly once while skipping destroyed/null/crashed and surviving a throwing send', () => {
    const bus = new EventBus()
    const liveA: Sent[] = []
    const liveB: Sent[] = []
    const destroyedHits = { calls: 0 }
    const crashedHits = { calls: 0 }
    const throwHits = { calls: 0 }

    // Bad windows are placed BEFORE and BETWEEN the live ones: if any of them
    // broke the loop, a live window AFTER it would miss its message.
    const windows: BrowserWindow[] = [
      destroyedWindow(destroyedHits),
      nullWebContentsWindow(),
      liveWindow(liveA),
      crashedWindow(crashedHits),
      throwingSendWindow(throwHits),
      liveWindow(liveB)
    ]
    const fanout = new RendererFanout(bus, () => windows)
    fanout.start()

    const err: AppError = { code: 'x', source: 's', severity: 'error', userMessage: 'u', at: Date.now() }
    expect(() => bus.emit('app:error', err)).not.toThrow()

    // Both live windows received exactly one message on the right channel — the
    // loop was never broken by the destroyed/null/crashed/throwing windows.
    expect(liveA).toHaveLength(1)
    expect(liveB).toHaveLength(1)
    expect(liveA[0]?.channel).toBe(IPC.appError)
    expect(liveB[0]?.channel).toBe(IPC.appError)
    // The destroyed + crashed windows were skipped BEFORE send (guards, not
    // try/catch): their send was never attempted.
    expect(destroyedHits.calls).toBe(0)
    expect(crashedHits.calls).toBe(0)
    // The throwing-send window WAS attempted (it passes the guards) but its
    // throw was caught and isolated — proving the try/catch, not just the guards.
    expect(throwHits.calls).toBe(1)

    fanout.stop()
  })

  it('applies the same per-window guard to a NEW signal (channel:health)', () => {
    const bus = new EventBus()
    const live: Sent[] = []
    const throwHits = { calls: 0 }
    const windows: BrowserWindow[] = [
      destroyedWindow({ calls: 0 }),
      throwingSendWindow(throwHits),
      liveWindow(live)
    ]
    const fanout = new RendererFanout(bus, () => windows)
    fanout.start()

    const health: ChannelHealth = { channel: 'whatsapp', status: 'disconnected', at: Date.now() }
    expect(() => bus.emit('channel:health', health)).not.toThrow()

    // The live window still received the new signal despite the throwing window
    // ahead of it in the loop.
    expect(live).toHaveLength(1)
    expect(live[0]?.channel).toBe(IPC.channelHealth)
    expect(live[0]?.args[0]).toEqual(health)
    expect(throwHits.calls).toBe(1)

    fanout.stop()
  })
})

// ── PART 2 · Singular spine — every new signal rides the ONE path ────────────

/**
 * The five NEW renderer-facing push signals this spec added, each paired with
 * the IPC channel it MUST forward over and a representative payload. If any is
 * missing from `RendererFanout.FORWARDS`, the behavioral forward test below
 * catches it (0 sends instead of 1).
 */
const toolFailure: ToolFailure = {
  taskId: 't1',
  workspace: 'assistant',
  toolId: 'call_1',
  name: 'shell',
  message: 'boom',
  at: Date.now()
}
const channelHealth: ChannelHealth = { channel: 'voice', status: 'degraded', at: Date.now() }
const activity: ActivitySnapshot = { workspace: 'assistant', status: 'running', updatedAt: Date.now() }

const NEW_PUSH_SIGNALS: ReadonlyArray<{ event: BusEventName; ipc: string; payload: unknown }> = [
  { event: 'tool:failed', ipc: IPC.toolFailed, payload: toolFailure },
  { event: 'channel:health', ipc: IPC.channelHealth, payload: channelHealth },
  { event: 'activity:changed', ipc: IPC.activityChanged, payload: activity },
  { event: 'artifact:changed', ipc: IPC.artifactChanged, payload: 'code' },
  { event: 'browser:clickmap-stale', ipc: IPC.browserClickmapStale, payload: 'did-navigate-in-page' }
]

/** The extended abnormal-`done` reasons appended by this spec (§3.1). They ride
 *  the EXISTING `agent:event` channel — no bespoke per-reason channel. */
const NEW_DONE_REASONS = [
  'context_exhausted',
  'rate_limited',
  'tool_failure',
  'model_error',
  'crashed'
] as const

describe('Property 24 · Singular spine — new signals ride BusEvents/RendererFanout/IPC (Requirement 3.3)', () => {
  it('each new push signal has an IPC channel constant that mirrors its bus event name (1:1)', () => {
    for (const { event, ipc } of NEW_PUSH_SIGNALS) {
      // The IPC channel constant IS the bus event name — one name, one channel.
      expect(ipc).toBe(event)
    }
  })

  it('every new push signal reaches the renderer over the RendererFanout + IPC path exactly once', () => {
    for (const { event, ipc, payload } of NEW_PUSH_SIGNALS) {
      const bus = new EventBus()
      const live: Sent[] = []
      const fanout = new RendererFanout(bus, () => [liveWindow(live)])
      fanout.start()

      bus.emit(event, payload)

      // Exactly one forward on the mapped channel proves the FORWARDS entry
      // exists AND that no parallel/duplicate forward was introduced.
      const forwarded = live.filter((s) => s.channel === ipc)
      expect(forwarded).toHaveLength(1)
      expect(forwarded[0]?.args[0]).toEqual(payload)

      fanout.stop()
    }
  })

  it('extended abnormal-stop reasons ride the existing agent:event spine, not a new channel', () => {
    const ipcValues = new Set<string>(Object.values(IPC))
    for (const reason of NEW_DONE_REASONS) {
      // No bespoke per-reason IPC channel was introduced.
      expect(ipcValues.has(reason)).toBe(false)

      const bus = new EventBus()
      const live: Sent[] = []
      const fanout = new RendererFanout(bus, () => [liveWindow(live)])
      fanout.start()

      const done: AgentEvent = { type: 'done', taskId: 't', workspace: 'assistant', reason }
      bus.emit('agent:event', done)

      // The abnormal stop is carried over the SAME agent:event channel.
      const forwarded = live.filter((s) => s.channel === IPC.agentEvent)
      expect(forwarded).toHaveLength(1)
      expect((forwarded[0]?.args[0] as { reason?: string }).reason).toBe(reason)

      fanout.stop()
    }
  })

  it('error-shaped surfacings flow through reportError → app:error, not a bespoke channel', () => {
    const bus = new EventBus()
    const live: Sent[] = []
    const fanout = new RendererFanout(bus, () => [liveWindow(live)])
    fanout.start()

    // A representative spec-added error surfacing (dual-writer divergence, §2.8).
    // reportError emits exactly one `app:error` envelope on the same spine.
    const env = reportError(bus, {
      code: 'session.divergence',
      source: 'session',
      severity: 'warning',
      userMessage: 'in-memory and persisted views diverged'
    })

    const forwarded = live.filter((s) => s.channel === IPC.appError)
    expect(forwarded).toHaveLength(1)
    const received = forwarded[0]?.args[0] as AppError
    expect(received.code).toBe('session.divergence')
    expect(received).toEqual(env)

    fanout.stop()
  })

  it('the new push signals map to distinct channels alongside the singular shared error/stream spine', () => {
    const channels = NEW_PUSH_SIGNALS.map((s) => s.ipc)
    // No signal doubled up on another's channel (no parallel mechanism).
    expect(new Set(channels).size).toBe(channels.length)
    // The shared spine the extended-done + error-shaped surfacings ride is
    // present and singular.
    expect(IPC.agentEvent).toBe('agent:event')
    expect(IPC.appError).toBe('app:error')
  })
})

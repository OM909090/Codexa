import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DISCONNECTED_RESTART_MS,
  HANDLER_WEDGED_MS,
  HEARTBEAT_STALE_MS,
  WhatsAppMcpRuntime,
  type WaRuntimeEvent
} from '../main/services/whatsapp/waRuntime'
import { WhatsAppBridge } from '../main/services/WhatsAppBridge'
import type { IChatService } from '../main/contracts'
import { FakeChat, makeConfig, makeMaster, openTempDb, type TempDb } from './whatsapp-master-fixture'

/** A line exactly as the Go bridge prints it on stdout. */
const line = (obj: object): string => `@@WA_EVT@@ ${JSON.stringify(obj)}`

interface RuntimePrivate {
  stopped: boolean
  proc: { kill(sig: string): void } | null
  heartbeatCapable: boolean
  lastHeartbeatAt: number
  disconnectedSince: number
  lastHandlerBusyMs: number
  onStdoutLine(l: string): void
  checkLiveness(now?: number): string | null
}

function runtime() {
  const events: WaRuntimeEvent[] = []
  const rt = new WhatsAppMcpRuntime((e) => events.push(e))
  const priv = rt as unknown as RuntimePrivate
  priv.stopped = false
  return { events, priv }
}

describe('WhatsApp transport liveness (supervised, not assumed)', () => {
  it('parses the heartbeat the Go bridge emits, including its own socket state', () => {
    const { events, priv } = runtime()
    priv.onStdoutLine(line({ type: 'heartbeat', connected: true, logged_in: true, last_event_ms: 1700, handler_busy_ms: 12 }))
    expect(events).toContainEqual({ type: 'heartbeat', connected: true, loggedIn: true, lastEventAt: 1700, handlerBusyMs: 12 })
    expect(priv.heartbeatCapable).toBe(true)
  })

  it('restarts a bridge whose heartbeat went stale, even though its process is still alive', () => {
    const { events, priv } = runtime()
    const kill = vi.fn()
    priv.proc = { kill }
    priv.heartbeatCapable = true
    priv.lastHeartbeatAt = 10_000
    const reason = priv.checkLiveness(10_000 + HEARTBEAT_STALE_MS + 1)
    expect(reason).toMatch(/no heartbeat/)
    expect(kill).toHaveBeenCalledWith('SIGKILL')
    expect(events.some((e) => e.type === 'stalled')).toBe(true)
  })

  it('restarts a bridge whose event handler has been blocked for minutes, even with a fresh heartbeat', () => {
    const { priv } = runtime()
    const kill = vi.fn()
    priv.proc = { kill }
    priv.heartbeatCapable = true
    priv.lastHeartbeatAt = 50_000
    priv.lastHandlerBusyMs = HANDLER_WEDGED_MS + 1
    expect(priv.checkLiveness(50_000)).toMatch(/handler blocked/)
    expect(kill).toHaveBeenCalled()
  })

  it('restarts a bridge whose socket stayed disconnected for ten minutes', () => {
    const { priv } = runtime()
    const kill = vi.fn()
    priv.proc = { kill }
    priv.heartbeatCapable = true
    priv.lastHeartbeatAt = 900_000
    priv.disconnectedSince = 900_000 - DISCONNECTED_RESTART_MS - 1
    expect(priv.checkLiveness(900_000)).toMatch(/socket not connected/)
  })

  it('leaves a healthy bridge alone', () => {
    const { priv } = runtime()
    const kill = vi.fn()
    priv.proc = { kill }
    priv.heartbeatCapable = true
    priv.lastHeartbeatAt = 1_000
    priv.disconnectedSince = 0
    expect(priv.checkLiveness(1_000 + 5_000)).toBeNull()
    expect(kill).not.toHaveBeenCalled()
  })

  it('never judges a bridge build that sends no heartbeat (it cannot be proven stale)', () => {
    const { priv } = runtime()
    const kill = vi.fn()
    priv.proc = { kill }
    priv.heartbeatCapable = false
    priv.lastHeartbeatAt = 0
    expect(priv.checkLiveness(Date.now() + 10 * HEARTBEAT_STALE_MS)).toBeNull()
    expect(kill).not.toHaveBeenCalled()
  })

  it('surfaces a connection transition that the bridge used to swallow', () => {
    const { events, priv } = runtime()
    priv.onStdoutLine(line({ type: 'connection', state: 'stream_replaced', detail: 'another session took the device' }))
    expect(events).toContainEqual({ type: 'connection', state: 'stream_replaced', detail: 'another session took the device' })
  })
})

describe('the bridge reports transport health honestly', () => {
  let t: TempDb | undefined
  afterEach(() => {
    t?.close()
    t = undefined
  })

  function bridgeWithState() {
    t = openTempDb()
    const { master, bus } = makeMaster(t)
    const chat = new FakeChat(bus)
    const bridge = new WhatsAppBridge(makeConfig(), chat as unknown as IChatService, bus, undefined, undefined, { master })
    return bridge as unknown as {
      statusValue: string
      me?: { jid: string; name: string }
      onRuntimeEvent(e: unknown): void
      state(): { status: string; health?: string; healthDetail?: string }
    }
  }

  it('"connected" is unproven without a heartbeat, healthy with one, and reconnecting while the socket is down', () => {
    const b = bridgeWithState()
    b.me = { jid: '15550000009@s.whatsapp.net', name: 'Om' }
    b.statusValue = 'connected'
    expect(b.state().health).toBe('unproven')
    b.onRuntimeEvent({ type: 'heartbeat', connected: true, loggedIn: true, lastEventAt: Date.now(), handlerBusyMs: 0 })
    expect(b.state().health).toBe('healthy')
    b.onRuntimeEvent({ type: 'heartbeat', connected: false, loggedIn: true, lastEventAt: Date.now(), handlerBusyMs: 0 })
    expect(b.state().status).toBe('connecting')
    expect(b.state().health).toBe('reconnecting')
    b.onRuntimeEvent({ type: 'heartbeat', connected: true, loggedIn: true, lastEventAt: Date.now(), handlerBusyMs: 0 })
    expect(b.state().status).toBe('connected')
    expect(b.state().health).toBe('healthy')
  })

  it('a keep-alive timeout names its reason and never reads as healthy', () => {
    const b = bridgeWithState()
    b.me = { jid: '15550000009@s.whatsapp.net', name: 'Om' }
    b.statusValue = 'connected'
    b.onRuntimeEvent({ type: 'connection', state: 'keepalive_timeout', detail: 'errors=3' })
    expect(b.state().status).toBe('connecting')
    expect(b.state().healthDetail).toMatch(/keepalive timeout/)
    expect(b.state().health).not.toBe('healthy')
  })

  it('a stream taken over by another session is reported as such', () => {
    const b = bridgeWithState()
    b.statusValue = 'connected'
    b.onRuntimeEvent({ type: 'connection', state: 'stream_replaced', detail: '' })
    expect(b.state().healthDetail).toMatch(/another session/)
  })
})

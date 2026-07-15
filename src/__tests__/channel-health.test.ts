import { describe, expect, it } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { WhatsAppBridge } from '../main/services/WhatsAppBridge'
import { ChannelHealthRegistry, emitChannelHealth, whatsAppStatusToHealth } from '../main/core/channelHealth'
import type { ChannelHealth, WhatsAppStatus } from '@shared/types'
import type { IChatService, IConfigService } from '../main/contracts'

/**
 * Property 5 — Bug Condition: channel health is observable.
 *
 * A real WhatsApp channel transition MUST emit exactly one typed `channel:health`
 * bus event. On UNFIXED code the bridge only emits `whatsapp:state`, never
 * `channel:health`, so the frontend cannot tell whether the channel is alive —
 * this exploration test drives a real `setStatus` transition (via the public
 * `stop()`, which sets status → 'disconnected') and asserts the health event.
 *
 * EXPECTED COUNTEREXAMPLE on unfixed code: 0 `channel:health` events emitted.
 */

/** Minimal config stub: WhatsAppBridge.state() only reads `whatsapp.autoReply`. */
function fakeConfig(): IConfigService {
  const settings = { whatsapp: { autoReply: false, enabled: false, allowAll: false, allowedJids: [] } }
  return {
    get: () => settings as unknown as ReturnType<IConfigService['get']>,
    redacted: () => settings as unknown as ReturnType<IConfigService['redacted']>,
    save: () => settings as unknown as ReturnType<IConfigService['save']>
  } as unknown as IConfigService
}

const fakeChat = {} as IChatService

describe('channel health — real transition (Property 5: Bug Condition)', () => {
  it('a WhatsApp setStatus transition emits exactly one channel:health event', async () => {
    const bus = new EventBus()
    const events: ChannelHealth[] = []
    bus.on('channel:health', (h) => events.push(h as ChannelHealth))

    const bridge = new WhatsAppBridge(fakeConfig(), fakeChat, bus, null)
    // stop() drives the real transition setStatus('disconnected') exactly once.
    await bridge.stop()

    expect(events).toHaveLength(1)
    expect(events[0]?.channel).toBe('whatsapp')
    expect(events[0]?.status).toBe('disconnected')
    expect(typeof events[0]?.at).toBe('number')
  })
})

describe('emitChannelHealth helper', () => {
  it('emits exactly one channel:health event with a stamped timestamp', () => {
    const bus = new EventBus()
    const events: ChannelHealth[] = []
    bus.on('channel:health', (h) => events.push(h as ChannelHealth))

    const before = Date.now()
    emitChannelHealth(bus, { channel: 'telegram', status: 'connected' })

    expect(events).toHaveLength(1)
    expect(events[0]?.channel).toBe('telegram')
    expect(events[0]?.status).toBe('connected')
    expect(events[0]?.at).toBeGreaterThanOrEqual(before)
    // No detail supplied → the field is omitted, not set to undefined text.
    expect(events[0]?.detail).toBeUndefined()
  })

  it('carries an optional detail through verbatim', () => {
    const bus = new EventBus()
    const events: ChannelHealth[] = []
    bus.on('channel:health', (h) => events.push(h as ChannelHealth))

    emitChannelHealth(bus, { channel: 'voice', status: 'degraded', detail: 'speech-to-text unavailable' })

    expect(events[0]?.detail).toBe('speech-to-text unavailable')
  })
})

describe('whatsAppStatusToHealth mapping', () => {
  it('maps every WhatsAppStatus onto the channel-health enum', () => {
    const cases: Array<[WhatsAppStatus, ChannelHealth['status']]> = [
      ['connected', 'connected'],
      ['connecting', 'retrying'],
      ['qr', 'degraded'],
      ['disconnected', 'disconnected'],
      ['logged_out', 'disconnected']
    ]
    for (const [status, expected] of cases) {
      expect(whatsAppStatusToHealth(status)).toBe(expected)
    }
  })
})

describe('ChannelHealthRegistry (Property 5: fix-checking)', () => {
  it('caches the latest health per channel from channel:health emits', () => {
    const bus = new EventBus()
    const registry = new ChannelHealthRegistry(bus)

    emitChannelHealth(bus, { channel: 'telegram', status: 'connected' })
    emitChannelHealth(bus, { channel: 'whatsapp', status: 'disconnected' })

    const snap = registry.snapshot()
    const byChannel = Object.fromEntries(snap.map((h) => [h.channel, h.status]))
    expect(byChannel.telegram).toBe('connected')
    expect(byChannel.whatsapp).toBe('disconnected')
    expect(snap).toHaveLength(2)
  })

  it('latest-per-channel wins (a later emit replaces the earlier one)', () => {
    const bus = new EventBus()
    const registry = new ChannelHealthRegistry(bus)

    emitChannelHealth(bus, { channel: 'voice', status: 'connected' })
    emitChannelHealth(bus, { channel: 'voice', status: 'degraded', detail: 'stt down' })
    emitChannelHealth(bus, { channel: 'voice', status: 'disconnected' })

    const snap = registry.snapshot()
    expect(snap).toHaveLength(1)
    expect(snap[0]?.channel).toBe('voice')
    expect(snap[0]?.status).toBe('disconnected')
  })

  it('returns channels in a stable order and stops caching after dispose', () => {
    const bus = new EventBus()
    const registry = new ChannelHealthRegistry(bus)

    emitChannelHealth(bus, { channel: 'whatsapp', status: 'connected' })
    emitChannelHealth(bus, { channel: 'voice', status: 'connected' })
    emitChannelHealth(bus, { channel: 'telegram', status: 'connected' })
    // Stable order regardless of arrival order: voice, telegram, whatsapp.
    expect(registry.snapshot().map((h) => h.channel)).toEqual(['voice', 'telegram', 'whatsapp'])

    registry.dispose()
    emitChannelHealth(bus, { channel: 'voice', status: 'disconnected' })
    // Disposed → no longer subscribed → snapshot is cleared and stays empty.
    expect(registry.snapshot()).toHaveLength(0)
  })
})

import type { ChannelHealth, WhatsAppStatus } from '@shared/types'
import { logEvent } from '@shared/logger'
import type { IEventBus } from '../contracts'

/**
 * Channel-health spine helpers (Requirement 2.3 / Property 5).
 *
 * A single, shared emit primitive plus a passive cache. Every long-lived
 * channel (voice/telegram/whatsapp) routes its liveness transitions through
 * {@link emitChannelHealth}, which stamps the payload and emits it on the
 * existing `channel:health` bus event — forwarded to the renderer by
 * RendererFanout and cached in the main process by {@link ChannelHealthRegistry}.
 * No parallel notification mechanism is introduced (Requirement 3.3).
 */

/** Stable channel-order for a deterministic snapshot. */
const CHANNEL_ORDER: ReadonlyArray<ChannelHealth['channel']> = ['voice', 'telegram', 'whatsapp']

/**
 * Emit a typed channel-health transition on the bus. Stamps `at` so callers only
 * supply the meaningful fields. This is the ONLY way a channel surfaces its
 * liveness — decoupling the emit sites from every consumer (renderer + registry).
 */
export function emitChannelHealth(
  bus: IEventBus,
  payload: { channel: ChannelHealth['channel']; status: ChannelHealth['status']; detail?: string }
): void {
  const health: ChannelHealth = {
    channel: payload.channel,
    status: payload.status,
    ...(payload.detail ? { detail: payload.detail } : {}),
    at: Date.now()
  }
  // Persist every liveness transition to the trace so a channel that silently
  // drops/reconnects is diagnosable from the log. `detail` is already a safe
  // human string (e.g. "polling conflict"); a disconnect is surfaced at `warn`
  // so it's visible on the console too, healthy transitions stay debug-only.
  logEvent(
    'channel',
    'health',
    { channel: payload.channel, status: payload.status, detail: payload.detail },
    payload.status === 'disconnected' ? 'warn' : 'debug'
  )
  bus.emit('channel:health', health)
}

/**
 * Map WhatsApp's existing {@link WhatsAppStatus} transitions onto the channel
 * health enum, so the bridge's `setStatus` is the single emit site:
 *   connected → connected · connecting → retrying · qr → degraded (link alive,
 *   pairing needed) · disconnected / logged_out → disconnected.
 */
export function whatsAppStatusToHealth(status: WhatsAppStatus): ChannelHealth['status'] {
  switch (status) {
    case 'connected':
      return 'connected'
    case 'connecting':
      return 'retrying'
    case 'qr':
      return 'degraded'
    case 'disconnected':
    case 'logged_out':
    default:
      return 'disconnected'
  }
}

/**
 * A passive, main-process cache of the latest {@link ChannelHealth} per channel.
 *
 * It SUBSCRIBES to `channel:health` on the bus and records the newest payload
 * per channel — nothing more. Keeping it a pure bus-subscriber decouples it from
 * the emit sites (no channel imports the registry), and lets the deferred
 * `channel:get-health` IPC getter seed the renderer's `useChannelHealth()` hook
 * before it subscribes to the live push stream.
 */
export interface IChannelHealthRegistry {
  /** Latest health per channel, in a stable channel order. */
  snapshot(): ChannelHealth[]
}

export class ChannelHealthRegistry implements IChannelHealthRegistry {
  private readonly latest = new Map<ChannelHealth['channel'], ChannelHealth>()
  private unsubscribe: (() => void) | null = null

  constructor(private readonly bus: IEventBus) {
    // Subscribe at construction so caching begins at boot — before any channel
    // starts and emits its first transition.
    this.unsubscribe = this.bus.on('channel:health', (h: unknown) => {
      const health = h as ChannelHealth | undefined
      if (health && typeof health.channel === 'string') this.latest.set(health.channel, health)
    })
  }

  snapshot(): ChannelHealth[] {
    return CHANNEL_ORDER.map((c) => this.latest.get(c)).filter((h): h is ChannelHealth => h !== undefined)
  }

  dispose(): void {
    this.unsubscribe?.()
    this.unsubscribe = null
    this.latest.clear()
  }
}

import { createLogger, logEvent } from '@shared/logger'
import { swallow } from '@shared/swallow'
import type { CallDeviceRow } from './CallRepository'
import type { CallDelivery, MediaSession } from './CallOrchestrator'
import type { CallRecord } from '@shared/callModel'

const log = createLogger('calls:delivery')

/**
 * The real delivery port — pushes a ring to all connected devices.
 *
 * ── What "ring" means over a WebSocket ──────────────────────────────────────
 * A push notification (FCM) is the right answer when the phone's app is dead —
 * but for v1 the gateway already holds open WebSockets for every paired phone.
 * Sending `call.incoming` over the live socket is enough for the app to show the
 * ring screen while it is in the foreground, and that covers the most common case:
 * a user actively using their phone.
 *
 * FCM stays as a future P1. The delivery port is here so that adding it is an
 * EXTENSION to this class, not a replacement of a stub.
 *
 * ── What `connect` means when there is no second negotiation ────────────────
 * Audio flows over the existing gateway socket via the binary-frame protocol —
 * the claim binds mic+speaker to the device, and frames flow from there. There
 * is no WebRTC handshake to await, so `connect` returns an already-established
 * session over that same bridge: the orchestrator's `!session` → `media_failed`
 * path stays reserved for a genuine negotiation failure, which v1 cannot have.
 */
export class GatewayDelivery implements CallDelivery {
  constructor(
    /**
     * A live-socket lookup: given a deviceId, returns a function that pushes
     * a JSON frame, or null when no socket is connected for that device.
     *
     * Injected rather than holding a direct reference to the gateway: the
     * delivery is constructed BEFORE the gateway starts (it is passed into the
     * orchestrator which the gateway wraps), so a direct ref would be circular.
     */
    private readonly sendToDevice: (deviceId: string, payload: unknown) => boolean,
    /**
     * ALL currently-connected device ids. Used to push the incoming event to
     * every paired phone when no specific device id is on the call record.
     */
    private readonly connectedDeviceIds: () => readonly string[]
  ) {}

  async ring(device: CallDeviceRow, call: CallRecord): Promise<boolean> {
    const payload = {
      type: 'call.incoming',
      callId: call.callId,
      correlationId: call.correlationId,
      purpose: call.purpose,
      requestedPriority: call.requestedPriority,
      callerIdentity: call.callerIdentity,
      agentId: call.agentId,
      workspaceId: call.workspace,
      seq: 0
    }

    // Try the call's device id first (it was paired and is probably still open).
    const targetId = device.deviceId
    if (this.sendToDevice(targetId, payload)) {
      logEvent('calls', 'ring_pushed', { callId: call.callId, deviceId: targetId, via: 'websocket' })
      return true
    }

    // Target socket is gone — push to ALL connected sockets as a fallback.
    // This covers the case where the user switched phones or the socket cycled.
    let reached = false
    for (const id of this.connectedDeviceIds()) {
      try {
        if (this.sendToDevice(id, payload)) {
          logEvent('calls', 'ring_pushed', { callId: call.callId, deviceId: id, via: 'broadcast' })
          reached = true
        }
      } catch (err) {
        swallow(err, 'calls.delivery_broadcast_failed', { deviceId: id })
      }
    }

    if (!reached) {
      log.warn('ring: no socket reachable for call', { callId: call.callId, deviceId: targetId })
    }
    return reached
  }

  async cancelRing(_device: CallDeviceRow, callId: string): Promise<void> {
    const payload = {
      type: 'call.state_changed',
      callId,
      status: 'cancelled',
      seq: 0
    }
    // Send cancel to every connected socket — the ringing screen on ANY device
    // must clear when a call is rejected or cancelled elsewhere.
    for (const id of this.connectedDeviceIds()) {
      try {
        this.sendToDevice(id, payload)
      } catch (err) {
        swallow(err, 'calls.delivery_cancel_failed', { deviceId: id })
      }
    }
  }

  async connect(call: CallRecord): Promise<MediaSession | null> {
    // V1 media is the audio bridge over the existing gateway socket: the claim
    // binds the call's mic+speaker to the device, and frames flow from there.
    // There is no second negotiation to perform, and the session the
    // orchestrator wants is "established" by definition once the claimant exists.
    return { sessionId: `bridge-${call.callId}`, established: true, end: async (): Promise<void> => { /* the bridge tears down with the socket claim */ } }
  }
}

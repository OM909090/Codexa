/**
 * IPC-time authorization guard. Sits in front of workspace-scoped IPC handlers
 * to enforce multiple security invariants:
 *   1. Ownership — the caller's claimed workspace matches the expected one, so a
 *      window can't drive a workspace it doesn't own.
 *   2. Rate — per-window/per-channel call rates stay within bounds.
 *   3. Channel allow-list — only registered channels may be invoked.
 *   4. Payload size — rejects oversized payloads before processing.
 *   5. Flood detection — triggers lockout after repeated denials.
 *
 * Denials are logged via the shared `security` logger.
 *
 * Hardening:
 *   - Channel registration: only explicitly allowed channels pass.
 *   - Payload byte-size enforcement per channel.
 *   - Automatic sender lockout after repeated violations (abuse detection).
 *   - Per-channel rate limit configuration.
 */
import type { WorkspaceId } from '@shared/types'
import { createLogger } from '@shared/logger'
import { RateLimiter } from './RateLimiter'

const log = createLogger('security')

/** Default rate limit for channels without explicit configuration. */
const DEFAULT_RATE_LIMIT = 60
const DEFAULT_RATE_WINDOW_MS = 60_000

/** Maximum payload size in bytes (default per channel). */
const DEFAULT_MAX_PAYLOAD_BYTES = 5_242_880 // 5 MiB

/** Number of denials before a sender is temporarily locked out. */
const LOCKOUT_THRESHOLD = 10
const LOCKOUT_WINDOW_MS = 60_000
const LOCKOUT_DURATION_MS = 300_000 // 5 minutes

/** Per-channel rate limit configuration. */
export interface ChannelRateConfig {
  /** Maximum calls per window. */
  limit: number
  /** Window duration in ms. */
  windowMs: number
  /** Optional burst limit (calls per second). */
  burstLimit?: number
  /** Maximum payload size in bytes for this channel. */
  maxPayloadBytes?: number
}

export class IpcGuard {
  private readonly allowedChannels = new Map<string, ChannelRateConfig>()
  private readonly denialCounts = new Map<number, { count: number; firstAt: number }>()
  private readonly lockedOut = new Map<number, number>() // windowId → lockout expiry

  constructor(private readonly rateLimiter: RateLimiter) {}

  /**
   * Register a channel as allowed with optional rate config.
   * Channels not registered will be rejected by `checkChannel()`.
   */
  registerChannel(channel: string, config?: Partial<ChannelRateConfig>): void {
    this.allowedChannels.set(channel, {
      limit: config?.limit ?? DEFAULT_RATE_LIMIT,
      windowMs: config?.windowMs ?? DEFAULT_RATE_WINDOW_MS,
      burstLimit: config?.burstLimit,
      maxPayloadBytes: config?.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES
    })
  }

  /**
   * Register multiple channels with the same config.
   */
  registerChannels(channels: string[], config?: Partial<ChannelRateConfig>): void {
    for (const ch of channels) {
      this.registerChannel(ch, config)
    }
  }

  /**
   * Verify a channel is in the allow-list. Throws for unregistered channels.
   */
  checkChannel(senderWindowId: number, channel: string): void {
    if (!this.allowedChannels.has(channel)) {
      this.recordDenial(senderWindowId)
      log.warn('channel denied', `window=${senderWindowId}`, `channel=${channel}`, 'not registered')
      throw new Error(`IpcGuard: channel "${channel}" is not registered`)
    }
  }

  /**
   * Check if a sender is currently locked out due to repeated violations.
   */
  checkLockout(senderWindowId: number): void {
    const expiry = this.lockedOut.get(senderWindowId)
    if (expiry && Date.now() < expiry) {
      log.warn('lockout active', `window=${senderWindowId}`, `expires=${new Date(expiry).toISOString()}`)
      throw new Error(`IpcGuard: sender ${senderWindowId} is temporarily locked out due to repeated violations`)
    }
    // Clean up expired lockouts.
    if (expiry && Date.now() >= expiry) {
      this.lockedOut.delete(senderWindowId)
    }
  }

  /**
   * Throw when the workspace a sender claims to act on does not match the
   * workspace it is allowed to control.
   */
  checkOwnership(senderWindowId: number, workspace: WorkspaceId, expected: WorkspaceId): void {
    if (workspace !== expected) {
      this.recordDenial(senderWindowId)
      log.warn(
        'ownership denied',
        `window=${senderWindowId}`,
        `claimed=${workspace}`,
        `expected=${expected}`
      )
      throw new Error(
        `IpcGuard: workspace ownership mismatch (claimed "${workspace}", expected "${expected}")`
      )
    }
  }

  /**
   * Throw when the sender exceeds the rate limit for the given channel.
   * Uses per-channel configuration if registered, otherwise falls back to defaults.
   */
  checkRate(senderWindowId: number, channel: string, limit?: number, windowMs?: number): void {
    const config = this.allowedChannels.get(channel)
    const effectiveLimit = limit ?? config?.limit ?? DEFAULT_RATE_LIMIT
    const effectiveWindow = windowMs ?? config?.windowMs ?? DEFAULT_RATE_WINDOW_MS
    const burstLimit = config?.burstLimit

    const key = `${senderWindowId}:${channel}`
    if (!this.rateLimiter.check(key, effectiveLimit, effectiveWindow, burstLimit)) {
      this.recordDenial(senderWindowId)
      log.warn('rate denied', `window=${senderWindowId}`, `channel=${channel}`)
      throw new Error(`IpcGuard: rate limit exceeded for channel "${channel}"`)
    }
  }

  /**
   * Validate payload size against the channel's configured maximum.
   * Should be called with the serialized payload size before deserialization.
   */
  checkPayloadSize(senderWindowId: number, channel: string, payloadBytes: number): void {
    const config = this.allowedChannels.get(channel)
    const maxBytes = config?.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES

    if (payloadBytes > maxBytes) {
      this.recordDenial(senderWindowId)
      log.warn(
        'payload oversized',
        `window=${senderWindowId}`,
        `channel=${channel}`,
        `size=${payloadBytes}`,
        `max=${maxBytes}`
      )
      throw new Error(
        `IpcGuard: payload size (${payloadBytes} bytes) exceeds limit (${maxBytes}) for channel "${channel}"`
      )
    }
  }

  /**
   * Combined check: lockout → channel → rate in one call for convenience.
   * Returns the channel config for further validation if needed.
   */
  checkAll(
    senderWindowId: number,
    channel: string,
    workspace?: WorkspaceId,
    expectedWorkspace?: WorkspaceId,
    payloadBytes?: number
  ): ChannelRateConfig | undefined {
    this.checkLockout(senderWindowId)
    this.checkChannel(senderWindowId, channel)
    if (workspace !== undefined && expectedWorkspace !== undefined) {
      this.checkOwnership(senderWindowId, workspace, expectedWorkspace)
    }
    // Fold payload-size enforcement into the convenience path so callers can't
    // silently skip it (it was previously never part of checkAll).
    if (payloadBytes !== undefined) {
      this.checkPayloadSize(senderWindowId, channel, payloadBytes)
    }
    this.checkRate(senderWindowId, channel)
    return this.allowedChannels.get(channel)
  }

  /** Get the number of currently locked-out senders (diagnostics). */
  get lockedOutCount(): number {
    const now = Date.now()
    let count = 0
    for (const expiry of this.lockedOut.values()) {
      if (now < expiry) count++
    }
    return count
  }

  /** Clear lockouts and denial history (for testing or admin reset). */
  resetLockouts(): void {
    this.denialCounts.clear()
    this.lockedOut.clear()
  }

  /**
   * Track denial events per sender. When a sender accumulates too many
   * denials in a short window, they are temporarily locked out.
   */
  private recordDenial(senderWindowId: number): void {
    const now = Date.now()
    const record = this.denialCounts.get(senderWindowId)

    if (!record || now - record.firstAt > LOCKOUT_WINDOW_MS) {
      // Start fresh window.
      this.denialCounts.set(senderWindowId, { count: 1, firstAt: now })
      return
    }

    record.count++
    if (record.count >= LOCKOUT_THRESHOLD) {
      this.lockedOut.set(senderWindowId, now + LOCKOUT_DURATION_MS)
      this.denialCounts.delete(senderWindowId)
      log.warn(
        'LOCKOUT TRIGGERED',
        `window=${senderWindowId}`,
        `denials=${record.count}`,
        `duration=${LOCKOUT_DURATION_MS}ms`
      )
    }
  }
}

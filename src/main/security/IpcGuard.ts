/**
 * IPC-time authorization guard. Sits in front of workspace-scoped IPC handlers
 * to enforce multiple security invariants:
 *   1. Ownership — the caller's claimed workspace matches the expected one, so a
 *      window can't drive a workspace it doesn't own.
 *   2. Rate — per-window/per-channel call rates stay within bounds.
 *   3. Channel allow-list — only registered channels may be invoked.
 *   4. Payload size — rejects oversized payloads before processing.
 *   5. Flood detection — triggers lockout after repeated ABUSE denials
 *      (unregistered channel, ownership mismatch, oversized payload).
 *      Rate-limit rejections are backpressure, not violations: the excess call
 *      is already refused, so counting each one toward a lockout let a single
 *      legitimate burst lock the whole window out of every channel.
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
import type { RateLimiter } from './RateLimiter'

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

export interface DestroyableSender {
  readonly id: number
  once?(event: 'destroyed', listener: () => void): unknown
}

export class IpcGuard {
  private readonly allowedChannels = new Map<string, ChannelRateConfig>()
  private readonly denialCounts = new Map<number, { count: number; firstAt: number }>()
  private readonly lockedOut = new Map<number, number>() // windowId → lockout expiry
  private readonly trackedSenders = new Set<number>()

  constructor(private readonly rateLimiter: RateLimiter) {}

  /**
   * Attach a one-time `destroyed` listener to a WebContents so per-window
   * denial/lockout state is pruned when the window closes instead of leaking
   * across window open/close cycles.
   */
  trackSender(sender: DestroyableSender): void {
    if (this.trackedSenders.has(sender.id)) return
    if (typeof sender.once !== 'function') return
    this.trackedSenders.add(sender.id)
    sender.once('destroyed', () => {
      this.pruneSender(sender.id)
    })
  }

  /** Remove all denial/lockout tracking state for a destroyed sender window. */
  pruneSender(senderWindowId: number): void {
    this.denialCounts.delete(senderWindowId)
    this.lockedOut.delete(senderWindowId)
    this.trackedSenders.delete(senderWindowId)
  }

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
   *
   * A rejection here is backpressure, not a violation, and is deliberately NOT
   * recorded as a denial (see recordDenial): the excess call is already
   * refused, which IS the flood protection, and the RateLimiter records every
   * over-limit call — so one legitimate burst (hundreds of parallel
   * `whatsapp:download-media` invokes when a media-heavy group mounts, or a
   * `log:client` flush of up to 200 lines) used to rack up dozens of denials
   * in under a second and lock the sender out of EVERY channel for five
   * minutes. The lockout stays for abuse-class denials, which is what it is for.
   */
  checkRate(
    senderWindowId: number,
    channel: string,
    limit?: number,
    windowMs?: number,
    bucketScope?: string
  ): void {
    const config = this.allowedChannels.get(channel)
    const effectiveLimit = limit ?? config?.limit ?? DEFAULT_RATE_LIMIT
    const effectiveWindow = windowMs ?? config?.windowMs ?? DEFAULT_RATE_WINDOW_MS
    const burstLimit = config?.burstLimit

    const bucket = bucketScope ? `${channel}#${bucketScope}` : channel
    const key = `${senderWindowId}:${bucket}`
    if (!this.rateLimiter.check(key, effectiveLimit, effectiveWindow, burstLimit)) {
      log.warn('rate denied', `window=${senderWindowId}`, `channel=${channel}`)
      throw new Error(`IpcGuard: rate limit exceeded for channel "${channel}"`)
    }
  }

  /**
   * Validate payload size against the channel's configured maximum.
   *
   * NOTE on what this can and cannot do. Ideally it runs on the serialized size
   * BEFORE deserialization, but `ipcMain.handle` only ever sees already-decoded
   * arguments — Electron has paid the structured-clone cost by the time any
   * JS runs. So this does NOT prevent the memory spike of receiving an oversized
   * payload. What it does do is refuse it before the HANDLER acts on it (no DB
   * write, no provider call, no disk write) and record a denial, so a renderer
   * repeatedly pushing oversized payloads trips the lockout instead of being
   * serviced forever. Treat it as defence in depth, not as an ingress bound.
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

  /** Number of sender windows currently tracked in denial history (diagnostics). */
  get denialEntryCount(): number {
    return this.denialCounts.size
  }

  /** Number of sender windows currently hooked for destroy-time pruning (diagnostics). */
  get trackedSenderCount(): number {
    return this.trackedSenders.size
  }

  /** Clear lockouts and denial history (for testing or admin reset). */
  resetLockouts(): void {
    this.denialCounts.clear()
    this.lockedOut.clear()
  }

  /**
   * Track ABUSE denial events per sender. When a sender accumulates too many
   * denials in a short window, they are temporarily locked out.
   *
   * Only abuse-class denials feed this counter: an unregistered channel, an
   * ownership mismatch, an oversized payload. Rate-limit rejections must
   * never call this — see checkRate.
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

/** Node budget for {@link estimatePayloadBytes} — bounds the estimator itself so
 *  a deeply nested payload can't make the size check the expensive part. */
const ESTIMATE_NODE_BUDGET = 20_000

/**
 * Approximate the byte size of a decoded IPC argument list.
 *
 * Deliberately an ESTIMATE, not `JSON.stringify(args).length`: stringifying a
 * 200 MB payload to measure it doubles the very memory pressure the check exists
 * to bound. Every payload that actually gets large here is large because it
 * carries long STRINGS (base64 data URLs, file bodies, WAV audio), so summing
 * string lengths captures the real signal at effectively zero cost — `.length`
 * on a JS string is O(1).
 *
 * Walks iteratively (no recursion, so a hostile deeply-nested object cannot blow
 * the stack) and fails closed by returning `Infinity` once
 * {@link ESTIMATE_NODE_BUDGET} nodes are exceeded so a payload padded with
 * 20,001 tiny elements before a 200 MB string cannot bypass `checkPayloadSize()`.
 */
export function estimatePayloadBytes(args: readonly unknown[]): number {
  let bytes = 0
  let visited = 0
  const stack: unknown[] = [...args]
  const seen = new Set<object>()
  while (stack.length > 0) {
    if (++visited > ESTIMATE_NODE_BUDGET) return Number.POSITIVE_INFINITY
    const v = stack.pop()
    if (typeof v === 'string') {
      // Measure true UTF-8 byte length so multi-byte text (Hindi/CJK/emoji)
      // cannot undercount by 3×–4× compared to UTF-16 `.length`.
      bytes += Buffer.byteLength(v, 'utf8')
    } else if (typeof v === 'number' || typeof v === 'boolean' || v == null) {
      bytes += 8
    } else if (typeof v === 'object') {
      // Cycles are possible in a structured-cloned payload; visit each once.
      if (seen.has(v)) continue
      seen.add(v)
      if (ArrayBuffer.isView(v)) {
        // TypedArrays / Node Buffers / DataViews carry raw bytes in O(1);
        // calling Object.entries on a 100 MB Uint8Array would allocate millions
        // of index keys and freeze the main process while under-counting bytes.
        bytes += v.byteLength
      } else if (v instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer)) {
        // Object.entries(new ArrayBuffer(N)) returns [] (0 bytes), which would
        // bypass the payload size ceiling completely.
        bytes += v.byteLength
      } else if (v instanceof Map) {
        // Structured clone preserves Map entries, but Object.entries(map) is [].
        for (const [mk, mv] of v.entries()) {
          stack.push(mk)
          stack.push(mv)
        }
      } else if (v instanceof Set) {
        // Structured clone preserves Set values, but Object.entries(set) is [].
        for (const item of v.values()) stack.push(item)
      } else if (Array.isArray(v)) {
        for (const item of v) stack.push(item)
      } else {
        for (const [k, item] of Object.entries(v as Record<string, unknown>)) {
          bytes += Buffer.byteLength(k, 'utf8')
          stack.push(item)
        }
      }
    }
  }
  return bytes
}

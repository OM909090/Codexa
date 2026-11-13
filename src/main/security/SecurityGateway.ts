/**
 * Single security facade composed of the domain's primitives. Other domains
 * depend on this one object instead of wiring each validator individually:
 *
 *   gateway.validatePath(p)            → safe resolved path or throw
 *   gateway.sanitize(payload)          → prototype-pollution-safe clone
 *   gateway.clamp(str, max)            → length-bounded string
 *   gateway.rateOk(key, limit, win)    → boolean
 *   gateway.validateMcpCommand(cmd, a) → { ok, reason? }
 *   gateway.auditLog(event)            → record security event
 *
 * Hardening:
 *   - Audit trail: all security decisions (allow/deny) are recorded for
 *     post-incident analysis.
 *   - Frozen instance: the gateway is sealed after construction so malicious
 *     code cannot replace validators with no-op stubs.
 *   - Centralized error classification for consistent handling downstream.
 *   - Payload validation helper for IPC handlers.
 *
 * The PathValidator is injected (it holds granted-root state owned elsewhere);
 * the remaining stateless/locally-stateful primitives are constructed here.
 */
import type { PathValidator } from './PathValidator'
import { InputSanitizer } from './InputSanitizer'
import { RateLimiter } from './RateLimiter'
import { McpCommandValidator, type McpValidationResult } from './McpCommandValidator'
import { createLogger } from '@shared/logger'

const log = createLogger('security:gateway')

/** Categorization of security denials for consistent handling. */
export type SecurityDenialCategory =
  | 'path_violation'
  | 'rate_exceeded'
  | 'payload_invalid'
  | 'command_rejected'
  | 'sender_untrusted'
  | 'input_overflow'

export interface SecurityAuditEntry {
  timestamp: number
  category: SecurityDenialCategory | 'allowed'
  action: string
  detail?: string
  /** Whether the action was permitted. */
  permitted: boolean
}

/** Maximum audit entries kept in-memory (ring buffer). */
const MAX_AUDIT_ENTRIES = 1000

/** Maximum payload size (bytes) that the gateway will accept for sanitization. */
const MAX_PAYLOAD_BYTES = 10_485_760 // 10 MiB

export class SecurityGateway {
  readonly paths: PathValidator
  readonly sanitizer: InputSanitizer
  readonly rateLimiter: RateLimiter
  readonly mcpCommands: McpCommandValidator

  private readonly auditRing: SecurityAuditEntry[] = []
  /**
   * Ring-buffer write cursor, held in a mutable HOLDER rather than as a plain
   * number field.
   *
   * `seal()` calls `Object.freeze(this)`, which makes every own property of the
   * gateway non-writable. A bare `private auditIndex = 0` therefore made
   * `this.auditIndex++` throw a TypeError in strict mode (ES modules always
   * are) — so sealing the gateway broke `recordAudit`, and with it every call
   * that records a decision: `validatePath` would throw on success AND turn a
   * path denial into a TypeError. That is why sealing could never be switched on.
   *
   * `Object.freeze` is SHALLOW: the reference to this holder is frozen, the
   * object behind it is not. That keeps exactly the guarantee the class wants
   * (no swapping `validatePath` for a no-op stub) while letting the audit trail
   * advance. `auditRing` already worked for the same reason — array CONTENTS are
   * unaffected by freezing the field that points at it.
   */
  private readonly auditCursor: { index: number } = { index: 0 }
  private sealed = false

  constructor(pathValidator: PathValidator) {
    this.paths = pathValidator
    this.sanitizer = new InputSanitizer()
    this.rateLimiter = new RateLimiter()
    this.mcpCommands = new McpCommandValidator()
  }

  /**
   * Seal the gateway against property replacement. Call once after construction
   * and DI wiring is complete. After sealing, attempts to overwrite validators
   * or methods will silently fail (strict mode throws).
   */
  seal(): this {
    if (this.sealed) return this
    // Set the flag BEFORE freezing: `Object.freeze(this)` makes `sealed` a
    // read-only own property, so assigning to it afterwards throws in strict
    // mode (ES modules) — which would leave the gateway UNfrozen (or crash the
    // composition root), silently defeating the tamper-resistance guarantee.
    this.sealed = true
    Object.freeze(this)
    return this
  }

  /** Resolve + firewall a filesystem path. Throws when unsafe. */
  validatePath(p: string): string {
    try {
      const result = this.paths.validate(p)
      this.recordAudit('allowed', 'path_access', p, true)
      return result
    } catch (err) {
      this.recordAudit('path_violation', 'path_access', p, false)
      throw err
    }
  }

  /** Strip prototype-pollution keys from an untrusted payload. */
  sanitize<T>(obj: T): T {
    return this.sanitizer.sanitizeObject(obj)
  }

  /** Length-bound an untrusted string. */
  clamp(s: string, max: number): string {
    return this.sanitizer.clampString(s, max)
  }

  /** Record a call and report whether it stays within the rate limit. */
  rateOk(key: string, limit: number, windowMs: number, burstLimit?: number): boolean {
    const allowed = this.rateLimiter.check(key, limit, windowMs, burstLimit)
    if (!allowed) {
      this.recordAudit('rate_exceeded', 'rate_check', key, false)
    }
    return allowed
  }

  /** Validate an MCP launcher command + args (+ env) against the allow-list. */
  validateMcpCommand(
    command: string,
    args: string[],
    env?: Record<string, string>,
    cwd?: string
  ): McpValidationResult {
    // `cwd` is forwarded: the validator refuses a relative / traversal /
    // world-writable working directory, and dropping it here skipped that check.
    const result = this.mcpCommands.validate(command, args, env, cwd)
    this.recordAudit(
      result.ok ? 'allowed' : 'command_rejected',
      'mcp_command',
      `${command} ${args.slice(0, 3).join(' ')}`,
      result.ok
    )
    return result
  }

  /**
   * Validate a raw IPC payload before deserialization/processing.
   * Checks size limits and performs sanitization in one step.
   */
  validateIpcPayload<T>(raw: T, channel: string): T {
    // Size check for string payloads (pre-parse JSON).
    if (typeof raw === 'string') {
      if (!this.sanitizer.isPayloadSizeAcceptable(raw, MAX_PAYLOAD_BYTES)) {
        this.recordAudit('input_overflow', 'ipc_payload', channel, false)
        throw new SecurityGatewayError(
          `Payload too large for channel "${channel}"`,
          'input_overflow'
        )
      }
    }
    return this.sanitizer.sanitizeObject(raw)
  }

  /**
   * Get recent audit entries (most recent first). Useful for diagnostics
   * and post-incident review.
   */
  getAuditLog(limit = 100): SecurityAuditEntry[] {
    return this.orderedAudit().slice(-limit).reverse()
  }

  /**
   * The audit ring in true chronological order (oldest → newest). Once the ring
   * has wrapped, entries are overwritten IN PLACE at `auditIndex % MAX`, so the
   * backing array is no longer in insertion order — the next write slot marks
   * the OLDEST entry. Rotate around that slot to recover chronological order
   * (a plain `slice(-limit)` on the raw array returned entries out of order
   * after the first wraparound).
   */
  private orderedAudit(): SecurityAuditEntry[] {
    if (this.auditRing.length < MAX_AUDIT_ENTRIES) return this.auditRing.slice()
    const start = this.auditCursor.index % MAX_AUDIT_ENTRIES
    return [...this.auditRing.slice(start), ...this.auditRing.slice(0, start)]
  }

  /** Get count of denials within a time window (for alerting). */
  getDenialCount(windowMs: number = 60_000): number {
    const cutoff = Date.now() - windowMs
    return this.auditRing.filter(
      (e) => e && !e.permitted && e.timestamp > cutoff
    ).length
  }

  /** Clean up resources (call during app shutdown). */
  dispose(): void {
    this.rateLimiter.dispose()
  }

  private recordAudit(
    category: SecurityDenialCategory | 'allowed',
    action: string,
    detail: string,
    permitted: boolean
  ): void {
    const entry: SecurityAuditEntry = {
      timestamp: Date.now(),
      category,
      action,
      detail: detail.length > 200 ? detail.slice(0, 200) + '…' : detail,
      permitted
    }

    // Ring buffer: overwrite oldest entry when full.
    if (this.auditRing.length < MAX_AUDIT_ENTRIES) {
      this.auditRing.push(entry)
    } else {
      this.auditRing[this.auditCursor.index % MAX_AUDIT_ENTRIES] = entry
    }
    this.auditCursor.index++

    // Log denials at warn level for real-time alerting.
    if (!permitted) {
      log.warn('SECURITY_DENIAL', category, action, detail.slice(0, 100))
    }
  }
}

/**
 * Typed security error for downstream discrimination (catch + handle by category).
 */
export class SecurityGatewayError extends Error {
  constructor(
    message: string,
    readonly category: SecurityDenialCategory
  ) {
    super(message)
    this.name = 'SecurityGatewayError'
  }
}

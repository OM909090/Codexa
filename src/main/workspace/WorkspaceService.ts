import { WORKSPACE_IDS, type WorkspaceId } from '@shared/types'
import type { IEventBus, IWorkspaceService } from '../contracts'
import { createLogger } from '@shared/logger'
import {
  crossWorkspaceIsolation,
  singleSourceOfTruth,
  type DatumKind,
  type DatumOwnership
} from '../state/ownership'

const log = createLogger('workspace')

/** Valid workspace identifiers — reject anything outside this set. Derived from
 *  the single shared list so the two can never drift apart again. */
const VALID_WORKSPACES: ReadonlySet<WorkspaceId> = new Set(WORKSPACE_IDS)

/**
 * Minimum interval between APPLIED workspace switches (ms). Requests that
 * arrive faster are coalesced: the latest one is applied once the interval has
 * passed.
 *
 * The old throttle DROPPED a switch that came within this interval, and threw
 * once ten had happened in a minute (the renderer swallowed the error). Either
 * way the UI showed one workspace while the backend believed another. That
 * mismatch sent island voice to the wrong workspace and reclaimed the wrong
 * conversation's memory. Ordinary sidebar clicking hit it. A switch only flushes
 * memory and emits an event, so coalescing to at most one per interval is all
 * the protection thrashing needs.
 */
const MIN_SWITCH_INTERVAL_MS = 500

/**
 * Tool families available per workspace. Tools not in a workspace's allow-set
 * are filtered out by the tool registry when listing tools for that workspace.
 * This is the AUTHORITATIVE workspace→capability boundary.
 */
export const WORKSPACE_TOOL_POLICIES: Record<WorkspaceId, { allowed: ReadonlySet<string>; denied: ReadonlySet<string> }> = {
  assistant: {
    allowed: new Set(['*']), // General copilot: all tools available
    denied: new Set([])
  },
  code: {
    allowed: new Set(['*']), // Engineer: all tools available
    denied: new Set([])
  },
  // Telegram is the OWNER's own bridge, verified against a single authorized
  // chat id, so it keeps full tool access by design (see WORKSPACE_AUTONOMY =
  // 'owner'). Access control for it lives at the entry point: the allow-listed
  // chat id list, which fails closed on an empty list.
  telegram: {
    allowed: new Set(['*']),
    denied: new Set([])
  },
  // OWNER OPT-IN: WhatsApp now runs as a FULL autonomous agent with the same
  // capability set as `assistant` (see ToolRegistry.visibleIn + WORKSPACE_AUTONOMY
  // = 'owner'). The owner deliberately removed the per-family deny-list so the
  // WhatsApp agent can execute commands, write files, drive the browser, and use
  // every MCP. Containment moved to the entry gate (the CONTACT ALLOWLIST — who
  // may talk to the agent at all) plus the retained credential scan + path jail
  // (HARD_ISOLATED_WORKSPACES), which stop secret exfiltration and root escape
  // even in this mode.
  //
  // NOTE: this map is a documentation/test-tripwire layer; the authoritative
  // RUNTIME gate is `ToolRegistry.visibleIn`. Keep the two consistent.
  whatsapp: {
    allowed: new Set(['*']),
    denied: new Set([])
  }
}

/**
 * Tracks the active workspace and announces switches on the bus
 * (`workspace:active-changed`). `onBeforeSwitch` lets the chat layer flush the
 * outgoing workspace's short-term memory before the switch lands.
 *
 * Hardening:
 *   - Validates workspace IDs against the known set.
 *   - Coalesces rapid switches (latest wins) so thrashing is bounded without
 *     ever dropping the one the user ended on.
 *   - Tracks switch history for audit purposes.
 *   - Enforces per-workspace tool policies.
 *   - Defers a switch requested while another is being applied.
 */
export class WorkspaceService implements IWorkspaceService {
  private current: WorkspaceId = 'assistant'
  private lastSwitchAt = 0
  private switchHistory: { from: WorkspaceId; to: WorkspaceId; at: number }[] = []
  private switching = false
  /** The latest switch requested too soon to apply yet (see MIN_SWITCH_INTERVAL_MS). */
  private pending: WorkspaceId | null = null
  private pendingTimer: ReturnType<typeof setTimeout> | null = null
  onBeforeSwitch?: (old: WorkspaceId) => void

  constructor(private readonly bus: IEventBus) {}

  active(): WorkspaceId {
    return this.current
  }
  /**
   * Ownership-table lookup (probe 4): the declared single source of truth for
   * a datum — owner, writers, readers, isolation boundary. Backed by the ONE
   * {@link singleSourceOfTruth} table so ownership answers can never drift
   * between callers; the workspace domain is its query surface because scopes
   * are workspace-rooted.
   */
  datumOwnership(kind: DatumKind): DatumOwnership {
    return singleSourceOfTruth[kind]
  }
  /**
   * Whether two conversation scopes belong to the SAME owner workspace
   * (probe 4 — {@link crossWorkspaceIsolation}). State may flow between them;
   * across owners it must not. Used by adoption/restore seams and unit-tested.
   */
  scopesShareOwner(aScope: string, bScope: string): boolean {
    return crossWorkspaceIsolation(aScope, bScope)
  }

  switch(workspace: WorkspaceId): void {
    // --- Validation ---
    if (!VALID_WORKSPACES.has(workspace)) {
      log.warn('rejected invalid workspace', workspace)
      throw new Error(`WorkspaceService: invalid workspace "${workspace}"`)
    }

    // A request for the workspace that is already active also cancels any
    // switch still waiting to apply: the newest request wins.
    if (workspace === this.current) {
      this.pending = null
      return
    }

    // --- Coalescing (too soon, or re-entered mid-switch) ---
    const now = Date.now()
    const waitMs = this.lastSwitchAt + MIN_SWITCH_INTERVAL_MS - now
    if (this.switching || waitMs > 0) {
      this.pending = workspace
      if (!this.pendingTimer) {
        this.pendingTimer = setTimeout(() => {
          this.pendingTimer = null
          const next = this.pending
          this.pending = null
          if (next) this.switch(next)
        }, Math.max(0, waitMs))
        // Never keep the process alive just to apply a UI switch.
        if (typeof this.pendingTimer === 'object' && typeof this.pendingTimer.unref === 'function') this.pendingTimer.unref()
      }
      log.debug('switch coalesced', workspace)
      return
    }

    // --- Execute switch ---
    this.switching = true
    try {
      const old = this.current
      this.onBeforeSwitch?.(old)
      this.current = workspace
      this.lastSwitchAt = now

      // Record in audit trail (bounded ring).
      this.switchHistory.push({ from: old, to: workspace, at: now })
      if (this.switchHistory.length > 100) {
        this.switchHistory = this.switchHistory.slice(-50)
      }

      log.info('switched', `${old} → ${workspace}`)
      this.bus.emit('workspace:active-changed', workspace)
    } finally {
      this.switching = false
    }
  }

  /**
   * Check whether a tool family is allowed in a given workspace.
   * Used by the tool registry to filter available tools per workspace.
   */
  isToolAllowed(workspace: WorkspaceId, toolFamily: string): boolean {
    const policy = WORKSPACE_TOOL_POLICIES[workspace]
    if (!policy) return false
    if (policy.denied.has(toolFamily)) return false
    if (policy.allowed.has('*')) return true
    return policy.allowed.has(toolFamily)
  }

  /**
   * Get the tool denial set for a workspace (tools that must be hidden).
   */
  getDeniedTools(workspace: WorkspaceId): ReadonlySet<string> {
    return WORKSPACE_TOOL_POLICIES[workspace]?.denied ?? new Set()
  }

  /** Recent switch history for audit/diagnostics. */
  getHistory(): readonly { from: WorkspaceId; to: WorkspaceId; at: number }[] {
    return this.switchHistory
  }
}

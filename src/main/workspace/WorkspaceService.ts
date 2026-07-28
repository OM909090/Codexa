import type { WorkspaceId } from '@shared/types'
import type { IEventBus, IWorkspaceService } from '../contracts'
import { createLogger } from '@shared/logger'

const log = createLogger('workspace')

/** Valid workspace identifiers — reject anything outside this set. */
const VALID_WORKSPACES: ReadonlySet<WorkspaceId> = new Set([
  'assistant',
  'code',
  'studio',
  'telegram',
  'whatsapp'
])

/** Minimum interval between workspace switches (ms) to prevent thrashing. */
const MIN_SWITCH_INTERVAL_MS = 500

/** Maximum switches within a window before throttling. */
const MAX_SWITCHES_PER_WINDOW = 10
const SWITCH_WINDOW_MS = 60_000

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
  // Content Studio: the autonomous video-production workspace. Full tool access
  // (owner surface) so it can research (web/browser), generate/collect assets,
  // write files, run subagents for the production pipeline, and drive the Video
  // Service timeline tools.
  studio: {
    allowed: new Set(['*']),
    denied: new Set([])
  },
  // Messaging workspaces are granted FULL tool access (owner configuration) —
  // same as assistant/code. The chat bridges are authorization-gated at their
  // entry points (Telegram allow-listed chat ids; WhatsApp per-contact pause +
  // auto-reply switch), which is where access control lives. Kept in sync with
  // the authoritative gate in ToolRegistry.visibleIn.
  telegram: {
    allowed: new Set(['*']),
    denied: new Set([])
  },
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
 *   - Rate-limits switches to prevent UI thrashing and abuse.
 *   - Tracks switch history for audit purposes.
 *   - Enforces per-workspace tool policies.
 *   - Prevents concurrent switch operations.
 */
export class WorkspaceService implements IWorkspaceService {
  private current: WorkspaceId = 'assistant'
  private lastSwitchAt = 0
  private switchHistory: { from: WorkspaceId; to: WorkspaceId; at: number }[] = []
  private switching = false
  onBeforeSwitch?: (old: WorkspaceId) => void

  constructor(private readonly bus: IEventBus) {}

  active(): WorkspaceId {
    return this.current
  }

  switch(workspace: WorkspaceId): void {
    // --- Validation ---
    if (!VALID_WORKSPACES.has(workspace)) {
      log.warn('rejected invalid workspace', workspace)
      throw new Error(`WorkspaceService: invalid workspace "${workspace}"`)
    }

    if (workspace === this.current) return

    // --- Concurrency guard ---
    if (this.switching) {
      log.warn('switch already in progress, ignoring', workspace)
      return
    }

    // --- Rate limiting ---
    const now = Date.now()
    if (now - this.lastSwitchAt < MIN_SWITCH_INTERVAL_MS) {
      log.warn('switch throttled (too rapid)', workspace)
      return
    }

    // Check window-based rate limit.
    const recentSwitches = this.switchHistory.filter(
      (h) => now - h.at < SWITCH_WINDOW_MS
    ).length
    if (recentSwitches >= MAX_SWITCHES_PER_WINDOW) {
      log.warn('switch rate limit exceeded', `${recentSwitches} switches in window`)
      throw new Error('WorkspaceService: too many workspace switches — please wait')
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

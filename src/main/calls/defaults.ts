import { createLogger } from '@shared/logger'
import { isWorkspaceId, WORKSPACE_IDS, type WorkspaceId } from '@shared/types'
import type { CallPolicySettings } from '@shared/settings'
import { CallRepository, type CallDeviceRow } from './CallRepository'
import { CallOrchestrator, type AgentAvailability, type AgentDirectory, type CallDelivery, type CallPolicy, type MediaSession, type ResolvedAgent } from './CallOrchestrator'
import type { DatabaseService } from '../core/DatabaseService'
import type { IEventBus } from '../contracts'

const log = createLogger('calls:defaults')

/**
 * The agent directory backed by the app's own workspaces.
 *
 * Every workspace HAS a main agent — that is what makes a workspace a workspace —
 * so the real directory is small: the workspace's own identity, plus anything the
 * caller names that genuinely belongs to it. The important property is the
 * NEGATIVE one: an id that is not the calling workspace's own agent resolves to
 * `null`, and the orchestrator refuses the call. This is where cross-workspace
 * impersonation is stopped, so it is deliberately strict rather than generous.
 *
 * Availability starts at `available` for the workspace's own main agent and
 * `unreachable` for anything else. A live probe (wired by the backend to the
 * running agent runtime) refines it: an agent mid-run, parked on an approval, or
 * stopped reports what it is actually doing, so a call can queue or refuse
 * honestly instead of ringing an agent that cannot answer.
 */
export function createAgentDirectory(live?: () => AgentAvailabilityProbe | null): AgentDirectory {
  const main = (workspace: WorkspaceId): ResolvedAgent => ({
    agentId: `main:${workspace}`,
    workspace,
    displayName: `${workspace} agent`,
    availability: probeAvailability(workspace, live?.() ?? null)
  })
  return {
    resolve(workspace: WorkspaceId, agentId: string): ResolvedAgent | null {
      if (!isWorkspaceId(workspace)) return null
      // The workspace's own main agent, however it was spelled.
      if (agentId === `main:${workspace}` || agentId === workspace) return main(workspace)
      // Sub-agents are namespaced by their workspace, so `code:worker-1` can
      // never collide with `assistant:worker-1`.
      if (agentId.startsWith(`${workspace}:`)) {
        const suffix = agentId.slice(workspace.length + 1).trim()
        if (!suffix) return null
        return { agentId, workspace, displayName: suffix, availability: probeAvailability(workspace, live?.() ?? null) }
      }
      // A name from ANY other workspace. Refused.
      for (const other of WORKSPACE_IDS) {
        if (other !== workspace && (agentId === `main:${other}` || agentId.startsWith(`${other}:`))) {
          log.warn(`refused agent id "${agentId}" from workspace "${workspace}" — it belongs to "${other}"`)
          return null
        }
      }
      return null
    },
    availability(workspace: WorkspaceId, agentId: string): AgentAvailability {
      return this.resolve(workspace, agentId)?.availability ?? 'unreachable'
    },
    workspaces(): WorkspaceId[] {
      // Every built-in workspace is the owner's until per-workspace call grants
      // exist; the shape is already what the mobile picker consumes.
      return [...WORKSPACE_IDS]
    },
    listAgents(workspace: WorkspaceId): ResolvedAgent[] {
      if (!isWorkspaceId(workspace)) return []
      return [main(workspace)]
    }
  }
}

/**
 * Live availability signal, supplied by the backend runtime.
 *
 * Each probe answers one question about a workspace's main agent; the directory
 * folds them into a single availability (first non-available answer wins, in
 * the order below). All optional — a backend that wires none keeps the static
 * default, which is correct for a runtime that has nothing running.
 */
export interface AgentAvailabilityProbe {
  /** True while the workspace has a model turn or tool call in flight. */
  hasActiveRun?(workspace: WorkspaceId): boolean
  /** True while the workspace is parked on an owner approval prompt. */
  hasPendingApproval?(workspace: WorkspaceId): boolean
  /** True while the workspace has a live background task running. */
  hasRunningBackgroundTask?(workspace: WorkspaceId): boolean
}

/**
 * Fold the live probes into one availability. Order matters: an approval park
 * is the most specific state (the agent is literally waiting for the owner),
 * then an active run, then a background task. Anything unprobed stays
 * available — absence of a signal is not evidence of busyness.
 */
export function probeAvailability(workspace: WorkspaceId, probe: AgentAvailabilityProbe | null): AgentAvailability {
  if (!probe) return 'available'
  try {
    if (probe.hasPendingApproval?.(workspace)) return 'waiting_for_approval'
    if (probe.hasActiveRun?.(workspace)) return 'busy'
    if (probe.hasRunningBackgroundTask?.(workspace)) return 'running_task'
  } catch (err) {
    // A throwing probe must not break call placement — fall through to available.
    log.warn('availability probe threw; treating the agent as available:', (err as Error).message)
  }
  return 'available'
}

/**
 * A delivery that CANNOT deliver, and says so.
 *
 * The real implementation needs Firebase Cloud Messaging and a WebRTC signaling
 * channel, neither of which exists in this repo yet. Rather than omit the service
 * — which would make `request_human_voice_call` an unknown tool and hide the whole
 * call domain behind a missing registration — this stands in so the orchestrator,
 * persistence, policy and agent-tool paths are all live and exercised, while every
 * ring fails truthfully with `device_unreachable`.
 *
 * It never pretends to ring and never returns a fake media session: a call that
 * reports success with no transport is exactly the lie the spec forbids.
 */
export function createUnwiredDelivery(): CallDelivery {
  return {
    async ring(_device: CallDeviceRow, call): Promise<boolean> {
      log.warn('incoming-call delivery is not wired yet — the call cannot ring any device', { callId: call.callId })
      return false
    },
    async cancelRing(): Promise<void> {
      // Nothing was ever rung, so there is nothing to stop.
    },
    async connect(): Promise<MediaSession | null> {
      return null
    }
  }
}

/**
 * Map the persisted `settings.calls` section onto the orchestrator's
 * `CallPolicy`. Field-for-field with `DEFAULT_CALL_POLICY` so a new knob cannot
 * be added on one side and silently ignored on the other.
 */
export function policyFromSettings(s: CallPolicySettings): CallPolicy {
  const allowed = (s.allowedWorkspaces ?? []).map((w) => w.trim()).filter((w) => w.length > 0)
  const workspaces = allowed.filter((w) => isWorkspaceId(w))
  if (workspaces.length !== allowed.length) {
    log.warn('ignoring unknown workspace id(s) in the call allow-list')
  }
  return {
    agentCallsEnabled: s.agentCallsEnabled,
    allowedWorkspaces: workspaces.length > 0 ? workspaces : 'all',
    quietHours: s.quietHours ? { start: s.quietHours.start, end: s.quietHours.end } : null,
    allowUrgentBypassQuietHours: s.allowUrgentBypassQuietHours,
    maxConcurrentCalls: s.maxConcurrentCalls,
    maxCallDurationMs: s.maxCallDurationMs,
    cooldownMs: s.cooldownMs,
    rateLimit: { max: s.rateLimitMax, windowMs: s.rateLimitWindowMs },
    ringTimeoutMs: s.ringTimeoutMs,
    retainTranscripts: s.retainTranscripts
  }
}

/**
 * Assemble the orchestrator over the app's database and the default ports.
 *
 * The recovery pass runs HERE, at construction, rather than being something a
 * caller must remember: a call that was in flight when the process died has no
 * media session left to reconnect to, so it is terminated before anything can
 * observe it as live. Forgetting to call it would leave the owner's phone ringing
 * a conversation nobody is in.
 */
export function createCallOrchestrator(
  bus: IEventBus,
  db: DatabaseService,
  delivery: CallDelivery = createUnwiredDelivery(),
  live?: () => AgentAvailabilityProbe | null
): CallOrchestrator {
  const orchestrator = new CallOrchestrator(bus, new CallRepository(db), createAgentDirectory(live), delivery)
  orchestrator.reconcile()
  return orchestrator
}
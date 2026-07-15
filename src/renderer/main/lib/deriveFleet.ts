import type { SessionStateEntry } from '@shared/ipc'
import type { ActivitySnapshot, WorkspaceId } from '@shared/types'

/**
 * A Dashboard "Fleet" card: one live per-workspace session. Every entry is keyed
 * off a REAL session id (`ws:<workspace>-<uuid>`, see {@link makeSessionId}) so
 * selecting a card refers to exactly the session the sidebar/orchestrator use —
 * never a synthesized placeholder (defect 1.29 / §2.29, Property 6: no
 * divergence between the displayed id and the real one).
 */
export interface FleetEntry {
  sessionId: string
  workspace: WorkspaceId
  status: 'idle' | 'running' | 'error'
  title: string
  toolCount: number
  /** Human-readable current activity (from the live snapshot), when running. */
  activity?: string
}

/**
 * A genuine session id is `ws:<workspace>-<uuid>`. The old Dashboard synthesized
 * a bare `ws:<workspace>` placeholder when a `session_status` event (which
 * carries no id) arrived for a workspace not yet in the fleet — that placeholder
 * keyed a card to a non-existent session (defect 1.29). Treat the bare form as
 * "no real id" so it can never key a fleet entry.
 *
 * Exported so sibling live-activity selectors (e.g. {@link deriveActivity})
 * reuse the exact same real-id invariant rather than re-deriving it (§2.30).
 */
export function isRealSessionId(sessionId: string | undefined, workspace: WorkspaceId): sessionId is string {
  if (!sessionId) return false
  if (sessionId === `ws:${workspace}`) return false
  return true
}

/**
 * Derive the Dashboard fleet from the two REAL-id-bearing backend sources
 * (§2.29): the live activity snapshot (`activitySnapshot()` via
 * `useActivitySnapshot`) and the session-state list (`listState()` via
 * `listSessionState`). Both are keyed per active workspace and carry a genuine
 * session id straight off the backend's active session records — this function
 * only ever COPIES an id from its inputs, never fabricates one.
 *
 * Merge rules:
 * - Session-state seeds each workspace (it carries the live `toolCount`).
 * - The activity snapshot overlays it — authoritative for `status`/`title`/
 *   `activity` (the "what's live and doing" view) and also carrying the real id.
 * - A workspace is included ONLY when a real id is known from either source; an
 *   entry with no real id (or a leaked bare placeholder) is dropped, so an empty
 *   snapshot yields an empty fleet with zero fabricated entries.
 *
 * Pure and dependency-free (no React/DOM/IPC) so it is unit-testable headlessly.
 */
export function deriveFleet(snapshot: ActivitySnapshot[], sessions: SessionStateEntry[]): FleetEntry[] {
  const byWorkspace = new Map<WorkspaceId, FleetEntry>()

  // Seed from the session-state list (real id + live tool count + status/title).
  for (const s of sessions) {
    if (!isRealSessionId(s.sessionId, s.workspace)) continue
    byWorkspace.set(s.workspace, {
      sessionId: s.sessionId,
      workspace: s.workspace,
      status: s.status,
      title: s.title,
      toolCount: s.toolCount
    })
  }

  // Overlay the live activity snapshot. It never invents an id: when it lacks a
  // real one it only refines an existing session-state entry (and is skipped if
  // neither source has a real id for that workspace).
  for (const a of snapshot) {
    const existing = byWorkspace.get(a.workspace)
    const sessionId = isRealSessionId(a.sessionId, a.workspace) ? a.sessionId : existing?.sessionId
    if (!sessionId) continue
    byWorkspace.set(a.workspace, {
      sessionId,
      workspace: a.workspace,
      status: a.status,
      title: a.title ?? existing?.title ?? 'Session',
      toolCount: existing?.toolCount ?? 0,
      ...(a.activity !== undefined ? { activity: a.activity } : {})
    })
  }

  return Array.from(byWorkspace.values())
}

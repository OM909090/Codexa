import { Session, type SessionSummary } from './Session'
import type { WorkspaceId } from '@shared/types'

/**
 * Owns every persistent session — the controller ('assistant') plus one per
 * workspace. Sessions are created lazily and live for the lifetime of the app
 * so each workspace keeps its own context window and status.
 */
export class SessionRegistry {
  private readonly sessions = new Map<WorkspaceId, Session>()
  /** Tracks the currently-active session ID per workspace for restore. */
  private readonly activeSessionIds = new Map<WorkspaceId, string>()

  /** Get (or lazily create) the persistent session for a workspace. */
  get(workspace: WorkspaceId): Session {
    let s = this.sessions.get(workspace)
    if (!s) {
      if (this.sessions.size >= 20) throw new Error('Max sessions reached')
      s = new Session(workspace)
      this.sessions.set(workspace, s)
      this.activeSessionIds.set(workspace, s.id)
    }
    return s
  }

  /** The controller session (Dashboard Assistant, head of everyone). */
  controller(): Session {
    return this.get('assistant')
  }

  /** Get the active session ID for a workspace. */
  getActiveSessionId(workspace: WorkspaceId): string | undefined {
    return this.activeSessionIds.get(workspace) ?? this.sessions.get(workspace)?.id
  }

  /** Set the active session ID for a workspace (e.g. on restore). */
  setActiveSessionId(workspace: WorkspaceId, sessionId: string): void {
    this.activeSessionIds.set(workspace, sessionId)
  }

  /** Summaries for the Dashboard fleet view. */
  list(): SessionSummary[] {
    return [...this.sessions.values()].map((s) => s.summary())
  }

  cancel(workspace: WorkspaceId): void {
    this.sessions.get(workspace)?.cancel()
  }

  cancelAll(): void {
    for (const s of this.sessions.values()) s.cancel()
  }
}

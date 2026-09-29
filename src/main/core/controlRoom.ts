import type { ReportedIssue } from '@shared/types'
import type { IEventBus } from '../contracts'

/**
 * Control Room registry — the agent-reported-issue ring.
 *
 * The Control Room is Codexa's single observability surface: it aggregates the
 * signals the app ALREADY exposes — the diagnostics error ring + failure
 * counters ({@link ./diagnostics}), the token/model usage stats
 * (`usage:stats`), and the agent-relay graph (`agent:comm` /
 * `IAgentCommService.recent`). None of those is duplicated here.
 *
 * The ONE signal it adds is this: an issue an AGENT reports about its OWN
 * operation. The runtime's `reportError` catches failures the runtime can SEE
 * (a thrown exception, a rejected promise, a tool that errored). It cannot see
 * the failures only the agent knows about — a tool that "succeeded" but
 * produced the wrong outcome, an integration the agent expected and did not
 * find, a capability it was told it had but could not use. The `report_issue`
 * tool lets any workspace agent or sub-agent surface exactly those, and this
 * registry retains them for the Control Room.
 *
 * Modelled EXACTLY on {@link ErrorLogRegistry}: a single passive `issue:reported`
 * subscriber, a bounded newest-first ring, a read-only snapshot, and no database
 * write (an observability surface must never be able to corrupt user data, and a
 * fresh ring per session is what makes a new problem obvious).
 */

/** How many reported issues to retain. Bounded so a misbehaving agent that
 *  reports in a loop cannot grow it without bound. */
export const ISSUE_LOG_CAPACITY = 200

export interface IIssueRegistry {
  /** The retained issues, newest first. */
  snapshot(): ReportedIssue[]
}

/**
 * Bounded, in-memory ring of agent-reported {@link ReportedIssue}s, newest
 * first. A pure `issue:reported` subscriber — the same event the `report_issue`
 * tool emits — so no report site imports this registry.
 */
export class IssueRegistry implements IIssueRegistry {
  /** Newest-first. Trimmed on push, so length never exceeds the capacity. */
  private readonly entries: ReportedIssue[] = []
  private unsubscribe: (() => void) | null = null

  constructor(
    bus: IEventBus,
    private readonly capacity = ISSUE_LOG_CAPACITY
  ) {
    // Subscribe at construction so recording begins at boot — an issue reported
    // by an agent running a scheduled wake before any UI mounts is exactly the
    // one worth keeping.
    this.unsubscribe = bus.on('issue:reported', (i: unknown) => {
      const issue = i as ReportedIssue | undefined
      if (!issue || typeof issue.id !== 'string' || typeof issue.summary !== 'string') return
      this.entries.unshift(issue)
      if (this.entries.length > this.capacity) this.entries.length = this.capacity
    })
  }

  snapshot(): ReportedIssue[] {
    return [...this.entries]
  }

  dispose(): void {
    this.unsubscribe?.()
    this.unsubscribe = null
    this.entries.length = 0
  }
}

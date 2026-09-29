import { randomUUID } from 'node:crypto'
import { isWorkspaceId, type ReportedIssue, type ReportedIssueSeverity, type WorkspaceId } from '@shared/types'
import type { ToolResult } from '../../../contracts'
import type { Tool } from '../../types'

/** Clamp free text so one report can't dump an essay into the ring. */
const MAX_OPERATION = 300
const MAX_SUMMARY = 600
const MAX_DETAIL = 4000

const SEVERITIES: readonly ReportedIssueSeverity[] = ['info', 'warning', 'error']

/**
 * `report_issue` — an agent reports a problem it hit during its OWN operation to
 * the owner's Control Room.
 *
 * This captures the failures the runtime cannot see for itself: a tool that
 * "succeeded" but produced the wrong result, an integration or capability the
 * agent expected and could not use, a step it believed it could do that broke.
 * The runtime already reports thrown/rejected failures via `reportError`; this
 * is the agent's SELF-report.
 *
 * Offered to the OWNER surfaces (assistant/code/telegram) and their
 * sub-agents — the workspaces that actually run the multi-step operations that
 * break. NOT whatsapp: that is the external-contact surface, kept deliberately
 * lean (a contact chat rarely runs a breakable operation, and its per-turn
 * schema budget has no room), so its agent reports nothing to the owner's room.
 *
 * Emits `issue:reported` (the {@link IssueRegistry} retains it, the fanout
 * forwards it so the Control Room updates live). Non-destructive: it records an
 * observation, it does not act on anything.
 */
export function createControlRoomTools(report: (issue: ReportedIssue) => void): Tool[] {
  const reportIssue: Tool = {
    name: 'report_issue',
    description:
      'Log a problem you hit during your OWN work to the owner\u2019s Control Room \u2014 you tried something you ' +
      'believed you could do and it broke or came out wrong (a tool that misbehaved, a capability you could ' +
      'not use, a step that failed) in a way the app would not otherwise notice. This LOGS it for the owner; ' +
      'it does NOT fix it or ask for help \u2014 keep working and fall back / work around it. Give `operation` ' +
      '(what you were doing), `summary` (what went wrong), and optional `detail` / `severity`.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    // A pure append to an in-memory ring — safe to run alongside other reads in
    // the same turn, and it never blocks on anything.
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        operation: { type: 'string', description: 'What you were doing when it broke, e.g. "send a reel to the instagram agent".' },
        summary: { type: 'string', description: 'What went wrong, in one or two plain sentences.' },
        detail: { type: 'string', description: 'Optional deeper detail: the error text, what you tried, what you expected.' },
        severity: {
          type: 'string',
          enum: ['info', 'warning', 'error'],
          description: '"error" broke the task, "warning" degraded it, "info" is a heads-up. Default "warning".'
        }
      },
      required: ['operation', 'summary']
    },
    async run(input): Promise<ToolResult> {
      const operation = str(input.operation, MAX_OPERATION)
      const summary = str(input.summary, MAX_SUMMARY)
      if (!operation || !summary) {
        return { text: 'Provide both `operation` (what you were doing) and `summary` (what went wrong).', isError: true }
      }
      const workspace: WorkspaceId = isWorkspaceId(input.__workspace) ? input.__workspace : 'assistant'
      const scope = typeof input.__subAgentId === 'string' && input.__subAgentId.trim() ? input.__subAgentId.trim() : undefined
      const taskId = typeof input.__taskId === 'string' && input.__taskId ? input.__taskId : undefined
      const detail = str(input.detail, MAX_DETAIL)
      const severity: ReportedIssueSeverity = SEVERITIES.includes(input.severity as ReportedIssueSeverity)
        ? (input.severity as ReportedIssueSeverity)
        : 'warning'
      const issue: ReportedIssue = {
        id: randomUUID(),
        workspace,
        ...(scope ? { scope } : {}),
        operation,
        summary,
        ...(detail ? { detail } : {}),
        severity,
        ...(taskId ? { taskId } : {}),
        at: Date.now()
      }
      report(issue)
      return { text: `Reported to the Control Room (${severity}): ${summary}` }
    }
  }
  return [reportIssue]
}

/** Trim + clamp a caller-supplied string; '' when absent/blank. */
function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

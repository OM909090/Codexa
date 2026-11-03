import { isWorkspaceId, type WorkspaceId } from '@shared/types'
import type { ToolResult } from '../../../contracts'
import type { Tool } from '../../types'
import type { IScheduler, ScheduledWake } from '../../../schedule/SchedulerService'

/**
 * `schedule_wake` — the agent's self-wake / personal cron. Lets the agent (or the
 * owner via the agent) schedule its FUTURE self to run a prompt it writes now:
 * reminders, follow-ups, and periodic checks. The scheduled turn runs in the
 * SAME workspace/conversation it was created from, with the given prompt as its
 * only context — so the prompt must be self-contained.
 *
 * Owner-trusted workspaces only (assistant/code/telegram); a WhatsApp
 * contact cannot arm background jobs on the owner's machine.
 */
export function createScheduleTools(scheduler: IScheduler): Tool[] {
  const scheduleWake: Tool = {
    name: 'schedule_wake',
    description:
      'Schedule your FUTURE SELF to wake and run a prompt you write now — a personal cron for reminders, ' +
      'follow-ups, and periodic checks. action:"create" (default) needs `prompt` (the FULL, self-contained task ' +
      'for future-you — it runs with NO other context) and WHEN: `inSeconds` (fire once after N seconds), `at` ' +
      '(an ISO 8601 time to fire once), or `everySeconds` (recurring, min 60). Optional `label`. action:"list" ' +
      'shows your pending wakes with ids; action:"cancel" needs `id`. The wake runs in THIS workspace/chat. Use ' +
      'it when the owner says "remind me…", "check back in an hour", "every morning…", or when a task needs to ' +
      'resume later — do NOT sit in a loop waiting.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'list', 'cancel'], description: 'create (default), list, or cancel.' },
        prompt: {
          type: 'string',
          description: 'create: the FULL task for your future self (runs with no other context — be self-contained).'
        },
        inSeconds: { type: 'number', description: 'create (one-shot): fire once this many seconds from now.' },
        at: { type: 'string', description: 'create (one-shot): an ISO 8601 timestamp to fire once, e.g. "2026-08-14T09:00:00".' },
        everySeconds: { type: 'number', description: 'create (recurring): fire every N seconds (minimum 60).' },
        label: { type: 'string', description: 'Optional short label so you recognize this wake in the list.' },
        id: { type: 'string', description: 'cancel: the id of the wake to cancel (from schedule_wake list).' }
      }
    },
    async run(input): Promise<ToolResult> {
      const action = input.action === 'list' || input.action === 'cancel' ? input.action : 'create'
      const workspace: WorkspaceId = isWorkspaceId(input.__workspace) ? input.__workspace : 'assistant'
      const conversationId =
        typeof input.__conversationId === 'string' && input.__conversationId ? input.__conversationId : undefined
      // Who scheduled this wake (the scheduling turn) — the Control Room "who" audit.
      // Injected by the Orchestrator as __taskId; absent for swarm subagents (which
      // carry __swarmAgentId instead) — both are recorded when present.
      const creatorTaskId =
        typeof input.__taskId === 'string' && input.__taskId
          ? input.__taskId
          : typeof (input as Record<string, unknown>).__swarmAgentId === 'string' &&
              (input as Record<string, unknown>).__swarmAgentId
            ? String((input as Record<string, unknown>).__swarmAgentId)
            : undefined

      if (action === 'list') {
        const wakes = scheduler.list(workspace)
        if (wakes.length === 0) return { text: 'No scheduled wakes.' }
        return { text: `Scheduled wakes (${wakes.length}):\n${wakes.map(fmtWake).join('\n')}` }
      }

      if (action === 'cancel') {
        const id = String(input.id ?? '').trim()
        if (!id) return { text: 'Provide the `id` of the wake to cancel (see schedule_wake with action:"list").', isError: true }
        return { text: scheduler.cancel(id) ? `Cancelled scheduled wake ${id}.` : `No scheduled wake with id ${id}.` }
      }

      // create
      const prompt = String(input.prompt ?? '').trim()
      if (!prompt) {
        return { text: 'Provide a `prompt` — the full task your future self should do (it runs with no other context).', isError: true }
      }
      const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim() : undefined
      const inSeconds = num(input.inSeconds)
      const everySeconds = num(input.everySeconds)
      const delayMs = inSeconds > 0 ? Math.round(inSeconds * 1000) : undefined
      const everyMs = everySeconds > 0 ? Math.round(everySeconds * 1000) : undefined
      let at: number | undefined
      if (typeof input.at === 'string' && input.at.trim()) {
        const ts = Date.parse(input.at.trim())
        if (Number.isNaN(ts)) {
          return { text: `Could not read \`at\` as a date/time: "${input.at}". Use ISO 8601 like "2026-08-14T09:00:00".`, isError: true }
        }
        at = ts
      }
      if (delayMs === undefined && at === undefined && everyMs === undefined) {
        return { text: 'Specify WHEN: `inSeconds` (once after N seconds), `at` (ISO time), or `everySeconds` (recurring).', isError: true }
      }
      try {
        const wake = scheduler.create({
          workspace,
          ...(conversationId ? { conversationId } : {}),
          prompt,
          ...(label ? { label } : {}),
          ...(delayMs !== undefined ? { delayMs } : {}),
          ...(at !== undefined ? { at } : {}),
          ...(everyMs !== undefined ? { everyMs } : {}),
          ...(creatorTaskId ? { creatorTaskId } : {}),
        })
        return {
          text: `Scheduled wake ${wake.id} — ${describeWhen(wake)}${label ? ` ("${label}")` : ''}. It will run: ${truncate(prompt, 100)}`
        }
      } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), isError: true }
      }
    }
  }

  return [scheduleWake]
}

function fmtWake(w: ScheduledWake): string {
  return `• ${w.id} — ${describeWhen(w)}${w.label ? ` "${w.label}"` : ''}: ${truncate(w.prompt, 80)}`
}

function describeWhen(w: ScheduledWake): string {
  const when = new Date(w.fireAt).toISOString()
  return w.everyMs ? `every ${Math.round(w.everyMs / 1000)}s (next ${when})` : `once at ${when}`
}

function truncate(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max)}…` : t
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0
}

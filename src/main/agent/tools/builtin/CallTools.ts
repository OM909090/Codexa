import { createLogger } from '@shared/logger'
import { isWorkspaceId, type WorkspaceId } from '@shared/types'
import type { IEventBus, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'
import type { CallOrchestrator, CallRequestResult } from '../../../calls/CallOrchestrator'
import { isCallPriority } from '@shared/callModel'

const log = createLogger('tools:calls')

/**
 * `request_human_voice_call` — the agent's ONLY door into the phone.
 *
 * ── Why this is a thin adapter and not the orchestrator ─────────────────────
 * The spec's hard design rule is that the agent runtime must not own the phone
 * connection. This tool holds no FCM client, no socket, no push token and no
 * media handle — it resolves identity, hands the orchestrator a request, and
 * returns the outcome. An agent turn that crashes mid-call cannot take delivery
 * with it, because this tool never had it.
 *
 * ── Why identity is resolved, not accepted ──────────────────────────────────
 * The schema below deliberately does NOT expose `workspaceId` or `agentId` as
 * model-supplied arguments. An agent that could name another workspace's agent
 * could ring the owner's phone with that workspace's private context. The
 * orchestrator injects `__workspace`/`__sessionId`/`__taskId` from the turn that
 * is actually running, so the call can only ever be about THIS task in THIS
 * workspace — impersonation is not possible because it is not expressible.
 *
 * The agent may instead NAME itself (`agentId`), and that name is verified
 * against the backend directory before any device is touched.
 */
export function createCallTools(bus: IEventBus, orchestrator: CallOrchestrator): Tool[] {
  const requestCall: Tool = {
    name: 'request_human_voice_call',
    description:
      'Ring the owner\'s phone for a real voice conversation, then continue with their answer. ' +
      'Use ONLY when genuinely BLOCKED and cannot safely decide alone (outcome-changing decision, ' +
      'consequential approval, two-defensible-readings ambiguity, unretryable failure). Do NOT use it ' +
      'for retryable errors, progress updates, or questions answerable from the workspace — it ' +
      'interrupts the owner (may be unavailable/quiet-hours/decline; handle the refusal, never loop). ' +
      '`summary` appears on their lock screen. HONESTY: never guess — say unknowns plainly, in every ' +
      'workspace, no invented opinions/promises/prices/availability.',
    workspaces: ['assistant', 'code', 'whatsapp'],
    destructive: false,
    longRunning: true,
    // A call legitimately outlasts the registry's default tool timeout; the
    // orchestrator's own ring timeout + duration limit bound it instead.
    inputSchema: {
      type: 'object',
      properties: {
        summary: {
          type: 'string',
          description:
            'ONE short line for the lock screen, e.g. "Approve dropping 12k rows?" (~120 chars).'
        },
        detail: {
          type: 'string',
          description: 'Fuller read-out: what you tried, the options, and each cost. A few sentences.'
        },
        priority: {
          type: 'string',
          enum: ['low', 'normal', 'high', 'urgent'],
          description: 'ADVISORY ONLY — owner settings can refuse any priority.'
        },
        agentId: {
          type: 'string',
          description: 'Optional: placing agent (verified). Omit = this turn\'s agent.'
        },
        deviceId: {
          type: 'string',
          description: 'Optional: specific paired phone. Omit = most recently active.'
        }
      },
      required: ['summary']
    },
    async run(input): Promise<ToolResult> {
      const workspace: WorkspaceId = isWorkspaceId(input.__workspace) ? input.__workspace : 'assistant'
      // Everything about WHERE this call comes from is injected by the
      // orchestrator for the running turn, never taken from the model's
      // arguments. A model cannot name its way into another workspace.
      const taskId = typeof input.__taskId === 'string' ? input.__taskId : null
      const sessionId = typeof input.__sessionId === 'string' ? input.__sessionId : null
      const agentId = typeof input.agentId === 'string' && input.agentId.trim() ? input.agentId.trim() : undefined
      const deviceId = typeof input.deviceId === 'string' && input.deviceId.trim() ? input.deviceId.trim() : undefined
      const summary = typeof input.summary === 'string' ? input.summary : ''
      const detail = typeof input.detail === 'string' ? input.detail : undefined
      const priority = isCallPriority(input.priority) ? input.priority : 'normal'

      let res: CallRequestResult
      try {
        res = await orchestrator.requestCall({
          direction: 'agent_to_user',
          workspace,
          ...(agentId ? { agentId } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(taskId ? { taskId } : {}),
          ...(deviceId ? { deviceId } : {}),
          summary,
          ...(detail ? { detail } : {}),
          priority
        })
      } catch (err) {
        // A call that throws must not take the agent's turn down with it — the
        // task may well continue without the owner's answer.
        log.warn('requesting a call failed:', (err as Error).message)
        return { text: `The call could not be placed: ${(err as Error).message}. Carry on without it.`, isError: true }
      }

      if (!res.ok) {
        // Every refusal names a cause AND what to do next. An agent told only
        // "no" retries; an agent told "quiet hours" gets on with the task.
        return { text: `${res.message} Carry on without the call — do not retry it in a loop.`, isError: true }
      }

      const call = res.call
      bus.emit('agent:event', {
        type: 'call',
        taskId: taskId ?? '',
        workspace,
        callId: call.callId,
        correlationId: call.correlationId,
        status: call.status
      })
      log.info('agent placed a call', { callId: call.callId, workspace, status: call.status })

      return {
        text:
          `The owner's phone is ringing (call ${call.callId}, currently ${call.status}). ` +
          'They may answer, decline, or not hear it — carry on with the task in the meantime and ' +
          'do NOT assume an answer. If they respond, their confirmed decision arrives as a message.'
      }
    }
  }

  return [requestCall]
}
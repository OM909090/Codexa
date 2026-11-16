import type { Tool } from '../../types'
import type { ToolResult } from '../../../contracts'
import type { IChatService } from '../../../contracts'
import type { WorkspaceId } from '@shared/types'
import { saveRestartCheckpoint, type RestartResumptionEntry } from '../../../core/restartResumption'
import { createLogger } from '@shared/logger'

const log = createLogger('tools:restart')

export interface RestartToolsOptions {
  chatService?: IChatService
  relaunchApp?: () => void
}

export function createRestartTools(opts: RestartToolsOptions = {}): Tool[] {
  const restartTool: Tool = {
    name: 'restart_codexa',
    description:
      'Restart the Codexa application. Use this when an app restart is needed (e.g. after registering or reconfiguring MCP servers, ' +
      'environment changes, or when requested). Before restarting, the state of all active workspace agents is automatically checkpointed. ' +
      'Upon restart, all tracked workspace agents that were working will automatically resume their tasks without requiring the user to prompt them again, ' +
      'and they will be informed of the restart.',
    workspaces: 'all',
    destructive: true,
    parallelSafe: false,
    inputSchema: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'Reason for restarting (e.g. "installed new MCP server", "reloaded configuration").'
        }
      }
    },
    approvalReason: (input) => {
      const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim() : 'Agent requested restart'
      return `Restart Codexa application (${reason}). Active workspace agents will automatically resume after restart.`
    },
    async run(input, _signal): Promise<ToolResult> {
      const reason =
        typeof input.reason === 'string' && input.reason.trim()
          ? input.reason.trim()
          : 'agent requested restart'

      const callerWs = (typeof input.__workspace === 'string' ? input.__workspace : 'assistant') as WorkspaceId
      const callerTaskId = typeof input.__taskId === 'string' ? input.__taskId : 't-caller'
      const active = opts.chatService?.getActiveConversations?.() ?? []

      const resumptions: RestartResumptionEntry[] = []
      const seenKeys = new Set<string>()

      for (const conv of active) {
        seenKeys.add(conv.key)
        resumptions.push({
          workspace: conv.workspace,
          sessionId: conv.sessionId,
          key: conv.key,
          taskId: conv.taskId,
          reason,
          resumptionPrompt: `[SYSTEM NOTE: Codexa has restarted (${reason}). Resuming your in-progress work automatically. Continue from where you left off.]`,
          timestamp: Date.now()
        })
      }

      // Ensure the caller's conversation is checkpointed even if not yet in activeConversations
      const conversationId = typeof input.__conversationId === 'string' ? input.__conversationId : undefined
      const callerKey = conversationId ? `${callerWs}#${conversationId}` : callerWs
      if (!seenKeys.has(callerKey)) {
        resumptions.push({
          workspace: callerWs,
          sessionId: '',
          key: callerKey,
          taskId: callerTaskId,
          reason,
          resumptionPrompt: `[SYSTEM NOTE: Codexa has restarted (${reason}). Resuming your in-progress work automatically. Continue from where you left off.]`,
          timestamp: Date.now()
        })
      }

      saveRestartCheckpoint(resumptions)

      log.info(`restart_codexa invoked (reason: "${reason}"); checkpointed ${resumptions.length} agent(s)`)

      // Schedule relaunch and clean exit so tool_result can be returned and transcript flushed
      setTimeout(() => {
        try {
          if (typeof opts.relaunchApp === 'function') {
            opts.relaunchApp()
          } else {
            // Electron app relaunch
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const { app } = require('electron')
            if (app && typeof app.relaunch === 'function') {
              app.relaunch()
              app.exit(0)
            }
          }
        } catch (err) {
          log.error('Failed to trigger app relaunch:', err)
        }
      }, 600)

      return {
        text:
          `Codexa is restarting now (${reason}). ` +
          `All tracked active workspace agents (${resumptions.length}) have been checkpointed and will automatically continue their work after restart.`
      }
    }
  }

  return [restartTool]
}

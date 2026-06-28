import { homedir } from 'node:os'
import { ProviderClient, buildProviderConfig } from '../provider/ProviderClient'
import type { ToolRegistry } from '../agent/tools/ToolRegistry'
import { ToolService } from '../agent/tools/ToolService'
import { SubAgentManager } from '../agent/core/SubAgentManager'
import { PipelineRunner, type Pipeline } from '../agent/core/PipelineRunner'
import { LongTermMemory } from '../agent/memory/LongTermMemory'
import type { ConfigService } from '../core/ConfigService'
import type { DatabaseService } from '../core/DatabaseService'
import type { WorkspaceManager } from '../workspace/WorkspaceManager'
import type { AgentEvent, EventScope } from '@shared/types'
import type { ApprovalService } from './ApprovalService'

export class PipelineService {
  private readonly pipelineRuns = new Map<string, AbortController>()
  private readonly ltm: LongTermMemory | null

  constructor(
    private readonly settings: ConfigService,
    private readonly tools: ToolRegistry,
    private readonly emit: (event: AgentEvent) => void,
    db?: DatabaseService,
    _workspaceManager?: WorkspaceManager,
    private readonly approvalService?: ApprovalService,
  ) {
    this.ltm = db ? new LongTermMemory(db) : null
  }

  async runPipeline(
    pipeline: Pipeline,
    brief: string,
    parentTaskId: string
  ): Promise<{ runId: string }> {
    const s = this.settings.get()
    const wsModel = s.provider.subagentModel || s.provider.model
    const projectRoot = homedir()
    const provider = new ProviderClient(buildProviderConfig(s, wsModel))
    const scope: EventScope = { workspace: 'assistant', sessionId: '' }

    // Route through ToolService.filteredRegistry so the approval gate and
    // allowed-tool filtering share one code path with ChatService. The
    // previous in-class implementation skipped the approval gate, which meant
    // pipeline runs ignored user policy silently.
    const toolService = new ToolService(this.tools)
    const tools = toolService.filteredRegistry(
      undefined,
      this.approvalService,
      s.permissions.toolApprovalPolicy
    )
    const subAgents = new SubAgentManager(provider, tools)

    const runner = new PipelineRunner(
      subAgents,
      this.ltm,
      this.emit,
      scope,
      projectRoot,
      s.provider.subagentModel
    )

    const ac = new AbortController()
    const handle = await runner.run(pipeline, brief, parentTaskId, ac.signal)
    this.pipelineRuns.set(handle.runId, ac)
    return { runId: handle.runId }
  }

  cancelPipeline(runId: string): void {
    const ac = this.pipelineRuns.get(runId)
    if (!ac) return
    ac.abort()
    this.pipelineRuns.delete(runId)
  }
}

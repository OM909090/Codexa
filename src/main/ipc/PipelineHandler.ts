import { randomUUID } from 'node:crypto'
import { IPC, PipelineIdSchema, PipelineBriefSchema, RunIdSchema } from '@shared/ipc'
import { BUILTIN_PIPELINES } from '../agent/core/BuiltinPipelines'
import { BaseHandler } from './BaseHandler'
import type { HandlerDeps } from './registerHandlers'

export class PipelineHandler extends BaseHandler {
  constructor(private readonly deps: HandlerDeps) {
    super()
  }

  register(): void {
    this.handle(IPC.pipelineList, () => {
      return BUILTIN_PIPELINES.map((p) => ({
        id: p.id,
        name: p.name,
        description: p.description,
        stages: p.stages.map((s) => ({ id: s.id, name: s.name }))
      }))
    })

    this.handle(IPC.pipelineStart, (_e, pipelineId: string, brief: string) => {
      const pid = PipelineIdSchema.safeParse(pipelineId)
      if (!pid.success) throw new TypeError(`Invalid pipeline id: ${pid.error.message}`)
      const b = PipelineBriefSchema.safeParse(brief)
      if (!b.success) throw new TypeError(`Invalid pipeline brief: ${b.error.message}`)

      const pipeline = BUILTIN_PIPELINES.find((p) => p.id === pid.data)
      if (!pipeline) throw new Error(`Pipeline ${pid.data} not found`)
      const taskId = randomUUID()
      return this.deps.chat.runPipeline(pipeline, b.data, taskId)
    }, { windowMs: 5000, maxCalls: 5 })

    this.handle(IPC.pipelineCancel, (_e, runId: string) => {
      const parsed = RunIdSchema.safeParse(runId)
      if (!parsed.success) throw new TypeError(`Invalid run id: ${parsed.error.message}`)
      this.deps.chat.cancelPipeline(parsed.data)
    })
  }
}

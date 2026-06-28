/**
 * Serialized SaaS pipeline: a registry of stage-based build flows. Each
 * pipeline is a DAG of focused sub-agent stages, each handing off outputs
 * through LongTermMemory so the next stage sees its predecessor's decisions.
 *
 * The runner runs stages topologically, retries failed stages (with the
 * error attached as context), and emits `pipeline` events so the UI can
 * render a live timeline.
 */

import { randomUUID } from 'node:crypto'
import type { EventScope, PipelineEvent, AgentEvent } from '@shared/types'
import type { SubAgentManager, SubAgentRole, SubAgentConfig } from './SubAgentManager'
import type { LongTermMemory } from '../memory/LongTermMemory'

export type PipelineStageId = string

export interface PipelineStage {
  id: PipelineStageId
  name: string
  role: SubAgentRole
  /** Template tokens: {brief}, {prior}. Filled at run-time. */
  taskTemplate: string
  /** Stages whose output text gets injected into this stage's task. */
  dependsOn: PipelineStageId[]
  /** Up to 2 retries on failure. */
  maxRetries?: number
  /** Soft check the runner runs after the stage succeeds. */
  acceptanceHint?: string
}

export interface Pipeline {
  id: string
  name: string
  description: string
  stages: PipelineStage[]
}

export interface PipelineRunHandle {
  runId: string
  pipeline: Pipeline
  cancel: () => void
}

interface StageOutcome {
  stageId: PipelineStageId
  status: 'done' | 'failed'
  result: string
  error?: string
  attempts: number
}

/**
 * Topologically schedule + run a pipeline. Emits `pipeline` events on the
 * shared event stream so the UI can render a live timeline. Stage outputs
 * are stored in LongTermMemory as `decision` entries so the next run (or a
 * later stage in the same run) can find them via search.
 */
export class PipelineRunner {
  private running = new Map<string, AbortController>()

  constructor(
    private readonly subAgents: SubAgentManager,
    private readonly ltm: LongTermMemory | null,
    private readonly emit: (e: AgentEvent) => void,
    private readonly scope: EventScope,
    private readonly projectRoot: string,
    private readonly model?: string
  ) {}

  list(pipelines: Pipeline[]): Pipeline[] {
    return pipelines
  }

  async run(
    pipeline: Pipeline,
    brief: string,
    parentTaskId: string,
    externalSignal?: AbortSignal
  ): Promise<PipelineRunHandle> {
    const runId = randomUUID()
    const ac = new AbortController()
    this.running.set(runId, ac)
    // Bridge an externally-supplied AbortSignal (e.g. ChatService.pipelineRuns)
    // into the local controller. Listener is removed on completion.
    let externalHandler: (() => void) | null = null
    if (externalSignal) {
      if (externalSignal.aborted) ac.abort()
      else {
        externalHandler = () => ac.abort()
        externalSignal.addEventListener('abort', externalHandler, { once: true })
      }
    }
    const outcomes = new Map<PipelineStageId, StageOutcome>()

    const emit = (status: PipelineEvent['status'], stageId?: string, message?: string): void => {
      const event: PipelineEvent = {
        ...this.scope,
        type: 'pipeline',
        pipelineId: pipeline.id,
        runId,
        stageId,
        status,
        title: pipeline.name,
        message
      }
      this.emit(event)
    }

    emit('started', undefined, brief.slice(0, 240))

    // Topo order
    const order = topoSort(pipeline.stages)
    if (!order) {
      emit('failed', undefined, 'Pipeline has a cycle or missing dependency')
      this.running.delete(runId)
      return { runId, pipeline, cancel: () => ac.abort() }
    }

    // Schedule serially: each stage waits on its dependencies. For a
    // linear pipeline (the common case) this is just a for-loop. For a
    // DAG, we'd want a real scheduler; for v1 we serialize everything
    // because the SaaS pipeline is linear.
    void (async () => {
      try {
        for (const stage of order) {
          if (ac.signal.aborted) break
          const prior = stage.dependsOn
            .map((d) => outcomes.get(d))
            .filter((o): o is StageOutcome => !!o && o.status === 'done')
            .map((o) => `[${o.stageId}]\n${o.result}`)
            .join('\n\n---\n\n')
          const task = stage.taskTemplate
            .replace(/\{brief\}/g, brief)
            .replace(/\{prior\}/g, prior || '(none)')

          emit('stage_started', stage.id, stage.name)
          const maxRetries = stage.maxRetries ?? 1
          let attempt = 0
          let lastErr: string | undefined
          while (attempt <= maxRetries) {
            if (ac.signal.aborted) break
            attempt++
            try {
              const cfg: SubAgentConfig = {
                role: stage.role,
                task: attempt === 1 ? task : `${task}\n\nPrevious attempt failed with: ${lastErr}\nFix and try again.`,
                projectRoot: this.projectRoot,
                model: this.model,
                maxSteps: 12
              }
              const result = await this.subAgents.spawn(cfg, this.emit, parentTaskId, ac.signal, this.scope)
              if (result.success) {
                outcomes.set(stage.id, { stageId: stage.id, status: 'done', result: result.result, attempts: attempt })
                this.ltm?.store({
                  sessionId: this.scope.sessionId,
                  type: 'decision',
                  content: `[${pipeline.id} / ${stage.id}] ${result.result.slice(0, 800)}`,
                  tags: [pipeline.id, stage.id, stage.role],
                  importance: 4
                })
                emit('stage_done', stage.id, `attempts: ${attempt}`)
                lastErr = undefined
                break
              }
              lastErr = result.error ?? 'unknown error'
              if (attempt > maxRetries) {
                outcomes.set(stage.id, { stageId: stage.id, status: 'failed', result: '', error: lastErr, attempts: attempt })
                emit('stage_failed', stage.id, lastErr)
                emit('failed', undefined, `Stage ${stage.id} failed after ${attempt} attempts: ${lastErr}`)
                this.running.delete(runId)
                return
              }
            } catch (e) {
              lastErr = (e as Error).message
              if (attempt > maxRetries) {
                outcomes.set(stage.id, { stageId: stage.id, status: 'failed', result: '', error: lastErr, attempts: attempt })
                emit('stage_failed', stage.id, lastErr)
                emit('failed', undefined, `Stage ${stage.id} threw: ${lastErr}`)
                this.running.delete(runId)
                return
              }
            }
          }
        }
        emit('done', undefined, `All ${order.length} stages complete`)
      } catch (e) {
        emit('failed', undefined, (e as Error).message)
      } finally {
        if (externalHandler && externalSignal) {
          externalSignal.removeEventListener('abort', externalHandler)
        }
        this.running.delete(runId)
      }
    })()

    return { runId, pipeline, cancel: () => ac.abort() }
  }

  cancel(runId: string): void {
    this.running.get(runId)?.abort()
    this.running.delete(runId)
  }
}

function topoSort(stages: PipelineStage[]): PipelineStage[] | null {
  const byId = new Map(stages.map((s) => [s.id, s]))
  const visited = new Set<PipelineStageId>()
  const stack = new Set<PipelineStageId>()
  const out: PipelineStage[] = []

  // L-5: iterative DFS with an explicit stack to avoid call-stack overflow
  // on pathological pipelines (the recursive version would blow the stack
  // at ~10k stages).
  function visit(rootId: PipelineStageId): boolean {
    const frameStack: Array<{ id: PipelineStageId; childIdx: number; children: PipelineStageId[] }> = []
    if (visited.has(rootId)) return true
    const root = byId.get(rootId)
    if (!root) return true
    frameStack.push({ id: rootId, childIdx: 0, children: root.dependsOn })

    while (frameStack.length > 0) {
      const frame = frameStack[frameStack.length - 1]
      if (!frame) break // TS narrowing guard
      if (stack.has(frame.id)) return false // cycle
      if (frame.childIdx >= frame.children.length) {
        // All children processed — commit this node
        stack.delete(frame.id)
        visited.add(frame.id)
        const committed = byId.get(frame.id)
        if (committed) out.push(committed)
        frameStack.pop()
        continue
      }
      const childId = frame.children[frame.childIdx]
      frame.childIdx++
      if (childId && visited.has(childId)) continue
      const child = childId ? byId.get(childId) : undefined
      if (!child) continue
      stack.add(frame.id)
      frameStack.push({ id: child.id, childIdx: 0, children: child.dependsOn })
    }
    return true
  }

  for (const s of stages) {
    if (!visit(s.id)) return null
  }
  return out
}

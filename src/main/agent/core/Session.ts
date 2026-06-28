import { randomUUID } from 'node:crypto'
import { Orchestrator } from '../Orchestrator'
import { ShortTermMemory } from '../memory/ShortTermMemory'
import type { ProviderClient } from '../../provider/ProviderClient'
import type { ToolRegistry } from '../tools/ToolRegistry'
import type { ModelCapabilities } from '../../provider/types'
import type { AgentEvent, EventScope, WorkspaceId } from '@shared/types'

export interface SessionRunOptions {
  /** The user (or controller) instruction for this turn. */
  task: string
  /** Pre-generated task id (so the caller can map cancels before run resolves). */
  taskId?: string
  provider: ProviderClient
  /** Tool registry already filtered to this workspace's allowed tools. */
  registry: ToolRegistry
  systemPrompt: string
  capabilities: ModelCapabilities
  projectRoot: string
  maxSteps?: number
  /** Fan-out emit — broadcast to every renderer window. */
  emit: (event: AgentEvent) => void
  /** Optional parent signal (e.g. the controller's) that also cancels this run. */
  parentSignal?: AbortSignal
}

export interface SessionSummary {
  workspace: WorkspaceId
  sessionId: string
  status: 'idle' | 'running' | 'error'
  title: string
  toolCount: number
  usage: { input: number; output: number }
}

export interface SessionRunResult {
  taskId: string
  text: string
  toolCount: number
  ok: boolean
}

/**
 * A single persistent agent session bound to one workspace. Owns its own
 * context window (ShortTermMemory) so conversation accretes across turns,
 * tracks status/usage for the fleet view, and drives the shared Orchestrator.
 *
 * The controller is just a Session with workspace 'assistant' and the delegate
 * tools in its registry.
 */
export class Session {
  readonly workspace: WorkspaceId
  /** Stable id so a workspace's history + UI filter persist across turns. */
  readonly id: string
  readonly memory = new ShortTermMemory()

  status: 'idle' | 'running' | 'error' = 'idle'
  title = ''
  toolCount = 0
  usage = { input: 0, output: 0 }

  private ac: AbortController | null = null

  constructor(workspace: WorkspaceId, existingId?: string) {
    this.workspace = workspace
    this.id = existingId ?? `ws:${workspace}-${randomUUID()}`
  }

  get scope(): EventScope {
    return { workspace: this.workspace, sessionId: this.id }
  }

  isRunning(): boolean {
    return this.status === 'running'
  }

  cancel(): void {
    this.ac?.abort()
  }

  summary(): SessionSummary {
    return {
      workspace: this.workspace,
      sessionId: this.id,
      status: this.status,
      title: this.title,
      toolCount: this.toolCount,
      usage: { ...this.usage }
    }
  }

  /**
   * Run one turn in this session. Reuses {@link memory} so context persists.
   * Returns the assistant's final text (used by the controller to summarise a
   * delegation back to itself).
   */
  async run(opts: SessionRunOptions): Promise<SessionRunResult> {
    // H-7: reject concurrent runs. Without this guard, two overlapping calls
    // clobber this.ac, orphan the first run's AbortController (it can never
    // be cancelled), and race on this.toolCount / this.usage.
    if (this.status === 'running') {
      return { taskId: opts.taskId ?? '', text: 'Session is already running.', toolCount: 0, ok: false }
    }
    const taskId = opts.taskId ?? randomUUID()
    const title = opts.task.slice(0, 120)
    this.title = title
    this.status = 'running'
    this.toolCount = 0

    opts.emit({ ...this.scope, type: 'started', taskId, title })
    opts.emit({ ...this.scope, type: 'session_status', status: 'running', title, toolCount: 0 })

    let lastText = ''
    let errored = false
    let parentAbortHandler: (() => void) | null = null

    // Wrap everything that could throw (parentSignal setup, Orchestrator ctor,
    // and the run itself) so that the finally block always cleans up.
    try {
      this.ac = new AbortController()
      const ac = this.ac

      // Link parent cancellation (controller aborting cascades to delegated runs).
      if (opts.parentSignal) {
        if (opts.parentSignal.aborted) ac.abort()
        else {
          parentAbortHandler = () => ac.abort()
          opts.parentSignal.addEventListener('abort', parentAbortHandler, { once: true })
        }
      }

      const wrapped = (event: AgentEvent): void => {
        if (event.type === 'text_delta') lastText += event.text
        if (event.type === 'tool_call') {
          this.toolCount++
          opts.emit({ ...this.scope, type: 'session_status', status: 'running', title, toolCount: this.toolCount })
        }
        if (event.type === 'error') errored = true
        if (event.type === 'done' && event.usage) {
          this.usage.input += event.usage.input
          this.usage.output += event.usage.output
        }
        opts.emit(event)
      }

      const orchestrator = new Orchestrator(
        opts.provider,
        opts.registry,
        opts.systemPrompt,
        opts.projectRoot,
        opts.capabilities,
        opts.maxSteps ?? 12,
        this.memory
      )

      await orchestrator.run(taskId, opts.task, wrapped, ac.signal, this.scope)
      this.status = errored ? 'error' : 'idle'
    } catch (e) {
      errored = true
      this.status = 'error'
      const message = (e as Error).message ?? String(e)
      opts.emit({ ...this.scope, type: 'error', taskId, message })
      opts.emit({ ...this.scope, type: 'done', taskId, reason: this.ac?.signal.aborted ? 'cancelled' : 'error' })
    } finally {
      if (parentAbortHandler && opts.parentSignal) {
        opts.parentSignal.removeEventListener('abort', parentAbortHandler)
      }
      this.ac = null
      opts.emit({ ...this.scope, type: 'session_status', status: this.status, title, toolCount: this.toolCount })
    }

    return { taskId, text: lastText.trim(), toolCount: this.toolCount, ok: !errored }
  }
}

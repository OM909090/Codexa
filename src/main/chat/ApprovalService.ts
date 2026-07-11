import { createLogger } from '@shared/logger'
import type { ToolApprovalRequest } from '@shared/ipc'
import type { IApprovalService, IConfigService, IEventBus } from '../contracts'

const log = createLogger('chat:approval')

/**
 * Gatekeeper for tool execution. Consults the configured `approvalPolicy`:
 *   - `auto`                => approve everything without prompting.
 *   - `confirm-all`         => always prompt the user.
 *   - `confirm-destructive` => auto-approve safe tools, prompt destructive ones.
 *
 * When a prompt is required we emit `tool:approval-request` on the bus (the
 * RendererFanout forwards it to the UI) and park a Promise in `pending`, keyed
 * by `${taskId}:${toolId}`. The renderer's answer arrives via `respond()`,
 * which resolves the matching Promise.
 */
export class ApprovalService implements IApprovalService {
  private readonly pending = new Map<string, { resolve: (approved: boolean) => void; cleanup: () => void }>()

  constructor(
    private readonly config: IConfigService,
    private readonly bus: IEventBus
  ) {}

  request(req: ToolApprovalRequest, signal?: AbortSignal): Promise<boolean> {
    const policy = this.config.get().approvalPolicy
    switch (policy) {
      case 'auto':
        // Honor a cancel that landed before this resolved: an aborted task must
        // not still auto-approve (and then execute) a tool.
        return Promise.resolve(!signal?.aborted)
      case 'confirm-destructive':
        return req.destructive ? this.prompt(req, signal) : Promise.resolve(true)
      case 'confirm-all':
        return this.prompt(req, signal)
      default:
        // Unknown policy: fail safe by requiring explicit approval.
        return this.prompt(req, signal)
    }
  }

  respond(taskId: string, toolId: string, approved: boolean): void {
    const key = this.key(taskId, toolId)
    const entry = this.pending.get(key)
    if (!entry) {
      log.warn('no pending approval for', key)
      return
    }
    this.pending.delete(key)
    // Remove the abort listener registered in prompt() before resolving, so an
    // answered approval doesn't leak a listener on the task's AbortSignal.
    entry.cleanup()
    entry.resolve(approved)
  }

  private prompt(req: ToolApprovalRequest, signal?: AbortSignal): Promise<boolean> {
    const key = this.key(req.taskId, req.toolId)
    // A duplicate request for the same key should not orphan the previous
    // promise — resolve the stale one as denied before replacing it. Also tell
    // the renderer this specific request is dead, so if its modal happened to
    // be on screen it doesn't sit there waiting for a click that resolves the
    // WRONG (already-superseded) promise.
    const stale = this.pending.get(key)
    if (stale) {
      log.warn('superseding pending approval for', key)
      this.pending.delete(key)
      stale.cleanup()
      stale.resolve(false)
      this.bus.emit('tool:approval-resolved', req.taskId, req.toolId)
    }
    // Already aborted before we even prompt → deny immediately, no modal shown.
    if (signal?.aborted) return Promise.resolve(false)

    return new Promise<boolean>((resolve) => {
      // Guard every settle path (respond, abort, supersede) so the promise is
      // resolved at most once and `tool:approval-resolved` is emitted at most
      // once. Promise.resolve is already idempotent, but the extra bus emit
      // from a late abort firing after a normal respond would otherwise reach
      // the renderer twice.
      let settled = false
      let onAbort: (() => void) | undefined
      const cleanup = (): void => {
        if (onAbort && signal) signal.removeEventListener('abort', onAbort)
      }
      const settle = (approved: boolean): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve(approved)
      }
      // If the task is cancelled while waiting, resolve(false) so the
      // orchestrator's tool call unblocks instead of hanging forever — and
      // tell the renderer to dismiss the now-orphaned modal (its task is gone,
      // so no answer it submits can ever reach a live tool call).
      if (signal) {
        onAbort = (): void => {
          if (settled) return
          if (this.pending.get(key)?.resolve === resolve) this.pending.delete(key)
          settle(false)
          this.bus.emit('tool:approval-resolved', req.taskId, req.toolId)
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.pending.set(key, { resolve: settle, cleanup })
      this.bus.emit('tool:approval-request', req)
    })
  }

  private key(taskId: string, toolId: string): string {
    return `${taskId}:${toolId}`
  }
}

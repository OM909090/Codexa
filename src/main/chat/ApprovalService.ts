import { createLogger } from '@shared/logger'
import type { ToolApprovalRequest } from '@shared/ipc'
import type { WorkspaceId } from '@shared/types'
import type { IApprovalService, IEventBus } from '../contracts'

const log = createLogger('chat:approval')

/**
 * Gatekeeper for tool execution. Approval is a UI action, so it is scoped to the
 * workspaces that are actually driven from the application UI — there is no
 * configurable policy any more:
 *
 *   - assistant / code    → a DESTRUCTIVE (risky) tool is gated behind an
 *     allow/cancel prompt in the agent box; non-destructive tools run straight
 *     through.
 *   - telegram / whatsapp → driven from a phone/device, NOT the app UI, so there
 *     is no modal to answer; their tools run without prompting (these bridges
 *     are instead gated at the entry point by the owner/contact allowlists).
 *
 * When a prompt is required we emit `tool:approval-request` on the bus (the
 * RendererFanout forwards it to the UI) and park a Promise in `pending`, keyed
 * by `${taskId}:${toolId}`. The renderer's answer arrives via `respond()`, which
 * resolves the matching Promise. A cancel resolves it `false`, which the
 * orchestrator surfaces to the model as "cancelled by the user".
 */
export class ApprovalService implements IApprovalService {
  private readonly pending = new Map<string, { resolve: (approved: boolean) => void; cleanup: () => void }>()

  constructor(
    private readonly bus: IEventBus,
    /** Per-workspace Full-Access probe (the composer's Ask/Full toggle). When a
     *  workspace is "full", destructive tools run WITHOUT an approval prompt.
     *  Optional so tests/other callers keep the prompt-on-destructive default. */
    private readonly isFullAccess?: (ws: WorkspaceId) => boolean
  ) {}

  request(req: ToolApprovalRequest, signal?: AbortSignal): Promise<boolean> {
    // Only the UI-driven workspaces can answer an allow/cancel prompt. Prompt
    // there for destructive tools; everything else (safe tools, or any tool on a
    // device-driven bridge) runs without prompting. Honor a cancel that landed
    // before this resolved so an aborted task never still auto-approves.
    const uiDriven = req.workspace === 'assistant' || req.workspace === 'code'
    if (!uiDriven || !req.destructive) {
      return Promise.resolve(!signal?.aborted)
    }
    // Full-Access mode (owner opted in via the composer toggle): no prompt —
    // the agent acts freely in this workspace this session.
    if (this.isFullAccess?.(req.workspace)) {
      return Promise.resolve(!signal?.aborted)
    }
    return this.prompt(req, signal)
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

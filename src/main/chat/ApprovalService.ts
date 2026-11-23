import { createLogger, logEvent } from '@shared/logger'
import type { ToolApprovalRequest } from '@shared/ipc'
import { autonomyFor, type WorkspaceId } from '@shared/types'
import { isOwnerPrivilegedInput } from '@shared/waMaster'
import type { IApprovalService, IEventBus } from '../contracts'

export interface ApprovalContext {
  ownerPrivileged?: boolean
  conversationId?: string
  scope?: string
  ownerRelay?: boolean
}

const log = createLogger('chat:approval')

/**
 * How long a parked approval waits for a human before it resolves DENIED.
 *
 * Without this an unanswered prompt held its tool call — and therefore the whole
 * turn, its provider stream and its context budget — open indefinitely. That is
 * reachable without any malice: the approval card renders under the live tool
 * row, so scrolling away, drilling into a subagent, or closing the window leaves
 * a modal that no one can see and no one will answer. Denying on timeout is the
 * safe default: the model is told the call was not approved and can re-request.
 */
const PENDING_TIMEOUT_MS = 5 * 60_000

/**
 * Gatekeeper for tool execution.
 *
 * Policy comes from ONE table — {@link WORKSPACE_AUTONOMY} in `shared/types` —
 * rather than an inline predicate here, because this decision has to agree with
 * the composer's Ask/Full toggle and with each tool's `workspaces` list, and when
 * it was inline all three drifted:
 *
 *   - `prompt` (assistant / code) → a DESTRUCTIVE tool is gated behind
 *     an allow/cancel prompt in the agent box; safe tools run straight through.
 *     `studio` was previously MISSING from this set while still rendering a
 *     working Ask/Full toggle, so the toggle protected nothing.
 *   - `owner` (telegram) → the owner's own private channel bound to a single
 *     authorized chat id, driven from a phone with no modal to answer.
 *     Destructive calls proceed, and are logged so the trail exists.
 *   - `deny` (whatsapp) → driven by a THIRD-PARTY contact. A destructive call is
 *     REFUSED. The previous rule (`!uiDriven → resolve(true)`) inverted this:
 *     the one workspace whose input is an outsider's message was the one with no
 *     gate at all, leaving a system-prompt paragraph as the only thing between a
 *     WhatsApp message and `run_command` on the owner's machine.
 *
 * Denial is returned as a normal "not approved", which the orchestrator already
 * surfaces to the model as a refusal — so the model can explain to the contact
 * that the owner has to do it from the app, instead of the turn hanging.
 *
 * When a prompt is required we emit `tool:approval-request` on the bus (the
 * RendererFanout forwards it to the UI) and park a Promise in `pending`, keyed
 * by `${taskId}:${toolId}`. The renderer's answer arrives via `respond()`, which
 * resolves the matching Promise. A cancel resolves it `false`, which the
 * orchestrator surfaces to the model as "cancelled by the user".
 *
 * A parked prompt is NOT immortal: it expires after {@link PENDING_TIMEOUT_MS}
 * and resolves denied. An unanswered modal used to hold the tool call — and the
 * turn — open forever if the window was closed or the card scrolled out of view.
 */
export class ApprovalService implements IApprovalService {
  private readonly pending = new Map<string, { resolve: (approved: boolean) => void; cleanup: () => void; workspace: WorkspaceId }>()

  constructor(
    private readonly bus: IEventBus,
    /** Per-workspace Full-Access probe (the composer's Ask/Full toggle). When a
     *  workspace is "full", destructive tools run WITHOUT an approval prompt.
     *  Optional so tests/other callers keep the prompt-on-destructive default. */
    private readonly isFullAccess?: (ws: WorkspaceId) => boolean
  ) {}

  request(
    req: ToolApprovalRequest & ApprovalContext,
    signal?: AbortSignal,
    context?: ApprovalContext
  ): Promise<boolean> {
    // A non-destructive tool never needs a gate anywhere. Honor a cancel that
    // landed before this resolved so an aborted task never still auto-approves.
    if (!req.destructive) return Promise.resolve(!signal?.aborted)

    // `autonomyFor` fails closed: an unrecognized or injected `__workspace`
    // resolves to 'deny' rather than falling through to the permissive branch.
    const autonomy = autonomyFor(req.workspace)

    const ownerPrivileged =
      context?.ownerPrivileged === true ||
      req.ownerPrivileged === true ||
      isOwnerPrivilegedInput({
        __workspace: req.workspace,
        __conversationId: context?.conversationId ?? req.conversationId ?? req.toolInput?.__conversationId,
        __scope: context?.scope ?? req.scope ?? req.toolInput?.__scope,
        __ownerRelay: context?.ownerRelay ?? req.ownerRelay ?? req.toolInput?.__ownerRelay
      })

    if (autonomy === 'deny' || (req.workspace === 'whatsapp' && !ownerPrivileged)) {
      // Third-party-driven surface (or non-privileged external WhatsApp contact).
      // Refuse, loudly and traceably — this is a security event, not routine flow control.
      log.warn(
        `refused destructive tool "${req.toolName}" in third-party workspace "${req.workspace}" — no owner is present to approve it`
      )
      logEvent(
        'approval',
        'denied_third_party',
        { workspace: req.workspace, tool: req.toolName, taskId: req.taskId },
        'warn'
      )
      return Promise.resolve(false)
    }

    if (autonomy === 'owner' && (req.workspace !== 'whatsapp' || ownerPrivileged)) {
      // The owner's own bridge (e.g. telegram) or an owner-privileged WhatsApp
      // master/relay turn, no UI to prompt in. Allowed by design, and recorded
      // so a destructive action taken with no human in the loop is never invisible.
      logEvent('approval', 'auto_owner_channel', {
        workspace: req.workspace,
        tool: req.toolName,
        taskId: req.taskId,
        ...(req.workspace === 'whatsapp' ? { ownerPrivileged: true } : {})
      })
      return Promise.resolve(!signal?.aborted)
    }

    // Full-Access mode (owner opted in via the composer toggle): no prompt —
    // the agent acts freely in this workspace this session. Never reachable for
    // 'deny' workspaces, which returned above regardless of the flag.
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
      // Deadline so an unanswerable prompt cannot hold the turn open forever
      // (closed window, scrolled-away card, drilled-into subagent view).
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = (): void => {
        if (onAbort && signal) signal.removeEventListener('abort', onAbort)
        if (timer) {
          clearTimeout(timer)
          timer = undefined
        }
      }
      const settle = (approved: boolean): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve(approved)
      }
      timer = setTimeout(() => {
        if (settled) return
        if (this.pending.get(key)?.resolve === settle) this.pending.delete(key)
        log.warn(`approval for "${req.toolName}" expired unanswered after ${Math.round(PENDING_TIMEOUT_MS / 1000)}s — denying`)
        logEvent('approval', 'expired', { workspace: req.workspace, tool: req.toolName, taskId: req.taskId }, 'warn')
        settle(false)
        this.bus.emit('tool:approval-resolved', req.taskId, req.toolId)
      }, PENDING_TIMEOUT_MS)
      // Never let the deadline alone keep the process alive at shutdown.
      if (typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()
      // If the task is cancelled while waiting, resolve(false) so the
      // orchestrator's tool call unblocks instead of hanging forever — and
      // tell the renderer to dismiss the now-orphaned modal (its task is gone,
      // so no answer it submits can ever reach a live tool call).
      if (signal) {
        onAbort = (): void => {
          if (settled) return
          if (this.pending.get(key)?.resolve === settle) this.pending.delete(key)
          settle(false)
          this.bus.emit('tool:approval-resolved', req.taskId, req.toolId)
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.pending.set(key, { resolve: settle, cleanup, workspace: req.workspace })
      this.bus.emit('tool:approval-request', req)
    })
  }

  private key(taskId: string, toolId: string): string {
    return `${taskId}:${toolId}`
  }

  /**
   * Is any approval prompt currently parked (optionally: for this workspace)?
   *
   * Used by the call directory's availability probe: an agent parked on an
   * approval is `waiting_for_approval`, not `available`.
   */
  hasPending(workspace?: WorkspaceId): boolean {
    if (this.pending.size === 0) return false
    if (!workspace) return true
    for (const entry of this.pending.values()) {
      if (entry.workspace === workspace) return true
    }
    return false
  }
}

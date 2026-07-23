import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { ToolApprovalRequest } from '@shared/ipc'
import { codexa, hasBridge } from '../lib/api'

/**
 * Tool-approval state, hoisted to the app root so it survives view navigation
 * and can be rendered INLINE in the agent session (on the matching tool row)
 * instead of a screen-covering modal. Pending requests are keyed by
 * `${taskId}:${toolId}` — the same identity the timeline's tool items carry —
 * so `MessageList` can look up whether a given tool call is awaiting approval.
 */
interface ApprovalsContext {
  /** Pending approvals, keyed by {@link approvalKey}. */
  approvals: Map<string, ToolApprovalRequest>
  /** Answer a pending approval (Allow/Cancel). Idempotent per request. */
  respond: (taskId: string, toolId: string, approved: boolean) => void
}

const Ctx = createContext<ApprovalsContext>({ approvals: new Map(), respond: () => undefined })

/** Stable key for a pending approval / its matching timeline tool item. */
export function approvalKey(taskId: string, toolId: string): string {
  return `${taskId}:${toolId}`
}

export function useApprovals(): ApprovalsContext {
  return useContext(Ctx)
}

export function ApprovalProvider({ children }: { children: ReactNode }) {
  const [approvals, setApprovals] = useState<Map<string, ToolApprovalRequest>>(() => new Map())
  // Guards a rapid double-click on Allow/Cancel from dispatching twice before
  // the map state re-renders (the second click would otherwise re-send).
  const answering = useRef<Set<string>>(new Set())

  useEffect(() => {
    if (!hasBridge) return
    return codexa.onToolApprovalRequest((req) => {
      setApprovals((prev) => {
        const next = new Map(prev)
        next.set(approvalKey(req.taskId, req.toolId), req)
        return next
      })
      // A re-emitted (superseded) request for the same key may re-arrive — let
      // it be answerable again.
      answering.current.delete(approvalKey(req.taskId, req.toolId))
    })
  }, [])

  useEffect(() => {
    if (!hasBridge) return
    // The backend resolved a pending approval without a click (task cancelled,
    // or superseded by a duplicate) — drop it so its inline card disappears.
    return codexa.onToolApprovalResolved((taskId, toolId) => {
      const k = approvalKey(taskId, toolId)
      answering.current.delete(k)
      setApprovals((prev) => {
        if (!prev.has(k)) return prev
        const next = new Map(prev)
        next.delete(k)
        return next
      })
    })
  }, [])

  const respond = useCallback((taskId: string, toolId: string, approved: boolean) => {
    const k = approvalKey(taskId, toolId)
    if (answering.current.has(k)) return
    answering.current.add(k)
    if (hasBridge) void codexa.respondToolApproval(taskId, toolId, approved)
    setApprovals((prev) => {
      if (!prev.has(k)) return prev
      const next = new Map(prev)
      next.delete(k)
      return next
    })
  }, [])

  return <Ctx.Provider value={{ approvals, respond }}>{children}</Ctx.Provider>
}

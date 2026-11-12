import { useSyncExternalStore } from 'react'
import type { WorkspaceId } from '@shared/types'

/**
 * Which subagent a workspace's agent panel is currently showing.
 *
 * One value per workspace, held outside React so every surface that renders
 * the same workspace (the Code agent panel, the Assistant chat, the Telegram
 * page, a launch card in a transcript) agrees on it without prop drilling.
 * `null` means the panel shows its own (parent) conversation.
 */
export interface SubagentFocus {
  teamId: string
  agentId: string
}

const focus = new Map<WorkspaceId, SubagentFocus | null>()
const listeners = new Set<() => void>()

export function setSubagentFocus(workspace: WorkspaceId, next: SubagentFocus | null): void {
  const cur = focus.get(workspace) ?? null
  if (cur?.teamId === next?.teamId && cur?.agentId === next?.agentId) return
  focus.set(workspace, next)
  for (const l of listeners) l()
}

export function getSubagentFocus(workspace: WorkspaceId): SubagentFocus | null {
  return focus.get(workspace) ?? null
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The focused subagent for a workspace, re-rendering the caller when it changes. */
export function useSubagentFocus(workspace: WorkspaceId): SubagentFocus | null {
  return useSyncExternalStore(
    subscribe,
    () => focus.get(workspace) ?? null,
    () => null
  )
}

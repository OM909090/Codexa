import { useCallback, useSyncExternalStore } from 'react'
import { swallow } from '@shared/swallow'

/**
 * Shared state for "which subagent is drilled into, per workspace".
 *
 * WHY THIS IS SHARED (not local to MessageList)
 * ─────────────────────────────────────────────
 * The drill-in panel (SubAgentSession) is rendered INSIDE MessageList, but each
 * workspace view renders its own <Composer> as a SIBLING of the MessageList
 * container. So when a subagent opens, MessageList swaps its body for the
 * subagent's own session (which carries its OWN scoped composer) while the
 * view's outer composer is still mounted below it — two input boxes, the exact
 * "conflicting input box" in the screenshots.
 *
 * Lifting the open-state into this tiny external store lets the ONE component
 * that owns the drill-in (MessageList) and the FOUR views that own a composer
 * agree on it without prop-drilling through the router. A view hides its own
 * composer while `useDrillIn(workspace)` is set; the subagent's scoped composer
 * is then the only input, which is the whole point of "you are now inside the
 * subagent session".
 *
 * Persisted per workspace in localStorage so a reload returns you to the agent
 * you were reading — the drill-in is a place you navigate INTO, not a popover.
 */

/** Open agent id per workspace key (`ws` or 'global'). null/absent = master view. */
const open = new Map<string, string | null>()
const listeners = new Set<() => void>()
/** Keys already read from localStorage, so the lazy hydrate runs once per key. */
const hydrated = new Set<string>()

function storageKey(workspace?: string): string {
  return `codexa.openSubAgent.${workspace ?? 'global'}`
}

function keyOf(workspace?: string): string {
  return workspace ?? 'global'
}

/** Read the persisted value once per workspace, without notifying subscribers. */
function ensureHydrated(workspace?: string): void {
  const k = keyOf(workspace)
  if (hydrated.has(k)) return
  hydrated.add(k)
  try {
    open.set(k, localStorage.getItem(storageKey(workspace)))
  } catch (err) {
    // Storage unavailable (private mode/quota): the drill-in still works for this
    // session, it just won't survive a reload. Counted, not hidden.
    swallow(err, 'ui.drillin_hydrate_failed', { workspace })
    open.set(k, null)
  }
}

/** Open (or, with null, close) a subagent drill-in for a workspace. */
export function setDrillIn(workspace: string | undefined, agentId: string | null): void {
  const k = keyOf(workspace)
  hydrated.add(k) // an explicit set supersedes any pending lazy hydrate
  open.set(k, agentId)
  try {
    if (agentId) localStorage.setItem(storageKey(workspace), agentId)
    else localStorage.removeItem(storageKey(workspace))
  } catch (err) {
    // Non-fatal: the in-memory value below still drives the session this run.
    swallow(err, 'ui.drillin_persist_failed', { workspace })
  }
  for (const fn of listeners) fn()
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

/**
 * The subagent currently drilled into for `workspace`, or null.
 *
 * `getSnapshot` is stable between renders: it only reads the map (hydrated once
 * up front), and the value changes only through {@link setDrillIn}, which
 * notifies — so useSyncExternalStore never tears or loops.
 */
export function useDrillIn(workspace?: string): string | null {
  ensureHydrated(workspace)
  const getSnapshot = useCallback((): string | null => open.get(keyOf(workspace)) ?? null, [workspace])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

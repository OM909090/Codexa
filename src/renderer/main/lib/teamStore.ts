import { useEffect, useSyncExternalStore } from 'react'
import type { TeamView } from '@shared/team'
import type { WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from './api'

/**
 * Every subagent team the app knows about, kept live from the `team:changed`
 * push. One store for the whole renderer: the launch card, the drill-in header,
 * the Agent Territory page and the composer's "N running" badge all read it, so
 * they can never disagree about a team's state.
 */
const teams = new Map<string, TeamView>()
const listeners = new Set<() => void>()
let snapshot: TeamView[] = []
let loading = false
let subscribed = false

function publish(): void {
  snapshot = [...teams.values()].sort((a, b) => b.createdAt - a.createdAt)
  for (const l of listeners) l()
}

export function removeTeamFromStore(teamId: string): void {
  if (teams.delete(teamId)) publish()
}

export async function deleteTeam(teamId: string): Promise<{ ok: boolean; message: string }> {
  if (!hasBridge) return { ok: false, message: 'Bridge unavailable.' }
  const res = await codexa.teamDelete(teamId)
  if (res.ok) {
    removeTeamFromStore(teamId)
  } else {
    refreshTeams()
  }
  return res
}

export async function clearFinishedTeams(
  workspace?: WorkspaceId
): Promise<{ ok: boolean; deleted: number; message: string }> {
  if (!hasBridge) return { ok: false, deleted: 0, message: 'Bridge unavailable.' }
  const res = await codexa.teamClearFinished(workspace)
  if (res.ok) {
    let changed = false
    for (const [id, t] of [...teams.entries()]) {
      if (t.status !== 'running' && (!workspace || t.workspace === workspace)) {
        teams.delete(id)
        changed = true
      }
    }
    if (changed) publish()
    refreshTeams()
  }
  return res
}

export function refreshTeams(): void {
  if (!hasBridge || loading) return
  loading = true
  void codexa
    .teamList({})
    .then((list) => {
      const nextIds = new Set(list.map((t) => t.teamId))
      for (const id of [...teams.keys()]) {
        if (!nextIds.has(id)) teams.delete(id)
      }
      for (const t of list) teams.set(t.teamId, t)
      publish()
    })
    .catch(() => undefined)
    .finally(() => {
      loading = false
    })
}

function ensureLoaded(): void {
  if (!hasBridge) return
  if (!subscribed) {
    subscribed = true
    codexa.onTeamChanged((team) => {
      teams.set(team.teamId, team)
      publish()
    })
    const maybeDeleted = (
      codexa as unknown as { onTeamDeleted?: (cb: (payload: { teamId: string }) => void) => () => void }
    ).onTeamDeleted
    if (typeof maybeDeleted === 'function') {
      maybeDeleted((payload) => {
        if (payload?.teamId) removeTeamFromStore(payload.teamId)
      })
    }
  }
  refreshTeams()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Every known team, newest first. */
export function useTeams(): TeamView[] {
  useEffect(() => {
    ensureLoaded()
  }, [])
  return useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => snapshot
  )
}

/** One team by id (undefined until it is known). */
export function useTeam(teamId: string | undefined): TeamView | undefined {
  const all = useTeams()
  return teamId ? all.find((t) => t.teamId === teamId) : undefined
}

/**
 * The team a `spawn_subagents` or `launch_collaborative_team` tool call launched.
 * Matches by `parentToolId === toolId` first, or falls back to `parentRunId === taskId`
 * and triggers an IPC store refresh if the team was just created so the card never
 * hangs on "Launching subagents…".
 */
export function useTeamForTool(toolId: string, workspace?: WorkspaceId, taskId?: string): TeamView | undefined {
  const all = useTeams()
  const hit =
    all.find((t) => t.parentToolId === toolId) ??
    (taskId ? all.find((t) => t.parentRunId === taskId && (!workspace || t.workspace === workspace)) : undefined)

  useEffect(() => {
    if (!hit) {
      refreshTeams()
    }
  }, [hit, toolId, taskId])

  return hit
}

/**
 * The window event a launch card sends to open a team's Agent Territory. Its detail is
 * `{ teamId, workspace }`; each workspace's dock reacts only to its own workspace.
 */
export const OPEN_TERRITORY_EVENT = 'codexa:open-territory'

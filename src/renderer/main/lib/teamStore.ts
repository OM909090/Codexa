import { useEffect, useSyncExternalStore } from 'react'
import type { TeamView } from '@shared/team'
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

function ensureLoaded(): void {
  if (!hasBridge || subscribed) return
  subscribed = true
  codexa.onTeamChanged((team) => {
    teams.set(team.teamId, team)
    publish()
  })
  if (!loading) {
    loading = true
    void codexa
      .teamList({})
      .then((list) => {
        for (const t of list) teams.set(t.teamId, t)
        publish()
      })
      .catch(() => undefined)
  }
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

/** The team a `spawn_subagents` tool call launched (the call id is stored on the team). */
export function useTeamForTool(toolId: string): TeamView | undefined {
  const all = useTeams()
  return all.find((t) => t.parentToolId === toolId)
}

/**
 * The window event a launch card sends to open a team's Agent Territory. Its detail is
 * `{ teamId, workspace }`; each workspace's dock reacts only to its own workspace.
 */
export const OPEN_TERRITORY_EVENT = 'codexa:open-territory'

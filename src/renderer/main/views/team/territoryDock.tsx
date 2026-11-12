import { useEffect, useMemo, useRef, useState } from 'react'
import { Users } from 'lucide-react'
import type { WorkspaceId } from '@shared/types'
import { OPEN_TERRITORY_EVENT, useTeams } from '../../lib/teamStore'
import type { DockLeadingTab } from '../RenderDock'
import { AgentTerritory } from './AgentTerritory'

/** The id of the Agent Territory tab in a workspace's render dock. */
export const TERRITORY_TAB = 'territory'

export interface TerritoryDock {
  /** The territory tab, present once this workspace has a team. */
  leadingTabs: DockLeadingTab[]
  /** A request to show the territory tab; a new object each time, so repeats still focus it. */
  focusLeading: { id: string; nonce: number } | null
}

/**
 * Agent Territory as a tab of one workspace's render dock. A launch card's "open
 * territory" event reveals the dock through `onReveal`, selects the team it names,
 * and focuses the tab. Other workspaces ignore the event.
 */
export function useTerritoryDock(workspace: WorkspaceId, onReveal: () => void): TerritoryDock {
  const teams = useTeams()
  const teamCount = useMemo(() => teams.filter((t) => t.workspace === workspace).length, [teams, workspace])
  const [teamId, setTeamId] = useState<string | undefined>(undefined)
  const [focus, setFocus] = useState<{ id: string; nonce: number } | null>(null)

  // The reveal callback comes from the owning view; a ref keeps the listener stable.
  const revealRef = useRef(onReveal)
  revealRef.current = onReveal

  useEffect(() => {
    const onOpen = (e: Event): void => {
      const detail = (e as CustomEvent<{ teamId?: string; workspace?: string }>).detail
      if (detail?.workspace !== workspace) return
      setTeamId(detail.teamId)
      revealRef.current()
      setFocus({ id: TERRITORY_TAB, nonce: Date.now() })
    }
    window.addEventListener(OPEN_TERRITORY_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_TERRITORY_EVENT, onOpen)
  }, [workspace])

  const leadingTabs = useMemo<DockLeadingTab[]>(
    () =>
      teamCount > 0
        ? [
            {
              id: TERRITORY_TAB,
              label: 'Agent Territory',
              icon: <Users size={12} />,
              // The key remounts the page when a different team is chosen; its own state starts fresh.
              render: () => <AgentTerritory key={teamId ?? 'auto'} workspace={workspace} initialTeamId={teamId} />
            }
          ]
        : [],
    [teamCount, teamId, workspace]
  )

  return { leadingTabs, focusLeading: focus }
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Users } from 'lucide-react'
import type { WorkspaceId } from '@shared/types'
import { OPEN_TERRITORY_EVENT, useTeams } from '../../lib/teamStore'
import type { DockLeadingTab } from '../RenderDock'
import { AgentTerritory } from './AgentTerritory'

/** The id of the Agent Territory tab in a workspace's render dock. */
export const TERRITORY_TAB = 'territory'

export interface TerritoryDock {
  /** The territory tab, present only while Territory is explicitly open. */
  leadingTabs: DockLeadingTab[]
  /** A request to show the territory tab; a new object each time, so repeats still focus it. */
  focusLeading: { id: string; nonce: number } | null
  /** Total number of subagent teams belonging to this workspace. */
  teamCount: number
  /** Whether the Agent Territory tab is currently open. */
  isOpen: boolean
  /** Opens and focuses Agent Territory, optionally selecting a specific team. */
  openTerritory: (teamId?: string) => void
  /** Closes the Agent Territory tab. */
  closeTerritory: () => void
}

/**
 * Agent Territory as an on-demand tab of one workspace's render dock.
 * Hidden by default so historical teams never occlude workspace overview panels;
 * opens when a launch card dispatches `codexa:open-territory` or the user toggles
 * Territory explicitly.
 */
export function useTerritoryDock(workspace: WorkspaceId, onReveal: () => void): TerritoryDock {
  const teams = useTeams()
  const teamCount = useMemo(() => teams.filter((t) => t.workspace === workspace).length, [teams, workspace])
  const [isOpen, setIsOpen] = useState(false)
  const [teamId, setTeamId] = useState<string | undefined>(undefined)
  const [focus, setFocus] = useState<{ id: string; nonce: number } | null>(null)

  // The reveal callback comes from the owning view; a ref keeps the listener stable.
  const revealRef = useRef(onReveal)
  revealRef.current = onReveal

  const openTerritory = useCallback((nextTeamId?: string) => {
    if (nextTeamId !== undefined) setTeamId(nextTeamId)
    setIsOpen(true)
    revealRef.current()
    setFocus({ id: TERRITORY_TAB, nonce: Date.now() })
  }, [])

  const closeTerritory = useCallback(() => {
    setIsOpen(false)
  }, [])

  useEffect(() => {
    const onOpen = (e: Event): void => {
      const detail = (e as CustomEvent<{ teamId?: string; workspace?: string }>).detail
      if (detail?.workspace !== workspace) return
      setTeamId(detail.teamId)
      setIsOpen(true)
      revealRef.current()
      setFocus({ id: TERRITORY_TAB, nonce: Date.now() })
    }
    window.addEventListener(OPEN_TERRITORY_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_TERRITORY_EVENT, onOpen)
  }, [workspace])

  const leadingTabs = useMemo<DockLeadingTab[]>(
    () =>
      isOpen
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
    [isOpen, teamId, workspace]
  )

  return {
    leadingTabs,
    focusLeading: focus,
    teamCount,
    isOpen,
    openTerritory,
    closeTerritory
  }
}

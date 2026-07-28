import { useEffect, useState } from 'react'
import type { Episode } from '@shared/ipc'
import type { WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'

/**
 * Live episodic memory for a workspace (or all workspaces when `workspace` is
 * omitted). Each episode is one COMPLETED agent task the system recorded
 * deterministically from its trail — the goal, outcome, tools used, files
 * touched, and any errors. This is the agent's recallable "experience"; before
 * this hook it had zero UI despite being fully persisted on the backend.
 *
 * Seeds once from `listEpisodes`, then re-fetches whenever an agent task
 * finishes (`done`/`error`) so a newly-recorded episode appears without a
 * manual refresh. Debounced so a burst of completions coalesces into one fetch.
 */
export function useEpisodes(workspace?: WorkspaceId, limit = 8): Episode[] {
  const [episodes, setEpisodes] = useState<Episode[]>([])

  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | null = null

    const refresh = (): void => {
      void codexa
        .listEpisodes(workspace, limit)
        .then((eps) => {
          if (alive) setEpisodes(eps)
        })
        .catch((err) => swallow(err, 'ui.list_episodes_failed', { workspace }))
    }

    refresh()

    // A finished task is the only thing that mints a new episode. Coalesce a
    // burst (e.g. several sub-agents wrapping up) into a single trailing fetch.
    const unsub = codexa.onAgentEvent((e) => {
      if (e.type !== 'done' && e.type !== 'error') return
      if (timer) clearTimeout(timer)
      timer = setTimeout(refresh, 400)
    })

    return () => {
      alive = false
      if (timer) clearTimeout(timer)
      unsub()
    }
  }, [workspace, limit])

  return episodes
}

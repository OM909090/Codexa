import { useEffect, useRef, useState } from 'react'
import type { WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { desktopActionLabel } from '../lib/desktopActivity'

export interface DesktopAction {
  id: number
  label: string
  at: number
}

export interface DesktopControlState {
  active: boolean
  mode?: 'background' | 'foreground'
  actions: DesktopAction[]
  latestFrame?: string
}

/** Cap the live log so a long-running control session can't grow unbounded. */
const MAX_ACTIONS = 50

/**
 * Live view of the agent's desktop control for the background live-tracks panel.
 * Derives {active, mode} from the desktop `agent:control` signal, a bounded
 * action log from desktop_* tool calls (humanized via `desktopActionLabel`), and
 * the latest desktop screenshot from `frame` events (data URLs, source:desktop).
 * The trail resets each time a new desktop-control session becomes active.
 */
export function useDesktopControl(workspace: WorkspaceId): DesktopControlState {
  const [active, setActive] = useState(false)
  const [mode, setMode] = useState<'background' | 'foreground' | undefined>(undefined)
  const [actions, setActions] = useState<DesktopAction[]>([])
  const [latestFrame, setLatestFrame] = useState<string | undefined>(undefined)
  const seq = useRef(0)

  useEffect(() => {
    if (!hasBridge) return
    const offControl = codexa.onAgentControl((c) => {
      if (c.workspace !== workspace || c.surface !== 'desktop') return
      setActive(c.active)
      setMode(c.mode)
      // Fresh control session — clear the previous run's trail.
      if (c.active) {
        setActions([])
        setLatestFrame(undefined)
      }
    })
    const offEvent = codexa.onAgentEvent((e) => {
      if (e.workspace !== workspace) return
      if (e.type === 'tool_call') {
        const label = desktopActionLabel(e.name, e.input)
        if (label) {
          setActions((prev) => {
            const next = [...prev, { id: seq.current++, label, at: Date.now() }]
            return next.length > MAX_ACTIONS ? next.slice(next.length - MAX_ACTIONS) : next
          })
        }
      } else if (e.type === 'frame' && e.source === 'desktop' && typeof e.image === 'string') {
        setLatestFrame(e.image)
      }
    })
    return () => {
      offControl()
      offEvent()
    }
  }, [workspace])

  return { active, mode, actions, latestFrame }
}

import { useCallback, useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Loader2, Square } from 'lucide-react'
import type { BackgroundCommandView } from '@shared/ipc'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'
import './BackgroundCommands.css'

/**
 * THE BACKGROUND COMMANDS STRIP.
 *
 * A command that passes its timeout is no longer killed — it is handed over and
 * keeps running. The owner must always be able to see that (a build that is
 * still going, a dev server that never ends) and to stop it, so the strip sits
 * directly above the chat input.
 *
 * It is deliberately tiny: a single collapsed line ("2 running") that expands
 * into the list on demand — the chat column is already the shortest panel in
 * the workspace, and this strip only exists while something is actually running.
 *
 * It only shows the commands of the session the owner is looking at: a command
 * left over from another session must not appear in this one's chat.
 */
export function BackgroundCommandsStrip({ taskId }: { taskId?: string }) {
  const [all, setAll] = useState<BackgroundCommandView[]>([])
  const [open, setOpen] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  // Only the commands of THIS session (plus any with no known run, which would
  // otherwise be stranded with no way to stop them).
  const commands = useMemo(
    () => (taskId ? all.filter((c) => !c.taskId || c.taskId === taskId) : all),
    [all, taskId]
  )

  useEffect(() => {
    if (!hasBridge) return
    const load = (): void => {
      if (typeof codexa.listBackgroundCommands !== 'function') return
      void codexa
        .listBackgroundCommands(taskId)
        .then((list) => setAll(Array.isArray(list) ? list : []))
        .catch((err) => swallow(err, 'ui.background_list_failed', {}, 'warn'))
    }
    load()
    const off =
      typeof codexa.onBackgroundChanged === 'function'
        ? codexa.onBackgroundChanged((p) => setAll(Array.isArray(p?.commands) ? p.commands : []))
        : undefined
    // The elapsed clock ticks on its own; the LIST only changes when a command
    // starts, finishes or is stopped (the push event).
    const tick = window.setInterval(() => setNow(Date.now()), 1000)
    const refresh = window.setInterval(load, 15000)
    return () => {
      off?.()
      window.clearInterval(tick)
      window.clearInterval(refresh)
    }
  }, [taskId])

  const stop = useCallback((id: string) => {
    if (typeof codexa.terminateBackgroundCommand !== 'function') return
    void codexa
      .terminateBackgroundCommand(id)
      .then(() => setAll((prev) => prev.filter((c) => c.id !== id)))
      .catch((err) => swallow(err, 'ui.background_terminate_failed', { id }, 'warn'))
  }, [])

  if (commands.length === 0) return null

  return (
    <div className="cdx-bgcmds" role="status" aria-label="Commands running in the background">
      <button
        type="button"
        className="cdx-bgcmds__toggle"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={open ? 'Hide the background commands' : 'Show the background commands'}
      >
        {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
        <Loader2 size={11} className="cdx-spin cdx-bgcmds__spin" />
        <span>
          {commands.length} running in the background
        </span>
        <span className="cdx-bgcmds__time">{formatElapsed(now - (commands[0]?.startedAt ?? now))}</span>
      </button>
      {open &&
        commands.map((c) => (
          <div key={c.id} className="cdx-bgcmds__item" title={c.tail || c.command}>
            <span className="cdx-bgcmds__cmd">{c.command}</span>
            <span className="cdx-bgcmds__time">{formatElapsed(now - c.startedAt)}</span>
            <button
              type="button"
              className="cdx-bgcmds__stop"
              onClick={() => stop(c.id)}
              aria-label={`Stop ${c.command}`}
              title="Stop this command"
            >
              <Square size={9} fill="currentColor" />
            </button>
          </div>
        ))}
    </div>
  )
}

/** `1m 12s` — short enough for a strip. */
function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  if (total < 60) return `${total}s`
  const m = Math.floor(total / 60)
  const s = total % 60
  if (m < 60) return s ? `${m}m ${s}s` : `${m}m`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

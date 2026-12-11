import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { ChevronDown, TerminalSquare, Square } from 'lucide-react'
import type { BackgroundCommandView } from '@shared/ipc'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'
import './BackgroundCommands.css'

/**
 * THE BACKGROUND COMMANDS STRIP — shared across assistant & code.
 *
 * A command that passes its timeout is handed over instead of killed, so the
 * owner can see a build still running, a dev server that never ends, or a
 * leaked process — and stop it. Used identically by the assistant and the
 * code workspaces: it only shows the commands of the session the owner is
 * looking at.
 *
 * Design:
 *  • a compact collapsed pill with a live pulsing dot + count + longest elapsed;
 *  • click to expand the list: one self-contained row per command with a status
 *    pip, the command (mono, ellipsised, full text on hover via title), elapsed
 *    clock, output-tail preview, and a stop button;
 *  • nothing renders until something is actually running in the background.
 */
export function BackgroundCommandsStrip({ taskId }: { taskId?: string }) {
  const listId = useId()
  const [all, setAll] = useState<BackgroundCommandView[]>([])
  const [open, setOpen] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  // Only this session's commands — a leftover from another session must not
  // appear here (with one exception: commands with no known run id, which would
  // otherwise strand the owner with no way to stop them).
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
    const refresh = window.setInterval(() => {
      if (document.visibilityState === 'visible') load()
    }, 15000)
    const onVis = (): void => {
      if (document.visibilityState === 'visible') load()
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      off?.()
      window.clearInterval(refresh)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [taskId])

  // Only tick the elapsed-time clock while at least one background command is
  // actually visible — avoids 1Hz React re-renders on every mounted workspace
  // while idle, and avoids interval churn as command count changes between N>0.
  const hasCommands = commands.length > 0
  useEffect(() => {
    if (!hasCommands) return
    const tick = window.setInterval(() => {
      if (document.visibilityState === 'visible') setNow(Date.now())
    }, 1000)
    return () => window.clearInterval(tick)
  }, [hasCommands])

  const stop = useCallback((id: string) => {
    if (typeof codexa.terminateBackgroundCommand !== 'function') return
    void codexa
      .terminateBackgroundCommand(id)
      .then(() => setAll((prev) => prev.filter((c) => c.id !== id)))
      .catch((err) => swallow(err, 'ui.background_terminate_failed', { id }, 'warn'))
  }, [])

  if (commands.length === 0) return null

  const longestElapsed = commands.reduce(
    (max, c) => Math.max(max, now - c.startedAt),
    0
  )

  return (
    <div className="cdx-bgcmds" role="status" aria-label="Commands running in the background">
      <button
        type="button"
        className="cdx-bgcmds__pill"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={listId}
        title={open ? 'Hide the background commands' : 'Show the background commands'}
      >
        <span className="cdx-bgcmds__pulse" aria-hidden="true" />
        <TerminalSquare size={12} className="cdx-bgcmds__glyph" aria-hidden="true" />
        <span className="cdx-bgcmds__pill-label">
          {commands.length} background command{commands.length === 1 ? '' : 's'}
        </span>
        <span className="cdx-bgcmds__pill-time">{formatElapsed(longestElapsed)}</span>
        <ChevronDown size={12} className={`cdx-bgcmds__chevron ${open ? 'is-open' : ''}`} aria-hidden="true" />
      </button>

      {open && (
        <div id={listId} className="cdx-bgcmds__list">
          {commands.map((c) => (
            <div
              key={c.id}
              className={`cdx-bgcmds__item ${c.running ? 'is-running' : ''} ${c.killed ? 'is-killed' : ''}`}
              title={c.tail?.trim() ? c.tail.trim() : c.command}
            >
              <span className="cdx-bgcmds__pip" aria-hidden="true" />
              <span className="cdx-bgcmds__cmd">{c.command}</span>
              <span className="cdx-bgcmds__cwd">{shortenPath(c.cwd)}</span>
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
      )}
    </div>
  )
}

/** `1m 12s` — short enough for a pill. */
function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  if (total < 60) return `${total}s`
  const m = Math.floor(total / 60)
  const s = total % 60
  if (m < 60) return s ? `${m}m ${s}s` : `${m}m`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

/** Show only the last two path segments — enough to tell two sibling dirs of the same name apart. */
function shortenPath(p: string): string {
  if (!p) return ''
  const parts = p.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length <= 2) return p.replace(/\\/g, '/')
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
}


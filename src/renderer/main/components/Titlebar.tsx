import { Minus, Square, X, PanelTop, Command } from 'lucide-react'
import { codexa } from '../lib/api'
import { Tooltip } from './Tooltip'
import { NotificationBell } from './NotificationBell'
import './Titlebar.css'

interface TitlebarProps {
  title: string
  onOpenPalette: () => void
}

export function Titlebar({ title, onOpenPalette }: TitlebarProps) {
  const control = (action: 'close' | 'minimize' | 'maximize' | 'to-island') => {
    void codexa.windowControl(action)
  }

  return (
    <header className="cdx-titlebar">
      <div className="cdx-titlebar__brand">
        <span className="cdx-titlebar__logo">⚡</span>
        <span className="cdx-titlebar__name">Codexa</span>
        <span className="cdx-titlebar__sep">/</span>
        <span className="cdx-titlebar__view">{title}</span>
      </div>

      <div className="cdx-titlebar__center">
        <button className="cdx-titlebar__palette" onClick={onOpenPalette} aria-label="Open command palette">
          <Command size={13} />
          <span>Search or run a command</span>
          <kbd>⌘K</kbd>
        </button>
      </div>

      <div className="cdx-titlebar__controls">
        <NotificationBell />
        <Tooltip label="Minimize to island">
          <button className="cdx-titlebar__btn" onClick={() => control('to-island')} aria-label="Minimize to island">
            <PanelTop size={14} />
          </button>
        </Tooltip>
        <button className="cdx-titlebar__btn" onClick={() => control('minimize')} aria-label="Minimize">
          <Minus size={15} />
        </button>
        <button className="cdx-titlebar__btn" onClick={() => control('maximize')} aria-label="Maximize">
          <Square size={12} />
        </button>
        <button className="cdx-titlebar__btn cdx-titlebar__btn--close" onClick={() => control('close')} aria-label="Close">
          <X size={15} />
        </button>
      </div>
    </header>
  )
}

import { Minus, Square, X, PanelTop, Command } from 'lucide-react'
import { codexa } from '../lib/api'
import { Tooltip } from './Tooltip'
import { NotificationBell } from './NotificationBell'
import { CodexaMark } from './WorkspaceIcons'
import { formatShortcutById } from '../lib/shortcuts'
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
        <span className="cdx-titlebar__logo" aria-hidden>
          <CodexaMark size={14} />
        </span>
        <span className="cdx-titlebar__name">Codexa</span>
        <span className="cdx-titlebar__sep">/</span>
        <span className="cdx-titlebar__view">{title}</span>
      </div>

      <div className="cdx-titlebar__spacer" />

      <div className="cdx-titlebar__controls">
        <Tooltip label="Command palette" shortcut={formatShortcutById('palette')}>
          <button
            type="button"
            className="cdx-titlebar__cmd"
            onClick={onOpenPalette}
            aria-label={`Open command palette (${formatShortcutById('palette')})`}
          >
            <Command size={13} />
            <kbd>{formatShortcutById('palette')}</kbd>
          </button>
        </Tooltip>
        <NotificationBell />
        <Tooltip label="Minimize to island">
          <button type="button" className="cdx-titlebar__btn" onClick={() => control('to-island')} aria-label="Minimize to island">
            <PanelTop size={14} />
          </button>
        </Tooltip>
        <span className="cdx-titlebar__divider" aria-hidden />
        <button type="button" className="cdx-titlebar__btn" onClick={() => control('minimize')} aria-label="Minimize">
          <Minus size={15} />
        </button>
        <button type="button" className="cdx-titlebar__btn" onClick={() => control('maximize')} aria-label="Maximize">
          <Square size={12} />
        </button>
        <button type="button" className="cdx-titlebar__btn cdx-titlebar__btn--close" onClick={() => control('close')} aria-label="Close">
          <X size={15} />
        </button>
      </div>
    </header>
  )
}

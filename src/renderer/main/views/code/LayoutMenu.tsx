import { useEffect, useRef, useState } from 'react'
import { LayoutGrid, Check, PanelLeft, Terminal, Bot, type LucideIcon } from 'lucide-react'
import type { WorkspaceLayoutPreset } from '@shared/workspaceState'
import './LayoutMenu.css'
export interface LayoutMenuProps {
  /** Current preset. */
  preset: WorkspaceLayoutPreset
  onApplyPreset: (preset: WorkspaceLayoutPreset) => void
  railVisible: boolean
  sidebarVisible: boolean
  agentVisible: boolean
  terminalVisible: boolean
  onToggleRail: () => void
  onToggleSidebar: () => void
  onToggleAgent: () => void
  onToggleTerminal: () => void
}
const PRESETS: ReadonlyArray<{ id: WorkspaceLayoutPreset; label: string; hint: string }> = [
  { id: 'default', label: 'Default', hint: 'All panels visible (rail · sidebar · editor · agent · terminal)' },
  { id: 'developer', label: 'Developer', hint: 'Rail + sidebar + editor + terminal — agent hidden' },
  { id: 'agent', label: 'Agent', hint: 'Big agent column · sidebar + terminal hidden · rail kept' }
]
/**
 * A compact dropdown in the status bar that switches layout presets and
 * toggles each primary area. Layout presets are one-click restoration points;
 * the toggles are for ad-hoc focus.
 */
export function LayoutMenu({
  preset,
  onApplyPreset,
  railVisible,
  sidebarVisible,
  agentVisible,
  terminalVisible,
  onToggleRail,
  onToggleSidebar,
  onToggleAgent,
  onToggleTerminal
}: LayoutMenuProps) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  // Close on outside click / Escape.
  useEffect(() => {
    if (!open) return
    const onMouseDown = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onMouseDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])
  return (
    <div className="cdx-layout" ref={ref}>
      <button
        type="button"
        className="cdx-layout__trigger"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Workspace layout — presets and panel visibility"
      >
        <LayoutGrid size={12} />
        <span>Layout</span>
      </button>
      {open && (
        <div className="cdx-layout__menu" role="menu" aria-label="Workspace layout">
          <div className="cdx-layout__section">
            <div className="cdx-layout__section-title">Presets</div>
            {PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                role="menuitemradio"
                aria-checked={preset === p.id}
                className={`cdx-layout__item${preset === p.id ? ' cdx-layout__item--active' : ''}`}
                onClick={() => {
                  onApplyPreset(p.id)
                  setOpen(false)
                }}
                title={p.hint}
              >
                <span className="cdx-layout__item-label">{p.label}</span>
                {preset === p.id && <Check size={12} className="cdx-layout__check" />}
              </button>
            ))}
          </div>
          <div className="cdx-layout__section">
            <div className="cdx-layout__section-title">Panels</div>
            <ToggleItem active={railVisible} onToggle={onToggleRail} icon={PanelLeft} label="Activity rail" />
            <ToggleItem active={sidebarVisible} onToggle={onToggleSidebar} icon={PanelLeft} label="Sidebar pane" />
            <ToggleItem active={agentVisible} onToggle={onToggleAgent} icon={Bot} label="Agent panel" />
            <ToggleItem active={terminalVisible} onToggle={onToggleTerminal} icon={Terminal} label="Terminal" />
          </div>
          <div className="cdx-layout__foot">
            Changes persist per project and restore on next open.
          </div>
        </div>
      )}
    </div>
  )
}
function ToggleItem({
  active,
  onToggle,
  icon: Icon,
  label
}: {
  active: boolean
  onToggle: () => void
  icon: LucideIcon
  label: string
}) {
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={active}
      className="cdx-layout__item"
      onClick={onToggle}
    >
      <Icon size={12} className="cdx-layout__item-icon" />
      <span className="cdx-layout__item-label">{label}</span>
      <span className={`cdx-layout__switch${active ? ' cdx-layout__switch--on' : ''}`} aria-hidden="true" />
    </button>
  )
}

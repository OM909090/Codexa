import type { SidebarView } from '@shared/workspaceState'
import {
  Bot,
  FolderTree,
  GitBranch,
  Search,
  AlertCircle,
  Smartphone,
  Puzzle,
  Settings,
  type LucideIcon
} from 'lucide-react'
import './ActivityRail.css'
export interface RailItem {
  id: SidebarView | 'settings'
  label: string
  icon: LucideIcon
  /** Whether this item is available in the current build. */
  available: boolean
  /** Badge — e.g. open problems count. */
  badge?: number
}
export interface ActivityRailProps {
  active: SidebarView
  onSelect: (view: SidebarView) => void
  problemsCount?: number
  onOpenSettings?: () => void
  className?: string
}
/** The views the rail can host. */
const RAIL_ITEMS: readonly { id: SidebarView; label: string; icon: LucideIcon }[] = [
  { id: 'agent', label: 'Agent', icon: Bot },
  { id: 'explorer', label: 'Explorer', icon: FolderTree },
  { id: 'git', label: 'Source Control', icon: GitBranch },
  { id: 'search', label: 'Search', icon: Search },
  { id: 'problems', label: 'Problems', icon: AlertCircle },
  { id: 'devices', label: 'Devices', icon: Smartphone },
  { id: 'extensions', label: 'Extensions', icon: Puzzle }
]
/**
 * The VS Code-style activity rail: one entry per workspace view, state
 * preservery per view. `agent` is the agent chat; `explorer`/`git`/`search`/…
 * render the left-side pane; `problems` shows the diagnostics list.
 */
export function ActivityRail({
  active,
  onSelect,
  problemsCount,
  onOpenSettings,
  className
}: ActivityRailProps) {
  return (
    <nav className={`cdx-rail${className ? ` ${className}` : ''}`} aria-label="Workspace views">
      <div className="cdx-rail__list">
        {RAIL_ITEMS.map(({ id, label, icon: Icon }) => {
          const isActive = active === id
          const badge = id === 'problems' ? problemsCount : undefined
          return (
            <button
              key={id}
              type="button"
              className={`cdx-rail__item${isActive ? ' cdx-rail__item--active' : ''}`}
              onClick={() => onSelect(id)}
              aria-current={isActive ? 'page' : undefined}
              aria-label={label}
              title={label}
            >
              <Icon size={18} strokeWidth={1.8} />
              <span className="cdx-rail__label">{label}</span>
              {badge !== undefined && badge > 0 && (
                <span className="cdx-rail__badge" aria-label={`${badge} problems`}>
                  {badge > 99 ? '99+' : badge}
                </span>
              )}
            </button>
          )
        })}
      </div>
      <div className="cdx-rail__footer">
        <button
          type="button"
          className="cdx-rail__item cdx-rail__item--settings"
          onClick={onOpenSettings}
          aria-label="Settings"
          title="Settings"
        >
          <Settings size={18} strokeWidth={1.8} />
          <span className="cdx-rail__label">Settings</span>
        </button>
      </div>
    </nav>
  )
}

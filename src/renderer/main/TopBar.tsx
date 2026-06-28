import { useState } from 'react'
import { ChevronLeft, ChevronRight, Layout, Search, Image as ImageIcon, FolderOpen, Sparkles, Wifi, Battery } from 'lucide-react'
import './TopBar.css'

interface Tab {
  id: string
  label: string
  icon?: React.ReactNode
}

interface Props {
  workspaceName?: string
  onNavigateBack?: () => void
  onNavigateForward?: () => void
  onSearch?: () => void
}

/**
 * TopBar — the application chrome.
 *
 * Layout (matches reference):
 * ┌─────────────────────────────────────────────────────────────────┐
 * │ [custom tab strip]                    [system tray]             │
 * │ [←][→] [tabs] [...] [icons]           [wifi][bat] [15:46]        │
 * └─────────────────────────────────────────────────────────────────┘
 *
 * - Custom tab strip on the left with quick-access workspaces/views
 * - System tray indicators on the right
 * - No animated glows, no glass blur — flat surfaces only
 */
export function TopBar({
  workspaceName,
  onNavigateBack,
  onNavigateForward,
  onSearch,
}: Props) {
  const [activeTab, setActiveTab] = useState('1')
  const tabs: Tab[] = [
    { id: '1', label: '1' },
    { id: '2', label: '2' },
    { id: '3', label: '3' },
    { id: '4', label: '4' },
  ]

  return (
    <div className="topbar">
      {/* Left: nav + custom tabs + quick actions */}
      <div className="topbar__left">
        <div className="topbar__nav">
          <button
            className="topbar__nav-btn"
            onClick={onNavigateBack}
            aria-label="Back"
            type="button"
          >
            <ChevronLeft size={14} />
          </button>
          <button
            className="topbar__nav-btn"
            onClick={onNavigateForward}
            aria-label="Forward"
            type="button"
          >
            <ChevronRight size={14} />
          </button>
        </div>

        <div className="topbar__tabs" role="tablist">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              role="tab"
              aria-selected={activeTab === tab.id}
              className={`topbar__tab ${activeTab === tab.id ? 'topbar__tab--active' : ''}`}
              onClick={() => setActiveTab(tab.id)}
              type="button"
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="topbar__actions">
          <button className="topbar__action" aria-label="Assistant" type="button">
            <Sparkles size={14} />
          </button>
          <button className="topbar__action" aria-label="Search" onClick={onSearch} type="button">
            <Search size={14} />
          </button>
          <button className="topbar__action" aria-label="Images" type="button">
            <ImageIcon size={14} />
          </button>
          <button className="topbar__action" aria-label="Open project" type="button">
            <FolderOpen size={14} />
          </button>
        </div>
      </div>

      {/* Right: system tray */}
      <div className="topbar__right">
        <span className="topbar__workspace">{workspaceName ?? 'Assistant'}</span>
        <button className="topbar__tray" aria-label="Layout" type="button">
          <Layout size={14} />
        </button>
        <span className="topbar__tray-static" aria-hidden>
          <Wifi size={12} />
        </span>
        <span className="topbar__tray-static" aria-hidden>
          <Battery size={14} />
        </span>
        <span className="topbar__clock" aria-label="Current time">15:46</span>
      </div>
    </div>
  )
}
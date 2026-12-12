import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Globe, PenTool, FileText, Sparkles, X } from 'lucide-react'
import type { OpenFile, WorkspaceId } from '@shared/types'
import { BrowserView } from './BrowserView'
import { WhiteboardPane } from './WhiteboardPane'
import { FileViewerPane } from './FileViewerPane'
import { ArtifactPane } from './ArtifactPane'
import type { DockFocusRequest, RenderArtifact } from '../hooks/useRenderArtifacts'
import './RenderDock.css'

/** A generic agent-control surface (browser / whiteboard). */
interface SurfaceCtrl {
  active: boolean
  prompt?: string
  close: () => void
}

/** A tab in the dock. `file:<path>` and `artifact:<id>` ids are dynamic. */
type TabId = string

interface TabDesc {
  id: TabId
  label: string
  icon: ReactNode
  live?: boolean
}

/**
 * A permanent, workspace-provided tab shown BEFORE the agent's dynamic surfaces
 * (e.g. a "Preview" or "Agent Territory" pane). Unlike browser/file/artifact
 * tabs, a leading tab is workspace-owned content sharing the same tabbed render
 * area.
 */
export interface DockLeadingTab {
  id: string
  label: string
  icon: ReactNode
  render: () => ReactNode
}

/**
 * The shared dedicated render area used identically across EVERY workspace
 * (`assistant`, `code`, `telegram`, `whatsapp`): a tabbed surface hosting the
 * agent's embedded browser, whiteboard, live Canvas `render_document` artifacts,
 * and ANY number of open file viewers (HTML, PDF, DOCX, Markdown, images, code).
 *
 * Only the ACTIVE tab is mounted (the others unmount): this keeps the single
 * native WebContentsView browser visibility in sync (`browserShow(t/f)`),
 * restores the whiteboard from per-workspace persistence on remount, and renders
 * artifacts/files from their workspace-scoped store.
 *
 * Returns null when nothing is open, so the caller can gate its layout cleanly.
 */
export function RenderDock({
  workspace,
  browser,
  whiteboard,
  files,
  onCloseFile,
  artifacts,
  onCloseArtifact,
  leadingTabs = [],
  focusLeading = null,
  onCloseLeading,
  focusTarget = null,
  embedded = false,
  onActiveTabChange
}: {
  workspace: WorkspaceId
  browser: SurfaceCtrl
  whiteboard: SurfaceCtrl
  files: OpenFile[]
  onCloseFile: (path: string) => void
  artifacts: RenderArtifact[]
  onCloseArtifact: (id: string) => void
  /** Permanent, workspace-owned tabs shown first (e.g. Agent Territory). */
  leadingTabs?: DockLeadingTab[]
  /**
   * A request to show one leading tab (e.g. "open Agent Territory"). Each request is a
   * new object, so asking for the same tab again still brings it to the front.
   */
  focusLeading?: { id: string; nonce: number } | null
  /** Dismisses a leading tab. Absent ⇒ leading tabs have no close control (the host closes the dock). */
  onCloseLeading?: (id: string) => void
  /**
   * Explicit focus signal from `useWorkspaceRenderDock` (e.g. a new `render_document`
   * stream, a file preview click, or re-opening an already-open file). Each new nonce
   * brings that tab to the front immediately.
   */
  focusTarget?: DockFocusRequest | null
  /** When embedded inside a workspace's center frame (Code workspace), drop the outer left hairline. */
  embedded?: boolean
  /** Notifies the host workspace whenever the active tab's id/label changes. */
  onActiveTabChange?: (active: { id: string; label: string } | null) => void
}) {
  const tabs = useMemo<TabDesc[]>(() => {
    const t: TabDesc[] = []
    for (const l of leadingTabs) t.push({ id: l.id, label: l.label, icon: l.icon })
    if (browser.active) t.push({ id: 'browser', label: 'Agent Browser', icon: <Globe size={12} /> })
    if (whiteboard.active) t.push({ id: 'whiteboard', label: 'Whiteboard', icon: <PenTool size={12} /> })
    for (const a of artifacts) {
      t.push({
        id: `artifact:${a.id}`,
        label: a.title || 'Document',
        icon: <Sparkles size={12} />,
        live: !a.done
      })
    }
    for (const f of files) t.push({ id: `file:${f.path}`, label: f.name, icon: <FileText size={12} /> })
    return t
  }, [browser.active, whiteboard.active, files, artifacts, leadingTabs])

  const leadingIds = useMemo(() => new Set(leadingTabs.map((l) => l.id)), [leadingTabs])

  const [activeTab, setActiveTab] = useState<TabId | null>(null)

  // An explicit request to show one leading tab (e.g. the open-territory event).
  useEffect(() => {
    if (focusLeading) setActiveTab(focusLeading.id)
  }, [focusLeading])

  // An explicit focus request from the shared workspace render dock hook
  // (covers new artifacts, re-opened/re-previewed files, browser, whiteboard).
  useEffect(() => {
    if (focusTarget) setActiveTab(focusTarget.tabId)
  }, [focusTarget])

  // Fallback focus tracking for callers that mount RenderDock without focusTarget:
  // focuses any newly-opened browser, whiteboard, file, or artifact automatically.
  useEffect(() => { if (browser.active) setActiveTab('browser') }, [browser.active])
  useEffect(() => { if (whiteboard.active) setActiveTab('whiteboard') }, [whiteboard.active])
  const lastFile = files.length > 0 ? files[files.length - 1] : undefined
  const lastFilePath = lastFile?.path ?? null
  useEffect(() => { if (lastFilePath) setActiveTab(`file:${lastFilePath}`) }, [lastFilePath])
  const lastArtifact = artifacts.length > 0 ? artifacts[artifacts.length - 1] : undefined
  const lastArtifactId = lastArtifact?.id ?? null
  useEffect(() => { if (lastArtifactId) setActiveTab(`artifact:${lastArtifactId}`) }, [lastArtifactId])

  const ids = tabs.map((t) => t.id)
  const first = tabs[0]
  const current: TabId | null = first ? (activeTab && ids.includes(activeTab) ? activeTab : first.id) : null
  const currentTab = current ? tabs.find((t) => t.id === current) ?? null : null
  const currentTabId = currentTab?.id ?? null
  const currentTabLabel = currentTab?.label ?? null

  useEffect(() => {
    if (!onActiveTabChange) return
    onActiveTabChange(currentTabId !== null && currentTabLabel !== null ? { id: currentTabId, label: currentTabLabel } : null)
  }, [onActiveTabChange, currentTabId, currentTabLabel])

  if (!first || !current) return null

  const closeTab = (id: TabId): void => {
    if (id === 'browser') browser.close()
    else if (id === 'whiteboard') whiteboard.close()
    else if (id.startsWith('file:')) onCloseFile(id.slice('file:'.length))
    else if (id.startsWith('artifact:')) onCloseArtifact(id.slice('artifact:'.length))
  }

  const currentFile = current.startsWith('file:') ? files.find((f) => `file:${f.path}` === current) : undefined
  const currentArtifact = current.startsWith('artifact:')
    ? artifacts.find((a) => `artifact:${a.id}` === current)
    : undefined
  const currentLeading = leadingTabs.find((l) => l.id === current)

  return (
    <section
      className={`cdx-dock${embedded ? ' cdx-dock--embedded' : ''}`}
      aria-label="Agent render area"
      data-workspace={workspace}
    >
      <div className="cdx-dock__tabs" role="tablist">
        {tabs.map((t) => (
          <div
            key={t.id}
            role="tab"
            tabIndex={0}
            aria-selected={current === t.id}
            className={`cdx-dock__tab ${current === t.id ? 'active' : ''}`}
            onClick={() => setActiveTab(t.id)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                setActiveTab(t.id)
              }
            }}
            title={t.label}
          >
            {t.icon}
            <span className="cdx-dock__tab-name">{t.label}</span>
            {t.live && <span className="cdx-dock__tab-live" aria-label="Streaming live" />}
            {(!leadingIds.has(t.id) || onCloseLeading) && (
              <button
                className="cdx-dock__tab-close"
                onClick={(e) => {
                  e.stopPropagation()
                  if (leadingIds.has(t.id)) onCloseLeading?.(t.id)
                  else closeTab(t.id)
                }}
                aria-label={`Close ${t.label}`}
              >
                <X size={11} />
              </button>
            )}
          </div>
        ))}
      </div>
      <div className="cdx-dock__body">
        {currentLeading && currentLeading.render()}
        {current === 'browser' && <BrowserView workspace={workspace} />}
        {current === 'whiteboard' && (
          <WhiteboardPane workspace={workspace} prompt={whiteboard.prompt} onClose={whiteboard.close} />
        )}
        {currentFile && (
          <FileViewerPane file={currentFile} onClose={() => onCloseFile(currentFile.path)} workspace={workspace} />
        )}
        {currentArtifact && (
          <ArtifactPane
            artifact={currentArtifact}
            onClose={() => onCloseArtifact(currentArtifact.id)}
            workspace={workspace}
          />
        )}
      </div>
    </section>
  )
}

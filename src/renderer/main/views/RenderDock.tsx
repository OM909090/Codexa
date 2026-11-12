import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Globe, PenTool, FileText, Sparkles, X } from 'lucide-react'
import type { OpenFile, WorkspaceId } from '@shared/types'
import { BrowserView } from './BrowserView'
import { WhiteboardPane } from './WhiteboardPane'
import { FileViewerPane } from './FileViewerPane'
import { ArtifactPane } from './ArtifactPane'
import type { RenderArtifact } from '../hooks/useRenderArtifacts'
import './RenderDock.css'

/** A generic agent-control surface (browser / whiteboard). */
interface SurfaceCtrl {
  active: boolean
  prompt?: string
  close: () => void
}

/** A tab in the dock. `file:<path>` ids are dynamic (one per open file). */
type TabId = string

interface TabDesc {
  id: TabId
  label: string
  icon: ReactNode
}

/**
 * A permanent, workspace-provided tab shown BEFORE the agent's dynamic surfaces
 * (e.g. a "Preview" pane). Unlike browser/file/
 * artifact tabs, a leading tab is never closable and is always present — it's
 * the workspace's own primary content sharing the same tabbed render area.
 */
export interface DockLeadingTab {
  id: string
  label: string
  icon: ReactNode
  render: () => ReactNode
}

/**
 * The shared render dock: a code-editor-style TABBED area that hosts the agent's
 * output surfaces — embedded browser, whiteboard, and ANY number of file viewers
 * (a `.tldr`, PDFs, DOCX, images, …) — in the SAME right-hand slot the browser
 * used to occupy. Several surfaces stay open at once; the user (or the agent, via
 * each surface's control signal) switches tabs and closes them individually,
 * exactly like files in an editor.
 *
 * Like the code workspace, only the ACTIVE tab is mounted (the others unmount).
 * This is deliberate: the embedded browser is a single native WebContentsView,
 * so mounting it only while its tab is active is what makes `browserShow(t/f)`
 * track visibility; the whiteboard restores its board from per-workspace
 * persistence on remount; a file viewer re-renders from its payload. EVERYTHING
 * here is scoped to `workspace`, so one workspace's dock never displaces
 * another's (the file list comes from a per-workspace hook, and browser +
 * whiteboard are per-workspace surfaces).
 *
 * Returns null when nothing is open, so the caller can gate the grid split on it.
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
  onCloseLeading
}: {
  workspace: WorkspaceId
  browser: SurfaceCtrl
  whiteboard: SurfaceCtrl
  files: OpenFile[]
  onCloseFile: (path: string) => void
  artifacts: RenderArtifact[]
  onCloseArtifact: (id: string) => void
  /** Permanent, non-closable tabs shown first (e.g. a Preview pane). */
  leadingTabs?: DockLeadingTab[]
  /**
   * A request to show one leading tab (e.g. "open Agent Territory"). Each request is a
   * new object, so asking for the same tab again still brings it to the front.
   */
  focusLeading?: { id: string; nonce: number } | null
  /** Dismisses a leading tab. Absent ⇒ leading tabs have no close control (the host closes the dock). */
  onCloseLeading?: (id: string) => void
}) {
  const tabs = useMemo<TabDesc[]>(() => {
    const t: TabDesc[] = []
    for (const l of leadingTabs) t.push({ id: l.id, label: l.label, icon: l.icon })
    if (browser.active) t.push({ id: 'browser', label: 'Agent Browser', icon: <Globe size={12} /> })
    if (whiteboard.active) t.push({ id: 'whiteboard', label: 'Whiteboard', icon: <PenTool size={12} /> })
    for (const a of artifacts) t.push({ id: `artifact:${a.id}`, label: a.title || 'Document', icon: <Sparkles size={12} /> })
    for (const f of files) t.push({ id: `file:${f.path}`, label: f.name, icon: <FileText size={12} /> })
    return t
  }, [browser.active, whiteboard.active, files, artifacts, leadingTabs])

  const leadingIds = useMemo(() => new Set(leadingTabs.map((l) => l.id)), [leadingTabs])

  const [activeTab, setActiveTab] = useState<TabId | null>(null)

  // An explicit request to show one leading tab (the open-territory event).
  useEffect(() => {
    if (focusLeading) setActiveTab(focusLeading.id)
  }, [focusLeading])

  // Focus a surface the moment it opens (agent- or user-initiated), so a new
  // browser/whiteboard/file jumps to the front like opening a file in an editor.
  useEffect(() => { if (browser.active) setActiveTab('browser') }, [browser.active])
  useEffect(() => { if (whiteboard.active) setActiveTab('whiteboard') }, [whiteboard.active])
  // Focus the NEWEST opened file. Keyed on the last path only, so re-opening an
  // already-open file (in-place payload refresh) does NOT yank focus off wherever
  // the user is — only a genuinely new file grabs focus.
  const lastFile = files.length > 0 ? files[files.length - 1] : undefined
  const lastFilePath = lastFile?.path ?? null
  useEffect(() => { if (lastFilePath) setActiveTab(`file:${lastFilePath}`) }, [lastFilePath])
  // Focus the newest artifact the instant the agent starts rendering it, so a
  // live document/diagram jumps to the front (keyed on id only → a delta stream
  // into an already-focused artifact never re-grabs focus).
  const lastArtifact = artifacts.length > 0 ? artifacts[artifacts.length - 1] : undefined
  const lastArtifactId = lastArtifact?.id ?? null
  useEffect(() => { if (lastArtifactId) setActiveTab(`artifact:${lastArtifactId}`) }, [lastArtifactId])

  const ids = tabs.map((t) => t.id)
  const first = tabs[0]
  if (!first) return null

  // Derive the shown tab (never a corrective setState → no render loop): the
  // chosen tab when it's still open, else the first open one.
  const current: TabId = activeTab && ids.includes(activeTab) ? activeTab : first.id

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
    <section className="cdx-dock" aria-label="Agent render area">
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

import { Component, Suspense, lazy, type ReactNode } from 'react'
import { X, PenTool, Loader2, Download } from 'lucide-react'
import type { WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { pushToast } from '../components/Toast'
import { exportWhiteboardPng } from './whiteboardRegistry'
import './WhiteboardPane.css'

// Code-split the heavy tldraw canvas so it loads only when the whiteboard is
// actually opened (keeps the initial renderer chunk lean).
const WhiteboardCanvas = lazy(() => import('./WhiteboardCanvas'))

/**
 * Catch a mount/runtime failure inside the tldraw canvas (e.g. assets blocked
 * by the renderer CSP) and show a calm fallback instead of taking the whole
 * workspace down with it. The diagram itself is never lost — the tldraw MCP
 * server persists it as a `.tldr` file regardless of whether the canvas renders.
 */
class CanvasBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }
  render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

/**
 * The whiteboard render surface: a right-docked pane (mirroring the browser /
 * file-viewer panes) that shows the tldraw canvas. Revealed by the agent's
 * `agent:control` signal when it uses a `tldraw_*` / `whiteboard_*` tool, and
 * closable by the user. `persistenceKey` is scoped per workspace so each
 * workspace keeps its own board.
 */
export function WhiteboardPane({
  workspace,
  prompt,
  onClose
}: {
  workspace: WorkspaceId
  prompt?: string
  onClose: () => void
}) {
  // Export (approach A): rasterize the CURRENT board via the mounted tldraw
  // editor, then persist it into this workspace's data folder (and reveal it in
  // the viewer). From there the agent can deliver it to WhatsApp/Telegram via
  // the existing media tools. No-op with a friendly note when the board is empty.
  const onExport = async (): Promise<void> => {
    let dataUrl: string | null = null
    try {
      dataUrl = await exportWhiteboardPng(workspace)
    } catch {
      pushToast('Could not render the whiteboard image.', 'error')
      return
    }
    if (!dataUrl) {
      pushToast('Nothing to export yet — draw something first.', 'info')
      return
    }
    if (!hasBridge) return
    try {
      const saved = await codexa.saveWhiteboardImage(workspace, dataUrl)
      pushToast(saved ? `Saved ${saved} — opening in the viewer.` : 'Export failed.', saved ? 'success' : 'error')
    } catch {
      pushToast('Export failed.', 'error')
    }
  }

  return (
    <div className="cdx-wb">
      <header className="cdx-wb__head">
        <PenTool size={14} />
        <span className="cdx-wb__title" title={prompt || 'Whiteboard'}>
          {prompt ? `Whiteboard — ${prompt}` : 'Whiteboard'}
        </span>
        <button className="cdx-wb__action" onClick={() => void onExport()} aria-label="Export whiteboard as PNG" title="Export as PNG (saved to the workspace, then sendable)">
          <Download size={14} />
        </button>
        <button className="cdx-wb__close" onClick={onClose} aria-label="Close whiteboard">
          <X size={14} />
        </button>
      </header>
      <div className="cdx-wb__canvas">
        <CanvasBoundary
          fallback={
            <div className="cdx-wb__msg">
              The whiteboard canvas couldn&rsquo;t load here, but the agent still saves the diagram as a
              standard <code>.tldr</code> file you can open in tldraw.
            </div>
          }
        >
          <Suspense
            fallback={
              <div className="cdx-wb__msg">
                <Loader2 size={18} className="cdx-spin" /> Loading whiteboard…
              </div>
            }
          >
            <WhiteboardCanvas workspace={workspace} />
          </Suspense>
        </CanvasBoundary>
      </div>
    </div>
  )
}

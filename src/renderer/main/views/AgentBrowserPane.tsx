import { Globe, X } from 'lucide-react'
import type { WorkspaceId } from '@shared/types'
import { BrowserView } from './BrowserView'
import './AgentBrowserPane.css'

/**
 * Shared right-docked host for the agent-controlled browser, used identically by
 * the Dashboard, Telegram, and WhatsApp workspaces. Extracting this guarantees
 * the native `WebContentsView` is ALWAYS framed by a titled, closable banner —
 * the native view never appears as a chrome-less "no handle" box floating over
 * the app. Code hosts the browser as an editor tab instead (see CodeWorkspace).
 */
export function AgentBrowserPane({
  workspace,
  prompt,
  onClose
}: {
  workspace: WorkspaceId
  prompt?: string
  onClose: () => void
}) {
  return (
    <section className="cdx-agent-browser">
      <div className="cdx-agent-browser__banner">
        <Globe size={13} /> Agent is browsing
        {prompt ? ` — ${prompt}` : ''}
        <button
          className="cdx-agent-browser__close"
          onClick={onClose}
          aria-label="Close browser"
          title="Close browser"
        >
          <X size={13} />
        </button>
      </div>
      <div className="cdx-agent-browser__pane">
        <BrowserView workspace={workspace} />
      </div>
    </section>
  )
}

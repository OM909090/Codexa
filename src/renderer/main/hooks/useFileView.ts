import { useCallback, useEffect, useState } from 'react'
import type { OpenFile, WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'

/**
 * Subscribes to the `files` agent-control surface for a workspace: when the
 * agent creates/opens a file (create_pdf, create_docx, open_file), the pane
 * reveals and shows the payload. Seeds from the backend's last-opened file on
 * mount so a late-mounting view still shows the current document. `close()`
 * hides the pane (the file stays cached, so it can be re-revealed).
 */
export function useFileView(workspace: WorkspaceId): { active: boolean; file: OpenFile | null; close: () => void } {
  const [active, setActive] = useState(false)
  const [file, setFile] = useState<OpenFile | null>(null)

  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    // Seed with the last file opened for this workspace (in-memory in main, so
    // empty after a restart — never stale across launches).
    void codexa
      .getOpenFile(workspace)
      .then((f) => {
        if (alive && f) {
          setFile(f)
          setActive(true)
        }
      })
      .catch((err) => swallow(err, 'ui.open_file_seed_failed', { workspace, via: 'view' }))
    const offControl = codexa.onAgentControl((c) => {
      if (c.workspace !== workspace || c.surface !== 'files') return
      setActive(c.active)
    })
    const offOpen = codexa.onFileOpen((f) => {
      if (f.workspace !== workspace) return
      setFile(f)
      setActive(true)
    })
    return () => {
      alive = false
      offControl()
      offOpen()
    }
  }, [workspace])

  const close = useCallback(() => setActive(false), [])
  return { active, file, close }
}

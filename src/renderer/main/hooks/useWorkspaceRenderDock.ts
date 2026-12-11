import { useEffect, useMemo, useRef, useState } from 'react'
import type { WorkspaceId } from '@shared/types'
import { useAgentControl } from './useAgentControl'
import { useFileTabs } from './useFileTabs'
import { useRenderArtifacts, type DockFocusRequest } from './useRenderArtifacts'

/**
 * Shared render-dock controller for EVERY workspace (`assistant`, `code`,
 * `telegram`, `whatsapp`).
 *
 * Unifies all four agent-driven output surfaces behind one identical contract:
 *   • `browser`   — embedded agent browser
 *   • `whiteboard`— tldraw whiteboard
 *   • `fileTabs`  — multi-file rich viewer (HTML, PDF, DOCX, Markdown, images, code)
 *   • `artifacts` — live Canvas-style `render_document` stream
 *
 * Also synthesizes a single monotonically-increasing `focusTarget` whenever ANY
 * surface opens or is re-triggered (including re-previewing an already-open file
 * or starting a new `render_document` stream), so every workspace auto-reveals
 * and focuses its dedicated rendering area in the exact same way.
 */
export function useWorkspaceRenderDock(workspace: WorkspaceId) {
  const browser = useAgentControl(workspace, 'browser')
  const whiteboard = useAgentControl(workspace, 'whiteboard')
  const fileTabs = useFileTabs(workspace)
  const artifacts = useRenderArtifacts(workspace)

  const seqRef = useRef(0)
  const [focusTarget, setFocusTarget] = useState<DockFocusRequest | null>(null)

  // Track last-seen nonces / active flags so we only bump focusTarget on real
  // activation/open transitions (not on every unrelated re-render).
  const lastArtifactNonceRef = useRef<number>(artifacts.focusRequest?.nonce ?? 0)
  const lastFileNonceRef = useRef<number>(fileTabs.focusRequest?.nonce ?? 0)
  const prevBrowserActiveRef = useRef<boolean>(browser.active)
  const prevWhiteboardActiveRef = useRef<boolean>(whiteboard.active)

  useEffect(() => {
    const req = artifacts.focusRequest
    if (req && req.nonce > lastArtifactNonceRef.current) {
      lastArtifactNonceRef.current = req.nonce
      setFocusTarget({ tabId: req.tabId, nonce: ++seqRef.current })
    }
  }, [artifacts.focusRequest])

  useEffect(() => {
    const req = fileTabs.focusRequest
    if (req && req.nonce > lastFileNonceRef.current) {
      lastFileNonceRef.current = req.nonce
      setFocusTarget({ tabId: req.tabId, nonce: ++seqRef.current })
    }
  }, [fileTabs.focusRequest])

  useEffect(() => {
    if (browser.active && !prevBrowserActiveRef.current) {
      setFocusTarget({ tabId: 'browser', nonce: ++seqRef.current })
    }
    prevBrowserActiveRef.current = browser.active
  }, [browser.active])

  useEffect(() => {
    if (whiteboard.active && !prevWhiteboardActiveRef.current) {
      setFocusTarget({ tabId: 'whiteboard', nonce: ++seqRef.current })
    }
    prevWhiteboardActiveRef.current = whiteboard.active
  }, [whiteboard.active])

  const surfaceCount =
    (browser.active ? 1 : 0) +
    (whiteboard.active ? 1 : 0) +
    fileTabs.files.length +
    artifacts.artifacts.length

  const hasSurface = surfaceCount > 0
  const hasLiveArtifact = useMemo(
    () => artifacts.artifacts.some((a) => !a.done),
    [artifacts.artifacts]
  )

  const summaryLabel = useMemo(() => {
    const latestArtifact = artifacts.artifacts[artifacts.artifacts.length - 1]
    if (latestArtifact) return latestArtifact.title || 'Document'
    const latestFile = fileTabs.files[fileTabs.files.length - 1]
    if (latestFile) return latestFile.name
    if (browser.active) return 'Agent Browser'
    if (whiteboard.active) return 'Whiteboard'
    return 'Render Area'
  }, [artifacts.artifacts, fileTabs.files, browser.active, whiteboard.active])

  return {
    browser,
    whiteboard,
    fileTabs,
    artifacts,
    hasSurface,
    surfaceCount,
    hasLiveArtifact,
    summaryLabel,
    focusTarget
  }
}

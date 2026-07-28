import { useCallback, useEffect, useState } from 'react'
import type { OpenFile, WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'

/** Upper bound on simultaneously-open file tabs per workspace — a runaway agent
 *  that opens file after file can't grow the dock unbounded; the oldest tab is
 *  evicted past this. Generous enough for real multi-file work. */
const MAX_OPEN_FILES = 12

/**
 * Multi-file sibling of {@link useFileView}: tracks ALL files the agent (or
 * user) has opened for a workspace as a list of tabs — like a code editor —
 * instead of a single slot. This is what lets the render dock hold several
 * documents at once (a `.tldr`, a PDF, a DOCX, …) and switch/close them
 * individually.
 *
 * Behaviour:
 *   • dedupes by `path` — re-opening the same path REPLACES its payload (this is
 *     what makes a re-created/updated file refresh in place) and keeps its tab;
 *   • newest file is appended last (the dock focuses it);
 *   • the agent-control `files` surface going inactive clears the list (an
 *     explicit "close the files surface"); opening is implicit via `file:open`;
 *   • STRICTLY scoped to `workspace` — every subscription is filtered by it, so
 *     one workspace's open files never bleed into another workspace's dock.
 */
export function useFileTabs(workspace: WorkspaceId): {
  files: OpenFile[]
  close: (path: string) => void
  closeAll: () => void
} {
  const [files, setFiles] = useState<OpenFile[]>([])

  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    // Seed with the last file opened for this workspace (in-memory in main, so
    // empty after a restart — never stale across launches).
    void codexa
      .getOpenFile(workspace)
      .then((f) => {
        if (alive && f && f.workspace === workspace) setFiles((prev) => upsert(prev, f))
      })
      .catch((err) => swallow(err, 'ui.open_file_seed_failed', { workspace, via: 'tabs' }))

    const offOpen = codexa.onFileOpen((f) => {
      if (f.workspace !== workspace) return
      setFiles((prev) => upsert(prev, f))
    })
    // active=false is an explicit "close the files surface" for this workspace
    // (opening is driven by file:open, so active=true needs no handling here).
    const offControl = codexa.onAgentControl((c) => {
      if (c.workspace !== workspace || c.surface !== 'files') return
      if (!c.active) setFiles([])
    })
    return () => {
      alive = false
      offOpen()
      offControl()
    }
  }, [workspace])

  const close = useCallback((path: string) => {
    setFiles((prev) => prev.filter((f) => f.path !== path))
  }, [])
  const closeAll = useCallback(() => setFiles([]), [])
  return { files, close, closeAll }
}

/** Add or replace a file by path (last-opened wins → in-place live refresh),
 *  newest last, evicting the oldest past {@link MAX_OPEN_FILES}. */
function upsert(list: OpenFile[], f: OpenFile): OpenFile[] {
  const idx = list.findIndex((x) => x.path === f.path)
  if (idx !== -1) {
    const next = list.slice()
    next[idx] = f
    return next
  }
  const next = [...list, f]
  return next.length > MAX_OPEN_FILES ? next.slice(next.length - MAX_OPEN_FILES) : next
}

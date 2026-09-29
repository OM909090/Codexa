import { useState } from 'react'
import { ChevronRight, ChevronDown, File as FileIcon, Folder } from 'lucide-react'
import type { FileNode } from '@shared/ipc'
import type { WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { basename, errorText } from '../lib/format'
import { pushToast } from '../components/Toast'
import { swallow } from '@shared/swallow'
import './WorkspaceFilesPane.css'

/**
 * The workspace's central file store, as a COMPACT tree for the right rail —
 * one panel alongside Sessions / Agent Communications / Recent tasks, matching
 * their bounded-height + scroll treatment, NOT a dock tab (a dock tab forced
 * the render area open just to browse the list). Lists the workspace's
 * dedicated data folder (the ONE place agent-created files land); clicking a
 * file opens it in the render pane via the same `file:open` pipeline the agent
 * uses, so it only takes over the render area WHEN the user picks a file.
 */
export function WorkspaceFilesPane({ workspace, tree }: { workspace: WorkspaceId; tree: FileNode[] }) {
  const openFile = (path: string): void => {
    if (!hasBridge || typeof codexa.openWorkspaceFile !== 'function') return
    void codexa.openWorkspaceFile(workspace, path).catch((err) => {
      swallow(err, 'ui.open_workspace_file_failed', { workspace }, 'warn')
      // The click otherwise did nothing visible at all.
      pushToast(`Couldn't open ${basename(path)}: ${errorText(err, 'open failed')}`, 'error')
    })
  }
  if (tree.length === 0) {
    return <p className="cdx-dash__muted">No files yet. Files the agent creates here land in this folder.</p>
  }
  return (
    <div className="cdx-wsfiles__tree">
      {tree.map((n) => <TreeRow key={n.path} node={n} depth={0} onOpen={openFile} />)}
    </div>
  )
}

function TreeRow({
  node,
  depth,
  onOpen
}: {
  node: FileNode
  depth: number
  onOpen: (path: string) => void
}) {
  const [open, setOpen] = useState(depth < 1)
  const pad = { paddingLeft: `${6 + depth * 12}px` }
  if (node.type === 'dir') {
    return (
      <div>
        <div
          className="cdx-wsfiles__row"
          style={pad}
          role="button"
          tabIndex={0}
          onClick={() => setOpen((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              setOpen((v) => !v)
            }
          }}
        >
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <Folder size={13} />
          <span className="cdx-wsfiles__name">{node.name}</span>
        </div>
        {open && node.children?.map((c) => <TreeRow key={c.path} node={c} depth={depth + 1} onOpen={onOpen} />)}
      </div>
    )
  }
  return (
    <div
      className="cdx-wsfiles__row cdx-wsfiles__row--file"
      style={pad}
      role="button"
      tabIndex={0}
      title={`Open ${node.name}`}
      onClick={() => onOpen(node.path)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onOpen(node.path)
        }
      }}
    >
      <span className="cdx-wsfiles__leaf-indent" />
      <FileIcon size={13} />
      <span className="cdx-wsfiles__name">{node.name}</span>
    </div>
  )
}

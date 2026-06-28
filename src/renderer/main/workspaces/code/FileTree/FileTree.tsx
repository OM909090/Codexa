import { useState, useEffect, useCallback, useRef } from 'react'
import type { FileNode } from '@shared/ipc'
import { useProjectStore } from '../stores/projectStore'
import { useEditorStore } from '../stores/editorStore'
import { Plus, Search } from '../../../icons'
import { basename, extname } from '../../../../../shared/path-utils'

const FILE_ICON_MAP: Record<string, { color: string }> = {
  '.ts': { color: '#3178c6' },
  '.tsx': { color: '#3178c6' },
  '.js': { color: '#f7df1e' },
  '.jsx': { color: '#f7df1e' },
  '.py': { color: '#3776ab' },
  '.rs': { color: '#dea584' },
  '.go': { color: '#00add8' },
  '.json': { color: '#a8b9cc' },
  '.md': { color: '#519aba' },
  '.css': { color: '#1572b6' },
  '.html': { color: '#e34c26' },
  '.sh': { color: '#4eaa25' },
  '.yaml': { color: '#cb171e' },
  '.yml': { color: '#cb171e' },
  '.sql': { color: '#e38c00' },
  '.vue': { color: '#42b883' },
  '.rb': { color: '#cc342d' },
  '.php': { color: '#777bb4' },
  '.java': { color: '#ed8b00' },
  '.c': { color: '#555555' },
  '.cpp': { color: '#555555' },
  '.h': { color: '#555555' },
  '.env': { color: '#f9e2af' },
  '.gitignore': { color: '#f38ba8' },
  '.png': { color: '#a6e3a1' },
  '.jpg': { color: '#a6e3a1' },
  '.svg': { color: '#ffb13b' },
}

function getFileColor(name: string): string {
  const ext = extname(name).toLowerCase()
  return FILE_ICON_MAP[ext]?.color ?? '#889696'
}

function FileIcon({ name }: { name: string }) {
  const color = getFileColor(name)
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 3h8l4 4v14H6z" />
      <path d="M14 3v4h4" />
    </svg>
  )
}

function FolderIcon({ expanded }: { expanded: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#f9e2af" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      {expanded ? (
        <>
          <path d="M3 7l3-3h5l2 3h8v12H3z" />
          <path d="M3 7h18" />
        </>
      ) : (
        <path d="M3 7l3-3h5l2 3h8v12H3z" />
      )}
    </svg>
  )
}

function ChevronIcon({ expanded }: { expanded: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{
        transform: expanded ? 'rotate(90deg)' : 'rotate(0deg)',
        transition: 'transform 120ms cubic-bezier(0.16, 1, 0.3, 1)',
      }}
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  )
}

export function FileTree() {
  const { root, name, tree, expandedDirs, selectedFile, toggleDir, selectFile, setProject, setTree } = useProjectStore()
  const { openFile, reloadFile, closeFile } = useEditorStore()
  const [showSearch, setShowSearch] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; node: FileNode | null } | null>(null)
  const autoRefreshRef = useRef(true)

  const openProject = useCallback(async () => {
    const result = await window.codexa.openProject()
    if (result.success && result.data) {
      setProject(result.data.path, result.data.name, result.data.tree)
    }
  }, [setProject])

  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [contextMenu])

  useEffect(() => {
    let mounted = true
    void window.codexa.getSettings().then((settings) => {
      if (mounted) autoRefreshRef.current = settings.codeWorkspace.editorOptions.autoRefreshOnAgentWrite
    })
    const off = window.codexa.onSettingsChanged((settings) => {
      autoRefreshRef.current = settings.codeWorkspace.editorOptions.autoRefreshOnAgentWrite
    })
    return () => {
      mounted = false
      off()
    }
  }, [])

  useEffect(() => {
    if (!root) return
    return window.codexa.onFileWatchEvent(({ event, path }) => {
      if (path !== root && !path.startsWith(root + '/')) return
      void (async () => {
        const refreshed = await window.codexa.listFiles(root)
        if (refreshed.success && refreshed.data) setTree(refreshed.data)

        const open = useEditorStore.getState().openFiles.find((file) => file.path === path)
        if (!open) return
        if (event === 'delete') {
          closeFile(path)
          return
        }
        if (!autoRefreshRef.current || open.isDirty) return
        const latest = await window.codexa.readFile(path)
        if (latest.success && latest.data) reloadFile(path, latest.data.content)
      })()
    })
  }, [root, setTree, reloadFile, closeFile])

  async function handleFileClick(node: FileNode) {
    selectFile(node.path)
    try {
      const result = await window.codexa.readFile(node.path)
      if (result.success && result.data) {
        openFile({
          path: result.data.path,
          name: basename(node.path),
          content: result.data.content,
          language: result.data.language,
          isDirty: false
        })
      }
    } catch { /* ignore */ }
  }

  async function handleCreate(parentPath: string, type: 'file' | 'directory') {
    const name = prompt(`New ${type} name`)
    if (!name) return
    const fullPath = `${parentPath}/${name}`
    await window.codexa.createFile(fullPath, type)
    if (root) {
      const result = await window.codexa.listFiles(root)
      if (result.success && result.data) setTree(result.data)
    }
  }

  async function handleDelete(path: string) {
    if (!confirm(`Delete ${basename(path)}?`)) return
    await window.codexa.deleteFile(path)
    if (root) {
      const result = await window.codexa.listFiles(root)
      if (result.success && result.data) setTree(result.data)
    }
  }

  async function handleRename(path: string) {
    const newName = prompt('Rename to:', basename(path))
    if (!newName) return
    const dir = path.split('/').slice(0, -1).join('/')
    await window.codexa.renameFile(path, `${dir}/${newName}`)
    if (root) {
      const result = await window.codexa.listFiles(root)
      if (result.success && result.data) setTree(result.data)
    }
  }

  function renderContextMenuItems(node: FileNode): React.ReactNode {
    return (
      <>
        {node.type === 'directory' && (
          <>
            <button onClick={() => handleCreate(node.path, 'file')} role="menuitem">New File</button>
            <button onClick={() => handleCreate(node.path, 'directory')} role="menuitem">New Folder</button>
          </>
        )}
        <button onClick={() => handleDelete(node.path)} role="menuitem">Delete</button>
        <button onClick={() => handleRename(node.path)} role="menuitem">Rename</button>
      </>
    )
  }

  function filterTree(nodes: FileNode[], query: string): FileNode[] {
    if (!query.trim()) return nodes
    const q = query.toLowerCase()
    return nodes.reduce<FileNode[]>((acc, node) => {
      if (node.type === 'directory') {
        const filtered = filterTree(node.children ?? [], query)
        if (filtered.length > 0 || node.name.toLowerCase().includes(q)) {
          acc.push({ ...node, children: filtered.length > 0 ? filtered : node.children })
        }
      } else if (node.name.toLowerCase().includes(q)) {
        acc.push(node)
      }
      return acc
    }, [])
  }

  const displayTree = searchQuery ? filterTree(tree, searchQuery) : tree

  function renderNode(node: FileNode, depth: number): React.ReactNode {
    const isExpanded = expandedDirs.has(node.path)
    const isSelected = selectedFile === node.path

    if (node.type === 'directory') {
      return (
        <div key={node.path}>
          <div
            className="ft-node ft-dir"
            style={{ paddingLeft: depth * 16 + 8 }}
            onClick={() => { toggleDir(node.path); selectFile(node.path) }}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleDir(node.path); selectFile(node.path) } }}
            onContextMenu={(e) => { e.preventDefault(); setContextMenu({ x: e.clientX, y: e.clientY, node }) }}
            role="treeitem"
            aria-expanded={isExpanded}
            aria-label={`${node.name} folder`}
            tabIndex={0}
          >
            <span className="ft-chevron" aria-hidden="true">
              <ChevronIcon expanded={isExpanded} />
            </span>
            <span className="ft-icon" aria-hidden="true">
              <FolderIcon expanded={isExpanded} />
            </span>
            <span className="ft-label">{node.name}</span>
          </div>
          {isExpanded && node.children && (
            <div className="ft-children" role="group">
              {node.children.map((child) => renderNode(child, depth + 1))}
            </div>
          )}
        </div>
      )
    }

    return (
      <div
        key={node.path}
        className={`ft-node ft-file ${isSelected ? 'selected' : ''}`}
        style={{ paddingLeft: depth * 16 + 24 }}
        onClick={() => handleFileClick(node)}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleFileClick(node) } }}
        onContextMenu={(e) => { e.preventDefault(); setContextMenu({ x: e.clientX, y: e.clientY, node }) }}
        role="treeitem"
        aria-label={node.name}
        tabIndex={0}
      >
        <span className="ft-icon" aria-hidden="true">
          <FileIcon name={node.name} />
        </span>
        <span className="ft-label">{node.name}</span>
      </div>
    )
  }

  if (!root) {
    return (
      <div className="file-tree">
        <div className="ft-header">
          <span className="ft-title">Explorer</span>
        </div>
        <div className="ft-empty">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.4 }}>
            <path d="M3 7l3-3h5l2 3h8v12H3z" />
          </svg>
          <p>No project open</p>
          <button className="ft-open-btn" onClick={openProject}>Open Folder</button>
        </div>
      </div>
    )
  }

  return (
    <div className="file-tree">
      <div className="ft-header">
        <span className="ft-title">{name}</span>
        <div className="ft-actions">
          <button className="ft-btn" title="New File" onClick={() => handleCreate(root, 'file')}>
            <Plus width={13} height={13} />
          </button>
          <button className="ft-btn" title="Search" onClick={() => setShowSearch(!showSearch)}>
            <Search width={13} height={13} />
          </button>
        </div>
      </div>

      {showSearch && (
        <input
          className="ft-search"
          placeholder="Search files..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          autoFocus
        />
      )}

      <div className="ft-tree" role="tree" aria-label="Project files">
        {displayTree.map((node) => renderNode(node, 0))}
      </div>

      {contextMenu && (
        <div className="ft-context-menu" style={{ left: contextMenu.x, top: contextMenu.y }} role="menu" aria-label="File actions">
          {contextMenu.node && renderContextMenuItems(contextMenu.node)}
        </div>
      )}
    </div>
  )
}

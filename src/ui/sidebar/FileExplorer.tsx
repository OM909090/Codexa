import React, { useEffect, useState, useCallback } from 'react'
import { useEditorStore } from '../../store/editorStore'
import { useUIStore } from '../../store/uiStore'
import { getLanguageFromExt } from '../../utils/language'
import type { FileNode } from './types'
import {
  ChevronRight, ChevronDown, FolderIcon, FileIcon,
  RefreshIcon,
} from '../icons/Icons'

interface TreeNodeProps {
  node: FileNode
  depth: number
  initiallyExpanded?: boolean
  selected: string | null
  onSelect: (path: string) => void
}

const TreeNode: React.FC<TreeNodeProps> = ({ node, depth, initiallyExpanded, selected, onSelect }) => {
  const [expanded, setExpanded] = useState(initiallyExpanded ?? depth < 1)
  const isDir = node.type === 'directory'
  const isSelected = !isDir && selected === node.path

  if (isDir) {
    return (
      <div>
        <div
          className="flex items-center h-[22px] hover:bg-[var(--bg-hover)] cursor-pointer text-[13px]"
          style={{ paddingLeft: depth * 12 + 4 }}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
          <FolderIcon size={13} className="ml-1 mr-1 text-[var(--icon-folder)]" />
          <span className="truncate">{node.name}</span>
          <span className="dot dot-orange ml-auto mr-2" />
        </div>
        {expanded && node.children?.map((c) => (
          <TreeNode
            key={c.path}
            node={c}
            depth={depth + 1}
            initiallyExpanded={initiallyExpanded}
            selected={selected}
            onSelect={onSelect}
          />
        ))}
      </div>
    )
  }

  return (
    <div
      className={`flex items-center h-[22px] cursor-pointer text-[13px] ${
        isSelected ? 'bg-[var(--bg-selected)] text-white' : 'hover:bg-[var(--bg-hover)] text-[var(--text-primary)]'
      }`}
      style={{ paddingLeft: depth * 12 + 4 + 12 }}
      onClick={() => onSelect(node.path)}
    >
      <FileIcon name={node.name} size={13} className="mr-1.5 shrink-0" />
      <span className="truncate flex-1">{node.name}</span>
    </div>
  )
}

interface ChangeRow {
  path: string
  status: 'M' | 'U' | 'A' | 'D'
}

export const FileExplorer: React.FC = () => {
  const projectRoot = useUIStore((s) => s.projectRoot)
  const projectName = useUIStore((s) => s.projectName)
  const setProject = useUIStore((s) => s.setProject)
  const activeFilePath = useEditorStore((s) => s.activeFilePath)
  const setActiveFile = useEditorStore((s) => s.setActiveFile)
  const openFile = useEditorStore((s) => s.openFile)
  const [tab, setTab] = useState<'changes' | 'files'>('files')
  const [tree, setTree] = useState<FileNode[]>([])
  const [changes, setChanges] = useState<ChangeRow[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())

  const loadTree = useCallback(async (rootPath: string) => {
    setLoading(true)
    setError(null)
    try {
      const result = await window.agentAPI.listFiles(rootPath)
      if (result.success) {
        setTree(result.data as FileNode[])
        if (result.data && (result.data as any[]).length > 0) {
          const first = (result.data as any[])[0]
          if (first?.children) setExpanded((s) => new Set([...s, first.path]))
        }
      } else {
        setError(result.error ?? 'Failed to list files')
      }
    } catch (e: any) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }, [])

  const loadChanges = useCallback(async (rootPath: string) => {
    try {
      const res = await window.agentAPI.runTerminalCommand(
        'git status --porcelain 2>/dev/null || true',
        rootPath,
        5000,
      )
      if (res?.success && res.data?.stdout) {
        const rows: ChangeRow[] = res.data.stdout
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const status = (line[0] === '?' ? 'U' : line[0]) as ChangeRow['status']
            const path = line.slice(3).trim()
            return { path, status }
          })
        setChanges(rows)
      }
    } catch (e) {
      console.error('Failed to load git changes:', e)
    }
  }, [])

  useEffect(() => {
    if (projectRoot) {
      void loadTree(projectRoot)
      void loadChanges(projectRoot)
    } else {
      setTree([])
      setChanges([])
    }
  }, [projectRoot, loadTree, loadChanges])

  const handleOpenFolder = async () => {
    setLoading(true)
    try {
      const result: any = await window.agentAPI.openProject()
      if (result.success && result.data) {
        setProject(result.data.name, result.data.path)
        try {
          await window.agentAPI.startFileWatch(result.data.path)
        } catch (e) {
          console.error('Failed to start file watch:', e)
        }
      } else if (result.error && result.error !== 'Cancelled') {
        setError(result.error)
      }
    } catch (e: any) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  const handleSelect = async (path: string) => {
    setActiveFile(path)
    try {
      const result = await window.agentAPI.readFile(path)
      if (result.success) {
        const ext = path.split('.').pop() ?? ''
        openFile({
          path,
          name: path.split('/').pop() ?? path,
          content: result.data,
          language: getLanguageFromExt(ext),
          isDirty: false,
        })
      }
    } catch (e) {
      console.error('Failed to read file:', e)
    }
  }

  const folderName = projectName ?? projectRoot?.split('/').pop() ?? 'antigravity'
  const rootPath = projectRoot ?? ''

  return (
    <div className="flex flex-col h-full bg-[var(--bg-sidebar)]">
      {/* EXPLORER Header */}
      <div className="flex items-center h-[28px] px-3 border-b border-[var(--border-default)]">
        <span className="text-[11px] font-semibold text-[var(--text-secondary)] uppercase tracking-wider">EXPLORER</span>
      </div>

      <div className="flex items-center h-[28px] border-b border-[var(--border-default)]">
        <button
          onClick={() => setTab('changes')}
          className={`flex items-center h-full px-3 text-[12px] ${
            tab === 'changes'
              ? 'tab-active text-[var(--text-primary)]'
              : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
          }`}
        >
          Changes
          {changes.length > 0 && (
            <span className="ml-1.5 text-[10px] text-[var(--text-muted)] font-mono">{changes.length}</span>
          )}
        </button>
        <button
          onClick={() => setTab('files')}
          className={`flex items-center h-full px-3 text-[12px] ${
            tab === 'files'
              ? 'tab-active text-[var(--text-primary)]'
              : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
          }`}
        >
          Files
        </button>
        <div className="flex-1" />
      </div>

      <div className="flex items-center h-[26px] px-2 border-b border-[var(--border-default)] gap-1">
        <span className="text-[12px] text-[var(--text-primary)] font-medium flex-1 truncate">{folderName}</span>
        <button
          onClick={() => projectRoot && loadTree(projectRoot)}
          className="w-5 h-5 flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          title="Refresh"
          disabled={!projectRoot}
        >
          <RefreshIcon size={11} />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto">
        {!projectRoot ? (
          <div className="flex flex-col items-center justify-center h-full text-center px-4 gap-2 text-[12px]">
            <FolderIcon size={24} className="text-[var(--text-faint)]" />
            <div className="text-[var(--text-muted)]">No folder opened</div>
            <button
              onClick={handleOpenFolder}
              className="px-2 py-1 text-[11px] bg-[var(--bg-active)] text-[var(--text-primary)] hover:bg-[var(--border-strong)] border border-[var(--border-default)]"
            >
              Open Folder…
            </button>
          </div>
        ) : loading ? (
          <div className="flex items-center justify-center h-full text-[12px] text-[var(--text-muted)]">
            Loading…
          </div>
        ) : error ? (
          <div className="flex flex-col items-center justify-center h-full text-center px-4 gap-2 text-[12px]">
            <div className="text-[var(--accent-red)]">{error}</div>
            <button
              onClick={() => loadTree(projectRoot)}
              className="px-2 py-1 text-[11px] bg-[var(--bg-active)] hover:bg-[var(--border-strong)]"
            >
              Retry
            </button>
          </div>
        ) : tab === 'changes' ? (
          <ChangesView changes={changes} rootPath={rootPath} onSelect={handleSelect} />
        ) : (
          <div>
            {tree.map((node) => (
              <TreeNode
                key={node.path}
                node={node}
                depth={0}
                selected={activeFilePath}
                onSelect={handleSelect}
                initiallyExpanded
              />
            ))}
            {tree.length === 0 && (
              <div className="flex items-center justify-center h-full text-[12px] text-[var(--text-muted)]">
                Empty folder
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

const ChangesView: React.FC<{ changes: ChangeRow[]; rootPath: string; onSelect: (path: string) => void }> = ({
  changes,
  rootPath,
  onSelect,
}) => {
  if (changes.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center h-full text-center px-4 text-[12px] text-[var(--text-muted)]">
        <div>No changes</div>
        <div className="text-[10px] text-[var(--text-faint)] mt-1">Working tree clean</div>
      </div>
    )
  }
  return (
    <div>
      {changes.map((c, i) => {
        const abs = c.path.startsWith('/') ? c.path : `${rootPath}/${c.path}`
        return (
          <div
            key={`${c.path}-${i}`}
            onClick={() => onSelect(abs)}
            className="flex items-center h-[22px] hover:bg-[var(--bg-hover)] cursor-pointer text-[12px] text-[var(--text-primary)]"
            style={{ paddingLeft: 12 }}
          >
            <FileIcon name={c.path} size={13} className="mr-1.5 shrink-0" />
            <span className="truncate flex-1">{c.path}</span>
            <span
              className="text-[10px] font-mono mr-2"
              style={{ color: c.status === 'M' ? '#e0e0e0' : '#888' }}
            >
              {c.status}
            </span>
          </div>
        )
      })}
    </div>
  )
}

import React, { useState, useCallback } from 'react'
import { FolderOpen, RefreshCw, FilePlus, MessageSquare } from 'lucide-react'
import { invoke } from '@tauri-apps/api/core'
import { open } from '@tauri-apps/plugin-dialog'
import {
  TreeProvider, TreeView, TreeNode, TreeNodeTrigger,
  TreeNodeContent, TreeExpander, TreeIcon, TreeLabel,
} from '@/components/file-tree/file-tree'
import { FileContextMenu } from '@/components/file-tree/file-context-menu'
import { useFileTreeStore, type FileEntry } from '@/stores/use-file-tree-store'
import { useEditorStore } from '@/stores/use-editor-store'
import { detectLanguage } from '@/lib/language'
import { useConversationStore } from '@/stores/use-conversation-store'


function getParentPath(entryPath: string, entryName: string): string {
  const idx = entryPath.lastIndexOf(entryName)
  if (idx <= 0) return entryPath
  return entryPath.slice(0, Math.max(0, idx - 1))
}

const FileTreeNode = React.memo(function FileTreeNode({
  entry,
  level = 0,
  isLast = false,
  parentPath: pp = [],
  onContextMenu,
}: {
  entry: FileEntry
  level?: number
  isLast?: boolean
  parentPath?: boolean[]
  onContextMenu: (entry: FileEntry, x: number, y: number) => void
}) {
  const handleClick = useCallback(() => {
    if (entry.type !== 'file') return
    const tab = {
      id: entry.path,
      path: entry.path,
      name: entry.name,
      language: detectLanguage(entry.name),
      content: '',
      isDirty: false,
    }
    useEditorStore.getState().openTab(tab)
    invoke<string>('read_file', { path: entry.path })
      .then((content) => {
        useEditorStore.getState().setTabContent(tab.id, content)
      })
      .catch((err) => {
        console.error('Failed to read file:', err)
      })
  }, [entry])

  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      e.stopPropagation()
      onContextMenu(entry, e.clientX, e.clientY)
    },
    [entry, onContextMenu]
  )

  return (
    <TreeNode nodeId={entry.id} level={level} isLast={isLast} parentPath={pp}>
      <TreeNodeTrigger hasChildren={entry.type === 'directory'} onClick={handleClick} onContextMenu={handleContextMenu}>
        <TreeExpander hasChildren={entry.type === 'directory'} />
        <TreeIcon hasChildren={entry.type === 'directory'} />
        <TreeLabel>{entry.name}</TreeLabel>
      </TreeNodeTrigger>
      {entry.type === 'directory' && entry.children && (
        <TreeNodeContent hasChildren>
          {entry.children.map((c, i) => (
            <FileTreeNode
              key={c.id}
              entry={c}
              level={level + 1}
              isLast={i === entry.children!.length - 1}
              parentPath={[...pp, isLast]}
              onContextMenu={onContextMenu}
            />
          ))}
        </TreeNodeContent>
      )}
    </TreeNode>
  )
})

export function Sidebar() {
  const rootEntries = useFileTreeStore((s) => s.rootEntries)
  const rootPath = useFileTreeStore((s) => s.rootPath)
  const loadDirectory = useFileTreeStore((s) => s.loadDirectory)
  const refresh = useFileTreeStore((s) => s.refresh)
  const createFile = useFileTreeStore((s) => s.createFile)

  const [ctxMenu, setCtxMenu] = useState<{
    x: number
    y: number
    entry: FileEntry
  } | null>(null)

  const handleOpenFolder = useCallback(async () => {
    try {
      const path = await open({ directory: true })
      if (path && typeof path === 'string') {
        await loadDirectory(path)
      }
    } catch (err) {
      console.error('Failed to open folder:', err)
    }
  }, [loadDirectory])

  const handleNewFile = useCallback(() => {
    if (!rootPath) return
    const name = prompt('New file name:')
    if (name) {
      createFile(`${rootPath}/${name}`)
    }
  }, [rootPath, createFile])

  const handleContextMenu = useCallback(
    (entry: FileEntry, x: number, y: number) => {
      setCtxMenu({ x, y, entry })
    },
    []
  )

  const closeContextMenu = useCallback(() => setCtxMenu(null), [])

  const handleCtxNewFile = useCallback(() => {
    if (!ctxMenu) return
    const name = prompt('New file name:')
    if (name) {
      const dir =
        ctxMenu.entry.type === 'directory'
          ? ctxMenu.entry.path
          : getParentPath(ctxMenu.entry.path, ctxMenu.entry.name)
      useFileTreeStore.getState().createFile(`${dir}/${name}`)
    }
    closeContextMenu()
  }, [ctxMenu, closeContextMenu])

  const handleCtxNewFolder = useCallback(() => {
    if (!ctxMenu) return
    const name = prompt('New folder name:')
    if (name) {
      const dir =
        ctxMenu.entry.type === 'directory'
          ? ctxMenu.entry.path
          : getParentPath(ctxMenu.entry.path, ctxMenu.entry.name)
      useFileTreeStore.getState().createDirectory(`${dir}/${name}`)
    }
    closeContextMenu()
  }, [ctxMenu, closeContextMenu])

  const handleCtxRename = useCallback(() => {
    if (!ctxMenu) return
    const name = prompt('Rename to:', ctxMenu.entry.name)
    if (name) {
      const dir = getParentPath(ctxMenu.entry.path, ctxMenu.entry.name)
      useFileTreeStore.getState().renameFile(ctxMenu.entry.path, `${dir}/${name}`)
    }
    closeContextMenu()
  }, [ctxMenu, closeContextMenu])

  const handleCtxDelete = useCallback(() => {
    if (!ctxMenu) return
    if (confirm(`Delete ${ctxMenu.entry.name}?`)) {
      useFileTreeStore.getState().deleteFile(ctxMenu.entry.path)
    }
    closeContextMenu()
  }, [ctxMenu, closeContextMenu])

  return (
    <div className="h-full flex flex-col bg-[#0d1117]">
      <div className="flex items-center justify-between px-3 py-2 border-b border-border/40">
        <span className="text-[10px] font-semibold text-muted-foreground uppercase tracking-[0.15em]">
          Explorer
        </span>
        <div className="flex items-center gap-1">
          <button
            className="p-1 rounded hover:bg-accent/50 text-muted-foreground transition-colors"
            onClick={handleOpenFolder}
            title="Open Folder"
          >
            <FolderOpen className="size-3.5" />
          </button>
          <button
            className="p-1 rounded hover:bg-accent/50 text-muted-foreground transition-colors"
            onClick={refresh}
            title="Refresh"
          >
            <RefreshCw className="size-3.5" />
          </button>
          <button
            className="p-1 rounded hover:bg-accent/50 text-muted-foreground transition-colors"
            onClick={handleNewFile}
            title="New File"
          >
            <FilePlus className="size-3.5" />
          </button>
        </div>
      </div>
      <div className="flex-1 overflow-y-auto">
        {rootEntries.length > 0 ? (
          <TreeProvider showLines showIcons indent={14} animateExpand>
            <TreeView>
              {rootEntries.map((entry, i) => (
                <FileTreeNode
                  key={entry.id}
                  entry={entry}
                  level={0}
                  isLast={i === rootEntries.length - 1}
                  onContextMenu={handleContextMenu}
                />
              ))}
            </TreeView>
          </TreeProvider>
        ) : (
          <div className="p-4 text-xs text-muted-foreground text-center">
            No folder opened
          </div>
        )}
      </div>
      {ctxMenu && (
        <FileContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          isDirectory={ctxMenu.entry.type === 'directory'}
          onClose={closeContextMenu}
          onNewFile={handleCtxNewFile}
          onNewFolder={handleCtxNewFolder}
          onRename={handleCtxRename}
          onDelete={handleCtxDelete}
        />
      )}
      <div className="p-2 border-t border-border/40 bg-black/10 flex items-center justify-between">
        <span className="text-[10px] text-muted-foreground font-medium uppercase tracking-wider pl-1">Explorer</span>
        <button
          onClick={() => useConversationStore.getState().setSidebarMode('conversations')}
          className="flex items-center gap-1.5 px-2 py-1 rounded bg-[#181a20] hover:bg-[#20242d] text-[10px] text-slate-300 transition-colors cursor-pointer border border-[#2b303c]/40 font-semibold"
        >
          <MessageSquare className="size-3 text-slate-400" />
          Conversations
        </button>
      </div>
    </div>
  )
}


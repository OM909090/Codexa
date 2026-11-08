import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode
} from 'react'
import {
  ChevronRight,
  File as FileIcon,
  FileCode,
  FileText,
  FileJson,
  FileImage,
  FileAudio,
  FileVideo,
  FileArchive,
  Terminal,
  Folder,
  FolderOpen,
  X,
  AlertTriangle,
  Pencil,
  Trash2,
  Copy,
  Scissors,
  ClipboardPaste,
  ExternalLink,
  FilePlus,
  FolderPlus
} from 'lucide-react'
import type { FileNode } from '@shared/ipc'
import { fileIconColor } from '@shared/fileKind'
import { collectRows, type TreeRow } from '@shared/fileTree'
import { codexa, hasBridge } from '../../lib/api'
import { swallow, runQuiet } from '@shared/swallow'
import { basename, errorText, formatBytes } from '../../lib/format'
import { pushToast } from '../Toast'
import { useExplorer, type PendingCreate, type SelectMode } from '../../hooks/useExplorer'
import './Explorer.css'

/** Debounce window for agent-driven re-lists (a burst of agent writes must
 *  not each trigger a full re-list of every expanded folder). */
const REFRESH_DEBOUNCE_MS = 200
/** The actions the sidebar header can trigger on the explorer. */
export interface ExplorerHandle {
  refresh: () => void
  newFile: () => void
  newFolder: () => void
}

export interface ExplorerProps {
  /** The open project root (null when no project is open). */
  root: string | null
  /** The file currently open in the editor — highlighted in the tree. */
  activePath: string | null
  /** Open a file in the editor. */
  onOpenFile: (path: string) => void
  /** A file was renamed — the owner may have it open and must follow it. */
  onRenamed?: (from: string, to: string) => void
  /** Called when the user asks to open a project (the empty state). */
  onOpenProject: () => void
  /** Recently-opened project folders, shown in the actions menu. */
  recents?: string[]
  /** Re-open a recent project folder. */
  onOpenRecent?: (dir: string) => void
  /** Bumped by the owner to force a re-list (e.g. after an agent write). */
  refreshToken?: number
  /**
   * Called with the current expansion list whenever folders expand/collapse.
   * The owner mirrors it into the project's workspace document so the state
   * is captured alongside tabs/layout (this view keeps its own key as the
   * immediate source of truth).
   */
  onExpandedChange?: (paths: string[]) => void
  /** Rendered in the tree area when there is no project. */
  emptyExtra?: ReactNode
}

/** Where a context menu was opened, and for which entry. */
interface MenuState {
  x: number
  y: number
  node: FileNode
}

/** One named command in the actions menu. */
interface ActionItem {
  label: string
  onSelect: () => void
  /** Shown as a check mark (a toggle). */
  checked?: boolean
  disabled?: boolean
  /** The keyboard shortcut, shown dimmed on the right. */
  hint?: string
}

/** A named group of commands — the menu is organised, not a flat wall. */
interface ActionGroup {
  category: string
  items: ActionItem[]
}

/**
 * The Code workspace file explorer.
 *
 * LAZY: a folder is listed when it is opened, so a project with 200k files
 * costs one `readdir` rather than a full bounded walk. LIVE: a watcher
 * re-lists the folder that changed on disk. MULTI-SELECT: ctrl/click toggles,
 * shift/click takes a range, ctrl/space toggles the focused row. And it has
 * the everyday operations a file tree is expected to have — new file/folder
 * (inside any folder), rename, delete, copy/cut/paste, drag a row onto a
 * folder to move it — all reachable from ONE named, categorised menu instead
 * of a row of icons that ate the sidebar's width.
 */
export const Explorer = forwardRef<ExplorerHandle, ExplorerProps>(function Explorer(
  { root, activePath, onOpenFile, onRenamed, onOpenProject, recents, onOpenRecent, refreshToken, emptyExtra, onExpandedChange },
  ref
) {
  const explorer = useExplorer(root, onOpenFile, onRenamed, onExpandedChange)
  const {
    rootNodes,
    childrenOf,
    isExpanded,
    toggle,
    refresh,
    collapseAll,
    expandAll,
    filter,
    setFilter,
    filtering,
    matchCount,
    hidden,
    setHidden,
    details,
    setDetails,
    selected,
    activePath: activeRow,
    selectAt,
    selectAll,
    clearSelection,
    clipboard,
    copySelection,
    cutSelection,
    clearClipboard,
    paste,
    moveInto,
    setPending,
    defaultParent,
    commitRename,
    remove,
    rootError,
    loading
  } = explorer

  const [menu, setMenu] = useState<MenuState | null>(null)
  const [actionsOpen, setActionsOpen] = useState(false)
  const [renaming, setRenaming] = useState<FileNode | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const treeRef = useRef<HTMLDivElement>(null)
  // The paths being dragged — the drop handler reads the ref, not the payload.
  const dragPathsRef = useRef<string[]>([])
  // Debounce timer for agent-driven refreshes (see the refreshToken effect).
  const relistTimerRef = useRef<number | null>(null)

  // The owner can force a re-list (after the agent wrote a file). The FIRST
  // token is skipped: the explorer already lists the project when it mounts,
  // and a second listing on mount would race it.
  const lastToken = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (refreshToken === undefined) return
    if (lastToken.current === refreshToken) return
    const first = lastToken.current === undefined
    lastToken.current = refreshToken
    if (first) return
    // DEBOUNCED. An agent run that writes 20 files in a row produced 20 token
    // bumps, and the old code re-listed every expanded directory on each one —
    // a readDirectory storm with no feedback to the main process. The trailing
    // edge still forces exactly one refresh once the burst settles.
    if (relistTimerRef.current !== null) window.clearTimeout(relistTimerRef.current)
    relistTimerRef.current = window.setTimeout(() => {
      relistTimerRef.current = null
      refresh()
    }, REFRESH_DEBOUNCE_MS)
    return () => {
      if (relistTimerRef.current !== null) {
        window.clearTimeout(relistTimerRef.current)
        relistTimerRef.current = null
      }
    }
  }, [refreshToken, refresh])

  useImperativeHandle(
    ref,
    (): ExplorerHandle => ({
      refresh,
      newFile: () => setPending({ kind: 'file', parent: defaultParent(), name: '' }),
      newFolder: () => setPending({ kind: 'folder', parent: defaultParent(), name: '' })
    }),
    [defaultParent, refresh, setPending]
  )

  // Close the menus on any outside interaction.
  useEffect(() => {
    if (!menu && !actionsOpen) return
    const close = (): void => {
      setMenu(null)
      setActionsOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('resize', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('resize', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [menu, actionsOpen])

  /** The rows the user can reach with the keyboard. */
  const rows = useMemo(
    // While filtering, every folder is forced open — a match must never be
    // hidden inside a collapsed folder.
    () => collectRows(rootNodes, (p) => filtering || isExpanded(p), childrenOf),
    [childrenOf, filtering, isExpanded, rootNodes]
  )

  const moveActive = useCallback(
    (delta: number) => {
      if (rows.length === 0) return
      const idx = rows.findIndex((r) => r.path === activeRow)
      const next = idx === -1 ? (delta > 0 ? 0 : rows.length - 1) : Math.min(Math.max(idx + delta, 0), rows.length - 1)
      const row = rows[next]
      if (!row) return
      // Moving the cursor narrows the selection to that row (as in a file
      // manager): shift+arrows extend it instead.
      selectAt(row.path, 'single', rows)
      requestAnimationFrame(() => {
        const el = treeRef.current?.querySelector(`[data-path="${CSS.escape(row.path)}"]`)
        if (el instanceof HTMLElement) el.scrollIntoView({ block: 'nearest' })
      })
    },
    [activeRow, rows, selectAt]
  )

  const nodeOf = useCallback(
    (path: string): FileNode | null => findVisibleNode(rootNodes, childrenOf, path),
    [childrenOf, rootNodes]
  )

  const onKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      const current = rows.find((r) => r.path === activeRow)
      const node = current ? nodeOf(current.path) : null
      const mod = e.ctrlKey || e.metaKey
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault()
          moveActive(1)
          return
        case 'ArrowUp':
          e.preventDefault()
          moveActive(-1)
          return
        case 'ArrowRight': {
          if (!current) return
          e.preventDefault()
          if (node && node.type === 'dir' && !isExpanded(node.path)) toggle(node)
          else moveActive(1)
          return
        }
        case 'ArrowLeft': {
          if (!current) return
          e.preventDefault()
          if (node && node.type === 'dir' && isExpanded(node.path)) toggle(node)
          else {
            // Jump to the parent row (the deepest row that prefixes this path).
            const parent = rows.filter((r) => current.path.startsWith(`${r.path}/`)).pop()
            if (parent) selectAt(parent.path, 'single', rows)
          }
          return
        }
        case 'Enter': {
          if (!node) return
          e.preventDefault()
          if (node.type === 'dir') toggle(node)
          else explorer.openFile(node.path)
          return
        }
        case 'F2': {
          if (!node) return
          e.preventDefault()
          setRenaming(node)
          setRenameValue(node.name)
          return
        }
        case 'Delete': {
          if (selected.length === 0) return
          e.preventDefault()
          const nodes = selected.map((p) => nodeOf(p)).filter((n): n is FileNode => n !== null)
          if (nodes.length > 0) runQuiet(remove(nodes), 'ui.explorer_delete_failed')
          return
        }
        case 'a':
        case 'A': {
          if (!mod) return
          e.preventDefault()
          selectAll(rows)
          return
        }
        case ' ':
        case 'Spacebar': {
          if (!mod || !activeRow) return
          e.preventDefault()
          selectAt(activeRow, 'toggle', rows)
          return
        }
        case 'c':
        case 'C': {
          if (!mod) return
          e.preventDefault()
          copySelection()
          return
        }
        case 'x':
        case 'X': {
          if (!mod) return
          e.preventDefault()
          cutSelection()
          return
        }
        case 'v':
        case 'V': {
          if (!mod) return
          e.preventDefault()
          runQuiet(paste(), 'ui.explorer_paste_failed')
          return
        }
        case 'Escape':
          clearSelection()
          setMenu(null)
          return
        default:
          return
      }
    },
    [activeRow, clearSelection, copySelection, cutSelection, explorer, isExpanded, moveActive, nodeOf, paste, remove, rows, selectAll, selectAt, selected, toggle]
  )

  const startRename = useCallback((node: FileNode) => {
    setRenaming(node)
    setRenameValue(node.name)
    setMenu(null)
  }, [])

  const copyText = useCallback(async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text)
      pushToast(`Copied ${label}`, 'info', 1800)
    } catch (err) {
      swallow(err, 'ui.explorer_copy_failed', { label })
      pushToast(`Couldn't copy ${label}`, 'error')
    }
    setMenu(null)
  }, [])

  const reveal = useCallback(async (node: FileNode) => {
    setMenu(null)
    if (!hasBridge || typeof codexa.revealInFolder !== 'function') return
    try {
      await codexa.revealInFolder(node.path)
    } catch (err) {
      pushToast(`Couldn't reveal ${basename(node.path)}: ${errorText(err, 'failed')}`, 'error')
    }
  }, [])

  const startCreateIn = useCallback(
    (kind: 'file' | 'folder', node: FileNode) => {
      const parent = node.type === 'dir' ? node.path : defaultParent()
      setPending({ kind, parent, name: '' })
      setMenu(null)
    },
    [defaultParent, setPending]
  )

  const commitRenameInline = useCallback(async () => {
    if (!renaming) return
    const node = renaming
    const ok = await commitRename(node, renameValue)
    if (ok) setRenaming(null)
  }, [commitRename, renameValue, renaming])

  // ── drag & drop ──────────────────────────────────────────────────────────

  const onDragStart = useCallback(
    (e: ReactDragEvent<HTMLDivElement>, node: FileNode) => {
      const paths = selected.includes(node.path) ? selected : [node.path]
      dragPathsRef.current = paths
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('text/plain', paths.join('\n'))
    },
    [selected]
  )

  const onDragOver = useCallback((e: ReactDragEvent<HTMLDivElement>, node: FileNode) => {
    if (node.type !== 'dir') return
    if (dragPathsRef.current.length === 0) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    setDropTarget(node.path)
  }, [])

  const onDrop = useCallback(
    (e: ReactDragEvent<HTMLDivElement>, node: FileNode) => {
      if (node.type !== 'dir') return
      e.preventDefault()
      setDropTarget(null)
      const paths = dragPathsRef.current
      dragPathsRef.current = []
      if (paths.length === 0) return
      runQuiet(moveInto(paths, node.path), 'ui.explorer_move_failed')
    },
    [moveInto]
  )

  const hasProject = Boolean(root)
  const filterActive = filter.trim().length > 0

  /** The named, categorised command menu — one button instead of six icons. */
  const groups: ActionGroup[] = [
    {
      category: 'Create',
      items: [
        { label: 'New file…', onSelect: () => setPending({ kind: 'file', parent: defaultParent(), name: '' }) },
        { label: 'New folder…', onSelect: () => setPending({ kind: 'folder', parent: defaultParent(), name: '' }) }
      ]
    },
    {
      category: 'Clipboard',
      items: [
        { label: 'Copy', onSelect: copySelection, disabled: selected.length === 0, hint: 'Ctrl+C' },
        { label: 'Cut', onSelect: cutSelection, disabled: selected.length === 0, hint: 'Ctrl+X' },
        { label: 'Paste', onSelect: () => runQuiet(paste(), 'ui.explorer_paste_failed'), hint: 'Ctrl+V' },
        { label: 'Clear clipboard', onSelect: clearClipboard, disabled: !clipboard }
      ]
    },
    {
      category: 'View',
      items: [
        { label: 'Show hidden files', onSelect: () => setHidden(!hidden), checked: !hidden },
        { label: 'Show file details', onSelect: () => setDetails(!details), checked: details },
        { label: 'Collapse all folders', onSelect: collapseAll },
        { label: 'Expand all loaded folders', onSelect: expandAll }
      ]
    },
    {
      category: 'Project',
      items: [
        { label: 'Refresh tree', onSelect: refresh },
        { label: 'Reveal project folder', onSelect: () => root && void reveal({ name: basename(root), path: root, type: 'dir' }) },
        { label: 'Open another folder…', onSelect: onOpenProject }
      ]
    }
  ]

  // The recent projects ride along as their own category — a named list, not
  // an icon whose meaning you have to guess.
  const recentItems: ActionItem[] = (recents ?? []).map((dir) => ({
    label: basename(dir),
    onSelect: () => onOpenRecent?.(dir)
  }))

  return (
    <div className="cdx-explorer">
      <div className="cdx-explorer__filter">
        <input
          className="cdx-explorer__filter-input"
          type="search"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter files…"
          aria-label="Filter files in explorer"
          disabled={!hasProject}
        />
        {filterActive && (
          <button
            type="button"
            className="cdx-explorer__filter-clear"
            onClick={() => setFilter('')}
            aria-label="Clear file filter"
          >
            <X size={12} />
          </button>
        )}
        {filterActive && (
          <span className="cdx-explorer__filter-count" aria-live="polite">
            {matchCount} match{matchCount === 1 ? '' : 'es'}
          </span>
        )}
        <button
          type="button"
          className={`cdx-explorer__actions-trigger ${actionsOpen ? 'active' : ''}`}
          onClick={() => setActionsOpen((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setActionsOpen(false)
          }}
          aria-haspopup="menu"
          aria-expanded={actionsOpen}
          disabled={!hasProject}
        >
          Actions
        </button>
        {actionsOpen && (
          <div
            className="cdx-explorer__actions"
            role="menu"
            onMouseDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setActionsOpen(false)
            }}
          >
            {groups.map((group) => (
              <ActionGroupBlock key={group.category} group={group} onSelect={() => setActionsOpen(false)} />
            ))}
            {recentItems.length > 0 && (
              <ActionGroupBlock
                group={{ category: 'Recent projects', items: recentItems }}
                onSelect={() => setActionsOpen(false)}
              />
            )}
          </div>
        )}
      </div>

      <div
        className="cdx-explorer__scroll"
        ref={treeRef}
        role="tree"
        aria-label="Project files"
        aria-multiselectable="true"
        tabIndex={0}
        onKeyDown={onKeyDown}
        onContextMenu={(e) => e.preventDefault()}
      >
        {!hasProject ? (
          <div className="cdx-explorer__empty">
            <FolderOpen size={22} />
            <p>No project open</p>
            <button type="button" className="cdx-explorer__cta" onClick={onOpenProject}>
              Open folder
            </button>
            {emptyExtra}
          </div>
        ) : rootError ? (
          <div className="cdx-explorer__empty">
            <AlertTriangle size={20} />
            <p>{rootError}</p>
            <button type="button" className="cdx-explorer__cta" onClick={refresh}>
              Try again
            </button>
          </div>
        ) : loading && rootNodes.length === 0 ? (
          <div className="cdx-explorer__empty">
            <p>Loading…</p>
          </div>
        ) : filterActive && rootNodes.length === 0 ? (
          <div className="cdx-explorer__empty">
            <p>No files match &ldquo;{filter.trim()}&rdquo;</p>
            <button type="button" className="cdx-explorer__cta" onClick={() => setFilter('')}>
              Clear filter
            </button>
          </div>
        ) : rootNodes.length === 0 ? (
          <div className="cdx-explorer__empty">
            <FolderOpen size={22} />
            <p>This folder is empty</p>
          </div>
        ) : (
          <ul className="cdx-explorer__tree" role="group">
            {rootNodes.map((node) => (
              <ExplorerRow
                key={node.path}
                node={node}
                depth={0}
                explorer={explorer}
                activePath={activePath}
                rows={rows}
                selected={selected}
                activeRow={activeRow}
                renaming={renaming}
                renameValue={renameValue}
                setRenameValue={setRenameValue}
                onCommitRename={commitRenameInline}
                onCancelRename={() => setRenaming(null)}
                onContextMenu={(x, y) => setMenu({ x, y, node })}
                onStartRename={startRename}
                dragPathsRef={dragPathsRef}
                dropTarget={dropTarget}
                setDropTarget={setDropTarget}
                onDragStart={onDragStart}
                onDragOver={onDragOver}
                onDrop={onDrop}
              />
            ))}
          </ul>
        )}
      </div>

      {hasProject && (
        <div className="cdx-explorer__status">
          {selected.length > 0
            ? `${selected.length} selected`
            : filterActive
              ? `${matchCount} match${matchCount === 1 ? '' : 'es'}`
              : rootNodes.length === 0
                ? 'empty'
                : `${rootNodes.length} entr${rootNodes.length === 1 ? 'y' : 'ies'}`}
        </div>
      )}

      {menu && (
        <ExplorerMenu
          menu={menu}
          selectedCount={selected.length}
          onNewFile={(n) => startCreateIn('file', n)}
          onNewFolder={(n) => startCreateIn('folder', n)}
          onRename={startRename}
          onDelete={(n) => {
            setMenu(null)
            const nodes = selected.includes(n.path) ? selected : [n.path]
            const targets = nodes.map((p) => nodeOf(p)).filter((x): x is FileNode => x !== null)
            if (targets.length > 0) runQuiet(remove(targets), 'ui.explorer_delete_failed')
          }}
          onCopy={(n) => {
            setMenu(null)
            if (!selected.includes(n.path)) selectAt(n.path, 'single', rows)
            copySelection()
          }}
          onCut={(n) => {
            setMenu(null)
            if (!selected.includes(n.path)) selectAt(n.path, 'single', rows)
            cutSelection()
          }}
          onPaste={() => {
            setMenu(null)
            runQuiet(paste(), 'ui.explorer_paste_failed')
          }}
          onCopyPath={(n) => void copyText(n.path, 'path')}
          onCopyRelative={(n) => void copyText(relativeTo(n.path, root), 'relative path')}
          onReveal={(n) => void reveal(n)}
        />
      )}
    </div>
  )
})

/** A named group of commands inside the actions menu. */
function ActionGroupBlock({ group, onSelect }: { group: ActionGroup; onSelect: () => void }) {
  return (
    <div className="cdx-explorer__actions-group">
      <div className="cdx-explorer__actions-category">{group.category}</div>
      {group.items.map((item) => (
        <button
          key={item.label}
          type="button"
          role="menuitem"
          className="cdx-explorer__actions-item"
          disabled={item.disabled}
          onClick={() => {
            onSelect()
            item.onSelect()
          }}
        >
          <span className="cdx-explorer__actions-check">{item.checked ? '✓' : ''}</span>
          <span className="cdx-explorer__actions-label">{item.label}</span>
          {item.hint && <span className="cdx-explorer__actions-hint">{item.hint}</span>}
        </button>
      ))}
    </div>
  )
}

/** One row of the tree (recursively rendered). */function ExplorerRow({
  node,
  depth,
  explorer,
  activePath,
  rows,
  selected,
  activeRow,
  renaming,
  renameValue,
  setRenameValue,
  onCommitRename,
  onCancelRename,
  onContextMenu,
  onStartRename,
  dragPathsRef,
  dropTarget,
  setDropTarget,
  onDragStart,
  onDragOver,
  onDrop
}: {
  node: FileNode
  depth: number
  explorer: ReturnType<typeof useExplorer>
  activePath: string | null
  rows: TreeRow[]
  selected: string[]
  activeRow: string | null
  renaming: FileNode | null
  renameValue: string
  setRenameValue: (v: string) => void
  onCommitRename: () => void
  onCancelRename: () => void
  onContextMenu: (x: number, y: number) => void
  onStartRename: (node: FileNode) => void
  dragPathsRef: { current: string[] }
  dropTarget: string | null
  setDropTarget: (path: string | null) => void
  onDragStart: (e: ReactDragEvent<HTMLDivElement>, node: FileNode) => void
  onDragOver: (e: ReactDragEvent<HTMLDivElement>, node: FileNode) => void
  onDrop: (e: ReactDragEvent<HTMLDivElement>, node: FileNode) => void
}) {
  const {
    childrenOf,
    isExpanded,
    toggle,
    selectAt,
    pending,
    setPending,
    details,
    listingOf,
    filtering
  } = explorer
  const isDir = node.type === 'dir'
  // While filtering, every folder is forced open so a match is never hidden
  // inside a collapsed folder (the filter searches the whole project).
  const open = filtering || isExpanded(node.path)
  const kids = open ? childrenOf(node) : undefined
  const isRenaming = renaming?.path === node.path
  const isPendingHere = pending?.parent === node.path
  const listing = listingOf(node.path)
  const truncated = Boolean(node.truncated || listing?.truncated)
  const error = node.error || listing?.error
  const isSelected = selected.includes(node.path)

  const onClick = (e: ReactMouseEvent<HTMLDivElement>): void => {
    if (isRenaming) return
    const mode: SelectMode = e.ctrlKey || e.metaKey ? 'toggle' : e.shiftKey ? 'range' : 'single'
    selectAt(node.path, mode, rows)
    if (mode !== 'single') return
    if (isDir) toggle(node)
    else explorer.openFile(node.path)
  }

  const meta = describeNode(node, details)

  return (
    <li role="none">
      <div
        role="treeitem"
        aria-selected={isSelected}
        aria-expanded={isDir ? open : undefined}
        data-path={node.path}
        draggable={!isRenaming}
        className={[
          'cdx-explorer__row',
          activePath === node.path ? 'active' : '',
          isSelected ? 'selected' : '',
          activeRow === node.path ? 'focused' : '',
          dropTarget === node.path ? 'drop-target' : '',
          isDir ? 'is-dir' : 'is-file'
        ]
          .filter(Boolean)
          .join(' ')}
        style={{ paddingLeft: `${depth * 12 + 6}px` }}
        title={meta.title}
        onClick={onClick}
        onDragStart={(e) => onDragStart(e, node)}
        onDragOver={(e) => onDragOver(e, node)}
        onDragLeave={() => setDropTarget(null)}
        onDrop={(e) => onDrop(e, node)}
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          if (!selected.includes(node.path)) selectAt(node.path, 'single', rows)
          onContextMenu(e.clientX, e.clientY)
        }}
      >
        {isDir ? (
          <ChevronRight size={13} className={`cdx-explorer__chev ${open ? 'open' : ''}`} />
        ) : (
          <span className="cdx-explorer__chev-spacer" />
        )}
        {isDir ? (
          open ? (
            <FolderOpen size={14} className="cdx-explorer__folder" />
          ) : (
            <Folder size={14} className="cdx-explorer__folder" />
          )
        ) : (
          <TypedFileIcon name={node.name} />
        )}
        {isRenaming ? (
          <input
            className="cdx-explorer__rename"
            autoFocus
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onBlur={() => void onCommitRename()}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter') void onCommitRename()
              if (e.key === 'Escape') onCancelRename()
            }}
          />
        ) : (
          <>
            <span className="cdx-explorer__name">{node.name}</span>
            {truncated && (
              <span className="cdx-explorer__badge" title="Partially listed — some files are not shown">
                …
              </span>
            )}
            {error && (
              <span className="cdx-explorer__badge cdx-explorer__badge--error" title={error}>
                !
              </span>
            )}
            {details && meta.detail && <span className="cdx-explorer__meta">{meta.detail}</span>}
          </>
        )}
      </div>

      {isDir && error && (
        <div className="cdx-explorer__error" style={{ paddingLeft: `${(depth + 1) * 12 + 6}px` }}>
          <AlertTriangle size={12} /> {error}
        </div>
      )}

      {isDir && open && (
        <ul className="cdx-explorer__tree" role="group">
          {isPendingHere && pending && (
            <li role="none">
              <PendingInput
                pending={pending}
                onDone={async (name) => {
                  await explorer.commitCreate(name)
                }}
                onCancel={() => setPending(null)}
              />
            </li>
          )}
          {(kids ?? []).map((child) => (
            <ExplorerRow
              key={child.path}
              node={child}
              depth={depth + 1}
              explorer={explorer}
              activePath={activePath}
              rows={rows}
              selected={selected}
              activeRow={activeRow}
              renaming={renaming}
              renameValue={renameValue}
              setRenameValue={setRenameValue}
              onCommitRename={onCommitRename}
              onCancelRename={onCancelRename}
              onContextMenu={onContextMenu}
              onStartRename={onStartRename}
              dragPathsRef={dragPathsRef}
              dropTarget={dropTarget}
              setDropTarget={setDropTarget}
              onDragStart={onDragStart}
              onDragOver={onDragOver}
              onDrop={onDrop}
            />
          ))}
        </ul>
      )}
    </li>
  )
}

/** The inline "new file / new folder" input. */
function PendingInput({
  pending,
  onDone,
  onCancel
}: {
  pending: PendingCreate
  onDone: (name: string) => Promise<void>
  onCancel: () => void
}) {
  const [value, setValue] = useState('')
  return (
    <div className="cdx-explorer__row cdx-explorer__row--pending">
      <span className="cdx-explorer__chev-spacer" />
      {pending.kind === 'file' ? <FileCode size={14} /> : <Folder size={14} />}
      <input
        className="cdx-explorer__rename"
        autoFocus
        value={value}
        placeholder={pending.kind === 'file' ? 'name.ts' : 'folder-name'}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Enter') runQuiet(onDone(value), 'ui.explorer_create_failed')
          if (e.key === 'Escape') onCancel()
        }}
      />
    </div>
  )
}

/** The right-click menu. */
function ExplorerMenu({
  menu,
  selectedCount,
  onNewFile,
  onNewFolder,
  onRename,
  onDelete,
  onCopy,
  onCut,
  onPaste,
  onCopyPath,
  onCopyRelative,
  onReveal
}: {
  menu: MenuState
  selectedCount: number
  onNewFile: (node: FileNode) => void
  onNewFolder: (node: FileNode) => void
  onRename: (node: FileNode) => void
  onDelete: (node: FileNode) => void
  onCopy: (node: FileNode) => void
  onCut: (node: FileNode) => void
  onPaste: () => void
  onCopyPath: (node: FileNode) => void
  onCopyRelative: (node: FileNode) => void
  onReveal: (node: FileNode) => void
}) {
  const node = menu.node
  const many = selectedCount > 1
  return (
    <div
      className="cdx-explorer__menu"
      style={{ left: menu.x, top: menu.y }}
      role="menu"
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <button type="button" role="menuitem" onClick={() => onNewFile(node)}>
        <FilePlus size={13} /> New File…
      </button>
      <button type="button" role="menuitem" onClick={() => onNewFolder(node)}>
        <FolderPlus size={13} /> New Folder…
      </button>
      <span className="cdx-explorer__menu-sep" />
      <button type="button" role="menuitem" onClick={() => onCopy(node)}>
        <Copy size={13} /> Copy
      </button>
      <button type="button" role="menuitem" onClick={() => onCut(node)}>
        <Scissors size={13} /> Cut
      </button>
      <button type="button" role="menuitem" onClick={onPaste}>
        <ClipboardPaste size={13} /> Paste
      </button>
      <span className="cdx-explorer__menu-sep" />
      <button type="button" role="menuitem" disabled={many} onClick={() => onRename(node)}>
        <Pencil size={13} /> Rename…
      </button>
      <button type="button" role="menuitem" onClick={() => onCopyPath(node)}>
        <Copy size={13} /> Copy Path
      </button>
      <button type="button" role="menuitem" onClick={() => onCopyRelative(node)}>
        <Copy size={13} /> Copy Relative Path
      </button>
      <button type="button" role="menuitem" onClick={() => onReveal(node)}>
        <ExternalLink size={13} /> Reveal in File Manager
      </button>
      <span className="cdx-explorer__menu-sep" />
      <button type="button" role="menuitem" className="danger" onClick={() => onDelete(node)}>
        <Trash2 size={13} /> Delete{many ? ` ${selectedCount} items` : ''}
      </button>
    </div>
  )
}

/** The file-kind icon, tinted by extension. */
function TypedFileIcon({ name }: { name: string }) {
  const ext = name.toLowerCase().split('.').pop() ?? ''
  const color = fileIconColor(name)
  const size = 14

  if (['ts', 'tsx', 'js', 'jsx', 'rs', 'py', 'go', 'c', 'cpp', 'h', 'java', 'kt', 'rb', 'php'].includes(ext)) {
    return <FileCode size={size} color={color} className="cdx-explorer__fileicon" />
  }
  if (['json', 'yaml', 'yml', 'toml', 'env', 'config'].includes(ext)) {
    return <FileJson size={size} color={color} className="cdx-explorer__fileicon" />
  }
  if (['md', 'txt', 'pdf', 'doc', 'docx'].includes(ext)) {
    return <FileText size={size} color={color} className="cdx-explorer__fileicon" />
  }
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico'].includes(ext)) {
    return <FileImage size={size} color={color} className="cdx-explorer__fileicon" />
  }
  if (['mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(ext)) {
    return <FileAudio size={size} color={color} className="cdx-explorer__fileicon" />
  }
  if (['mp4', 'mov', 'webm', 'mkv'].includes(ext)) {
    return <FileVideo size={size} color={color} className="cdx-explorer__fileicon" />
  }
  if (['zip', 'tar', 'gz', 'bz2', '7z'].includes(ext)) {
    return <FileArchive size={size} color={color} className="cdx-explorer__fileicon" />
  }
  if (['sh', 'bash', 'zsh'].includes(ext)) {
    return <Terminal size={size} color={color} className="cdx-explorer__fileicon" />
  }
  return <FileIcon size={size} color={color} className="cdx-explorer__fileicon" />
}

/** Tooltip text + the detail column for a row. */
function describeNode(node: FileNode, details: boolean): { title: string; detail: string } {
  const bits: string[] = [node.path]
  if (node.type === 'file') {
    if (typeof node.size === 'number') bits.push(formatBytes(node.size))
    if (typeof node.modified === 'number') bits.push(new Date(node.modified).toLocaleString())
  }
  if (node.truncated) bits.push('partially listed')
  if (node.error) bits.push(node.error)
  const detail =
    details && node.type === 'file' && typeof node.size === 'number'
      ? `${formatBytes(node.size)}${
          typeof node.modified === 'number' ? ` · ${new Date(node.modified).toLocaleDateString()}` : ''
        }`
      : ''
  return { title: bits.join(' · '), detail }
}

/** The path relative to the project root. */
function relativeTo(path: string, root: string | null): string {
  if (!root) return path
  const prefix = root.endsWith('/') ? root : `${root}/`
  return path.startsWith(prefix) ? path.slice(prefix.length) : path
}

/** Find a node in the visible tree. */
function findVisibleNode(
  nodes: FileNode[],
  childrenOf: (node: FileNode) => FileNode[] | undefined,
  path: string
): FileNode | null {
  for (const n of nodes) {
    if (n.path === path) return n
    if (n.type === 'dir') {
      const kids = childrenOf(n)
      if (kids) {
        const hit = findVisibleNode(kids, childrenOf, path)
        if (hit) return hit
      }
    }
  }
  return null
}

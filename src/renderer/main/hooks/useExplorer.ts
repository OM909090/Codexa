import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { DirListing, FileNode } from '@shared/ipc'
import { codexa, hasBridge } from '../lib/api'
import { swallow, runQuiet } from '@shared/swallow'
import { pushToast } from '../components/Toast'
import {
  countVisibleFiles,
  filterFileTree,
  isHiddenName,
  isValidEntryName,
  joinPath,
  pruneHidden,
  selectRange,
  uniqueCopyName,
  type TreeRow
} from '@shared/fileTree'

/** What the explorer is currently creating, and where. */
export interface PendingCreate {
  kind: 'file' | 'folder'
  /** Absolute path of the directory the new entry goes into. */
  parent: string
  /** Pre-filled name (used by rename-in-place). */
  name: string
}

/** The explorer's own clipboard: copied or cut paths, waiting to be pasted. */
export interface ExplorerClipboard {
  mode: 'copy' | 'cut'
  paths: string[]
}

/** How a click changes the selection. */
export type SelectMode = 'single' | 'toggle' | 'range'

export interface ExplorerApi {
  /** Top-level entries of the tree (the project's own children). */
  rootNodes: FileNode[]
  /** The children of a directory, or undefined when it has not been listed. */
  childrenOf: (node: FileNode) => FileNode[] | undefined
  /** The cached listing of a directory (its error / truncation state). */
  listingOf: (path: string) => DirListing | undefined
  /** Open a file in the editor. */
  openFile: (path: string) => void
  /** Whether a directory is expanded. */
  isExpanded: (path: string) => boolean
  /** Expand/collapse a directory (listing it the first time it opens). */
  toggle: (node: FileNode) => void
  /** Re-list the project and every open directory. */
  refresh: () => void
  /** Collapse every expanded directory. */
  collapseAll: () => void
  /** Expand every directory that has been listed. */
  expandAll: () => void
  /** The current filter text. */
  filter: string
  setFilter: (value: string) => void
  /** True while a filter is active — the tree then shows a pruned project. */
  filtering: boolean
  /** Number of files the filter matched. */
  matchCount: number
  /** Hide dot-files. */
  hidden: boolean
  setHidden: (value: boolean) => void
  /** Show size / modified on every row. */
  details: boolean
  setDetails: (value: boolean) => void
  /** Every selected path (multi-select). */
  selected: string[]
  /** The row the keyboard cursor is on (the last one acted on). */
  activePath: string | null
  /** Apply a click to the selection (plain / ctrl-toggle / shift-range). */
  selectAt: (path: string, mode: SelectMode, rows: TreeRow[]) => void
  /** Select every visible row. */
  selectAll: (rows: TreeRow[]) => void
  /** Drop the selection. */
  clearSelection: () => void
  /** The explorer's clipboard, or null when it is empty. */
  clipboard: ExplorerClipboard | null
  /** Copy the selection to the explorer's clipboard. */
  copySelection: () => void
  /** Cut the selection to the explorer's clipboard. */
  cutSelection: () => void
  /** Empty the explorer's clipboard. */
  clearClipboard: () => void
  /** Paste into a folder (the selected folder, or the project root). */
  paste: (target?: string) => Promise<number>
  /** Move paths into a folder — the drag & drop action. */
  moveInto: (paths: string[], targetDir: string) => Promise<number>
  /** The entry being created (file/folder) or renamed, if any. */
  pending: PendingCreate | null
  setPending: (pending: PendingCreate | null) => void
  /** The directory a new entry should go into, given the current selection. */
  defaultParent: () => string
  /** Create the pending entry. */
  commitCreate: (name: string) => Promise<boolean>
  /** Rename a node in place. */
  commitRename: (node: FileNode, name: string) => Promise<boolean>
  /** Delete nodes (after confirmation). */
  remove: (nodes: FileNode[]) => Promise<void>
  /** The error that stopped the ROOT listing, if any. */
  rootError: string | null
  /** True while the root listing is in flight. */
  loading: boolean
}

/** Expansion state is remembered per project so a reopened folder is still open. */
const EXPANDED_KEY = 'cdx.explorer.expanded'
/** Cap on remembered paths — a pathological tree must not grow localStorage. */
const MAX_REMEMBERED_PATHS = 800
/** How long to wait for a burst of watcher events before re-listing. */
const RELIST_DEBOUNCE_MS = 250
/** How long to wait after the last keystroke before searching the project. */
const FILTER_DEBOUNCE_MS = 180

/** `dirname` for both path separators (the renderer is platform-agnostic). */
function dirOf(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  if (i <= 0) return p
  return p.slice(0, i)
}

/** The last path segment of a path. */
function baseName(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? p
}

/**
 * The Code workspace file explorer.
 *
 * LAZY by design: a directory is listed when it is opened, not up front. The
 * previous explorer pulled the whole project tree on every refresh, bounded by
 * a global depth/node cap — so a large project silently showed a truncated
 * tree with no way to reach the files past the cap.
 *
 * The filter is the one exception: searching needs the whole project, so it
 * pulls the (bounded) tree once and prunes it — the match set therefore spans
 * the project, not just the folders that happen to be open.
 *
 * Live: a watcher reports changes made outside the app and the affected
 * folder is re-listed. The selection is multi-select (ctrl/click toggles,
 * shift/click takes a range), the explorer's own clipboard supports
 * copy/cut/paste, and a row can be dragged onto a folder to move it.
 */
export function useExplorer(
  root: string | null,
  onOpenFile: (path: string) => void,
  onRenamed?: (from: string, to: string) => void,
  /** Invoked (debounced by the caller's effect cadence) whenever the expansion
   *  set changes — lets the owner mirror it into the project's workspace doc. */
  onExpandedChange?: (paths: string[]) => void
): ExplorerApi {
  // Directory listings, keyed by absolute path.
  const [dirs, setDirs] = useState<Record<string, DirListing>>({})
  // Expanded directory paths.
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  // The canonical (realpath-resolved) project root — every node path hangs off it.
  const [rootKey, setRootKey] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const [filterTree, setFilterTree] = useState<FileNode[] | null>(null)
  const [filtering, setFiltering] = useState(false)
  const [hidden, setHidden] = useState(false)
  const [details, setDetails] = useState(false)
  // Every selected path, and the row the keyboard cursor is on.
  const [selected, setSelected] = useState<string[]>([])
  const [activePath, setActivePath] = useState<string | null>(null)
  // The anchor a shift/click range grows from.
  const anchorRef = useRef<string | null>(null)
  // The explorer's own clipboard.
  const [clipboard, setClipboard] = useState<ExplorerClipboard | null>(null)
  const [pending, setPending] = useState<PendingCreate | null>(null)
  const [rootError, setRootError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  // Mirrors for callbacks that must not be re-created on every state change.
  const dirsRef = useRef(dirs)
  const expandedRef = useRef(expanded)
  const rootKeyRef = useRef(rootKey)
  const selectedRef = useRef(selected)
  dirsRef.current = dirs
  expandedRef.current = expanded
  rootKeyRef.current = rootKey
  selectedRef.current = selected

  /** List one directory and remember the result. */
  const listDir = useCallback(async (path: string): Promise<DirListing | null> => {
    if (!hasBridge || typeof codexa.listDir !== 'function') return null
    try {
      const listing = await codexa.listDir(path)
      setDirs((prev) => ({ ...prev, [listing.path]: listing }))
      return listing
    } catch (err) {
      swallow(err, 'ui.list_dir_failed', { path }, 'warn')
      return null
    }
  }, [])

  // Load the project root whenever the project changes.
  useEffect(() => {
    setDirs({})
    setExpanded(new Set())
    setFilterTree(null)
    setFilter('')
    setSelected([])
    setActivePath(null)
    setClipboard(null)
    setPending(null)
    setRootError(null)
    setRootKey(null)
    if (!root || !hasBridge) return
    let cancelled = false
    setLoading(true)
    void codexa
      .listDir(root)
      .then((listing) => {
        if (cancelled) return
        setRootKey(listing.path)
        setDirs({ [listing.path]: listing })
        setRootError(listing.error ?? null)
        // Restore the folders that were open the last time this project was.
        try {
          const raw = localStorage.getItem(`${EXPANDED_KEY}:${listing.path}`)
          if (raw) {
            const paths = JSON.parse(raw) as unknown
            if (Array.isArray(paths)) {
              setExpanded(new Set(paths.filter((p): p is string => typeof p === 'string')))
            }
          }
        } catch (err) {
          // A corrupt/legacy value must never break the explorer.
          swallow(err, 'ui.explorer_expanded_restore_failed', { root: listing.path }, 'warn')
        }
      })
      .catch((err) => {
        if (cancelled) return
        swallow(err, 'ui.explorer_root_failed', { root }, 'warn')
        setRootError(err instanceof Error ? err.message : 'could not read the project folder')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [root])

  // Remember the expanded folders for this project.
  useEffect(() => {
    if (!rootKey) return
    const paths = [...expanded].slice(0, MAX_REMEMBERED_PATHS)
    try {
      localStorage.setItem(`${EXPANDED_KEY}:${rootKey}`, JSON.stringify(paths))
    } catch (err) {
      // Storage full or unavailable — expansion still works for this session.
      swallow(err, 'ui.explorer_expanded_save_failed', { root: rootKey }, 'warn')
    }
    onExpandedChange?.(paths)
  }, [expanded, rootKey, onExpandedChange])

  // Re-list the deepest loaded directory that contains a changed path.
  const pendingRelists = useRef(new Set<string>())
  const relistTimer = useRef<number | null>(null)
  const scheduleRelist = useCallback(
    (changedPath: string) => {
      pendingRelists.current.add(changedPath)
      if (relistTimer.current !== null) window.clearTimeout(relistTimer.current)
      relistTimer.current = window.setTimeout(() => {
        const changed = [...pendingRelists.current]
        pendingRelists.current.clear()
        relistTimer.current = null
        // The deepest already-listed directory that CONTAINS the change wins:
        // re-listing it updates exactly the folder the user is looking at.
        let deepest: string | null = null
        for (const dir of Object.keys(dirsRef.current)) {
          const prefix = dir.endsWith('/') ? dir : `${dir}/`
          if (!changed.some((c) => c === dir || c.startsWith(prefix))) continue
          if (deepest === null || dir.length > deepest.length) deepest = dir
        }
        if (!deepest) return
        runQuiet(listDir(deepest), 'ui.explorer_relist_failed', { path: deepest })
      }, RELIST_DEBOUNCE_MS)
    },
    [listDir]
  )

  // Watch the project so changes made outside the app show up live.
  useEffect(() => {
    if (!rootKey || !hasBridge) return
    if (typeof codexa.watchProject === 'function') {
      void codexa.watchProject(rootKey).catch((err) => swallow(err, 'ui.explorer_watch_failed', { rootKey }, 'warn'))
    }
    const off =
      typeof codexa.onFileChanged === 'function'
        ? codexa.onFileChanged(({ path }) => {
            scheduleRelist(path)
          })
        : undefined
    return () => {
      off?.()
      if (typeof codexa.unwatchProject === 'function') {
        void codexa
          .unwatchProject(rootKey)
          .catch((err) => swallow(err, 'ui.explorer_unwatch_failed', { rootKey }, 'warn'))
      }
    }
  }, [rootKey, scheduleRelist])

  // Filter mode: pull the (bounded) project tree once and prune it.
  useEffect(() => {
    const q = filter.trim()
    if (!q || !root) {
      setFilterTree(null)
      setFiltering(false)
      return
    }
    setFiltering(true)
    const timer = window.setTimeout(() => {
      if (!hasBridge || typeof codexa.getFileTree !== 'function') return
      void codexa
        .getFileTree(root)
        .then((tree) => setFilterTree(filterFileTree(tree ?? [], q)))
        .catch((err) => swallow(err, 'ui.explorer_filter_failed', { root }, 'warn'))
    }, FILTER_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [filter, root])

  const isExpanded = useCallback((path: string) => expanded.has(path), [expanded])

  const listingOf = useCallback((path: string) => dirs[path], [dirs])

  const openFile = useCallback((path: string) => onOpenFile(path), [onOpenFile])

  const childrenOf = useCallback(
    (node: FileNode): FileNode[] | undefined => {
      if (filterTree) return node.children
      if (node.type !== 'dir') return undefined
      const listing = dirs[node.path]
      if (!listing) return undefined
      return hidden ? listing.nodes.filter((n) => !isHiddenName(n.name)) : listing.nodes
    },
    [dirs, filterTree, hidden]
  )

  const rootNodes = useMemo(() => {
    if (filterTree) return hidden ? pruneHidden(filterTree) : filterTree
    if (!rootKey) return []
    const listing = dirs[rootKey]
    if (!listing) return []
    return hidden ? listing.nodes.filter((n) => !isHiddenName(n.name)) : listing.nodes
  }, [dirs, filterTree, hidden, rootKey])

  const toggle = useCallback(
    (node: FileNode) => {
      if (node.type !== 'dir') return
      const isOpen = expandedRef.current.has(node.path)
      setExpanded((prev) => {
        const next = new Set(prev)
        if (next.has(node.path)) next.delete(node.path)
        else next.add(node.path)
        return next
      })
      // Opening a folder lists it the first time.
      if (!isOpen && !dirsRef.current[node.path]) {
        runQuiet(listDir(node.path), 'ui.explorer_list_dir_failed', { path: node.path })
      }
    },
    [listDir]
  )

  const refresh = useCallback(() => {
    const key = rootKeyRef.current
    if (!key) return
    runQuiet(listDir(key), 'ui.explorer_refresh_failed', { path: key })
    for (const dir of expandedRef.current) {
      if (dir !== key) runQuiet(listDir(dir), 'ui.explorer_refresh_failed', { path: dir })
    }
  }, [listDir])

  const collapseAll = useCallback(() => {
    setExpanded(new Set())
  }, [])

  const expandAll = useCallback(() => {
    // Every directory the explorer has listed so far — expanding what is not
    // loaded yet would mean listing the whole project.
    setExpanded(new Set(Object.keys(dirsRef.current)))
  }, [])

  /** Find a node by path in the currently visible tree. */
  const findNode = useCallback(
    (path: string): FileNode | null => {
      const seen = new Set<string>()
      const walk = (nodes: FileNode[]): FileNode | null => {
        for (const n of nodes) {
          if (n.path === path) return n
          if (n.type === 'dir' && !seen.has(n.path)) {
            seen.add(n.path)
            const kids = childrenOf(n)
            if (kids) {
              const hit = walk(kids)
              if (hit) return hit
            }
          }
        }
        return null
      }
      return walk(rootNodes)
    },
    [childrenOf, rootNodes]
  )

  // ── selection ────────────────────────────────────────────────────────────

  const selectAt = useCallback((path: string, mode: SelectMode, rows: TreeRow[]) => {
    setActivePath(path)
    if (mode === 'single') {
      anchorRef.current = path
      setSelected([path])
      return
    }
    if (mode === 'toggle') {
      anchorRef.current = path
      setSelected((prev) => (prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path]))
      return
    }
    // Range: from the anchor to the clicked row, in VISIBLE order.
    const anchor = anchorRef.current
    const next = selectRange(rows, anchor, path)
    anchorRef.current = path
    setSelected(next)
  }, [])

  const selectAll = useCallback((rows: TreeRow[]) => {
    setSelected(rows.map((r) => r.path))
  }, [])

  const clearSelection = useCallback(() => {
    setSelected([])
    setActivePath(null)
    anchorRef.current = null
  }, [])

  // ── clipboard ────────────────────────────────────────────────────────────

  const copySelection = useCallback(() => {
    const paths = selectedRef.current
    if (paths.length === 0) return
    setClipboard({ mode: 'copy', paths })
    pushToast(`Copied ${paths.length} item${paths.length === 1 ? '' : 's'}`, 'info', 1800)
  }, [])

  const cutSelection = useCallback(() => {
    const paths = selectedRef.current
    if (paths.length === 0) return
    setClipboard({ mode: 'cut', paths })
    pushToast(`Cut ${paths.length} item${paths.length === 1 ? '' : 's'}`, 'info', 1800)
  }, [])

  const clearClipboard = useCallback(() => setClipboard(null), [])

  /** The folder a paste targets: the given one, else the selected folder. */
  const pasteTarget = useCallback((target?: string): string => {
    if (target) return target
    const sel = selectedRef.current
    const last = sel[sel.length - 1]
    if (last) {
      const node = findNode(last)
      if (node?.type === 'dir') return node.path
      if (node) return dirOf(node.path)
    }
    return rootKeyRef.current ?? ''
  }, [findNode])

  const paste = useCallback(
    async (target?: string): Promise<number> => {
      const dir = pasteTarget(target)
      if (!dir) return 0
      const clip = clipboard
      let done = 0
      if (clip && clip.paths.length > 0) {
        const taken = new Set((dirsRef.current[dir]?.nodes ?? []).map((n) => n.name.toLowerCase()))
        for (const from of clip.paths) {
          const name = baseName(from)
          try {
            if (clip.mode === 'cut') {
              const to = joinPath(dir, name)
              if (to === from) continue
              await codexa.renameFile(from, to)
              onRenamed?.(from, to)
            } else {
              const to = joinPath(dir, uniqueCopyName(name, taken))
              await codexa.copyFile(from, to)
              const copied = baseName(to).toLowerCase()
              taken.add(copied)
            }
            done++
          } catch (err) {
            swallow(err, 'ui.explorer_paste_failed', { from, dir }, 'warn')
            pushToast(`Couldn't paste ${name}: ${err instanceof Error ? err.message : 'failed'}`, 'error')
          }
        }
        if (clip.mode === 'cut' && done > 0) setClipboard(null)
        await listDir(dir)
        return done
      }
      // Nothing on the explorer's clipboard — try the OS one (files copied in
      // a file manager land here).
      if (typeof codexa.clipboardFiles !== 'function') return 0
      try {
        const paths = await codexa.clipboardFiles()
        if (paths.length === 0) return 0
        const taken = new Set((dirsRef.current[dir]?.nodes ?? []).map((n) => n.name.toLowerCase()))
        for (const from of paths) {
          const name = baseName(from)
          try {
            const to = joinPath(dir, uniqueCopyName(name, taken))
            await codexa.copyFile(from, to)
            taken.add(baseName(to).toLowerCase())
            done++
          } catch (err) {
            swallow(err, 'ui.explorer_paste_failed', { from, dir }, 'warn')
          }
        }
        await listDir(dir)
        if (done > 0) pushToast(`Pasted ${done} file${done === 1 ? '' : 's'}`, 'info')
        return done
      } catch (err) {
        swallow(err, 'ui.explorer_paste_failed', { dir }, 'warn')
        return 0
      }
    },
    [clipboard, listDir, onRenamed, pasteTarget]
  )

  const moveInto = useCallback(
    async (paths: string[], targetDir: string): Promise<number> => {
      if (!targetDir) return 0
      let done = 0
      for (const from of paths) {
        if (from === targetDir) continue
        // A folder cannot be moved into itself or into one of its own children.
        const prefix = from.endsWith('/') ? from : `${from}/`
        if (targetDir.startsWith(prefix)) continue
        const to = joinPath(targetDir, baseName(from))
        if (to === from) continue
        try {
          await codexa.renameFile(from, to)
          onRenamed?.(from, to)
          done++
        } catch (err) {
          swallow(err, 'ui.explorer_move_failed', { from, to }, 'warn')
          pushToast(`Couldn't move ${baseName(from)}: ${err instanceof Error ? err.message : 'failed'}`, 'error')
        }
      }
      if (done > 0) {
        await listDir(targetDir)
        pushToast(`Moved ${done} item${done === 1 ? '' : 's'}`, 'info', 1800)
      }
      return done
    },
    [listDir, onRenamed]
  )

  // ── mutations ────────────────────────────────────────────────────────────

  const defaultParent = useCallback((): string => {
    const sel = selectedRef.current
    const last = sel[sel.length - 1]
    if (last) {
      const node = findNode(last)
      if (node) return node.type === 'dir' ? node.path : dirOf(node.path)
    }
    return rootKeyRef.current ?? ''
  }, [findNode])

  const commitCreate = useCallback(
    async (name: string): Promise<boolean> => {
      if (!pending) return false
      const trimmed = name.trim()
      if (!isValidEntryName(trimmed)) {
        pushExplorerError('That name is not usable — a single name, no path separators.')
        return false
      }
      const full = joinPath(pending.parent, trimmed)
      try {
        if (pending.kind === 'file') {
          await codexa.writeFile(full, '')
        } else {
          await codexa.createDirectory(full)
        }
        await listDir(pending.parent)
        setPending(null)
        if (pending.kind === 'file') onOpenFile(full)
        return true
      } catch (err) {
        pushExplorerError(err instanceof Error ? err.message : `Could not create ${trimmed}`)
        return false
      }
    },
    [listDir, onOpenFile, pending]
  )

  const commitRename = useCallback(
    async (node: FileNode, name: string): Promise<boolean> => {
      const trimmed = name.trim()
      if (!isValidEntryName(trimmed)) {
        pushExplorerError('That name is not usable — a single name, no path separators.')
        return false
      }
      const parent = dirOf(node.path)
      const to = joinPath(parent, trimmed)
      if (to === node.path) return true
      try {
        await codexa.renameFile(node.path, to)
        // The renamed folder's cached listing (if any) is now under the old
        // path — drop it and re-list the parent.
        setDirs((prev) => {
          if (!(node.path in prev)) return prev
          const next = { ...prev }
          delete next[node.path]
          return next
        })
        setExpanded((prev) => {
          if (!prev.has(node.path)) return prev
          const next = new Set(prev)
          next.delete(node.path)
          return next
        })
        await listDir(parent)
        setSelected([to])
        setActivePath(to)
        // The workspace may have this file open — it has to follow the rename,
        // or a later save would RE-CREATE the old path.
        onRenamed?.(node.path, to)
        return true
      } catch (err) {
        pushExplorerError(err instanceof Error ? err.message : `Could not rename ${node.name}`)
        return false
      }
    },
    [listDir, onRenamed]
  )

  const remove = useCallback(
    async (nodes: FileNode[]) => {
      if (nodes.length === 0) return
      const label =
        nodes.length === 1
          ? `"${nodes[0]?.name}"`
          : `${nodes.length} items`
      const extra = nodes.some((n) => n.type === 'dir') ? ' and everything in them' : ''
      if (!window.confirm(`Delete ${label}${extra}? This cannot be undone.`)) return
      const parents = new Set(nodes.map((n) => dirOf(n.path)))
      let done = 0
      for (const node of nodes) {
        try {
          await codexa.deleteFile(node.path)
          setDirs((prev) => {
            if (!(node.path in prev)) return prev
            const next = { ...prev }
            delete next[node.path]
            return next
          })
          done++
        } catch (err) {
          swallow(err, 'ui.explorer_delete_failed', { path: node.path }, 'warn')
          pushToast(`Couldn't delete ${node.name}: ${err instanceof Error ? err.message : 'failed'}`, 'error')
        }
      }
      for (const parent of parents) await listDir(parent)
      if (done > 0) {
        clearSelection()
        pushToast(`Deleted ${done} item${done === 1 ? '' : 's'}`, 'info', 1800)
      }
    },
    [clearSelection, listDir]
  )

  const matchCount = useMemo(() => (filterTree ? countVisibleFiles(filterTree) : 0), [filterTree])

  return {
    rootNodes,
    childrenOf,
    listingOf,
    openFile,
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
    activePath,
    selectAt,
    selectAll,
    clearSelection,
    clipboard,
    copySelection,
    cutSelection,
    clearClipboard,
    paste,
    moveInto,
    pending,
    setPending,
    defaultParent,
    commitCreate,
    commitRename,
    remove,
    rootError,
    loading
  }
}

/** Surface a failure as a toast. */
function pushExplorerError(message: string): void {
  pushToast(message, 'error')
}

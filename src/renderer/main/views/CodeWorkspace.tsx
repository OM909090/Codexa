import { swallow } from '@shared/swallow'
import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import Editor, { DiffEditor, type OnMount } from '@monaco-editor/react'
import { disposeEditorModel, disposeModelAt, editorModelPath, replaceModelText } from '../lib/monacoSetup'
import { cleanBuffer, externalChange, isDirty, saveAction, type FileBuffer } from '../lib/editorBuffers'
import {
  FolderOpen,
  File as FileIcon,
  Folder,
  ChevronRight,
  TerminalSquare,
  Save,
  GitCompare,
  Bot,
  Globe,
  X,
  Plus,
  Loader2,
  PenTool,
  Boxes,
  History,
  RefreshCw
} from 'lucide-react'
import type { FileNode, RevertResult } from '@shared/ipc'
import { parseSessionWorkspace } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { errorText } from '../lib/format'
import { useAgentStream } from '../hooks/useAgentStream'
import { deriveAgentActivity } from '../lib/agentActivity'
import { useStickToBottom } from '../hooks/useStickToBottom'
import { useProviderControls } from '../hooks/useProviderControls'
import { useAgentControl } from '../hooks/useAgentControl'
import { useFileView } from '../hooks/useFileView'
import { FileViewerPane } from './FileViewerPane'
import { WhiteboardPane } from './WhiteboardPane'
import { Composer } from '../components/Composer'
import { MessageList } from '../components/MessageList'
import { useDrillIn } from '../hooks/useDrillIn'
import { useRevert } from '../hooks/useRevert'
import { ArtifactsBar } from '../components/ArtifactsBar'
import { Button } from '../components/Button'
import { pushToast } from '../components/Toast'
import { TerminalPane } from '../components/TerminalPane'
import { BrowserView } from './BrowserView'
import { SwarmPanel } from './swarm/SwarmPanel'
import './CodeWorkspace.css'

interface TreeProps {
  nodes: FileNode[]
  depth: number
  onOpen: (path: string) => void
  activePath: string | null
}

function Tree({ nodes, depth, onOpen, activePath }: TreeProps) {
  return (
    <ul className="cdx-tree" role="group">
      {nodes.map((n) => (
        <TreeNode key={n.path} node={n} depth={depth} onOpen={onOpen} activePath={activePath} />
      ))}
    </ul>
  )
}

function TreeNode({
  node,
  depth,
  onOpen,
  activePath
}: {
  node: FileNode
  depth: number
  onOpen: (path: string) => void
  activePath: string | null
}) {
  const [open, setOpen] = useState(depth < 1)
  const isDir = node.type === 'dir'
  return (
    <li>
      <button
        className={`cdx-tree__row ${activePath === node.path ? 'active' : ''}`}
        style={{ paddingLeft: `${depth * 12 + 8}px` }}
        onClick={() => (isDir ? setOpen((v) => !v) : onOpen(node.path))}
      >
        {isDir ? (
          <ChevronRight size={13} className={`cdx-tree__chev ${open ? 'open' : ''}`} />
        ) : (
          <span className="cdx-tree__spacer" />
        )}
        {isDir ? (
          open ? <FolderOpen size={14} className="cdx-tree__folder" /> : <Folder size={14} className="cdx-tree__folder" />
        ) : (
          <FileIcon size={14} color={fileIconColor(node.name)} />
        )}
        <span className="cdx-tree__name">{node.name}</span>
      </button>
      {isDir && open && node.children && node.children.length > 0 && (
        <Tree nodes={node.children} depth={depth + 1} onOpen={onOpen} activePath={activePath} />
      )}
    </li>
  )
}

export function CodeWorkspace() {
  const { tasks, clear } = useAgentStream('code')
  const provider = useProviderControls()
  const browserCtrl = useAgentControl('code', 'browser')
  const fileCtrl = useFileView('code')
  // The agent's whiteboard (tldraw) surface — reuses the generic agent-control
  // hook (its browser-only special-casing is guarded, so 'whiteboard' just
  // toggles active/close like the file pane).
  const whiteboardCtrl = useAgentControl('code', 'whiteboard')
  const [root, setRoot] = useState<string | null>(null)
  // Mirror of `root`, set in the same place, for callbacks that must see the
  // current project without being re-created (and re-subscribed) on a switch.
  const rootRef = useRef<string | null>(null)
  // Recently-opened project folders (most-recent-first) for the click-to-reimport
  // menu, seeded from persisted settings on mount; `recentsOpen` toggles the
  // sidebar-header dropdown.
  const [recents, setRecents] = useState<string[]>([])
  const [recentsOpen, setRecentsOpen] = useState(false)
  // Guards the one-shot boot auto-reopen so it fires once and never clobbers a
  // project the user has already opened this session.
  const autoOpenedRef = useRef(false)
  // Resizable panel widths (agent panel + file tree), persisted across sessions.
  const [agentW, setAgentW] = useState(() => clampW(Number(localStorage.getItem('cdx.code.agentW')) || 340, 260, 620))
  const [treeW, setTreeW] = useState(() => clampW(Number(localStorage.getItem('cdx.code.treeW')) || 220, 160, 520))
  const [tree, setTree] = useState<FileNode[]>([])
  const [activePath, setActivePath] = useState<string | null>(null)
  const [openFiles, setOpenFiles] = useState<string[]>([])
  const [activeTab, setActiveTab] = useState<'browser' | 'file' | 'diff' | 'files' | 'whiteboard' | 'swarm'>('file')
  // Text the editor was last given for the active file. NOT updated per
  // keystroke (the editor owns the live text; `buffersRef` mirrors it), so it can
  // lag behind what is on screen — see `setDisplayedText`.
  const [content, setContent] = useState('')
  // Live agent-edit diff (before → after) shown in a dedicated tab with native
  // red/green gutters when the agent writes a file.
  const [diff, setDiff] = useState<{ id: number; path: string; before: string; after: string } | null>(null)
  const diffSeqRef = useRef(0)
  // Release a diff's two models once nothing shows it any more. The wrapper is
  // told to KEEP them (see the <DiffEditor>): left to itself it disposes them
  // BEFORE the widget that holds them, which Monaco reports as "TextModel got
  // disposed before DiffEditorWidget model got reset" — an uncaught error, and an
  // error toast, on every switch away from the diff tab. Deferred a tick so the
  // widget of this very commit is gone first.
  useEffect(() => {
    if (!diff) return
    const paths = diffModelPaths(diff.id)
    return () => {
      setTimeout(() => {
        disposeModelAt(paths.original)
        disposeModelAt(paths.modified)
      }, 0)
    }
  }, [diff])
  // Pending write_file calls awaiting their result, keyed by toolId, so we can
  // snapshot "before" at call time (race-free) and show the diff on success.
  const pendingWritesRef = useRef<Map<string, { path: string; before: string; after: string; reread: boolean }>>(new Map())
  // In-flight tool calls that may change files without a write_file (run_command,
  // swarm_*), by toolId — their results trigger a re-check of the open tabs.
  const fsTouchingCallsRef = useRef<Set<string>>(new Set())
  const activePathRef = useRef<string | null>(null)
  // The authoritative open-tab list. Every change goes through `updateOpenFiles`,
  // which writes this ref and the state together, so async code (a file read
  // resolving, an agent event) always sees the CURRENT tabs rather than the ones
  // from whichever render created its closure.
  const openFilesRef = useRef<string[]>([])
  // Set of open paths with unsaved edits — drives per-tab dirty dots and the
  // confirm-on-close guard so background edits aren't silently lost.
  const [dirtyPaths, setDirtyPaths] = useState<Set<string>>(new Set())
  // Derived, not stored: a separate flag could (and did) disagree with the tab's
  // dot after an agent write or a save that raced a keystroke.
  const dirty = activePath !== null && dirtyPaths.has(activePath)
  const [showTerminal, setShowTerminal] = useState(true)
  const fileLang = languageForPath(activePath)
  const diffLang = languageForPath(diff?.path ?? null)
  const codeTasks = tasks.filter((t) => t.workspace === 'code')
  const agentStreamRef = useStickToBottom(codeTasks)
  // The task currently in flight — its live phase is surfaced INSIDE the
  // composer as the input placeholder (e.g. "Responding…"), so it never adds a
  // row that grows the input box height.
  const runningTask = codeTasks.find((t) => t.status === 'running')
  const agentActivity = deriveAgentActivity(runningTask)
  // True while a subagent is drilled into — the drill-in owns the agent column.
  const subOpen = Boolean(useDrillIn('code'))
  // Per-path edit buffers so switching tabs keeps unsaved changes in memory
  // instead of reloading from disk and discarding edits. The buffer is the
  // source of truth for a file's text: the editor's onChange keeps it in sync,
  // and saves write from it. Each also records the disk content it is based on,
  // which is what "unsaved" and save conflicts are judged against (editorBuffers).
  const buffersRef = useRef<Map<string, FileBuffer>>(new Map())
  // The last on-disk change the owner was told about, per path, so a conflict is
  // announced once — not again on every reconcile that sees it.
  const conflictNotedRef = useRef<Map<string, string>>(new Map())
  // Bumped whenever a buffer's base changes (a read, a save, an adopted change,
  // a close), so a disk read that one of those overtook is recognised as STALE
  // and dropped. Without it, a re-check that read the file just before a save
  // landed afterwards and put the pre-save text back on screen.
  const baseEpochRef = useRef<Map<string, number>>(new Map())
  // The mounted Monaco editor (null while another tab covers it). Needed to push
  // external text into the file on screen — see `setDisplayedText`.
  const editorRef = useRef<Parameters<OnMount>[0] | null>(null)
  // True while WE are editing the model (external sync), so onChange does not
  // mistake it for the user typing and mark the file dirty.
  const externalEditRef = useRef(false)
  // Bumped by every open (and by anything that invalidates one in flight), so a
  // slow read that has been overtaken never lands in the editor.
  const openSeqRef = useRef(0)
  // Per-path save chain: a second Ctrl+S while the first write is in flight
  // waits for it, so two writes of one file can never land out of order and
  // leave the older text on disk.
  const saveChainRef = useRef<Map<string, Promise<void>>>(new Map())

  const updateOpenFiles = useCallback((fn: (prev: string[]) => string[]) => {
    const next = fn(openFilesRef.current)
    if (next === openFilesRef.current) return
    openFilesRef.current = next
    setOpenFiles(next)
  }, [])

  // The tab's unsaved dot follows its buffer (see isDirty) — one writer, so the
  // dot, the Save button and the close/switch guards can never disagree.
  const syncDirty = useCallback((path: string) => {
    const dirtyNow = isDirty(buffersRef.current.get(path))
    setDirtyPaths((prev) => {
      if (prev.has(path) === dirtyNow) return prev
      const next = new Set(prev)
      if (dirtyNow) next.add(path)
      else next.delete(path)
      return next
    })
  }, [])

  // Put text that did not come from the keyboard (an agent write, a change on
  // disk, a revert reload) into an open file as ONE undoable step that does not
  // count as a user keystroke — whether or not the file is on screen.
  //
  // It goes through the file's MODEL (replaceModelText), not the editor. The
  // editor is unmounted whenever another tab covers it — always the case for an
  // agent's second write in a run, since the first opens the diff tab — and the
  // old fallback, disposing the model so the next mount rebuilt it from
  // `content`, threw the file's undo history away: an agent's edits could not be
  // undone.
  //
  // `content` is set too for the file on screen: a model that does not exist yet
  // is built from it, and the wrapper compares against it while mounted. (Setting
  // `content` ALONE is not enough — the editor only re-syncs when that prop
  // CHANGES, so an agent writing back the text the file was opened with left the
  // old text on screen over a buffer that said otherwise.)
  const setDisplayedText = useCallback((path: string, text: string) => {
    if (activePathRef.current === path) setContent(text)
    externalEditRef.current = true
    try {
      replaceModelText(path, text)
    } finally {
      externalEditRef.current = false
    }
  }, [])

  // Tell the owner once per distinct change on disk that their edits were kept.
  const noteConflict = useCallback((path: string, onDisk: string) => {
    if (conflictNotedRef.current.get(path) === onDisk) return
    conflictNotedRef.current.set(path, onDisk)
    pushToast(`${basename(path)} changed on disk — your unsaved edits were kept. Saving will ask before overwriting it.`, 'info')
  }, [])

  // Take on a new on-disk version of an open file, or keep the owner's unsaved
  // edits over it (externalChange decides). The single path for every change the
  // editor did not make itself: agent writes, shell commands, other programs.
  const takeDiskVersion = useCallback(
    (path: string, onDisk: string) => {
      const buf = buffersRef.current.get(path)
      const action = buf ? externalChange(buf, onDisk) : 'adopt'
      if (action === 'none') return
      if (action === 'keep') {
        noteConflict(path, onDisk)
        return
      }
      buffersRef.current.set(path, cleanBuffer(onDisk))
      bumpEpoch(baseEpochRef.current, path)
      conflictNotedRef.current.delete(path)
      setDisplayedText(path, onDisk)
      syncDirty(path)
    },
    [noteConflict, setDisplayedText, syncDirty]
  )

  // Re-read open files and take on anything that changed on disk behind the
  // editor's back — a shell command, a generator, another program. Without this
  // a tab kept showing the old text after the agent ran `sed` on it.
  const reconcileWithDisk = useCallback(
    async (paths: readonly string[]) => {
      for (const path of paths) {
        if (!buffersRef.current.has(path)) continue
        const epoch = epochOf(baseEpochRef.current, path)
        let onDisk: string
        try {
          onDisk = await codexa.readFile(path)
        } catch {
          continue // gone or unreadable: leave the tab (and its buffer) alone
        }
        // Closed while the read was in flight, or its project replaced.
        if (!buffersRef.current.has(path) || !openFilesRef.current.includes(path)) continue
        // A save, an agent write or a reopen got there first: this read is stale.
        if (epochOf(baseEpochRef.current, path) !== epoch) continue
        takeDiskVersion(path, onDisk)
      }
    },
    [takeDiskVersion]
  )

  // Coalesce reconcile requests (every command result, every run's end, every
  // tab switch) into one pass, so a burst of them reads each file once.
  const reconcileQueueRef = useRef<Set<string>>(new Set())
  const reconcileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scheduleReconcile = useCallback(
    (paths: Iterable<string>) => {
      for (const p of paths) reconcileQueueRef.current.add(p)
      if (reconcileTimerRef.current) return
      reconcileTimerRef.current = setTimeout(() => {
        reconcileTimerRef.current = null
        const batch = [...reconcileQueueRef.current]
        reconcileQueueRef.current.clear()
        void reconcileWithDisk(batch)
      }, RECONCILE_DEBOUNCE_MS)
    },
    [reconcileWithDisk]
  )
  useEffect(
    () => () => {
      if (reconcileTimerRef.current) clearTimeout(reconcileTimerRef.current)
    },
    []
  )

  // Put a file in the editor. The path and its text change in the SAME render:
  // the editor keeps one Monaco model per path and seeds a new model from the
  // text present when its path first appears, so a render with the new path but
  // the previous file's text would give this file the other file's contents —
  // and an undo history that restores them.
  const showDoc = useCallback(
    (path: string, text: string) => {
      if (activePathRef.current === path) {
        setDisplayedText(path, text)
        return
      }
      activePathRef.current = path
      setActivePath(path)
      setContent(text)
    },
    [setDisplayedText]
  )

  const clearDoc = useCallback(() => {
    activePathRef.current = null
    setActivePath(null)
    setContent('')
  }, [])

  // Re-read the project tree. `quiet` is for background refreshes (after every
  // agent write), which must not toast on each failure; an explicit open or the
  // Refresh button reports it.
  const loadTree = useCallback(async (r: string, quiet: boolean): Promise<void> => {
    try {
      const t = await codexa.getFileTree(r)
      // Another project may have replaced this one while the tree loaded.
      if (rootRef.current === r) setTree(t)
    } catch (err) {
      swallow(err, 'ui.file_tree_failed', {}, 'warn')
      if (!quiet && rootRef.current === r) pushToast(`Couldn't read ${basename(r)}: ${errorText(err, 'unknown error')}`, 'error')
    }
  }, [])

  const refreshTree = useCallback(() => {
    if (!hasBridge || !rootRef.current) return
    void loadTree(rootRef.current, true)
  }, [loadTree])

  // A project switch throws away every open buffer, so ask first when any of
  // them hold unsaved edits. Asked BEFORE the backend switch: once the agent's
  // tools point at the new folder, "cancel" could no longer mean "stay here".
  const confirmDiscardEdits = useCallback((): boolean => {
    let n = 0
    for (const b of buffersRef.current.values()) if (isDirty(b)) n++
    if (n === 0) return true
    return window.confirm(
      `You have unsaved changes in ${n} file${n === 1 ? '' : 's'}. Opening another project discards them. Continue?`
    )
  }, [])

  // Adopt a freshly-opened project root. A new root invalidates every open
  // tab/buffer from the old one — their absolute paths belong to the previous
  // project, and a later save would write into it behind the user's back. Reset
  // the editor state before switching so no stale tab survives the swap, then
  // load the tree. Shared by the picker, recents click, and boot auto-reopen.
  const applyRoot = useCallback(
    async (r: string) => {
      // The same folder again: keep every tab and its edits, just re-read the tree.
      if (r === rootRef.current) {
        await loadTree(r, false)
        return
      }
      for (const p of openFilesRef.current) {
        disposeEditorModel(p)
        bumpEpoch(baseEpochRef.current, p)
      }
      buffersRef.current.clear()
      conflictNotedRef.current.clear()
      reconcileQueueRef.current.clear()
      pendingWritesRef.current.clear()
      openSeqRef.current++ // a read still in flight belongs to the old project
      updateOpenFiles(() => [])
      clearDoc()
      setDirtyPaths(new Set())
      setDiff(null)
      setActiveTab('file')
      rootRef.current = r
      setRoot(r)
      setTree([])
      await loadTree(r, false)
    },
    [loadTree, updateOpenFiles, clearDoc]
  )

  const openProject = useCallback(async () => {
    if (!hasBridge) return
    if (!confirmDiscardEdits()) return
    try {
      const r = await codexa.openProject()
      if (!r) return
      // The backend records the pick in recents; mirror it so the menu has it now.
      setRecents((prev) => [r, ...prev.filter((p) => p !== r)])
      await applyRoot(r)
    } catch (err) {
      console.error('[code] open project failed:', err)
      pushToast(`Failed to open folder: ${errorText(err, 'unknown error')}`, 'error')
    }
  }, [applyRoot, confirmDiscardEdits])

  // Re-open a previously-opened folder by absolute path (a recents click) — no
  // native picker. A folder that's since been removed returns null: surface it
  // and drop it from the local list (the backend prunes the persisted copy).
  const reopenProject = useCallback(
    async (dir: string) => {
      if (!hasBridge) return
      setRecentsOpen(false)
      // Already open: re-selecting it is a refresh, not a reset of every tab.
      if (dir === rootRef.current) {
        await loadTree(dir, false)
        return
      }
      if (!confirmDiscardEdits()) return
      try {
        const r = await codexa.openProjectPath(dir)
        if (!r) {
          setRecents((prev) => prev.filter((p) => p !== dir))
          pushToast('That folder is no longer available', 'error')
          return
        }
        // Float the just-opened folder to the front to match the backend's
        // persisted most-recent-first ordering.
        setRecents((prev) => [r, ...prev.filter((p) => p !== r)])
        await applyRoot(r)
      } catch (err) {
        console.error('[code] reopen project failed:', err)
        pushToast(`Failed to open folder: ${errorText(err, 'unknown error')}`, 'error')
      }
    },
    [applyRoot, confirmDiscardEdits, loadTree]
  )

  // Restore the last-opened project on mount so the code workspace resumes where
  // the user left off, and seed the recents history for click-to-reimport.
  //
  // The auto-open guard lives INSIDE the resolved callback, AFTER the `cancelled`
  // check — NOT at the top of the effect. Under React StrictMode (dev) the effect
  // mounts, is torn down, then mounts again: a top-of-effect `if (autoOpenedRef)
  // return` let the SECOND mount bail before starting any fetch, while the FIRST
  // mount's in-flight fetch resolved into a `cancelled` closure and was discarded
  // — so the restore silently never ran, leaving the explorer empty and the
  // terminal at $HOME on every launch. Starting the fetch on each mount and only
  // committing the guard when we actually apply makes exactly one restore win,
  // whether the effect runs once (production) or twice (StrictMode).
  useEffect(() => {
    if (!hasBridge) return
    let cancelled = false
    void codexa
      .getRecentProjects()
      .then(({ recent, last }) => {
        if (cancelled) return
        setRecents(recent)
        // Commit the once-per-session guard only when we actually apply, so a
        // StrictMode remount (which starts a second fetch) restores exactly once
        // instead of bailing and discarding the first, cancelled fetch.
        if (autoOpenedRef.current) return
        autoOpenedRef.current = true
        // The user already opened a folder while this was loading — never
        // replace it with last session's project.
        if (last && !rootRef.current) void reopenProject(last)
      })
      .catch((err) => swallow(err, 'ui.recents_restore_failed', {}, 'warn'))
    return () => {
      cancelled = true
    }
  }, [reopenProject])

  const openFile = useCallback(
    async (path: string) => {
      const seq = ++openSeqRef.current
      updateOpenFiles((prev) =>
        prev.includes(path) ? prev : capOpenFiles([...prev, path], buffersRef.current, [activePathRef.current, path])
      )
      // Already open with an in-memory buffer → restore it (keeps unsaved edits).
      // Synchronous, so a caller batching other state updates gets no empty frame.
      // Then check disk in the background: the tab may have been changed behind
      // the editor's back while it was not on screen.
      const buffered = buffersRef.current.get(path)
      if (buffered) {
        showDoc(path, buffered.text)
        setActiveTab('file')
        scheduleReconcile([path])
        return
      }
      let text: string
      try {
        text = await codexa.readFile(path)
      } catch (err) {
        // Don't leave a tab (or the editor) on a file we could not read: it
        // would show the previous file's text under this file's name, and a
        // save would write that text here.
        if (!buffersRef.current.has(path)) {
          updateOpenFiles((prev) => prev.filter((p) => p !== path))
          if (activePathRef.current === path) clearDoc()
        }
        pushToast(`Couldn't open ${basename(path)}: ${errorText(err, 'read failed')}`, 'error')
        return
      }
      // Closed (or its project replaced) while the read was in flight: cache
      // nothing — a buffer for a closed tab would be served stale on reopen.
      if (!openFilesRef.current.includes(path)) return
      if (!buffersRef.current.has(path)) {
        buffersRef.current.set(path, cleanBuffer(text))
        bumpEpoch(baseEpochRef.current, path)
      }
      // Overtaken by a newer open: the text is cached for when this tab is
      // picked, but applying it now would replace the file being edited.
      if (seq !== openSeqRef.current) return
      // No model can have survived without a buffer — but never let a stale one
      // win over what was just read from disk.
      if (activePathRef.current !== path) disposeEditorModel(path)
      showDoc(path, buffersRef.current.get(path)?.text ?? text)
      setActiveTab('file')
    },
    [updateOpenFiles, showDoc, clearDoc, scheduleReconcile]
  )

  const closeFile = useCallback(
    (path: string) => {
      // Guard against silent data loss: confirm before discarding unsaved edits.
      if (isDirty(buffersRef.current.get(path))) {
        const ok = window.confirm(`Discard unsaved changes to ${basename(path)}?`)
        if (!ok) return
      }
      buffersRef.current.delete(path)
      bumpEpoch(baseEpochRef.current, path)
      conflictNotedRef.current.delete(path)
      syncDirty(path)
      const remaining = openFilesRef.current.filter((p) => p !== path)
      updateOpenFiles(() => remaining)
      if (activePathRef.current === path) {
        const fallback = remaining[remaining.length - 1] ?? null
        if (fallback && buffersRef.current.has(fallback)) {
          void openFile(fallback) // buffered ⇒ swaps in synchronously
        } else {
          // Nothing buffered to show right away. Empty the editor first so the
          // closed file's text cannot be typed into (or saved) under a new name.
          clearDoc()
          if (fallback) void openFile(fallback)
        }
      }
      // The model (text + undo history) is not needed any more; Monaco detaches
      // it if it is still on screen. A read of this file still in flight sees
      // the tab gone from openFilesRef and drops its result.
      disposeEditorModel(path)
    },
    [openFile, syncDirty, updateOpenFiles, clearDoc]
  )

  // The agent revealing the browser opens (and focuses) the Agent Browser tab;
  // when it finishes, fall back to the active file.
  useEffect(() => {
    if (browserCtrl.active) setActiveTab('browser')
    else setActiveTab((t) => (t === 'browser' ? 'file' : t))
  }, [browserCtrl.active])

  // When the agent opens a file in the viewer, surface it as (and switch to) the
  // Files tab; when it closes, fall back to the file editor.
  useEffect(() => {
    if (fileCtrl.active) setActiveTab('files')
    else setActiveTab((t) => (t === 'files' ? 'file' : t))
  }, [fileCtrl.active])

  // The agent drawing on the whiteboard (tldraw) opens + focuses the Whiteboard
  // tab; when it closes, fall back to the file editor.
  useEffect(() => {
    if (whiteboardCtrl.active) setActiveTab('whiteboard')
    else setActiveTab((t) => (t === 'whiteboard' ? 'file' : t))
  }, [whiteboardCtrl.active])

  // (`activePathRef` is written by showDoc/clearDoc together with the state —
  // syncing it from an effect afterwards could briefly put an older path back.)

  // Resolve an agent-supplied path (relative to the project root) to the
  // absolute path the editor/tree use.
  const resolveAbs = useCallback(
    (p: string): string => {
      if (!p) return p
      if (p.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(p)) return p
      return root ? `${root.replace(/[\\/]$/, '')}/${p}` : p
    },
    [root]
  )

  // After a successful generation revert, resync the editor with the restored
  // files: drop cached buffers (and models) so a reopen reads fresh from disk,
  // close tabs for files that were removed, clear their dirty flags, reload the
  // active file if it changed, and refresh the tree so undone created-files
  // disappear.
  const onReverted = useCallback(
    (res: RevertResult) => {
      const affected = [...res.restored, ...res.deleted].map((rel) => resolveAbs(rel))
      const deletedAbs = new Set(res.deleted.map((rel) => resolveAbs(rel)))
      const active = activePathRef.current
      for (const abs of affected) {
        buffersRef.current.delete(abs)
        bumpEpoch(baseEpochRef.current, abs)
        conflictNotedRef.current.delete(abs)
        // The file on screen is resynced in place below (keeping its undo).
        if (abs !== active) disposeEditorModel(abs)
      }
      if (deletedAbs.size > 0) updateOpenFiles((prev) => prev.filter((p) => !deletedAbs.has(p)))
      setDirtyPaths((prev) => {
        if (affected.length === 0) return prev
        const n = new Set(prev)
        for (const abs of affected) n.delete(abs)
        return n
      })
      if (active && deletedAbs.has(active)) {
        clearDoc()
        disposeEditorModel(active)
      } else if (active && affected.includes(active)) {
        void openFile(active) // buffer dropped above ⇒ re-reads the restored content
      }
      refreshTree()
    },
    [resolveAbs, refreshTree, openFile, updateOpenFiles, clearDoc]
  )
  const { entries: revertState, revert: onRevert } = useRevert('code', onReverted)

  // Live wiring to the code agent's file activity: reveal the file it touches,
  // reload it after a write, show a red/green diff of what changed, and keep the
  // file tree in sync (so agent-created files appear without a manual refresh).
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onAgentEvent((e) => {
      if (!('workspace' in e) || e.workspace !== 'code') return
      // A tool that can change files WITHOUT a write_file call (the shell, a
      // subagent) is remembered by call id, so its result can re-check the open
      // tabs against disk. Bounded like the pending writes: a result that never
      // arrives must not pin its id forever.
      if (e.type === 'tool_call' && (e.name === 'run_command' || e.name.startsWith('swarm_'))) {
        if (fsTouchingCallsRef.current.size >= MAX_PENDING_WRITES) {
          const oldest = fsTouchingCallsRef.current.values().next().value
          if (oldest !== undefined) fsTouchingCallsRef.current.delete(oldest)
        }
        fsTouchingCallsRef.current.add(e.toolId)
        return
      }
      if (e.type === 'tool_result' && fsTouchingCallsRef.current.delete(e.toolId)) {
        scheduleReconcile(openFilesRef.current)
        refreshTree()
        return
      }
      // Snapshot "before" at call time (race-free). write_file carries the full
      // new content in its input; edit_file is a surgical patch, so we re-read
      // the file after it succeeds to compute the real "after".
      if (e.type === 'tool_call' && (e.name === 'write_file' || e.name === 'edit_file') && typeof e.input?.path === 'string') {
        const abs = resolveAbs(e.input.path)
        const before = buffersRef.current.get(abs)?.text ?? ''
        const reread = e.name === 'edit_file'
        const after = !reread && typeof e.input.content === 'string' ? e.input.content : ''
        // BOUNDED. Each entry holds the file's FULL text twice (before + after), and
        // it is only released when the matching `tool_result` arrives — so every
        // write whose result never came (cancelled turn, crashed task, dropped
        // event) pinned two copies of a file in memory for the life of the window.
        // Evicting the oldest is safe: a diff we never got a result for is one we
        // are never going to render.
        if (pendingWritesRef.current.size >= MAX_PENDING_WRITES) {
          const oldest = pendingWritesRef.current.keys().next().value
          if (oldest !== undefined) pendingWritesRef.current.delete(oldest)
        }
        pendingWritesRef.current.set(e.toolId, { path: abs, before, after, reread })
      } else if (e.type === 'tool_result') {
        const pend = pendingWritesRef.current.get(e.toolId)
        if (!pend) return
        pendingWritesRef.current.delete(e.toolId)
        if (e.isError) return
        const apply = (after: string): void => {
          // NEVER clobber unsaved edits: takeDiskVersion keeps them — and keeps
          // their old base, so saving later asks before overwriting the agent's
          // version. Otherwise the agent's text lands as ONE undoable step in the
          // file's model, on screen or not, so Ctrl+Z walks it back. The agent's
          // change is shown as a diff either way.
          if (buffersRef.current.has(pend.path)) {
            takeDiskVersion(pend.path, after)
          } else {
            // Not open: no model can legitimately exist without a buffer.
            disposeEditorModel(pend.path)
            buffersRef.current.set(pend.path, cleanBuffer(after))
          }
          updateOpenFiles((prev) =>
            prev.includes(pend.path)
              ? prev
              : capOpenFiles([...prev, pend.path], buffersRef.current, [activePathRef.current, pend.path])
          )
          if (pend.before !== after) {
            setDiff({ id: ++diffSeqRef.current, path: pend.path, before: pend.before, after })
            setActiveTab('diff')
          }
          refreshTree()
        }
        if (pend.reread) {
          void codexa.readFile(pend.path).then(apply).catch(() => refreshTree())
        } else {
          apply(pend.after)
        }
      } else if (e.type === 'done') {
        // Shell commands, installs and generators create and change files
        // without a write_file call — re-read the tree when the run ends so they
        // appear, and re-check every open tab against disk (the backstop for any
        // tool not tracked above).
        refreshTree()
        scheduleReconcile(openFilesRef.current)
      }
    })
  }, [resolveAbs, refreshTree, takeDiskVersion, scheduleReconcile, updateOpenFiles])

  // Reveal a file the agent is working on (invoked from the tool rows).
  const revealAgentFile = useCallback((p: string) => { void openFile(resolveAbs(p)) }, [openFile, resolveAbs])

  const saveFile = useCallback(async () => {
    const path = activePathRef.current
    if (!path) return
    const prev = saveChainRef.current.get(path) ?? Promise.resolve()
    const run = prev.then(async () => {
      // Read at write time (not click time), so a queued save writes the latest text.
      const buf = buffersRef.current.get(path)
      if (!buf) return // the tab was closed and its edits discarded meanwhile
      const text = buf.text
      // What is on disk NOW decides whether writing would destroy a change made
      // after this buffer was loaded — the agent's write, a shell edit. A save
      // used to write unconditionally, so saving silently reverted the agent's
      // work on the file (see saveAction).
      const epoch = epochOf(baseEpochRef.current, path)
      let onDisk: string | null
      try {
        onDisk = await codexa.readFile(path)
      } catch {
        onDisk = null // gone or unreadable: the write recreates it, or reports why not
      }
      const action = saveAction(buf, onDisk)
      if (action === 'skip') {
        // Nothing unsaved. Pick up whatever changed on disk rather than writing
        // the old text back over it — unless an agent write landed meanwhile.
        if (onDisk !== null && epochOf(baseEpochRef.current, path) === epoch) takeDiskVersion(path, onDisk)
        return
      }
      if (
        action === 'confirm' &&
        !window.confirm(
          `${basename(path)} changed on disk after you started editing it (the agent or another program wrote to it). ` +
            'Overwrite that version with yours?'
        )
      ) {
        pushToast(`Not saved — ${basename(path)} keeps the version on disk, and your edits stay open here`, 'info')
        return
      }
      try {
        await codexa.writeFile(path, text)
      } catch (err) {
        pushToast(`Failed to save ${basename(path)}: ${errorText(err, 'write failed')}`, 'error')
        return
      }
      // Disk now holds `text`: that is the buffer's new base. Anything typed
      // while the write was in flight differs from it, so it stays unsaved.
      const now = buffersRef.current.get(path)
      if (now) buffersRef.current.set(path, { text: now.text, disk: text })
      bumpEpoch(baseEpochRef.current, path)
      conflictNotedRef.current.delete(path)
      syncDirty(path)
      pushToast(`Saved ${basename(path)}`, 'success', 1800)
    })
    saveChainRef.current.set(path, run)
    await run
    if (saveChainRef.current.get(path) === run) saveChainRef.current.delete(path)
  }, [syncDirty, takeDiskVersion])

  // Root element, to tell whether this (always-mounted) view is on screen.
  const viewRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        // The Code view stays mounted (hidden) while another view is shown, so
        // this listener used to save the code file on a Ctrl+S pressed in the
        // dashboard or Settings. Only act while the view is actually visible.
        if (!viewRef.current || viewRef.current.getClientRects().length === 0) return
        e.preventDefault()
        void saveFile()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [saveFile])

  const sendToCode = (text: string, ctx?: { webSearch?: boolean }, attachments?: import('@shared/ipc').ChatAttachment[]) => {
    if (!hasBridge) return
    const finalText = ctx?.webSearch ? `Use web search to answer this: ${text}` : text
    void codexa.sendTaskToWorkspace('code', finalText, attachments).catch(() => pushToast('Failed to send', 'error'))
  }

  // Start a fresh code conversation: creates a new code session (which resets
  // the agent's memory + context-window meter on the backend) and clears the
  // local timeline so the panel starts empty.
  const newCodeChat = useCallback(() => {
    if (!hasBridge) return
    clear()
    void codexa.startNewSession('code').catch(() => pushToast('Failed to start a new chat', 'error'))
  }, [clear])

  // When a fresh code session is created, clear the timeline so old turns don't
  // linger in the new conversation.
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onSessionCreated((id) => {
      if (parseSessionWorkspace(id) === 'code') clear()
    })
  }, [clear])

  // Resume the last ACTIVE code session after a restart (issue 4: every
  // workspace should reopen what the user was working in, not a blank chat).
  // The backend re-registers it (SessionService.restoreActiveSessions); we
  // attach here so useAgentStream('code') rebuilds the timeline via
  // onSessionHistory. Runs once on mount.
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    void codexa.listSessionState().then((s) => {
      if (!alive) return
      const code = s.find((e) => e.workspace === 'code')
      if (code)
        void codexa
          .restoreSession(code.sessionId)
          .catch((err) => swallow(err, 'ui.restore_session_failed', { workspace: 'code' }, 'warn'))
    })
    return () => { alive = false }
  }, [])

  // Persist panel widths whenever they change.
  useEffect(() => { localStorage.setItem('cdx.code.agentW', String(agentW)) }, [agentW])
  useEffect(() => { localStorage.setItem('cdx.code.treeW', String(treeW)) }, [treeW])

  // Active drag-resize teardown, so a mid-drag unmount still removes the global
  // window listeners — onUp only fires on mouseup, which never arrives if the
  // view unmounts (route change) while the mouse button is still held.
  const resizeTeardownRef = useRef<(() => void) | null>(null)

  // Drag-to-resize the agent panel / file tree. Editor takes the remaining space.
  const startResize = useCallback((which: 'agent' | 'tree', e: ReactMouseEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startAgent = agentW
    const startTree = treeW
    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - startX
      if (which === 'agent') setAgentW(clampW(startAgent + dx, 260, 620))
      else setTreeW(clampW(startTree + dx, 160, 520))
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      resizeTeardownRef.current = null
    }
    resizeTeardownRef.current = onUp
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [agentW, treeW])

  // Remove any in-progress drag listeners if the view unmounts mid-drag.
  useEffect(() => () => resizeTeardownRef.current?.(), [])

  return (
    <div
      ref={viewRef}
      className="cdx-code"
      style={{ ['--code-agent-w' as string]: `${agentW}px`, ['--code-tree-w' as string]: `${treeW}px` }}
    >
      <div
        className="cdx-code__rz cdx-code__rz--agent"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize agent panel"
        onMouseDown={(e) => startResize('agent', e)}
      />
      <div
        className="cdx-code__rz cdx-code__rz--tree"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize file tree"
        onMouseDown={(e) => startResize('tree', e)}
      />
      <aside className="cdx-code__sidebar">
        <div className="cdx-code__sidebar-head">
          <span className="cdx-code__sidebar-title">{root ? basename(root) : 'Explorer'}</span>
          <div className="cdx-code__sidebar-actions">
            {recents.length > 0 && (
              <div className="cdx-code__recents-wrap">
                <Button
                  size="xs"
                  variant="ghost"
                  iconOnly
                  onClick={() => setRecentsOpen((v) => !v)}
                  aria-label="Recent projects"
                  aria-expanded={recentsOpen}
                >
                  <History size={14} />
                </Button>
                {recentsOpen && (
                  <>
                    <div className="cdx-code__recents-backdrop" onClick={() => setRecentsOpen(false)} />
                    <div className="cdx-code__recents-menu" role="menu">
                      <span className="cdx-code__recents-label">Recent projects</span>
                      <ul className="cdx-code__recents-list">
                        {recents.map((dir) => (
                          <li key={dir}>
                            <button
                              type="button"
                              role="menuitem"
                              className={`cdx-code__recent ${dir === root ? 'active' : ''}`}
                              onClick={() => void reopenProject(dir)}
                              title={dir}
                            >
                              <FolderOpen size={13} className="cdx-code__recent-ic" />
                              <span className="cdx-code__recent-name">{basename(dir)}</span>
                              <span className="cdx-code__recent-dir">{parentDir(dir)}</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </>
                )}
              </div>
            )}
            {root && (
              <Button
                size="xs"
                variant="ghost"
                iconOnly
                onClick={() => void loadTree(root, false)}
                aria-label="Refresh file tree"
                title="Refresh file tree"
              >
                <RefreshCw size={14} />
              </Button>
            )}
            <Button size="xs" variant="ghost" iconOnly onClick={openProject} aria-label="Open project">
              <FolderOpen size={14} />
            </Button>
          </div>
        </div>
        <div className="cdx-code__tree-scroll">
          {tree.length === 0 ? (
            <div className="cdx-code__empty">
              <FolderOpen size={22} />
              <p>{root ? 'This folder is empty' : 'No project open'}</p>
              <Button size="sm" variant="outline" onClick={openProject}>
                Open folder
              </Button>
              {recents.length > 0 && (
                <div className="cdx-code__recents-empty">
                  <span className="cdx-code__recents-label">Recent</span>
                  <ul className="cdx-code__recents-list">
                    {recents.map((dir) => (
                      <li key={dir}>
                        <button
                          type="button"
                          className="cdx-code__recent"
                          onClick={() => void reopenProject(dir)}
                          title={dir}
                        >
                          <FolderOpen size={13} className="cdx-code__recent-ic" />
                          <span className="cdx-code__recent-name">{basename(dir)}</span>
                          <span className="cdx-code__recent-dir">{parentDir(dir)}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : (
            <Tree nodes={tree} depth={0} onOpen={openFile} activePath={activePath} />
          )}
        </div>
      </aside>

      <main className="cdx-code__main">
        <div className="cdx-code__tabs" role="tablist">
          {openFiles.map((p) => (
            <div
              key={p}
              role="tab"
              tabIndex={0}
              aria-selected={activeTab === 'file' && activePath === p}
              className={`cdx-code__tab ${activeTab === 'file' && activePath === p ? 'active' : ''}`}
              onClick={() => void openFile(p)}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void openFile(p) } }}
            >
              <FileIcon size={12} />
              <span className="cdx-code__tab-name">{basename(p)}</span>
              {dirtyPaths.has(p) && <span className="cdx-code__tab-dirty" aria-label="Unsaved changes" />}
              <button
                className="cdx-code__tab-close"
                onClick={(e) => { e.stopPropagation(); closeFile(p) }}
                aria-label={`Close ${basename(p)}`}
              >
                <X size={11} />
              </button>
            </div>
          ))}
          {browserCtrl.active && (
            <div
              role="tab"
              tabIndex={0}
              aria-selected={activeTab === 'browser'}
              className={`cdx-code__tab cdx-code__tab--browser ${activeTab === 'browser' ? 'active' : ''}`}
              onClick={() => setActiveTab('browser')}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setActiveTab('browser') } }}
            >
              <Globe size={12} />
              <span className="cdx-code__tab-name">Agent Browser</span>
              <button
                className="cdx-code__tab-close"
                onClick={(e) => { e.stopPropagation(); browserCtrl.close() }}
                aria-label="Close Agent Browser"
              >
                <X size={11} />
              </button>
            </div>
          )}
          {fileCtrl.active && fileCtrl.file && (
            <div
              role="tab"
              tabIndex={0}
              aria-selected={activeTab === 'files'}
              className={`cdx-code__tab cdx-code__tab--browser ${activeTab === 'files' ? 'active' : ''}`}
              onClick={() => setActiveTab('files')}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setActiveTab('files') } }}
            >
              <FileIcon size={12} />
              <span className="cdx-code__tab-name">{fileCtrl.file.name}</span>
              <button
                className="cdx-code__tab-close"
                onClick={(e) => { e.stopPropagation(); fileCtrl.close() }}
                aria-label="Close file viewer"
              >
                <X size={11} />
              </button>
            </div>
          )}
          {whiteboardCtrl.active && (
            <div
              role="tab"
              tabIndex={0}
              aria-selected={activeTab === 'whiteboard'}
              className={`cdx-code__tab cdx-code__tab--browser ${activeTab === 'whiteboard' ? 'active' : ''}`}
              onClick={() => setActiveTab('whiteboard')}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setActiveTab('whiteboard') } }}
            >
              <PenTool size={12} />
              <span className="cdx-code__tab-name">Whiteboard</span>
              <button
                className="cdx-code__tab-close"
                onClick={(e) => { e.stopPropagation(); whiteboardCtrl.close() }}
                aria-label="Close whiteboard"
              >
                <X size={11} />
              </button>
            </div>
          )}
          {diff && (
            <div
              role="tab"
              tabIndex={0}
              aria-selected={activeTab === 'diff'}
              className={`cdx-code__tab cdx-code__tab--diff ${activeTab === 'diff' ? 'active' : ''}`}
              onClick={() => setActiveTab('diff')}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setActiveTab('diff') } }}
              title={`Agent changes to ${basename(diff.path)}`}
            >
              <GitCompare size={12} />
              <span className="cdx-code__tab-name">{basename(diff.path)} (diff)</span>
              <button
                className="cdx-code__tab-close"
                onClick={(e) => { e.stopPropagation(); setDiff(null); setActiveTab('file') }}
                aria-label="Close diff"
              >
                <X size={11} />
              </button>
            </div>
          )}
          {/* The swarm lives HERE, not as a top-level view: it operates on the
              directory this workspace has open, so it belongs beside the editor
              rather than in a page of its own with no project context. Permanent
              (never closable) because it is a workspace capability, not an
              artifact the agent opened. */}
          <div
            role="tab"
            tabIndex={0}
            aria-selected={activeTab === 'swarm'}
            className={`cdx-code__tab cdx-code__tab--browser ${activeTab === 'swarm' ? 'active' : ''}`}
            onClick={() => setActiveTab('swarm')}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setActiveTab('swarm') } }}
            title="Swarm — put several agents on this project at once"
          >
            <Boxes size={12} />
            <span className="cdx-code__tab-name">Swarm</span>
          </div>
        </div>

        <div className="cdx-code__editor-head">
          <span className="cdx-code__filename">
            {activeTab === 'browser'
              ? 'Agent Browser'
              : activeTab === 'swarm'
                ? 'Swarm'
                : activeTab === 'diff' && diff
                  ? `${basename(diff.path)} — agent changes`
                  : activePath ? basename(activePath) : 'No file'}
            {activeTab === 'file' && dirty && <span className="cdx-code__dirty" aria-label="Unsaved changes" />}
          </span>
          <div className="cdx-code__editor-actions">
            <Button
              size="xs"
              variant={activeTab === 'browser' ? 'solid' : 'ghost'}
              iconOnly
              aria-label="Agent browser"
              title={browserCtrl.active ? 'Show agent browser' : 'The agent browser opens here when it browses'}
              disabled={!browserCtrl.active}
              onClick={() => setActiveTab('browser')}
            >
              <Globe size={13} />
            </Button>
            <Button
              size="xs"
              variant="ghost"
              leading={<TerminalSquare size={13} />}
              onClick={() => setShowTerminal((v) => !v)}
            >
              Terminal
            </Button>
            <Button size="xs" variant="ghost" leading={<Save size={13} />} disabled={activeTab === 'browser' || !activePath || !dirty} onClick={saveFile}>
              Save
            </Button>
          </div>
        </div>

        <div className="cdx-code__editor">
          {activeTab === 'swarm' ? (
            <SwarmPanel root={root} />
          ) : activeTab === 'browser' ? (
            <BrowserView workspace="code" />
          ) : activeTab === 'files' && fileCtrl.file ? (
            <FileViewerPane file={fileCtrl.file} onClose={fileCtrl.close} workspace="code" />
          ) : activeTab === 'whiteboard' ? (
            <WhiteboardPane workspace="code" prompt={whiteboardCtrl.prompt} onClose={whiteboardCtrl.close} />
          ) : activeTab === 'diff' && diff ? (
            <DiffEditor
              // A new diff is a new widget with its own models (never a swap of
              // models under a live widget); the effect on `diff` releases them.
              key={diff.id}
              originalModelPath={diffModelPaths(diff.id).original}
              modifiedModelPath={diffModelPaths(diff.id).modified}
              keepCurrentOriginalModel
              keepCurrentModifiedModel
              theme="vs-dark"
              language={diffLang}
              original={diff.before}
              modified={diff.after}
              loading={<div className="cdx-code__editor-empty"><Loader2 size={20} className="cdx-spin" /><p>Loading diff…</p></div>}
              options={{
                readOnly: true,
                renderSideBySide: false,
                fontFamily: '"JetBrains Mono", "Fira Code", "SF Mono", Menlo, Consolas, monospace',
                fontSize: 13.5,
                lineHeight: 21,
                minimap: { enabled: false },
                scrollBeyondLastLine: false,
                automaticLayout: true,
                renderWhitespace: 'selection'
              }}
            />
          ) : activePath ? (
            <Editor
              theme="vs-dark"
              // One model per file: its own text, undo stack and view state.
              // With a single shared model, Ctrl+Z after switching tabs undid
              // the switch itself — pouring the previous file's text into this
              // one, where the next save wrote it to disk.
              path={editorModelPath(activePath)}
              // Keep the model when the editor unmounts (another tab covers it):
              // the wrapper otherwise disposes it and rebuilds it from `content`,
              // which dropped every unsaved edit made since the file was opened.
              // Models are released explicitly instead (close, eviction, project
              // switch, external change).
              keepCurrentModel
              language={fileLang}
              value={content}
              loading={<div className="cdx-code__editor-empty"><Loader2 size={20} className="cdx-spin" /><p>Loading editor…</p></div>}
              onMount={(ed) => {
                editorRef.current = ed
                ed.onDidDispose(() => {
                  if (editorRef.current === ed) editorRef.current = null
                })
              }}
              onChange={(v) => {
                // Our own sync edits are not the user typing.
                if (externalEditRef.current || !activePath) return
                // Keep the buffer's base: unsaved is judged against it, so undoing
                // back to the saved text clears the dot again. No buffer means the
                // base is unknown, which counts as unsaved.
                const prev = buffersRef.current.get(activePath)
                buffersRef.current.set(activePath, { text: v ?? '', disk: prev ? prev.disk : null })
                syncDirty(activePath)
              }}
              options={{
                fontFamily: '"JetBrains Mono", "Fira Code", "SF Mono", Menlo, Consolas, monospace',
                fontLigatures: true,
                fontSize: 13.5,
                lineHeight: 21,
                letterSpacing: 0.3,
                minimap: { enabled: true, scale: 1, renderCharacters: false },
                smoothScrolling: true,
                cursorBlinking: 'smooth',
                cursorSmoothCaretAnimation: 'on',
                scrollBeyondLastLine: false,
                automaticLayout: true,
                tabSize: 2,
                detectIndentation: true,
                renderWhitespace: 'selection',
                renderLineHighlight: 'all',
                roundedSelection: true,
                guides: { indentation: true, bracketPairs: true },
                bracketPairColorization: { enabled: true },
                padding: { top: 14, bottom: 14 },
                scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 }
              }}
            />
          ) : (
            <div className="cdx-code__editor-empty">
              <FileIcon size={26} />
              <p>Select a file to edit</p>
            </div>
          )}
        </div>

        {/* Kept mounted (just hidden) while toggled off: unmounting would run
            TerminalPane's cleanup effect and kill the backend PTY, silently
            terminating whatever's running in it (a dev server, `npm install`)
            just because the user hid the panel. */}
        <div className="cdx-code__terminal" style={showTerminal ? undefined : { display: 'none' }}>
          <TerminalPane cwd={root ?? undefined} />
        </div>

        <footer className="cdx-code__statusbar">
          <span className="cdx-code__status-item">{fileLang}</span>
          <span className="cdx-code__status-spacer" />
          <span className="cdx-code__status-item">{root ? basename(root) : 'no workspace'}</span>
        </footer>
      </main>

      <aside className="cdx-code__agent">
        <header className="cdx-code__agent-head">
          <Bot size={14} />
          <span>Agent</span>
          <span className="cdx-code__agent-head-spacer" />
          <button
            type="button"
            className="cdx-code__agent-newchat"
            onClick={newCodeChat}
            aria-label="New chat"
            title="New chat — reset the code agent's context"
          >
            <Plus size={14} />
          </button>
        </header>
        <div className="cdx-code__agent-stream" ref={agentStreamRef}>
          {codeTasks.length === 0 ? (
            <p className="cdx-code__agent-empty">Ask the agent to work on your code.</p>
          ) : (
            <MessageList tasks={codeTasks} onOpenFile={revealAgentFile} revertState={revertState} onRevert={onRevert} />
          )}
        </div>
        {/* Suppressed while drilled into a subagent — its session owns the whole
            column and carries its own scoped composer (avoids a double input). */}
        {!subOpen && (
          <>
            <ArtifactsBar scope="code" />
            <div className="cdx-code__agent-composer">
              <Composer
                onSend={(t, ctx, atts) => sendToCode(t, ctx, atts)}
                placeholder="Ask the code agent…"
                compact
                workspace="code"
                onBrowser={browserCtrl.open}
                onWhiteboard={whiteboardCtrl.open}
                busy={codeTasks.some((t) => t.status === 'running')}
                onCancel={() => {
                  // Only the shown session's running work (codeTasks is scoped
                  // to it); other Code sessions keep running.
                  const running = codeTasks.filter((t) => t.status === 'running').map((t) => t.taskId)
                  void Promise.all(running.map((id) => codexa.cancelTask(id))).catch(() =>
                    pushToast('Failed to stop the task', 'error')
                  )
                }}
                models={provider.models}
                activeModel={provider.activeModel}
                onModelChange={provider.setModel}
                effort={provider.effort}
                onEffortChange={provider.setEffort}
                supportsReasoning={provider.supportsReasoning}
                efforts={provider.efforts}
                activity={agentActivity}
              />
            </div>
          </>
        )}
      </aside>
    </div>
  )
}

// Parent directory of a path (the segment before the basename), shown dimmed
// under each recents entry so two same-named folders are distinguishable.
function parentDir(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, '')
  const cut = trimmed.search(/[\\/][^\\/]*$/)
  return cut > 0 ? trimmed.slice(0, cut) : ''
}

function basename(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? p
}

/** A distinct icon tint per file type so the tree scans quickly (VS Code-ish). */
function fileIconColor(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = {
    ts: '#3178c6', tsx: '#3178c6',
    js: '#f1e05a', jsx: '#f1e05a', mjs: '#f1e05a', cjs: '#f1e05a',
    json: '#cbcb41',
    css: '#563d7c', scss: '#c6538c', less: '#1d365d',
    html: '#e34c26',
    md: '#519aba', mdx: '#519aba',
    py: '#3572A5',
    rs: '#dea584',
    go: '#00ADD8',
    sh: '#89e051', bash: '#89e051',
    yml: '#cb171e', yaml: '#cb171e',
    toml: '#9c4221',
    png: '#a074c4', jpg: '#a074c4', jpeg: '#a074c4', gif: '#a074c4', svg: '#ffb13b', webp: '#a074c4',
    lock: '#8b949e'
  }
  return map[ext] ?? '#8b949e'
}

/** Clamp a panel width to sane min/max bounds. */
function clampW(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min
  return Math.max(min, Math.min(max, v))
}

/** Open editor tabs retained. */
const MAX_OPEN_FILES = 40
/** Coalescing window for re-checking open tabs against disk (see scheduleReconcile). */
const RECONCILE_DEBOUNCE_MS = 150
/** A path's buffer-base epoch (see baseEpochRef in CodeWorkspace). */
function epochOf(epochs: Map<string, number>, path: string): number {
  return epochs.get(path) ?? 0
}
function bumpEpoch(epochs: Map<string, number>, path: string): void {
  epochs.set(path, epochOf(epochs, path) + 1)
}
/** Monaco model URIs for one agent-diff's two sides (see the diff tab). */
function diffModelPaths(id: number): { original: string; modified: string } {
  return { original: `inmemory://codexa-diff/${id}/original`, modified: `inmemory://codexa-diff/${id}/modified` }
}
/** Pending agent writes retained (each holds a file's full text twice). */
const MAX_PENDING_WRITES = 40

/**
 * Cap the open-tab list, dropping the OLDEST tabs and releasing their buffers.
 *
 * Neither the tab list nor `buffersRef` was bounded, and the agent adds a tab for
 * every file it writes — so a long run could open hundreds of tabs and hold every
 * one of those files' contents in memory for the life of the window.
 *
 * Two things are never dropped: a tab with UNSAVED edits (losing the user's work
 * to reclaim memory is not a trade worth making) and the ACTIVE tab. If every tab
 * is protected the list simply exceeds the cap, which is the correct outcome.
 */
function capOpenFiles(
  paths: string[],
  buffers: Map<string, FileBuffer>,
  // The tab on screen and the one being opened: dropping the new tab would
  // leave the editor showing a file with no tab (and no buffer to save from).
  keep: ReadonlyArray<string | null>
): string[] {
  if (paths.length <= MAX_OPEN_FILES) return paths
  let excess = paths.length - MAX_OPEN_FILES
  const out: string[] = []
  for (const p of paths) {
    const protectedTab = keep.includes(p) || isDirty(buffers.get(p))
    if (excess > 0 && !protectedTab) {
      excess--
      // Release the cached contents (and editor model) with the tab; reopening
      // re-reads from disk.
      buffers.delete(p)
      disposeEditorModel(p)
      continue
    }
    out.push(p)
  }
  return out
}

/** Map a file path's extension to a Monaco language id. NOT a React hook — the
 *  previous `useLanguage` name tripped the rules-of-hooks linter and misled
 *  readers into thinking it had hook semantics. */
function languageForPath(path: string | null): string {
  if (!path) return 'plaintext'
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    json: 'json',
    css: 'css',
    html: 'html',
    md: 'markdown',
    py: 'python',
    rs: 'rust',
    go: 'go',
    sh: 'shell',
    yml: 'yaml',
    yaml: 'yaml'
  }
  return map[ext] ?? 'plaintext'
}

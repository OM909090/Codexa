import { swallow } from '@shared/swallow'
import { splitWaves, BATCH_READ_CONCURRENCY } from '@shared/batchRead'
import { languageForPath, mediaKindForPath } from '@shared/fileKind'
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import Editor, { type OnMount } from '@monaco-editor/react'
import { DiffPane } from './code/DiffPane'
import { ChangeReview } from './code/ChangeReview'
import { disposeEditorModel, editorModelPath, replaceModelText, watchWorkspaceProblems } from '../lib/monacoSetup'
import { cleanBuffer, externalChange, isDirty, saveAction, type FileBuffer } from '../lib/editorBuffers'
import {
  FolderOpen,
  File as FileIcon,
  TerminalSquare,
  Save,
  GitCompare,
  GitBranch,
  Bot,
  Globe,
  X,
  Plus,
  Loader2,
  PenTool,
  History,
  Users,
  FilePlus,
  FolderPlus,
  RefreshCw,
  Eye,
  Files,
  Search,
  ChevronRight,
  XCircle,
  AlertTriangle,
  ArrowLeft
} from 'lucide-react'
import type { ChatAttachment, RevertResult, SessionEntry } from '@shared/ipc'
import type { GitAheadBehind, GitBranches, GitWorktreeInfo } from '@shared/gitTypes'
import type { CodeExecMode } from '@shared/team'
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
import { Explorer, type ExplorerHandle } from '../components/Explorer/Explorer'
import { MediaPreview } from '../components/MediaPreview'
import { BackgroundCommandsStrip } from '../components/BackgroundCommands'
import { WhiteboardPane } from './WhiteboardPane'
import { Composer } from '../components/Composer'
import { MessageList } from '../components/MessageList'
import { useRevert } from '../hooks/useRevert'
import { ArtifactsBar } from '../components/ArtifactsBar'
import { Button } from '../components/Button'
import { pushToast } from '../components/Toast'
import { BrowserView } from './BrowserView'
import { GitWorkspace } from './git/GitWorkspace'
import { AgentTerritory } from './team/AgentTerritory'
import { SubagentFocusSwitch } from './team/SubagentDrillIn'
import { useTeams } from '../lib/teamStore'
import { LayoutMenu } from './code/LayoutMenu'
import { FileTypeIcon } from '../components/FileTypeIcon'
import {
  AgentSidePanel,
  DevicesSidePanel,
  ExtensionsSidePanel,
  ProblemsSidePanel
} from './code/SidePanels'
import { GlobalSearchPanel } from './code/GlobalSearchPanel'
import { BottomWorkbenchDock, type BottomDockTab, type DiagnosticProblem } from './code/BottomWorkbenchDock'
import { hasPersistedWorkspaceLayout, readWorkspaceState, writeWorkspaceState } from '../lib/workspacePersistence'
import { confirmDialog } from '../lib/confirmDialog'
import { safeSetJson } from '../lib/safeStorage'
import { layoutForPreset, type SidebarView, type WorkspaceLayoutPreset, type WorkspaceStateV1 } from '@shared/workspaceState'
import {
  clampW,
  parentDir,
  basename,
  epochOf,
  bumpEpoch,
  RECONCILE_DEBOUNCE_MS,
  MAX_PENDING_WRITES,
  MAX_PENDING_WRITE_BYTES,
  MAX_TASK_ROOTS,
  totalPendingWriteBytes,
  evictOldestPendingWrite,
  dropOldestPendingWriteText,
  type PendingWrite
} from './code/helpers'
import { capOpenFiles } from './code/capOpenFiles'
import './CodeWorkspace.css'

export function CodeWorkspace() {
  const { tasks, clear, turnOffset, shownSessionId } = useAgentStream('code')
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
  // Git target state for the composer picker — branches and registered
  // worktrees of the open repo, plus ahead/behind for the badge. Refreshed
  // whenever the root changes or a git action completes.
  const [gitBranches, setGitBranches] = useState<GitBranches | null>(null)
  const [gitWorktrees, setGitWorktrees] = useState<GitWorktreeInfo[] | null>(null)
  const [gitAheadBehind, setGitAheadBehind] = useState<GitAheadBehind>({ branch: '', upstream: '', ahead: 0, behind: 0, isRepo: false })
  const [gitLoading, setGitLoading] = useState(false)
  const [gitBusy, setGitBusy] = useState(false)
  const gitLoadSeqRef = useRef(0)
  // Recently-opened project folders (most-recent-first), seeded from persisted
  // settings on mount. They are listed in the explorer's Actions menu (and in
  // its empty state) — the sidebar header stays free of extra controls.
  const [recents, setRecents] = useState<string[]>([])
  // The past CODE sessions, shown in the agent panel's session list — each with
  // a Migrate action (summarise that session into the working session).
  const [sessionsOpen, setSessionsOpen] = useState(false)
  const [codeSessions, setCodeSessions] = useState<SessionEntry[]>([])
  const [migrating, setMigrating] = useState<string | null>(null)
  // Guards the one-shot boot auto-reopen so it fires once and never clobbers a
  // project the user has already opened this session.
  const autoOpenedRef = useRef(false)
  // Resizable panel widths (agent panel + file tree), persisted across sessions.
  // Defaults until a project is adopted (applyRoot applies the persisted
  // per-project layout). The old window-wide keys are migrated inside the
  // persistence layer on first read.
  const [agentW, setAgentW] = useState(340)
  const [treeW, setTreeW] = useState(220)
  // Which view the left pane shows — Explorer by default; restored from the
  // workspace document on project open. Widened locally with 'territory' for the Activity Bar.
  const [sidebarView, setSidebarView] = useState<SidebarView | 'territory'>('explorer')
  // Which primary areas are visible (rail / sidebar / agent / terminal) and
  // which layout preset was last picked — restored from the workspace document.
  const [railVisible, setRailVisible] = useState(false)
  const [sidebarVisible, setSidebarVisible] = useState(true)
  const [agentVisible, setAgentVisible] = useState(true)
  const [layoutPreset, setLayoutPreset] = useState<WorkspaceLayoutPreset>('default')
  // Unified bottom workbench dock (Terminal / Problems / Output)
  const [bottomTab, setBottomTab] = useState<BottomDockTab>('terminal')
  const [bottomMaximized, setBottomMaximized] = useState(false)
  // Live Monaco cursor position for the Status Bar
  const [cursorPos, setCursorPos] = useState<{ line: number; col: number }>({ line: 1, col: 1 })
  // Live Monaco diagnostics for the Status Bar + Problems dock tab
  const [problems, setProblems] = useState<DiagnosticProblem[]>([])
  // Editor container width — auto-hides Monaco minimap when narrow (< 760px)
  const editorWrapRef = useRef<HTMLDivElement>(null)
  const [editorWidth, setEditorWidth] = useState(960)
  // The persisted document for the currently-open project; re-read on every
  // applyRoot. Held in a ref so the save effect can mutate it without
  // re-rendering.
  const wsStateRef = useRef<WorkspaceStateV1 | null>(null)
  /** Global default layout applied only to projects with no saved document; set on mount from settings. */
  const defaultLayoutRef = useRef<'default' | 'developer' | 'agent'>('default')
  // Debounce timer for batched persists of the workspace document.
  const wsSaveRef = useRef<number | null>(null)
  // The persisted document is only written when it CHANGES — the first write
  // right after applyRoot would otherwise clobber the migrated document
  // before the restore effect runs.
  const wsDirtyRef = useRef(false)
  // The explorer owns the tree itself (it lists a folder when it is opened).
  // This token is the ONLY handle the workspace has on it: bumping it makes the
  // explorer re-list the project and every open folder.
  const [treeToken, setTreeToken] = useState(0)
  const explorerRef = useRef<ExplorerHandle>(null)
  const [activePath, setActivePath] = useState<string | null>(null)
  const [openFiles, setOpenFiles] = useState<string[]>([])
  const [activeTab, setActiveTab] = useState<'browser' | 'file' | 'diff' | 'files' | 'whiteboard' | 'git' | 'territory'>('file')
  const [gitStatus, setGitStatus] = useState<{ isRepo: boolean; branch: string; clean: boolean; files: Array<{ path: string; status: 'modified' | 'added' | 'deleted' | 'untracked' | 'renamed'; staged: boolean }> } | null>(null)
  // Agent Territory: the subagent teams of this project. The tab appears once a team
  // exists here, and a launch card's "open territory" event selects the team.
  const allTeams = useTeams()
  const codeTeams = useMemo(() => allTeams.filter((t) => t.workspace === 'code'), [allTeams])
  const codeTeamCount = codeTeams.length
  const [territoryTeamId, setTerritoryTeamId] = useState<string | undefined>(undefined)
  useEffect(() => {
    const onOpen = (e: Event): void => {
      const detail = (e as CustomEvent<{ teamId?: string; workspace?: string }>).detail
      if (detail?.workspace !== 'code') return
      setTerritoryTeamId(detail.teamId)
      setActiveTab('territory')
    }
    window.addEventListener('codexa:open-territory', onOpen)
    return () => window.removeEventListener('codexa:open-territory', onOpen)
  }, [])

  // Text the editor was last given for the active file. NOT updated per
  // keystroke (the editor owns the live text; `buffersRef` mirrors it), so it can
  // lag behind what is on screen — see `setDisplayedText`.
  const [content, setContent] = useState('')
  // Live agent-edit diff (before → after) shown in a dedicated tab with native
  // red/green gutters when the agent writes a file.
  const [diff, setDiff] = useState<{ id: number; path: string; before: string; after: string } | null>(null)
  const diffSeqRef = useRef(0)
  // Pending write_file calls awaiting their result, keyed by toolId, so we can
  // snapshot "before" at call time (race-free) and show the diff on success.
  const pendingWritesRef = useRef<Map<string, PendingWrite>>(new Map())
  // In-flight tool calls that may change files without a write_file (run_command,
  // delegated agent tools), by toolId — their results trigger a re-check of the open tabs.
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
  const dirtyCount = dirtyPaths.size
  const [showTerminal, setShowTerminal] = useState(true)
  // Problems count from Monaco's language services — feeds Status Bar + Bottom Dock.
  const [, setProblemsCount] = useState(0)
  useEffect(() => {
    const handle = watchWorkspaceProblems()
    const sync = (): void => {
      const snap = handle.snapshot()
      const mapped: DiagnosticProblem[] = snap.map((item) => ({
        path: item.path,
        line: item.line,
        col: item.column,
        severity: item.severity === 'error' ? 'error' : item.severity === 'warning' ? 'warning' : 'info',
        message: item.message,
        ...(item.source ? { source: item.source } : {})
      }))
      setProblems(mapped)
      setProblemsCount(mapped.length)
    }
    const unsub = handle.subscribe(sync)
    return () => {
      unsub()
      handle.dispose()
    }
  }, [])
  const errorCount = useMemo(() => problems.filter((item) => item.severity === 'error').length, [problems])
  const warningCount = useMemo(() => problems.filter((item) => item.severity === 'warning').length, [problems])

  useEffect(() => {
    const el = editorWrapRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width
      if (typeof w === 'number' && w > 0) setEditorWidth(w)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Narrow widths: the sidebar / agent are overlay drawers over the editor
  // (see CodeWorkspace.css). Escape closes the topmost open drawer — agent
  // first at <=860px, sidebar at <=1200px. Above those widths this does
  // nothing, so desktop behaviour is unchanged.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (window.innerWidth <= 860 && agentVisible) setAgentVisible(false)
      else if (window.innerWidth <= 1200 && sidebarVisible) setSidebarVisible(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [sidebarVisible, agentVisible])

  const gitStatusMap = useMemo<Record<string, string>>(() => {
    if (!gitStatus?.isRepo || !gitStatus.files.length) return {}
    const map: Record<string, string> = {}
    for (const f of gitStatus.files) {
      map[f.path] =
        f.status === 'modified'
          ? 'M'
          : f.status === 'added'
            ? 'A'
            : f.status === 'deleted'
              ? 'D'
              : f.status === 'renamed'
                ? 'R'
                : 'U'
    }
    return map
  }, [gitStatus])

  const [showReview, setShowReview] = useState(false)
  const fileLang = languageForPath(activePath)
  const minimapEnabled = fileLang !== 'markdown' && editorWidth >= 760
  const diffLang = languageForPath(diff?.path ?? null)
  // A media file (image/video/audio) previews instead of opening as text.
  const mediaKind = mediaKindForPath(activePath)
  // useMemo: tasks is a fresh array reference only when it changes, so this
  // re-derives only then — MessageList's memo is not defeated by a new array.
  const codeTasks = useMemo(() => tasks.filter((t) => t.workspace === 'code'), [tasks])
  const agentStreamRef = useStickToBottom(codeTasks, shownSessionId)
  // The task currently in flight — its live phase is surfaced INSIDE the
  // composer as the input placeholder (e.g. "Responding…"), so it never adds a
  // row that grows the input box height.
  const runningTask = useMemo(() => codeTasks.find((t) => t.status === 'running'), [codeTasks])
  const agentActivity = useMemo(() => deriveAgentActivity(runningTask), [runningTask])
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
  //
  // Batched through the SHARED batch contract (waves of 6, the same bound the
  // backend `read_file(paths)` uses): the old version awaited one IPC round-trip
  // per file, so re-checking 20 tabs cost 20 sequential main-process reads.
  const reconcileWithDisk = useCallback(
    async (paths: readonly string[]) => {
      const wanted = paths.filter((p) => buffersRef.current.has(p))
      if (wanted.length === 0) return
      const epochs = new Map<string, number>()
      for (const p of wanted) epochs.set(p, epochOf(baseEpochRef.current, p))
      for (const wave of splitWaves(wanted, BATCH_READ_CONCURRENCY)) {
        const results = await Promise.all(
          wave.map(async (path) => {
            try {
              return { path, onDisk: await codexa.readFile(path) } as const
            } catch {
              return { path, onDisk: null } as const
            }
          })
        )
        for (const { path, onDisk } of results) {
          // Gone or unreadable: leave the tab (and its buffer) alone.
          if (onDisk === null) continue
          // Closed while the read was in flight, or its project replaced.
          if (!buffersRef.current.has(path) || !openFilesRef.current.includes(path)) continue
          // A save, an agent write or a reopen got there first: this read is stale.
          if (epochOf(baseEpochRef.current, path) !== epochs.get(path)) continue
          takeDiskVersion(path, onDisk)
        }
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
        void reconcileWithDisk(batch).catch((err) => swallow(err, 'ui.reconcile_disk_failed', {}, 'warn'))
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

  // Throttle git:status to at most once per 1500ms — loadGitStatus is called
  // on EVERY tree refresh (which happens on every agent file write) and every
  // agent event, so without a throttle it alone can exceed the git:status
  // rate budget and lock the renderer out entirely (the IpcGuard lockout is
  // per-window and cascades into file:list-dir and background:list too).
  const gitStatusThrottleRef = useRef<number | null>(null)
  const loadGitStatus = useCallback((): void => {
    if (!hasBridge || !rootRef.current || typeof codexa.gitStatus !== 'function') return
    if (gitStatusThrottleRef.current !== null) return
    gitStatusThrottleRef.current = window.setTimeout(() => {
      gitStatusThrottleRef.current = null
      void codexa
        .gitStatus(rootRef.current!)
        .then((res) => setGitStatus(res))
        .catch(() => {
          // not a git repo or git unavailable
        })
    }, 1500)
  }, [])

  // Re-read the project tree. `quiet` is for background refreshes (after every
  // agent write), which must not toast on each failure; an explicit open or the
  // Refresh button reports it.
  // Ask the explorer to re-list the project. The explorer owns the tree now,
  // so this is a token bump rather than a fetch here.
  const refreshTree = useCallback(() => {
    if (!hasBridge || !rootRef.current) return
    setTreeToken((v) => v + 1)
    loadGitStatus()
  }, [loadGitStatus])




  // ── Workspace-state persistence ──────────────────────────────────────────
  // Read the document for `r` (migrating any legacy fragment once) and adopt
  // its layout. Returns the applied document so applyRoot can restore tabs.
  const loadWorkspaceState = useCallback((r: string): WorkspaceStateV1 => {
    const doc = readWorkspaceState(r)
    wsStateRef.current = doc
    wsDirtyRef.current = false
    // A fresh document (v0/legacy/empty) has never had a layout chosen — honour
    // the global default from CodeWorkspaceSettings. Per-project documents
    // restore their own layout instead.
    if (doc.layout.preset === 'default' && !hasPersistedWorkspaceLayout(r)) {
      const def = defaultLayoutRef.current
      if (def !== 'default') doc.layout = layoutForPreset(def)
    }
    setAgentW(doc.layout.agentWidth)
    setTreeW(doc.layout.sidebarWidth)
    setSidebarView(doc.layout.panels.sidebarView)
    const p = doc.layout.panels
    setRailVisible(p.rail)
    setSidebarVisible(p.sidebar)
    setAgentVisible(p.agent)
    setShowTerminal(p.terminal)
    setLayoutPreset(doc.layout.preset)
    return doc
  }, [])
  // Batched, debounced write. Always starts from the current document so a
  // burst of keystrokes/agent events coalesces into one localStorage write.
  const persistWorkspaceState = useCallback((mutate: (doc: WorkspaceStateV1) => void) => {
    const doc = wsStateRef.current
    if (!doc) return
    try {
      mutate(doc)
    } catch (err) {
      swallow(err, 'ui.workspace_state_mutate_failed', {}, 'warn')
      return
    }
    wsDirtyRef.current = true
    if (wsSaveRef.current !== null) window.clearTimeout(wsSaveRef.current)
    wsSaveRef.current = window.setTimeout(() => {
      wsSaveRef.current = null
      if (!wsDirtyRef.current) return
      wsDirtyRef.current = false
      if (!wsStateRef.current) return
      wsStateRef.current.updatedAt = Date.now()
      writeWorkspaceState(wsStateRef.current)
    }, 150)
  }, [])
  // Apply a saved layout preset (Developer / Agent / Default) across the
  // whole view: panels, widths, sidebar view. Unknown presets fall back to
  // 'default'. The document is the source — the effect above writes it.
  const applyLayoutPreset = useCallback((preset: WorkspaceLayoutPreset) => {
    setLayoutPreset(preset)
    persistWorkspaceState((doc) => {
      doc.layout.preset = preset
      const applied = layoutForPreset(preset)
      doc.layout.agentWidth = applied.agentWidth
      doc.layout.sidebarWidth = applied.sidebarWidth
      doc.layout.terminalHeight = applied.terminalHeight
      doc.layout.panels = { ...doc.layout.panels, ...applied.panels }
    })
    setAgentW(layoutForPreset(preset).agentWidth)
    setTreeW(layoutForPreset(preset).sidebarWidth)
    setSidebarVisible(layoutForPreset(preset).panels.sidebar)
    setRailVisible(layoutForPreset(preset).panels.rail)
    setAgentVisible(layoutForPreset(preset).panels.agent)
    setShowTerminal(layoutForPreset(preset).panels.terminal)
    setSidebarView(layoutForPreset(preset).panels.sidebarView)
  }, [persistWorkspaceState])
  // A project switch throws away every open buffer, so ask first when any of
  // them hold unsaved edits. Asked BEFORE the backend switch: once the agent's
  // tools point at the new folder, "cancel" could no longer mean "stay here".
  const confirmDiscardEdits = useCallback(async (): Promise<boolean> => {
    let n = 0
    for (const b of buffersRef.current.values()) if (isDirty(b)) n++
    if (n === 0) return true
    return confirmDialog({
      title: 'Discard unsaved changes?',
      message: `You have unsaved changes in ${n} file${n === 1 ? '' : 's'}. Opening another project discards them. Continue?`,
      confirmLabel: 'Discard & continue',
      danger: true
    })
  }, [])

  // Document awaiting tab restoration after a project switch — opened by the
  // effect below once `openFile` is declared.
  const [restoredDoc, setRestoredDoc] = useState<WorkspaceStateV1 | null>(null)
  // Adopt a freshly-opened project root. A new root invalidates every open
  // tab/buffer from the old one — their absolute paths belong to the previous
  // project, and a later save would write into it behind the user's back. Reset
  // the editor state before switching so no stale tab survives the swap, then
  // load the tree. Shared by the picker, recents click, and boot auto-reopen.
  const applyRoot = useCallback(
    async (r: string) => {
      // The same folder again: keep every tab and its edits, just re-read the tree.
      if (r === rootRef.current) {
        refreshTree()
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
      // Restore the layout persisted last time this project was opened — but
      // tabs are opened by an effect AFTER openFile exists (declaration order),
      // so this just hands the document off through a state slot.
      const doc = loadWorkspaceState(r)
      setRestoredDoc(doc)
      // The explorer re-lists on its own when the root changes.
      refreshTree()
    },
    [refreshTree, updateOpenFiles, clearDoc, loadWorkspaceState]
  )

  /** Reload branches, worktrees and ahead/behind for `r` (defaults to the open root). */
  const refreshGitState = useCallback(async (r?: string | null) => {
    const target = r ?? rootRef.current
    if (!hasBridge || !target) {
      setGitBranches(null)
      setGitWorktrees(null)
      setGitAheadBehind({ branch: '', upstream: '', ahead: 0, behind: 0, isRepo: false })
      return
    }
    const seq = ++gitLoadSeqRef.current
    setGitLoading(true)
    try {
      const [br, wt, ab] = await Promise.all([
        codexa.gitRepoBranches(target).catch((): GitBranches => ({ local: [], remote: [] })),
        codexa.gitRepoWorktrees(target).catch((): GitWorktreeInfo[] => []),
        codexa.gitRepoAheadBehind(target).catch((): GitAheadBehind => ({ branch: '', upstream: '', ahead: 0, behind: 0, isRepo: false }))
      ])
      if (seq !== gitLoadSeqRef.current) return // a newer refresh superseded this one
      setGitBranches(br)
      setGitWorktrees(wt)
      setGitAheadBehind(ab)
    } finally {
      if (seq === gitLoadSeqRef.current) setGitLoading(false)
    }
  }, [])

  /** Switch the open project to a different checkout (a worktree path). */
  const switchToPath = useCallback(
    async (path: string) => {
      if (!hasBridge) return
      if (!(await confirmDiscardEdits())) return
      try {
        const r = await codexa.openProjectPath(path)
        if (!r) {
          pushToast('That worktree is no longer available', 'error')
          await refreshGitState()
          return
        }
        setRecents((prev) => [r, ...prev.filter((p) => p !== r)])
        await applyRoot(r)
        await refreshGitState(r)
      } catch (err) {
        pushToast(`Failed to open worktree: ${errorText(err, 'unknown error')}`, 'error')
      }
    },
    [applyRoot, confirmDiscardEdits, refreshGitState]
  )

  const gitCheckoutBranch = useCallback(
    async (name: string) => {
      const r = rootRef.current
      if (!r) return
      setGitBusy(true)
      try {
        const res = await codexa.gitRepoCheckout(r, name)
        pushToast(res.message, res.ok ? 'success' : 'error', res.ok ? 2500 : 6000)
        if (res.ok) {
          refreshTree()
          await refreshGitState(r)
        }
      } finally {
        setGitBusy(false)
      }
    },
    [refreshGitState, refreshTree]
  )

  const gitCreateBranch = useCallback(
    async (name: string, baseRef?: string) => {
      const r = rootRef.current
      if (!r) return
      setGitBusy(true)
      try {
        const res = await codexa.gitRepoBranchCreate(r, name, baseRef)
        if (!res.ok) {
          pushToast(res.message, 'error', 6000)
          return
        }
        // Creating a branch is not switching — check it out so the session works on it.
        const checkout = await codexa.gitRepoCheckout(r, name)
        pushToast(checkout.ok ? `Created and switched to ${name}` : res.message, checkout.ok ? 'success' : 'error', 3000)
        refreshTree()
        await refreshGitState(r)
      } finally {
        setGitBusy(false)
      }
    },
    [refreshGitState, refreshTree]
  )

  const gitCreateWorktree = useCallback(
    async (name: string, baseRef?: string) => {
      const r = rootRef.current
      if (!r) return
      setGitBusy(true)
      try {
        const res = await codexa.gitRepoWorktreeCreate(r, { branch: name, baseRef })
        if (!res.ok || !res.path) {
          pushToast(res.message, 'error', 6000)
          return
        }
        pushToast(res.message, 'success', 2500)
        // The new worktree is a first-class checkout: open it as the session root.
        await switchToPath(res.path)
      } finally {
        setGitBusy(false)
      }
    },
    [switchToPath]
  )

  // Load git state whenever the open root changes (and on mount once known).
  useEffect(() => {
    void refreshGitState(root).catch((err) => swallow(err, 'ui.git_refresh_failed', {}, 'warn'))
  }, [root, refreshGitState])

  const openProject = useCallback(async () => {
    if (!hasBridge) return
    if (!(await confirmDiscardEdits())) return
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
      // Already open: re-selecting it is a refresh, not a reset of every tab.
      if (dir === rootRef.current) {
        refreshTree()
        return
      }
      if (!(await confirmDiscardEdits())) return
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
    [applyRoot, confirmDiscardEdits, refreshTree]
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
        if (last && !rootRef.current) {
          void reopenProject(last).catch((err) => swallow(err, 'ui.reopen_last_failed', {}, 'warn'))
        }
      })
      .catch((err) => swallow(err, 'ui.recents_restore_failed', {}, 'warn'))
    return () => {
      cancelled = true
    }
  }, [reopenProject])
  // Load the global default layout once on mount. A project with its own
  // persisted document keeps its own layout; projects without one adopt this.
  useEffect(() => {
    if (!hasBridge) return
    void codexa
      .getSettings()
      .then((s) => {
        const v = s?.code?.defaultLayout
        if (v === 'developer' || v === 'agent' || v === 'default') defaultLayoutRef.current = v
      })
      .catch((err) => swallow(err, 'ui.default_layout_load_failed', {}, 'warn'))
  }, [])

  const openFile = useCallback(
    async (path: string) => {
      const seq = ++openSeqRef.current
      updateOpenFiles((prev) =>
        prev.includes(path) ? prev : capOpenFiles([...prev, path], buffersRef.current, [activePathRef.current, path])
      )
      // A media file is never opened as TEXT: Monaco would show the raw bytes
      // (a PNG as mojibake, an MP4 as a wall of nulls). It gets the preview
      // surface instead, which fetches the bytes and renders them.
      // `showDoc` (not a bare setActivePath) so the active path and its text
      // still move together.
      if (mediaKindForPath(path)) {
        showDoc(path, '')
        setActiveTab('file')
        return
      }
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
  // The pending "reveal this line" — set when a file is opened from a tool
  // card, applied once the editor has the file's model (the Monaco wrapper
  // mounts asynchronously, so the line cannot be set at the moment of the open).
  const pendingReveal = useRef<{ path: string; line: number; col?: number } | null>(null)

  // Restore the persisted tabs/cursors for a freshly adopted project. Runs
  // AFTER openFile is declared, because it calls it. Buffers were just
  // dropped, so every restored tab re-reads from disk — this is "restore what
  // was open last time", not "resume the agent".
  useEffect(() => {
    if (!restoredDoc) return
    const doc = restoredDoc
    // Consume it synchronously so a later effect run can't double-apply.
    setRestoredDoc(null)
    const root = rootRef.current
    if (!root || doc.projectRoot !== root) return
    const persisted = doc.editor.openFiles
      // Only files that still live under this project make sense to restore.
      .filter((p) => p === root || p.startsWith(`${root.replace(/[\\/]$/, '')}/`))
      .filter((p) => {
        const media = mediaKindForPath(p)
        return !media // media tabs remount fine, but opening them on restore surprises nobody as much as a 4 GB video; skip
      })
    // The explorer restores its own expansion from this key — mirror the
    // workspace document into it so a project opened on a machine that had it
    // collapsed comes back expanded exactly as before. One-way handoff: after
    // mount the explorer owns the key and the doc mirrors it.
    if (doc.expandedFolders.length > 0) {
      safeSetJson(`cdx.explorer.expanded:${root}`, doc.expandedFolders)
    }
    for (const p of persisted) {
      void openFile(p).catch((err) => swallow(err, 'ui.restore_file_failed', { path: p }, 'warn'))
    }
    // Restore where the editor was for the FIRST file, once its model exists.
    const firstPath = doc.editor.activePath
    if (firstPath) {
      const cursor = doc.editor.cursors[firstPath]
      const scroll = doc.editor.scrolls[firstPath]
      if (cursor || scroll !== undefined) {
        pendingReveal.current = { path: firstPath, line: Math.max(1, cursor?.line ?? 1) }
      }
    }
    if (doc.editor.activeTab && doc.editor.activeTab !== 'file') {
      setActiveTab(doc.editor.activeTab)
    }
  }, [restoredDoc, openFile])


  // Show a file in the OS file manager (the explorer's "reveal" action).
  const revealInFolder = useCallback((path: string) => {
    if (!hasBridge || typeof codexa.revealInFolder !== 'function') return
    void codexa.revealInFolder(path).catch((err) => {
      pushToast(`Couldn't reveal ${basename(path)}: ${errorText(err, 'failed')}`, 'error')
    })
  }, [])

  // A file renamed from the explorer: the open tab (and any unsaved edits)
  // FOLLOWS the rename. Left behind, the tab would still point at the old
  // path, and saving it would re-create the file the user just renamed.
  const handleRenamed = useCallback(
    (from: string, to: string) => {
      const buf = buffersRef.current.get(from)
      if (!buf) return // not open here — nothing to carry over
      buffersRef.current.delete(from)
      bumpEpoch(baseEpochRef.current, from)
      conflictNotedRef.current.delete(from)
      buffersRef.current.set(to, buf)
      bumpEpoch(baseEpochRef.current, to)
      updateOpenFiles((prev) => prev.map((p) => (p === from ? to : p)))
      setDirtyPaths((prev) => {
        if (!prev.has(from)) return prev
        const next = new Set(prev)
        next.delete(from)
        next.add(to)
        return next
      })
      if (activePathRef.current === from) {
        // showDoc moves the active path and its text together (the invariant
        // the editor's model depends on).
        showDoc(to, buf.text)
      }
      // The Monaco model is keyed by path — the old one belongs to a file that
      // no longer exists.
      disposeEditorModel(from)
    },
    [showDoc, updateOpenFiles]
  )

  const closeFile = useCallback(
    async (path: string) => {
      // Guard against silent data loss: confirm before discarding unsaved edits.
      if (isDirty(buffersRef.current.get(path))) {
        const ok = await confirmDialog({
          title: `Discard changes to ${basename(path)}?`,
          message: `You have unsaved changes in ${basename(path)}. Closing this tab will discard them.`,
          confirmLabel: 'Discard',
          danger: true
        })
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
          void openFile(fallback).catch((err) => swallow(err, 'ui.open_fallback_failed', { path: fallback }, 'warn'))
        } else {
          // Nothing buffered to show right away. Empty the editor first so the
          // closed file's text cannot be typed into (or saved) under a new name.
          clearDoc()
          if (fallback) {
            void openFile(fallback).catch((err) => swallow(err, 'ui.open_fallback_failed', { path: fallback }, 'warn'))
          }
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

  // taskId → the project root that turn is PINNED to. The backend pins
  // `projectRoot` into the run's correlation scope before the agent starts and
  // emits it on the `started` event; the live view root can change at any time
  // (the user opens another folder), so agent-supplied relative paths must be
  // resolved against the turn's root, not the view's.
  const taskRootsRef = useRef<Map<string, string>>(new Map())
  // Resolve an agent-supplied path (relative to a project root) to the absolute
  // path the editor/tree use. `taskId`, when given, selects that turn's pinned
  // root; otherwise the view root is used (user-clicked paths).
  const resolveAbsFor = useCallback(
    (p: string, taskId?: string): string => {
      if (!p) return p
      if (p.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(p)) return p
      const base = (taskId ? taskRootsRef.current.get(taskId) : undefined) ?? rootRef.current
      if (!base) return p
      return `${base.replace(/[\\/]$/, '')}/${p}`
    },
    []
  )
  // Back-compat: the common case (user actions) resolves against the view root.
  const resolveAbs = useCallback((p: string): string => resolveAbsFor(p), [resolveAbsFor])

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
        void openFile(active).catch((err) => swallow(err, 'ui.reopen_reverted_failed', { path: active }, 'warn'))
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
      // Record this turn's pinned root as soon as the run starts, so every
      // relative path the agent reports for this turn resolves against it —
      // even if the user opens a different folder mid-run.
      if (e.type === 'started' && e.taskId) {
        if (e.projectRoot) {
          if (taskRootsRef.current.size >= MAX_TASK_ROOTS) {
            const oldest = taskRootsRef.current.keys().next().value
            if (oldest !== undefined) taskRootsRef.current.delete(oldest)
          }
          taskRootsRef.current.set(e.taskId, e.projectRoot)
        }
        return
      }
      if (e.type === 'done' && e.taskId) taskRootsRef.current.delete(e.taskId)
      // A tool that can change files WITHOUT a write_file call (the shell, a
      // subagent) is remembered by call id, so its result can re-check the open
      // tabs against disk. Bounded like the pending writes: a result that never
      // arrives must not pin its id forever.
      if (e.type === 'tool_call' && e.name === 'run_command') {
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
        const abs = resolveAbsFor(e.input.path, e.taskId)
        // NOTE: the pre-write content is NOT read here. By the time this event
        // reaches the renderer the write has usually already landed, so a
        // renderer-side read returns the NEW content (which is why the diff
        // used to be empty and every click said "no recorded change"). The
        // tool carries the real "before" in its diff event instead.
        const reread = e.name === 'edit_file'
        const fullAfter = !reread && typeof e.input.content === 'string' ? e.input.content : ''
        // BOUNDED BY COUNT AND BY BYTES. Each entry can hold the file's full text
        // and only gets released when the matching `tool_result` arrives. A count
        // cap alone allows 40 × 10 MiB = 400 MB. The byte budget drops the buffered
        // text (never the path/flag) when the budget would be exceeded — the diff
        // "after" for the review flow rides on the `diff` event, not this buffer.
        let after = fullAfter
        let afterBytes = new TextEncoder().encode(after).length
        while (pendingWritesRef.current.size >= MAX_PENDING_WRITES) evictOldestPendingWrite(pendingWritesRef.current)
        while (afterBytes > 0 && totalPendingWriteBytes(pendingWritesRef.current) + afterBytes > MAX_PENDING_WRITE_BYTES) {
          if (!dropOldestPendingWriteText(pendingWritesRef.current)) {
            // No droppable text left — this entry itself exceeds the budget.
            after = ''
            afterBytes = 0
            break
          }
        }
        pendingWritesRef.current.set(e.toolId, { path: abs, after, afterBytes, reread })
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
  }, [resolveAbsFor, refreshTree, takeDiskVersion, scheduleReconcile, updateOpenFiles])


  // Put the cursor on a pending line and centre it.
  //
  // WHY IT IS NOT A ONE-SHOT: the Monaco wrapper keeps the editor INSTANCE
  // alive across tab switches (it swaps the model instead of remounting), so
  // `onMount` fired only for the FIRST file opened in the session. Opening a
  // file that was already open in another tab switched the model and left the
  // cursor wherever it was — the owner saw the file and had to hunt for the
  // change. Applying the reveal whenever the ACTIVE file matches the pending
  // one covers both cases (a fresh mount and a model swap).
  const applyPendingReveal = useCallback((ed: Parameters<OnMount>[0] | null): void => {
    const pending = pendingReveal.current
    if (!pending || !ed) return
    const place = (): boolean => {
      try {
        // No model yet (the wrapper swaps it a tick after the path change) —
        // leave the pending in place and try again.
        if (!ed.getModel()) return false
        ed.setPosition({ lineNumber: pending.line, column: Math.max(1, pending.col ?? 1) })
        ed.revealLineInCenter(pending.line)
        return true
      } catch (err) {
        // The editor has no model yet (the wrapper swaps it a tick after the
        // path change) — leave the pending in place; the retry lands it.
        swallow(err, 'ui.editor_reveal_failed', {}, 'warn')
        return false
      }
    }
    if (!place()) return
    if (pendingReveal.current === pending) pendingReveal.current = null
  }, [])

  // Apply a pending reveal whenever the shown file changes — the model-swap
  // path (the editor is already mounted, so no mount event ever fires).
  useEffect(() => {
    const pending = pendingReveal.current
    if (!pending || pending.path !== activePath) return
    const ed = editorRef.current
    if (!ed) return
    applyPendingReveal(ed)
    // The model swap lands a tick after the path change, so the position is
    // re-applied once the new model is in place.
    const timer = setTimeout(() => applyPendingReveal(editorRef.current), 80)
    return () => clearTimeout(timer)
  }, [activePath, content, applyPendingReveal])

  // Reveal a file the agent is working on (invoked from the tool rows). When
  // the card knows WHICH line the agent changed, the editor lands on it.
  const revealAgentFile = useCallback(
    (p: string, line?: number, taskId?: string) => {
      const abs = resolveAbsFor(p, taskId)
      if (line && line > 0) {
        pendingReveal.current = { path: abs, line }
        // The file may already be the ACTIVE one (the editor is mounted) —
        // then there is nothing to wait for, and the line is set right away.
        const ed = editorRef.current
        if (ed && activePathRef.current === abs) applyPendingReveal(ed)
      }
      void openFile(abs).catch((err) => swallow(err, 'ui.reveal_file_failed', { path: abs }, 'warn'))
    },
    [openFile, resolveAbsFor, applyPendingReveal]
  )

  const handleOpenAtLocation = useCallback(
    (absPath: string, line: number, col?: number) => {
      const safeLine = Math.max(1, line)
      const safeCol = Math.max(1, col ?? 1)
      pendingReveal.current = { path: absPath, line: safeLine, col: safeCol }
      const ed = editorRef.current
      if (ed && activePathRef.current === absPath && activeTab === 'file') {
        applyPendingReveal(ed)
      }
      void openFile(absPath).catch((err) => swallow(err, 'ui.open_location_failed', { path: absPath }, 'warn'))
    },
    [openFile, applyPendingReveal, activeTab]
  )

  const handleActivityClick = useCallback(
    (id: 'explorer' | 'search' | 'git' | 'territory') => {
      // Source Control and Agent Territory live inside the Code Editor pane —
      // clicking their Activity Bar buttons links directly to those editor tabs
      // without replacing the Explorer/Search sidebar.
      if (id === 'git') {
        setActiveTab((cur) => (cur === 'git' ? 'file' : 'git'))
        loadGitStatus()
        return
      }
      if (id === 'territory') {
        setActiveTab((cur) => (cur === 'territory' ? 'file' : 'territory'))
        return
      }
      if (sidebarVisible && sidebarView === id) {
        setSidebarVisible(false)
        return
      }
      setSidebarView(id)
      setSidebarVisible(true)
    },
    [sidebarVisible, sidebarView, loadGitStatus]
  )

  // The past code sessions (for the Migrate action).
  const loadCodeSessions = useCallback(async () => {
    if (!hasBridge || typeof codexa.listSessions !== 'function') return
    try {
      const list = await codexa.listSessions(30)
      setCodeSessions((list ?? []).filter((s) => s.workspace === 'code' && !s.parentSessionId))
    } catch (err) {
      swallow(err, 'ui.code_sessions_failed', {}, 'warn')
    }
  }, [])

  useEffect(() => {
    void loadCodeSessions().catch((err) => swallow(err, 'ui.code_sessions_failed', {}, 'warn'))
  }, [loadCodeSessions, shownSessionId])

  useEffect(() => {
    if (!sessionsOpen) return
    void loadCodeSessions().catch((err) => swallow(err, 'ui.code_sessions_failed', {}, 'warn'))
  }, [sessionsOpen, loadCodeSessions])

  useEffect(() => {
    if (!hasBridge) return
    const unsubDeleted = codexa.onSessionDeleted(() => {
      void loadCodeSessions().catch((err) => swallow(err, 'ui.code_sessions_failed', {}, 'warn'))
    })
    return () => unsubDeleted()
  }, [loadCodeSessions])

  /**
   * Migrate a past session into the working session: the backend digests that
   * transcript and appends it to the working session's CONTEXT — no turn is
   * started, so a running agent is never interrupted.
   */
  /**
   * OPEN a past session: restore its exact persisted history and bind the
   * workspace to it.
   *
   * WHY THIS EXISTS: the session panel only offered "Migrate", which injects
   * a summary of the past session into the CURRENT one. There was no way to
   * actually OPEN a past session from the Code workspace — the user could not
   * go back to a conversation they had started. This is the missing half.
   *
   * The backend does the real work: `restoreSession` hydrates the transcript,
   * marks the session active for the workspace, and emits `session:history`,
   * which rebuilds the timeline. The `shownSessionId` in the timeline reducer
   * then filters out any event belonging to a DIFFERENT session, so a run
   * that is still streaming in another session cannot bleed into this one.
   *
   * The stale-response guard matters here: clicking session A then session B
   * fires two restores. The second must win even if the first resolves later.
   * `restoreSeqRef` makes the comparison explicit, and the guard is applied
   * again at the point the timeline is rebuilt (the backend's own ordering).
   */
  const restoreSeqRef = useRef(0)
  const [restoringSession, setRestoringSession] = useState<string | null>(null)
  /**
   * The id of the session whose transcript is currently on screen.
   *
   * The backend knows this, but the renderer needs it too — it is the
   * migration DESTINATION, and it must be captured at the moment the owner
   * clicks, not resolved later.
   */
  const shownSessionIdRef = useRef<string | null>(null)
  // Keep the ref in step with the hook's value: the hook owns the truth (it
  // sees every session:history / session:created / session:deleted event),
  // and the ref is what the migrate handler reads at the moment of the click.
  useEffect(() => {
    shownSessionIdRef.current = shownSessionId ?? null
  }, [shownSessionId])
  const openSession = useCallback(async (s: SessionEntry) => {
    if (!hasBridge) return
    const seq = ++restoreSeqRef.current
    setRestoringSession(s.id)
    try {
      await codexa.restoreSession(s.id)
      // A slower restore for an earlier session must NOT clear the panel the
      // user is now looking at.
      if (seq !== restoreSeqRef.current) return
      setSessionsOpen(false)
    } catch (err) {
      if (seq !== restoreSeqRef.current) return
      pushToast(`Couldn't open "${s.title || 'session'}": ${errorText(err, 'restore failed')}`, 'error')
    } finally {
      if (seq === restoreSeqRef.current) setRestoringSession(null)
    }
  }, [])

  const migrateSession = useCallback(async (s: SessionEntry) => {
    setMigrating(s.id)
    try {
      // The destination is the session the user is LOOKING AT, captured at the
      // moment they clicked. Passing it explicitly means a session switch while
      // the summary is being written cannot redirect the handover into an
      // unrelated conversation.
      const destination = shownSessionIdRef.current
      const res = await codexa.migrateSession(s.id, 'code', s.title, destination ?? undefined)
      pushToast(
        res.ok ? `Migrated "${s.title || 'session'}" into this session's context` : res.message,
        res.ok ? 'info' : 'error'
      )
      if (res.ok) setSessionsOpen(false)
    } catch (err) {
      pushToast(`Migration failed: ${errorText(err, 'failed')}`, 'error')
    } finally {
      setMigrating(null)
    }
  }, [])

  // Open the REAL change behind a tool card's +N / -M badge — the diff of what
  // the agent did to that file, on demand (it is never shown automatically).
  const showAgentDiff = useCallback(
    (p: string, toolId?: string, taskId?: string) => {
      const abs = resolveAbsFor(p, taskId)
      // Find the recorded change FOR THIS EDIT. The same file can be edited
      // several times in a session and every edit has its own before/after, so
      // looking it up by path alone opened the FIRST edit of that file — the
      // counts on the card and the diff that appeared then disagreed.
      //
      // The RECORD is looked up first, and the two SIDES of it second: a
      // record whose text was not kept (the file was too large to carry, or
      // the durable copy shed it) still KNOWS the counts — so reporting "no
      // recorded change" for it was a lie the owner could disprove with the
      // badge right next to the toast.
      let record: { path: string; added: number; removed: number; before?: string; after?: string } | undefined
      for (const task of codeTasks) {
        for (const item of task.items) {
          if (item.kind !== 'tool') continue
          if (toolId && item.toolId !== toolId) continue
          const hit = item.diffs.find((d) => resolveAbsFor(d.path, taskId) === abs)
          if (hit) {
            record = hit
            break
          }
        }
        if (record) break
      }
      if (!record) {
        // Nothing recorded for this edit (a path outside this project, or a
        // tool that reports no change). Open the file rather than dead-ending
        // on a toast — the owner asked to see the file.
        pushToast('No recorded change for that file — opening it', 'info')
        void openFile(abs).catch((err) => swallow(err, 'ui.diff_open_fallback_failed', { path: abs }, 'warn'))
        return
      }
      const before = record.before
      const after = record.after
      if (before === undefined) {
        // The change WAS recorded (the card is showing its +N/-M) but the file
        // was too large to keep a copy of, so there is nothing to diff
        // against. Say exactly that.
        pushToast(
          `No copy of ${basename(abs)} was kept (too large to store) — the agent changed ` +
            `+${record.added}/-${record.removed} lines. Opening it.`,
          'info'
        )
        void openFile(abs).catch((err) => swallow(err, 'ui.diff_open_large_failed', { path: abs }, 'warn'))
        return
      }
      const show = (afterText: string): void => {
        setDiff({ id: ++diffSeqRef.current, path: abs, before, after: afterText })
        setActiveTab('diff')
      }
      // The "after" the tool recorded is the file as it was right after THAT
      // edit; the file on disk may have moved on since.
      if (after !== undefined) {
        show(after)
        return
      }
      void codexa
        .readFile(abs)
        .then(show)
        .catch((err) => pushToast(`Couldn't read ${basename(abs)}: ${errorText(err, 'failed')}`, 'error'))
    },
    [codeTasks, resolveAbsFor, openFile]
  )

  // Write ONE open file to disk (conflict-checked). Shared by Save and Save All,
  // so both go through the same epoch/confirm/chain rules — never two writers.
  const saveOneFile = useCallback(async (path: string, silent: boolean): Promise<'saved' | 'skipped' | 'kept' | 'failed'> => {
    const prev = saveChainRef.current.get(path) ?? Promise.resolve()
    let outcome: 'saved' | 'skipped' | 'kept' | 'failed' = 'skipped'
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
        outcome = 'skipped'
        return
      }
      if (
        action === 'confirm' &&
        !(await confirmDialog({
          title: `Overwrite ${basename(path)}?`,
          message:
            `${basename(path)} changed on disk after you started editing it (the agent or another program wrote to it). ` +
            'Overwrite that version with yours?',
          confirmLabel: 'Overwrite',
          danger: true
        }))
      ) {
        pushToast(`Not saved — ${basename(path)} keeps the version on disk, and your edits stay open here`, 'info')
        outcome = 'kept'
        return
      }
      try {
        await codexa.writeFile(path, text)
      } catch (err) {
        pushToast(`Failed to save ${basename(path)}: ${errorText(err, 'write failed')}`, 'error')
        outcome = 'failed'
        return
      }
      // Disk now holds `text`: that is the buffer's new base. Anything typed
      // while the write was in flight differs from it, so it stays unsaved.
      const now = buffersRef.current.get(path)
      if (now) buffersRef.current.set(path, { text: now.text, disk: text })
      bumpEpoch(baseEpochRef.current, path)
      conflictNotedRef.current.delete(path)
      syncDirty(path)
      if (!silent) pushToast(`Saved ${basename(path)}`, 'success', 1800)
      outcome = 'saved'
    })
    saveChainRef.current.set(path, run)
    await run
    if (saveChainRef.current.get(path) === run) saveChainRef.current.delete(path)
    return outcome
  }, [syncDirty, takeDiskVersion])

  const saveFile = useCallback(async () => {
    const path = activePathRef.current
    if (!path) return
    await saveOneFile(path, false)
  }, [saveOneFile])

  // Save every open tab with unsaved edits, in tab order. One toast at the end
  // (not one per file) so a 20-file save doesn't spam; conflicts still ask per
  // file via saveOneFile. Sequential — parallel writes through two save chains
  // to the same path would interleave.
  const saveAllFiles = useCallback(async () => {
    const dirtyList = openFilesRef.current.filter((p) => isDirty(buffersRef.current.get(p)))
    if (dirtyList.length === 0) {
      pushToast('Nothing to save — every open file already matches disk', 'info', 1800)
      return
    }
    let saved = 0
    let failed = 0
    for (const p of dirtyList) {
      const outcome = await saveOneFile(p, true)
      if (outcome === 'saved') saved++
      else if (outcome === 'failed') failed++
    }
    if (failed > 0) pushToast(`Save All: ${saved} saved, ${failed} failed`, 'error')
    else pushToast(`Saved ${saved} file${saved === 1 ? '' : 's'}`, 'success', 1800)
  }, [saveOneFile])

  // Close every tab except the one on screen (dirty tabs still confirm first).
  // A long agent run can open dozens of tabs; this is the one-click way back.
  const closeOtherFiles = useCallback(async () => {
    const active = activePathRef.current
    const closed = new Set<string>()
    for (const p of [...openFilesRef.current]) {
      if (p === active) continue
      if (isDirty(buffersRef.current.get(p))) {
        const ok = await confirmDialog({
          title: `Discard changes to ${basename(p)}?`,
          message: `You have unsaved changes in ${basename(p)}. Closing this tab will discard them.`,
          confirmLabel: 'Discard',
          danger: true
        })
        if (!ok) continue
      }
      closed.add(p)
      buffersRef.current.delete(p)
      bumpEpoch(baseEpochRef.current, p)
      conflictNotedRef.current.delete(p)
      disposeEditorModel(p)
    }
    if (closed.size === 0) return
    setDirtyPaths((prev) => {
      const next = new Set<string>()
      for (const p of prev) if (!closed.has(p)) next.add(p)
      return next
    })
    updateOpenFiles((prev) => prev.filter((p) => !closed.has(p)))
  }, [updateOpenFiles])

  // Close every open tab (dirty tabs still confirm first). The editor shows the
  // empty state afterwards — never a closed file's text under no tab.
  const closeAllFiles = useCallback(async () => {
    const snapshot = [...openFilesRef.current]
    for (const p of snapshot) {
      if (isDirty(buffersRef.current.get(p))) {
        const ok = await confirmDialog({
          title: `Discard changes to ${basename(p)}?`,
          message: `You have unsaved changes in ${basename(p)}. Closing all tabs will discard them.`,
          confirmLabel: 'Discard',
          danger: true
        })
        if (!ok) return
      }
    }
    for (const p of openFilesRef.current) {
      buffersRef.current.delete(p)
      bumpEpoch(baseEpochRef.current, p)
      conflictNotedRef.current.delete(p)
      disposeEditorModel(p)
    }
    updateOpenFiles(() => [])
    setDirtyPaths(new Set())
    clearDoc()
  }, [updateOpenFiles, clearDoc])

  // Root element, to tell whether this (always-mounted) view is on screen.
  const viewRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!viewRef.current || viewRef.current.getClientRects().length === 0) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        if (e.shiftKey) {
          void saveAllFiles().catch((err) => pushToast(`Save all failed: ${errorText(err, 'write failed')}`, 'error'))
        } else {
          void saveFile().catch((err) => pushToast(`Save failed: ${errorText(err, 'write failed')}`, 'error'))
        }
      } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        setSidebarView('search')
        setSidebarVisible(true)
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [saveFile, saveAllFiles])

  const sendToCode = (
    text: string,
    ctx?: { webSearch?: boolean; mode?: CodeExecMode },
    attachments?: ChatAttachment[]
  ) => {
    if (!hasBridge) return
    const finalText = ctx?.webSearch ? `Use web search to answer this: ${text}` : text
    const mode = ctx?.mode === 'collaborative' ? 'collaborative' : 'default'
    void codexa
      .sendTaskToWorkspace('code', finalText, attachments, { mode })
      .catch((err: unknown) => pushToast(`Failed to send: ${errorText(err, 'unknown error')}`, 'error', 7000))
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
      if (parseSessionWorkspace(id) === 'code') {
        clear()
        void loadCodeSessions().catch((err) => swallow(err, 'ui.code_sessions_failed', {}, 'warn'))
      }
    })
  }, [clear, loadCodeSessions])

  // Resume the last ACTIVE code session after a restart (issue 4: every
  // workspace should reopen what the user was working in, not a blank chat).
  // The backend re-registers it (SessionService.restoreActiveSessions); we
  // attach here so useAgentStream('code') rebuilds the timeline via
  // onSessionHistory. Runs once on mount.
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    void codexa
      .listSessionState()
      .then((s) => {
        if (!alive) return
        const code = s.find((e) => e.workspace === 'code')
        if (code)
          void codexa
            .restoreSession(code.sessionId)
            .catch((err) => swallow(err, 'ui.restore_session_failed', { workspace: 'code' }, 'warn'))
      })
      .catch((err) => swallow(err, 'ui.list_session_state_failed', { workspace: 'code' }, 'warn'))
    return () => { alive = false }
  }, [])

  // Persist panel widths whenever they change.
  // Persist the workspace document whenever any of its parts change. Every
  // field is a separate dependency so the batched writer can mutate just that
  // section — Monaco cursor/scroll writes dominate, everything else is cheap.
  useEffect(() => {
    persistWorkspaceState((doc) => {
      doc.layout.agentWidth = clampW(agentW, 260, 620)
      doc.layout.sidebarWidth = clampW(treeW, 160, 520)
    })
  }, [agentW, treeW, persistWorkspaceState])
  useEffect(() => {
    persistWorkspaceState((doc) => {
      doc.editor.openFiles = openFiles.slice(0, 60)
      doc.editor.activePath = activePath
      // The territory tab shows live teams, so it is not persisted; it restores as the editor.
      doc.editor.activeTab = activeTab === 'territory' ? 'file' : activeTab
    })
  }, [openFiles, activePath, activeTab, persistWorkspaceState])
  useEffect(() => {
    persistWorkspaceState((doc) => {
      doc.gitBranch = gitStatus?.isRepo ? gitStatus.branch : ''
    })
  }, [gitStatus, persistWorkspaceState])
  useEffect(() => {
    persistWorkspaceState((doc) => {
      doc.layout.panels.sidebarView = sidebarView === 'territory' ? 'explorer' : sidebarView
    })
  }, [sidebarView, persistWorkspaceState])
  // Persist panel visibility whenever the rail/sidebar/agent/terminal toggle.
  useEffect(() => {
    persistWorkspaceState((doc) => {
      doc.layout.panels.rail = railVisible
      doc.layout.panels.sidebar = sidebarVisible
      doc.layout.panels.agent = agentVisible
      doc.layout.panels.terminal = showTerminal
    })
  }, [railVisible, sidebarVisible, agentVisible, showTerminal, persistWorkspaceState])


  // Active drag-resize teardown, so a mid-drag unmount still removes the global
  // window listeners — onUp only fires on mouseup, which never arrives if the
  // view unmounts (route change) while the mouse button is still held.
  const resizeTeardownRef = useRef<(() => void) | null>(null)

  // Drag-to-resize the agent panel / file tree. Editor takes the remaining space.
  // OPTIMIZED for 120 FPS buttery smoothness:
  // Updates CSS variables (--code-agent-w, --code-tree-w) directly on viewRef.current
  // inside requestAnimationFrame without triggering heavy React re-renders of Monaco,
  // FileTree, or MessageList. The final clamped width is committed to state on mouseup.
  const startResize = useCallback((which: 'agent' | 'tree', e: ReactMouseEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startAgent = agentW
    const startTree = treeW
    let latestW = which === 'agent' ? startAgent : startTree
    let rafId: number | null = null

    const container = viewRef.current
    if (container) {
      container.classList.add('cdx-code--resizing')
    }

    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - startX
      if (which === 'agent') {
        latestW = clampW(startAgent - dx, 260, 620)
        if (container) {
          if (rafId !== null) cancelAnimationFrame(rafId)
          rafId = requestAnimationFrame(() => {
            container.style.setProperty('--code-agent-w', `${latestW}px`)
            rafId = null
          })
        }
      } else {
        latestW = clampW(startTree + dx, 160, 520)
        if (container) {
          if (rafId !== null) cancelAnimationFrame(rafId)
          rafId = requestAnimationFrame(() => {
            container.style.setProperty('--code-tree-w', `${latestW}px`)
            rafId = null
          })
        }
      }
    }

    const onUp = () => {
      if (rafId !== null) cancelAnimationFrame(rafId)
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      if (container) {
        container.classList.remove('cdx-code--resizing')
      }
      resizeTeardownRef.current = null

      // Commit to React state and persist once on release
      if (which === 'agent') setAgentW(latestW)
      else setTreeW(latestW)

      // Signal Monaco editor to update its layout cleanly
      window.dispatchEvent(new Event('resize'))
    }

    resizeTeardownRef.current = onUp
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [agentW, treeW])

  // Remove any in-progress drag listeners if the view unmounts mid-drag.
  useEffect(() => () => resizeTeardownRef.current?.(), [])

  // Stable callback for every Source Control view: a repository change reconciles the
  // editor (tree and status bar) and the composer picker's branch and worktree lists.
  const handleGitTreeChanged = useCallback(() => {
    refreshTree()
    void refreshGitState().catch((err) => swallow(err, 'ui.git_refresh_failed', {}, 'warn'))
  }, [refreshTree, refreshGitState])

  const breadcrumbs = useMemo(() => {
    if (!activePath) return [] as Array<{ label: string; fullPath: string; isFile: boolean }>
    const normRoot = root ? root.replace(/[\\/]+$/, '') : null
    let rel = activePath
    const items: Array<{ label: string; fullPath: string; isFile: boolean }> = []
    if (normRoot && (activePath === normRoot || activePath.startsWith(`${normRoot}/`) || activePath.startsWith(`${normRoot}\\`))) {
      items.push({ label: basename(normRoot), fullPath: normRoot, isFile: false })
      rel = activePath.slice(normRoot.length).replace(/^[\\/]+/, '')
    }
    const parts = rel.split(/[\\/]+/).filter(Boolean)
    let acc = normRoot && items.length > 0 ? normRoot : ''
    parts.forEach((seg, idx) => {
      acc = acc ? `${acc}/${seg}` : `/${seg}`
      items.push({ label: seg, fullPath: acc, isFile: idx === parts.length - 1 })
    })
    return items
  }, [activePath, root])

  const gitChangedCount = gitStatus?.isRepo ? gitStatus.files.length : 0
  const recentSessionTabs = useMemo(() => codeSessions.slice(0, 4), [codeSessions])

  return (
    <div
      ref={viewRef}
      className={[
        'cdx-code',
        !railVisible ? 'cdx-code--no-rail' : '',
        !sidebarVisible ? 'cdx-code--no-sidebar' : '',
        !agentVisible ? 'cdx-code--no-agent' : '',
        !showTerminal ? 'cdx-code--no-terminal' : ''
      ]
        .filter(Boolean)
        .join(' ')}
      style={{ ['--code-agent-w' as string]: `${agentW}px`, ['--code-tree-w' as string]: `${treeW}px` }}
    >
      {/* Drawer backdrops (narrow widths only — CSS hides them above the
          drawer breakpoints). Clicking one closes its panel; the toggles in
          the activity bar / LayoutMenu close them too. */}
      {sidebarVisible && (
        <div
          className="cdx-code__drawer-backdrop cdx-code__drawer-backdrop--sidebar"
          aria-hidden="true"
          onClick={() => setSidebarVisible(false)}
        />
      )}
      {agentVisible && (
        <div
          className="cdx-code__drawer-backdrop cdx-code__drawer-backdrop--agent"
          aria-hidden="true"
          onClick={() => setAgentVisible(false)}
        />
      )}

      <nav className="cdx-code__actbar" aria-label="Workspace activity bar">
        <button
          type="button"
          className={`cdx-code__actbtn ${sidebarVisible && sidebarView === 'explorer' ? 'active' : ''}`}
          onClick={() => handleActivityClick('explorer')}
          title="Explorer"
          aria-label="Explorer"
          aria-pressed={sidebarVisible && sidebarView === 'explorer'}
        >
          <Files size={18} />
        </button>
        <button
          type="button"
          className={`cdx-code__actbtn ${sidebarVisible && sidebarView === 'search' ? 'active' : ''}`}
          onClick={() => handleActivityClick('search')}
          title="Search (Ctrl+Shift+F)"
          aria-label="Global Search"
          aria-pressed={sidebarVisible && sidebarView === 'search'}
        >
          <Search size={18} />
        </button>
        <button
          type="button"
          className={`cdx-code__actbtn ${activeTab === 'git' ? 'active' : ''}`}
          onClick={() => handleActivityClick('git')}
          title={`Source Control${gitChangedCount > 0 ? ` (${gitChangedCount} changed)` : ''}`}
          aria-label="Source Control"
          aria-pressed={activeTab === 'git'}
        >
          <GitBranch size={18} />
          {gitChangedCount > 0 && (
            <span className="cdx-code__actbadge">{gitChangedCount > 99 ? '99+' : gitChangedCount}</span>
          )}
        </button>
        <button
          type="button"
          className={`cdx-code__actbtn ${activeTab === 'territory' ? 'active' : ''}`}
          onClick={() => handleActivityClick('territory')}
          title={`Agent Territory${codeTeamCount > 0 ? ` (${codeTeamCount})` : ''}`}
          aria-label="Agent Territory"
          aria-pressed={activeTab === 'territory'}
        >
          <Users size={18} />
          {codeTeamCount > 0 && (
            <span className="cdx-code__actbadge">{codeTeamCount > 99 ? '99+' : codeTeamCount}</span>
          )}
        </button>
      </nav>

      <aside className="cdx-code__sidebar">
        <div className="cdx-code__sidebar-head">
          <span className="cdx-code__sidebar-title">
            {sidebarView === 'explorer'
              ? root
                ? basename(root)
                : 'Explorer'
              : sidebarView === 'git'
                ? 'Source Control'
                : sidebarView === 'search'
                  ? 'Search'
                  : sidebarView === 'territory'
                    ? 'Agent Territory'
                    : sidebarView === 'problems'
                      ? 'Problems'
                      : sidebarView === 'devices'
                        ? 'Devices'
                        : sidebarView === 'extensions'
                          ? 'Extensions'
                          : 'Agent'}
          </span>
          <div className="cdx-code__sidebar-actions">
            {sidebarView === 'explorer' && root && (
              <>
                <button
                  type="button"
                  className="cdx-code__icon-btn"
                  onClick={() => explorerRef.current?.newFile()}
                  title="New File"
                  aria-label="New File"
                >
                  <FilePlus size={13} />
                </button>
                <button
                  type="button"
                  className="cdx-code__icon-btn"
                  onClick={() => explorerRef.current?.newFolder()}
                  title="New Folder"
                  aria-label="New Folder"
                >
                  <FolderPlus size={13} />
                </button>
                <button
                  type="button"
                  className="cdx-code__icon-btn"
                  onClick={() => explorerRef.current?.refresh()}
                  title="Refresh Explorer"
                  aria-label="Refresh Explorer"
                >
                  <RefreshCw size={12} />
                </button>
              </>
            )}
            {sidebarView === 'explorer' && (
              <Button
                size="xs"
                variant="outline"
                onClick={() => void openProject().catch((err) => swallow(err, 'ui.open_project_failed', {}, 'warn'))}
                title="Open another folder"
              >
                Open
              </Button>
            )}
            {/* Drawer-only close (CSS hides it on desktop): at <=1200px the
                sidebar is a floating panel, so it needs its own close. */}
            <button
              type="button"
              className="cdx-code__icon-btn cdx-code__drawer-close"
              onClick={() => setSidebarVisible(false)}
              title="Close sidebar panel"
              aria-label="Close sidebar panel"
            >
              <X size={13} />
            </button>
          </div>
        </div>
        {sidebarView === 'explorer' ? (
        <Explorer
          ref={explorerRef}
          root={root}
          activePath={activePath}
          gitStatusMap={gitStatusMap}
          hideHeader
          onOpenFile={(p) => void openFile(p).catch((err) => swallow(err, 'ui.open_file_failed', { path: p }, 'warn'))}
          onOpenInViewer={(p) => {
            if (hasBridge) {
              void codexa
                .openWorkspaceFile('code', p)
                .catch((err) => pushToast(`Couldn't preview ${basename(p)}: ${errorText(err, 'failed')}`, 'error'))
            }
          }}
          onRenamed={handleRenamed}
          recents={recents}
          onOpenRecent={(dir) => void reopenProject(dir).catch((err) => swallow(err, 'ui.reopen_project_failed', {}, 'warn'))}
          onOpenProject={() => void openProject().catch((err) => swallow(err, 'ui.open_project_failed', {}, 'warn'))}
          refreshToken={treeToken}
          onExpandedChange={(paths) => persistWorkspaceState((doc) => { doc.expandedFolders = paths })}
          emptyExtra={
            recents.length > 0 ? (
              <div className="cdx-code__recents-empty">
                <span className="cdx-code__recents-label">Recent</span>
                <ul className="cdx-code__recents-list">
                  {recents.map((dir) => (
                    <li key={dir}>
                      <button
                        type="button"
                        className="cdx-code__recent"
                        onClick={() => void reopenProject(dir).catch((err) => swallow(err, 'ui.reopen_project_failed', {}, 'warn'))}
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
            ) : null
          }
        />
      ) : sidebarView === 'search' ? (
        <GlobalSearchPanel
          root={root}
          onOpenMatch={handleOpenAtLocation}
        />
      ) : sidebarView === 'problems' ? (
        <ProblemsSidePanel
          onCountChange={setProblemsCount}
          onOpenAt={(path, line) => handleOpenAtLocation(path, line)}
        />
      ) : sidebarView === 'devices' ? (
        <DevicesSidePanel />
      ) : sidebarView === 'extensions' ? (
        <ExtensionsSidePanel />
      ) : sidebarView === 'agent' ? (
        <AgentSidePanel />
      ) : (
        <Explorer
          ref={explorerRef}
          root={root}
          activePath={activePath}
          gitStatusMap={gitStatusMap}
          hideHeader
          onOpenFile={(p) => void openFile(p).catch((err) => swallow(err, 'ui.open_file_failed', { path: p }, 'warn'))}
          onRenamed={handleRenamed}
          recents={recents}
          onOpenRecent={(dir) => void reopenProject(dir).catch((err) => swallow(err, 'ui.reopen_project_failed', {}, 'warn'))}
          onOpenProject={() => void openProject().catch((err) => swallow(err, 'ui.open_project_failed', {}, 'warn'))}
          refreshToken={treeToken}
          onExpandedChange={(paths) => persistWorkspaceState((doc) => { doc.expandedFolders = paths })}
        />
      )}
      </aside>
      <div
        className="cdx-code__rz cdx-code__rz--tree"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize sidebar panel"
        onMouseDown={(e) => startResize('tree', e)}
      />
      <main className="cdx-code__main">
        {showReview && (
          <ChangeReview
            onChange={() => {
              refreshTree()
              loadGitStatus()
            }}
          />
        )}
        <div className="cdx-code__tabs" role="tablist">
          {openFiles.map((p) => (
            <div
              key={p}
              role="tab"
              tabIndex={0}
              aria-selected={activeTab === 'file' && activePath === p}
              className={`cdx-code__tab ${activeTab === 'file' && activePath === p ? 'active' : ''}`}
              onClick={() => void openFile(p).catch((err) => swallow(err, 'ui.open_file_failed', { path: p }, 'warn'))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  void openFile(p).catch((err) => swallow(err, 'ui.open_file_failed', { path: p }, 'warn'))
                }
              }}
            >
              <FileTypeIcon name={basename(p)} size={13} />
              <span className="cdx-code__tab-name">{basename(p)}</span>
              {dirtyPaths.has(p) && <span className="cdx-code__tab-dirty" aria-label="Unsaved changes" />}
              <button
                className="cdx-code__tab-close"
                onClick={(e) => {
                  e.stopPropagation()
                  void closeFile(p).catch((err) => swallow(err, 'ui.close_file_failed', { path: p }, 'warn'))
                }}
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
          {gitStatus?.isRepo && (
            <div
              role="tab"
              tabIndex={0}
              aria-selected={activeTab === 'git'}
              className={`cdx-code__tab cdx-code__tab--browser ${activeTab === 'git' ? 'active' : ''}`}
              onClick={() => { setActiveTab('git'); loadGitStatus() }}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setActiveTab('git'); loadGitStatus() } }}
              title={`Source Control: ${gitStatus.branch} (${gitStatus.files.length} changed file${gitStatus.files.length === 1 ? '' : 's'})`}
            >
              <GitBranch size={12} />
              <span className="cdx-code__tab-name">
                Git: {gitStatus.branch} {gitStatus.files.length > 0 ? `(${gitStatus.files.length})` : ''}
              </span>
            </div>
          )}
          {codeTeamCount > 0 && (
            <div
              role="tab"
              tabIndex={0}
              aria-selected={activeTab === 'territory'}
              className={`cdx-code__tab cdx-code__tab--browser ${activeTab === 'territory' ? 'active' : ''}`}
              onClick={() => setActiveTab('territory')}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setActiveTab('territory') } }}
              title="Agent Territory: subagent teams working in this project"
            >
              <Users size={12} />
              <span className="cdx-code__tab-name">Agent Territory ({codeTeamCount})</span>
            </div>
          )}
          {/* Bulk tab actions: a long agent run opens dozens of tabs — one click
              back to one tab (dirty tabs still confirm first, see close helpers). */}
          {openFiles.length > 1 && (
            <div className="cdx-code__tabs-actions">
              <button
                type="button"
                className="cdx-code__tabs-action"
                onClick={() => void closeOtherFiles().catch((err) => swallow(err, 'ui.close_other_files_failed', {}, 'warn'))}
                title="Close every tab except the one on screen"
                aria-label="Close other tabs"
              >
                Close others
              </button>
              <button
                type="button"
                className="cdx-code__tabs-action"
                onClick={() => void closeAllFiles().catch((err) => swallow(err, 'ui.close_all_files_failed', {}, 'warn'))}
                title="Close every open tab"
                aria-label="Close all tabs"
              >
                Close all
              </button>
            </div>
          )}
        </div>

        <div className="cdx-code__editor-head">
          {activeTab === 'file' && activePath && breadcrumbs.length > 0 ? (
            <nav className="cdx-code__breadcrumbs" aria-label="File breadcrumbs">
              {breadcrumbs.map((crumb, idx) => (
                <span key={crumb.fullPath} style={{ display: 'inline-flex', alignItems: 'center', minWidth: 0 }}>
                  {idx > 0 && <ChevronRight size={12} className="cdx-code__crumb-sep" />}
                  <button
                    type="button"
                    className={`cdx-code__crumb ${crumb.isFile ? 'cdx-code__crumb--current' : ''}`}
                    title={crumb.fullPath}
                    onClick={() => {
                      if (crumb.isFile) {
                        editorRef.current?.focus()
                      } else {
                        setSidebarView('explorer')
                        setSidebarVisible(true)
                        revealInFolder(crumb.fullPath)
                      }
                    }}
                  >
                    {crumb.isFile && <FileTypeIcon name={crumb.label} size={13} />}
                    <span>{crumb.label}</span>
                  </button>
                </span>
              ))}
              {dirty && <span className="cdx-code__dirty" aria-label="Unsaved changes" />}
            </nav>
          ) : (
            <span className="cdx-code__filename">
              {(activeTab === 'git' || activeTab === 'territory') && activePath && (
                <button
                  type="button"
                  className="cdx-code__crumb"
                  onClick={() => setActiveTab('file')}
                  title="Return to active code file"
                >
                  <ArrowLeft size={12} />
                  <span>Editor</span>
                </button>
              )}
              {activeTab === 'browser'
                ? 'Agent Browser'
                : activeTab === 'git'
                  ? `Source Control · ${gitStatus?.branch || 'HEAD'}`
                  : activeTab === 'territory'
                    ? 'Agent Territory'
                    : activeTab === 'diff' && diff
                      ? `${basename(diff.path)} — diff`
                      : 'No file open'}
            </span>
          )}
          <div className="cdx-code__editor-actions">
            {activePath && (
              <Button
                size="xs"
                variant={activeTab === 'files' ? 'solid' : 'ghost'}
                leading={<Eye size={13} />}
                onClick={() => {
                  if (hasBridge) {
                    void codexa
                      .openWorkspaceFile('code', activePath)
                      .catch((err) => pushToast(`Couldn't preview ${basename(activePath)}: ${errorText(err, 'failed')}`, 'error'))
                  }
                }}
                title="Open active file in rich viewer"
              >
                Preview
              </Button>
            )}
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
              variant={showReview ? 'solid' : 'ghost'}
              onClick={() => setShowReview((v) => !v)}
            >
              Review
            </Button>
            <Button
              size="xs"
              variant="ghost"
              leading={<TerminalSquare size={13} />}
              onClick={() => setShowTerminal((v) => !v)}
            >
              Terminal
            </Button>
            <Button
              size="xs"
              variant="ghost"
              leading={<Save size={13} />}
              disabled={activeTab === 'browser' || !activePath || !dirty}
              onClick={() => void saveFile().catch((err) => pushToast(`Save failed: ${errorText(err, 'write failed')}`, 'error'))}
            >
              Save
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={dirtyCount === 0}
              onClick={() => void saveAllFiles().catch((err) => pushToast(`Save all failed: ${errorText(err, 'write failed')}`, 'error'))}
              aria-label={`Save all files (${dirtyCount} unsaved)`}
              title={dirtyCount > 0 ? `Save all (${dirtyCount} unsaved)` : 'Save all (nothing unsaved)'}
            >
              Save all
            </Button>
          </div>
        </div>

        <div className="cdx-code__editor" ref={editorWrapRef}>
          {activeTab === 'browser' ? (
            <BrowserView workspace="code" />
          ) : activeTab === 'git' ? (
            <GitWorkspace
              root={root}
              onRepoChanged={handleGitTreeChanged}
              onOpenProject={(p) => void switchToPath(p).catch((err) => swallow(err, 'ui.switch_path_failed', {}, 'warn'))}
              onOpenFile={(p) => void openFile(p).catch((err) => swallow(err, 'ui.open_file_failed', { path: p }, 'warn'))}
            />
          ) : activeTab === 'territory' ? (
            <AgentTerritory key={territoryTeamId ?? 'auto'} workspace="code" initialTeamId={territoryTeamId} />
          ) : activeTab === 'files' && fileCtrl.file ? (
            <FileViewerPane file={fileCtrl.file} onClose={fileCtrl.close} workspace="code" />
          ) : activeTab === 'whiteboard' ? (
            <WhiteboardPane workspace="code" prompt={whiteboardCtrl.prompt} onClose={whiteboardCtrl.close} />
          ) : activeTab === 'diff' && diff ? (
            <DiffPane
              key={diff.id}
              diffId={diff.id}
              path={diff.path}
              before={diff.before}
              after={diff.after}
              language={diffLang}
              onClose={() => { setDiff(null); setActiveTab('file') }}
            />
          ) : activePath && mediaKind ? (
            <MediaPreview path={activePath} kind={mediaKind} onReveal={revealInFolder} />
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
                // A file opened from a tool card: put the cursor on the line
                // the agent changed (the card knew it). The reveal is also
                // applied when the shown file changes (a model swap), so this
                // only has to cover the FIRST mount.
                applyPendingReveal(ed)
                // Persist the cursor/scroll for THIS FILE as the user moves —
                // batched, so the localStorage write happens once a second at
                // most during a drag.
                let saveTimer: number | null = null
                const persistEditorPosition = () => {
                  const path = activePathRef.current
                  if (!path) return
                  const pos = ed.getPosition()
                  const scrollTop = ed.getScrollTop()
                  persistWorkspaceState((doc) => {
                    if (pos) doc.editor.cursors[path] = { line: pos.lineNumber, column: pos.column }
                    if (scrollTop !== null) doc.editor.scrolls[path] = scrollTop
                  })
                }
                const scheduleSave = () => {
                  if (saveTimer !== null) window.clearTimeout(saveTimer)
                  saveTimer = window.setTimeout(() => {
                    saveTimer = null
                    persistEditorPosition()
                  }, 400)
                }
                const initPos = ed.getPosition()
                if (initPos) setCursorPos({ line: initPos.lineNumber, col: initPos.column })
                const subCursor = ed.onDidChangeCursorPosition((ev) => {
                  setCursorPos({ line: ev.position.lineNumber, col: ev.position.column })
                  scheduleSave()
                })
                const subScroll = ed.onDidScrollChange(() => scheduleSave())
                ed.onDidDispose(() => {
                  subCursor.dispose()
                  subScroll.dispose()
                  if (saveTimer !== null) window.clearTimeout(saveTimer)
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
                minimap: { enabled: minimapEnabled, scale: 1, renderCharacters: false },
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
            TerminalTabs' cleanup and kill the backend PTYs, silently
            terminating whatever's running in them (a dev server, `npm install`)
            just because the user hid the panel. */}
        <div
          className={`cdx-code__terminal ${bottomMaximized ? 'cdx-code__terminal--max' : ''}`}
          style={showTerminal ? undefined : { display: 'none' }}
        >
          <BottomWorkbenchDock
            cwd={root ?? undefined}
            activeTab={bottomTab}
            onTabChange={setBottomTab}
            problems={problems}
            maximized={bottomMaximized}
            onToggleMaximize={() => setBottomMaximized((v) => !v)}
            onClose={() => setShowTerminal(false)}
            onOpenProblem={(path, line, col) => handleOpenAtLocation(path, line, col)}
          />
        </div>

        <footer className="cdx-code__statusbar">
          {gitStatus?.isRepo && (
            <button
              type="button"
              className="cdx-code__status-btn"
              onClick={() => {
                setActiveTab('git')
                loadGitStatus()
              }}
              title={`Git branch: ${gitStatus.branch}${gitChangedCount > 0 ? ` (${gitChangedCount} changed)` : ''}`}
            >
              <GitBranch size={12} />
              <span>{gitStatus.branch || 'HEAD'}</span>
              {gitChangedCount > 0 && <span className="cdx-code__status-dirty">*</span>}
            </button>
          )}
          <button
            type="button"
            className={`cdx-code__status-btn ${showTerminal && bottomTab === 'problems' ? 'active' : ''}`}
            onClick={() => {
              setBottomTab('problems')
              setShowTerminal(true)
            }}
            title={`${errorCount} error${errorCount === 1 ? '' : 's'}, ${warningCount} warning${warningCount === 1 ? '' : 's'} — click to open Problems`}
          >
            <span className={errorCount > 0 ? 'cdx-code__status-err' : 'cdx-code__status-muted'}>
              <XCircle size={12} />
              {errorCount}
            </span>
            <span className={warningCount > 0 ? 'cdx-code__status-warn' : 'cdx-code__status-muted'}>
              <AlertTriangle size={12} />
              {warningCount}
            </span>
          </button>
          <span className="cdx-code__status-sep" aria-hidden="true" />
          <span className="cdx-code__status-item" title={`${openFiles.length} open tabs · ${dirtyCount} with unsaved edits`}>
            {openFiles.length} open{dirtyCount > 0 ? ` · ${dirtyCount} unsaved` : ''}
          </span>
          <span className="cdx-code__status-spacer" />
          {activePath && activeTab === 'file' && (
            <span className="cdx-code__status-item" title="Cursor position">
              Ln {cursorPos.line}, Col {cursorPos.col}
            </span>
          )}
          <span className="cdx-code__status-item cdx-code__status-item--hide-sm">UTF-8</span>
          <span className="cdx-code__status-item">{fileLang}</span>
          <span className="cdx-code__status-sep" aria-hidden="true" />
          <button
            type="button"
            className={`cdx-code__status-btn ${showTerminal ? 'active' : ''}`}
            onClick={() => setShowTerminal((v) => !v)}
            title={showTerminal ? 'Hide bottom panel' : 'Show bottom panel'}
            aria-label="Toggle bottom panel"
          >
            <TerminalSquare size={12} />
          </button>
          <LayoutMenu
            preset={layoutPreset}
            onApplyPreset={applyLayoutPreset}
            railVisible={railVisible}
            sidebarVisible={sidebarVisible}
            agentVisible={agentVisible}
            terminalVisible={showTerminal}
            onToggleRail={() => setRailVisible((v) => !v)}
            onToggleSidebar={() => setSidebarVisible((v) => !v)}
            onToggleAgent={() => setAgentVisible((v) => !v)}
            onToggleTerminal={() => setShowTerminal((v) => !v)}
          />
        </footer>
      </main>
      <div
        className="cdx-code__rz cdx-code__rz--agent"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize agent panel"
        onMouseDown={(e) => startResize('agent', e)}
      />
      <aside className="cdx-code__agent">
        <SubagentFocusSwitch workspace="code" onOpenFile={revealAgentFile} onShowDiff={showAgentDiff}>
        <header className="cdx-code__agent-head">
          <Bot size={14} />
          <div className="cdx-code__session-tabs" role="tablist" aria-label="Agent sessions">
            {recentSessionTabs.length > 0 ? (
              recentSessionTabs.map((s) => {
                const isActive = s.id === shownSessionId
                return (
                  <button
                    key={s.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    disabled={restoringSession === s.id}
                    className={`cdx-code__session-tab ${isActive ? 'active' : ''}`}
                    onClick={() => {
                      if (!isActive) void openSession(s).catch((err) => swallow(err, 'ui.open_session_failed', {}, 'warn'))
                    }}
                    title={s.title || 'Untitled session'}
                  >
                    <span className="cdx-code__session-tab-label">
                      {restoringSession === s.id ? 'Opening…' : s.title || 'Untitled'}
                    </span>
                  </button>
                )
              })
            ) : (
              <span className="cdx-code__session-tab active">
                <span className="cdx-code__session-tab-label">Agent</span>
              </span>
            )}
          </div>
          <div className="cdx-code__agent-head-actions">
            {/* Drawer-only close (CSS hides it on desktop): at <=860px the
                agent column is a floating panel, so it needs its own close. */}
            <button
              type="button"
              className="cdx-code__agent-newchat cdx-code__drawer-close"
              onClick={() => setAgentVisible(false)}
              title="Close agent panel"
              aria-label="Close agent panel"
            >
              <X size={14} />
            </button>
            <button
              type="button"
              className="cdx-code__agent-newchat"
              onClick={newCodeChat}
              aria-label="New session"
              title="New session — start a fresh code agent chat"
            >
              <Plus size={14} />
            </button>
            <button
              type="button"
              className={`cdx-code__agent-sessions-btn ${sessionsOpen ? 'active' : ''}`}
              onClick={() => setSessionsOpen((v) => !v)}
              aria-label="Session history"
              aria-expanded={sessionsOpen}
              title="Session history — open or migrate past sessions"
            >
              <History size={14} />
            </button>
          </div>
          {sessionsOpen && (
            <div className="cdx-code__sessions" role="menu" aria-label="Past sessions">
              <div className="cdx-code__sessions-head">Past sessions</div>
              {codeSessions.length === 0 ? (
                <div className="cdx-code__sessions-empty">No past sessions yet.</div>
              ) : (
                codeSessions.map((s) => (
                  <div key={s.id} className="cdx-code__sessions-row">
                    <button
                      type="button"
                      className="cdx-code__sessions-title cdx-code__sessions-open"
                      disabled={restoringSession === s.id}
                      onClick={() => void openSession(s).catch((err) => swallow(err, 'ui.open_session_failed', {}, 'warn'))}
                      title="Open this session — restore its conversation and continue it"
                    >
                      {restoringSession === s.id ? 'Opening…' : s.title || 'Untitled session'}
                    </button>
                    <button
                      type="button"
                      className="cdx-code__sessions-migrate"
                      disabled={migrating === s.id}
                      onClick={() => void migrateSession(s).catch((err) => swallow(err, 'ui.migrate_session_failed', {}, 'warn'))}
                      title="Summarise this session and feed it into the working session's context"
                    >
                      {migrating === s.id ? 'Migrating…' : 'Migrate'}
                    </button>
                  </div>
                ))
              )}
              <div className="cdx-code__sessions-note">
                <strong>Open</strong> restores that session and continues it. <strong>Migrate</strong>{' '}
                summarises it and drops it into THIS session&apos;s context — the running agent is never
                interrupted.
              </div>
            </div>
          )}
        </header>
        <div className="cdx-code__agent-stream" ref={agentStreamRef}>
          {codeTasks.length === 0 ? (
            <p className="cdx-code__agent-empty">Ask the agent to work on your code.</p>
          ) : (
            <MessageList tasks={codeTasks} onOpenFile={revealAgentFile} onShowDiff={showAgentDiff} revertState={revertState} onRevert={onRevert} turnOffset={turnOffset} />
          )}
        </div>
        <>
            <ArtifactsBar scope="code" />
            <div className="cdx-code__agent-composer">
              <BackgroundCommandsStrip taskId={codeTasks[codeTasks.length - 1]?.taskId} />
              <Composer
                onSend={(t, ctx, atts) => sendToCode(t, ctx, atts)}
                placeholder="Ask the code agent…"
                compact
                workspace="code"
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
                gitTarget={{
                  root,
                  loading: gitLoading,
                  branches: gitBranches,
                  worktrees: gitWorktrees,
                  ahead: gitAheadBehind.ahead,
                  behind: gitAheadBehind.behind,
                  upstream: gitAheadBehind.upstream || undefined,
                  onCheckoutBranch: (name) =>
                    void gitCheckoutBranch(name).catch((err) => pushToast(`Checkout failed: ${errorText(err, 'failed')}`, 'error')),
                  onSwitchWorktree: (path) =>
                    void switchToPath(path).catch((err) => pushToast(`Switch worktree failed: ${errorText(err, 'failed')}`, 'error')),
                  onCreateBranch: (name) =>
                    void gitCreateBranch(name).catch((err) => pushToast(`Create branch failed: ${errorText(err, 'failed')}`, 'error')),
                  onCreateWorktree: (name, base) =>
                    void gitCreateWorktree(name, base).catch((err) => pushToast(`Create worktree failed: ${errorText(err, 'failed')}`, 'error')),
                  onRefresh: () => void refreshGitState().catch((err) => swallow(err, 'ui.git_refresh_failed', {}, 'warn')),
                  busy: gitBusy
                }}
              />
            </div>
        </>
        </SubagentFocusSwitch>
      </aside>
    </div>
  )
}

// Parent directory of a path (the segment before the basename), shown dimmed
// under each recents entry so two same-named folders are distinguishable.






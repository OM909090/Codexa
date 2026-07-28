import { swallow } from '@shared/swallow'
import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import Editor, { DiffEditor } from '@monaco-editor/react'
import '../lib/monacoSetup'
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
  PenTool
} from 'lucide-react'
import type { FileNode } from '@shared/ipc'
import { parseSessionWorkspace } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { useAgentStream } from '../hooks/useAgentStream'
import { deriveAgentActivity } from '../lib/agentActivity'
import { useStickToBottom } from '../hooks/useStickToBottom'
import { useProviderControls } from '../hooks/useProviderControls'
import { useMicCapture } from '../hooks/useMicCapture'
import { useAgentControl } from '../hooks/useAgentControl'
import { useFileView } from '../hooks/useFileView'
import { FileViewerPane } from './FileViewerPane'
import { WhiteboardPane } from './WhiteboardPane'
import { Composer } from '../components/Composer'
import { MessageList } from '../components/MessageList'
import { ArtifactsBar } from '../components/ArtifactsBar'
import { Button } from '../components/Button'
import { pushToast } from '../components/Toast'
import { TerminalPane } from '../components/TerminalPane'
import { BrowserView } from './BrowserView'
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
  const mic = useMicCapture()
  const browserCtrl = useAgentControl('code', 'browser')
  const fileCtrl = useFileView('code')
  // The agent's whiteboard (tldraw) surface — reuses the generic agent-control
  // hook (its browser-only special-casing is guarded, so 'whiteboard' just
  // toggles active/close like the file pane).
  const whiteboardCtrl = useAgentControl('code', 'whiteboard')
  const [root, setRoot] = useState<string | null>(null)
  // Resizable panel widths (agent panel + file tree), persisted across sessions.
  const [agentW, setAgentW] = useState(() => clampW(Number(localStorage.getItem('cdx.code.agentW')) || 340, 260, 620))
  const [treeW, setTreeW] = useState(() => clampW(Number(localStorage.getItem('cdx.code.treeW')) || 220, 160, 520))
  const [tree, setTree] = useState<FileNode[]>([])
  const [activePath, setActivePath] = useState<string | null>(null)
  const [openFiles, setOpenFiles] = useState<string[]>([])
  const [activeTab, setActiveTab] = useState<'browser' | 'file' | 'diff' | 'files' | 'whiteboard'>('file')
  const [content, setContent] = useState('')
  const [dirty, setDirty] = useState(false)
  // Live agent-edit diff (before → after) shown in a dedicated tab with native
  // red/green gutters when the agent writes a file.
  const [diff, setDiff] = useState<{ path: string; before: string; after: string } | null>(null)
  // Pending write_file calls awaiting their result, keyed by toolId, so we can
  // snapshot "before" at call time (race-free) and show the diff on success.
  const pendingWritesRef = useRef<Map<string, { path: string; before: string; after: string; reread: boolean }>>(new Map())
  const activePathRef = useRef<string | null>(null)
  // Set of open paths with unsaved edits — drives per-tab dirty dots and the
  // confirm-on-close guard so background edits aren't silently lost.
  const [dirtyPaths, setDirtyPaths] = useState<Set<string>>(new Set())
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
  const editorContentRef = useRef('')
  // Per-path edit buffers so switching tabs keeps unsaved changes in memory
  // instead of reloading from disk and discarding edits.
  const buffersRef = useRef<Map<string, { text: string; dirty: boolean }>>(new Map())

  const openProject = useCallback(async () => {
    if (!hasBridge) return
    try {
      const r = await codexa.openProject()
      if (!r) return
      // A new project root invalidates every open tab/buffer from the old one —
      // their absolute paths belong to a root that's no longer granted, so a
      // later save would either fail (PathValidator rejects it) or, if the
      // paths happen to collide, silently write into the wrong project. Reset
      // the editor state before switching so no stale tab survives the swap.
      buffersRef.current.clear()
      pendingWritesRef.current.clear()
      setOpenFiles([])
      setActivePath(null)
      setContent('')
      editorContentRef.current = ''
      setDirty(false)
      setDirtyPaths(new Set())
      setDiff(null)
      setActiveTab('file')
      setRoot(r)
      const t = await codexa.getFileTree(r)
      setTree(t)
    } catch (err) {
      console.error('[code] open project failed:', err)
      pushToast('Failed to open folder', 'error')
    }
  }, [])

  const openFile = useCallback(async (path: string) => {
    setActivePath(path)
    setActiveTab('file')
    setOpenFiles((prev) => (prev.includes(path) ? prev : [...prev, path]))
    // Already open with an in-memory buffer → restore it (keeps unsaved edits).
    const buffered = buffersRef.current.get(path)
    if (buffered) {
      setContent(buffered.text)
      editorContentRef.current = buffered.text
      setDirty(buffered.dirty)
      return
    }
    try {
      const text = await codexa.readFile(path)
      buffersRef.current.set(path, { text, dirty: false })
      // Guard against a stale response: if the user switched to a different
      // file while this read was in flight, applying it now would overwrite
      // the file CURRENTLY being edited (and its ref used by saveFile) with
      // this one's content — a silent cross-file data-corruption risk. The
      // buffer write above still happened, so the correct content is cached
      // for whenever this file is actually reopened.
      if (activePathRef.current !== path) return
      setContent(text)
      editorContentRef.current = text
      setDirty(false)
    } catch {
      pushToast('Failed to read file', 'error')
    }
  }, [])

  const closeFile = useCallback((path: string) => {
    // Guard against silent data loss: confirm before discarding unsaved edits.
    if (buffersRef.current.get(path)?.dirty) {
      const ok = window.confirm(`Discard unsaved changes to ${path.split(/[\\/]/).pop()}?`)
      if (!ok) return
    }
    buffersRef.current.delete(path)
    setDirtyPaths((prev) => {
      if (!prev.has(path)) return prev
      const next = new Set(prev)
      next.delete(path)
      return next
    })
    setOpenFiles((prev) => {
      const next = prev.filter((p) => p !== path)
      setActivePath((cur) => {
        if (cur !== path) return cur
        const fallback = next[next.length - 1] ?? null
        if (fallback) void openFile(fallback)
        return fallback
      })
      return next
    })
  }, [openFile])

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

  // Keep a ref of the active path so the agent-event listener (a stable closure)
  // can compare against it without re-subscribing on every tab switch.
  useEffect(() => { activePathRef.current = activePath }, [activePath])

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

  const refreshTree = useCallback(() => {
    if (!hasBridge || !root) return
    void codexa
      .getFileTree(root)
      .then(setTree)
      .catch((err) => swallow(err, 'ui.file_tree_failed', {}, 'warn'))
  }, [root])

  // Live wiring to the code agent's file activity: reveal the file it touches,
  // reload it after a write, show a red/green diff of what changed, and keep the
  // file tree in sync (so agent-created files appear without a manual refresh).
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onAgentEvent((e) => {
      if (!('workspace' in e) || e.workspace !== 'code') return
      // Snapshot "before" at call time (race-free). write_file carries the full
      // new content in its input; edit_file is a surgical patch, so we re-read
      // the file after it succeeds to compute the real "after".
      if (e.type === 'tool_call' && (e.name === 'write_file' || e.name === 'edit_file') && typeof e.input?.path === 'string') {
        const abs = resolveAbs(e.input.path)
        const before = buffersRef.current.get(abs)?.text ?? ''
        const reread = e.name === 'edit_file'
        const after = !reread && typeof e.input.content === 'string' ? e.input.content : ''
        pendingWritesRef.current.set(e.toolId, { path: abs, before, after, reread })
      } else if (e.type === 'tool_result') {
        const pend = pendingWritesRef.current.get(e.toolId)
        if (!pend) return
        pendingWritesRef.current.delete(e.toolId)
        if (e.isError) return
        const apply = (after: string): void => {
          buffersRef.current.set(pend.path, { text: after, dirty: false })
          if (activePathRef.current === pend.path) {
            setContent(after)
            editorContentRef.current = after
            setDirty(false)
          }
          setOpenFiles((prev) => (prev.includes(pend.path) ? prev : [...prev, pend.path]))
          if (pend.before !== after) {
            setDiff({ path: pend.path, before: pend.before, after })
            setActiveTab('diff')
          }
          refreshTree()
        }
        if (pend.reread) {
          void codexa.readFile(pend.path).then(apply).catch(() => refreshTree())
        } else {
          apply(pend.after)
        }
      }
    })
  }, [resolveAbs, refreshTree])

  // Reveal a file the agent is working on (invoked from the tool rows).
  const revealAgentFile = useCallback((p: string) => { void openFile(resolveAbs(p)) }, [openFile, resolveAbs])

  const saveFile = useCallback(async () => {
    if (!activePath) return
    try {
      await codexa.writeFile(activePath, editorContentRef.current)
      buffersRef.current.set(activePath, { text: editorContentRef.current, dirty: false })
      setDirty(false)
      setDirtyPaths((prev) => {
        if (!prev.has(activePath)) return prev
        const next = new Set(prev)
        next.delete(activePath)
        return next
      })
      pushToast('File saved', 'success', 1800)
    } catch {
      pushToast('Failed to save file', 'error')
    }
  }, [activePath])

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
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
          <Button size="xs" variant="ghost" iconOnly onClick={openProject} aria-label="Open project">
            <FolderOpen size={14} />
          </Button>
        </div>
        <div className="cdx-code__tree-scroll">
          {tree.length === 0 ? (
            <div className="cdx-code__empty">
              <FolderOpen size={22} />
              <p>No project open</p>
              <Button size="sm" variant="outline" onClick={openProject}>
                Open folder
              </Button>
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
        </div>

        <div className="cdx-code__editor-head">
          <span className="cdx-code__filename">
            {activeTab === 'browser'
              ? 'Agent Browser'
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
          {activeTab === 'browser' ? (
            <BrowserView workspace="code" />
          ) : activeTab === 'files' && fileCtrl.file ? (
            <FileViewerPane file={fileCtrl.file} onClose={fileCtrl.close} workspace="code" />
          ) : activeTab === 'whiteboard' ? (
            <WhiteboardPane workspace="code" prompt={whiteboardCtrl.prompt} onClose={whiteboardCtrl.close} />
          ) : activeTab === 'diff' && diff ? (
            <DiffEditor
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
              language={fileLang}
              value={content}
              loading={<div className="cdx-code__editor-empty"><Loader2 size={20} className="cdx-spin" /><p>Loading editor…</p></div>}
              onChange={(v) => {
                const text = v ?? ''
                editorContentRef.current = text
                if (activePath) {
                  buffersRef.current.set(activePath, { text, dirty: true })
                  setDirtyPaths((prev) => {
                    if (prev.has(activePath)) return prev
                    const next = new Set(prev)
                    next.add(activePath)
                    return next
                  })
                }
                setDirty(true)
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
            <MessageList tasks={codeTasks} onOpenFile={revealAgentFile} />
          )}
        </div>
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
            onCancel={() => codexa.cancelWorkspace('code')}
            onMic={mic.toggle}
            recording={mic.recording}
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
      </aside>
    </div>
  )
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

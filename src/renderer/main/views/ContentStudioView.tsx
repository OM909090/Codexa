import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent
} from 'react'
import { Clapperboard, Plus, Play, Download, Trash2, Loader2, Music, Type as TypeIcon, Film, Image as ImageIcon, RefreshCw, Upload, Sparkles, FolderOpen, Minus, X, ArrowLeft, Globe, Wand2, Scissors, ChevronDown, Sliders, Trash, Eye, EyeOff, ListChecks, CheckCircle2, Circle } from 'lucide-react'
import {
  ASPECT_PLATFORMS,
  ASPECT_RATIOS,
  timelineDuration,
  type AspectRatio,
  type RenderFormat,
  type StudioAsset,
  type StudioGathering,
  type Timeline,
  type TimelineSummary
} from '@shared/video'
import { OP_BY_ID, opsByCategory, type OpParam } from '@shared/studio/ops'
import type { ChatAttachment } from '@shared/ipc'
import { parseSessionWorkspace, type TodoItem } from '@shared/types'
import { swallow } from '@shared/swallow'
import { codexa, hasBridge } from '../lib/api'
import { useAgentStream } from '../hooks/useAgentStream'
import { useProviderControls } from '../hooks/useProviderControls'
import { useAgentControl } from '../hooks/useAgentControl'
import { useFileTabs } from '../hooks/useFileTabs'
import { useRenderArtifacts } from '../hooks/useRenderArtifacts'
import { deriveAgentActivity } from '../lib/agentActivity'
import { pushToast } from '../components/Toast'
import { Button } from '../components/Button'
import { Composer, type Suggestion } from '../components/Composer'
import { MessageList } from '../components/MessageList'
import { RenderDock } from './RenderDock'
import './ContentStudioView.css'

/** Quick prompts that seed the studio agent (Level-3 intent → it decomposes into video_* tools). */
const STUDIO_SUGGESTIONS: Suggestion[] = [
  { id: 'reel', label: 'New reel', icon: <Film size={14} />, prompt: 'Create a 9:16 reel timeline and plan a punchy 30-second, hook-first edit.' },
  { id: 'captions', label: 'Auto-caption', icon: <TypeIcon size={14} />, prompt: 'Auto-caption the clips in my current timeline and burn the captions in.' },
  { id: 'trending', label: 'Trending style', icon: <Sparkles size={14} />, prompt: 'Analyze a trending short\u2019s pacing and captions, then make an original clip in that style.' }
]

/** Smallest the center preview column may shrink to while dragging a side panel. */
const MIN_CENTER_W = 280

/**
 * The Content Studio workspace view. The `studio` AGENT builds the video by
 * driving the video_* tools (the timeline is the single source of truth); this
 * view is the human window into it — pick a project, watch the timeline the
 * agent is assembling, and render/export the result. It never edits pixels.
 */
export function ContentStudioView() {
  const [timelines, setTimelines] = useState<TimelineSummary[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  // Each PROJECT (timeline) owns its OWN studio chat session, so re-selecting a
  // project restores that project's conversation instead of one shared thread
  // leaking across every project. Persisted map: timelineId → studio sessionId.
  const [projectSessions, setProjectSessions] = useState<Record<string, string>>(() => readProjectSessions())
  const [detail, setDetail] = useState<Timeline | null>(null)
  const [aspect, setAspect] = useState<AspectRatio>('9:16')
  const [busy, setBusy] = useState<string | null>(null)
  // The last render loaded as a data URL for the inline Preview player.
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const alive = useRef(true)
  // The render timestamp currently shown in the player, so we reload the inline
  // preview exactly once when a NEW render lands (agent- or user-triggered).
  const previewedAtRef = useRef(0)

  // ── File dock: everything the studio gathered/produced for THIS project ─────
  // The ledger feed (live), plus the in-flight "gathering" status so the user can
  // see a download/generation happening instead of a frozen panel.
  const [assets, setAssets] = useState<StudioAsset[]>([])
  const [gathering, setGathering] = useState<StudioGathering | null>(null)
  const [filesOpen, setFilesOpen] = useState(false)
  const [filesMin, setFilesMin] = useState(false)
  // Signed reader: the drag offset is legitimately negative when the dock is
  // moved left/up, and `readNum` (positive-only) would silently snap it back to 0.
  const [filesPos, setFilesPos] = useState<{ x: number; y: number }>(() => ({
    x: readSigned('cdx.studio.filesX'),
    y: readSigned('cdx.studio.filesY')
  }))
  /** A clicked asset shown in the center preview instead of the render. */
  const [assetPreview, setAssetPreview] = useState<{ dataUrl: string; kind: string; name: string } | null>(null)
  /** The clip open in the Inspector (a video OR audio clip id). */
  const [inspectClipId, setInspectClipId] = useState<string | null>(null)
  /** The player element, so clicking the timeline can seek it. */
  const videoRef = useRef<HTMLVideoElement | null>(null)

  // The studio agent's live conversation — its OWN workspace stream. This is the
  // human↔agent panel: the user asks for a video, the agent drives the video_*
  // tools, and the timeline (left) updates live via onStudioChanged.
  const { tasks, clear } = useAgentStream('studio')
  // The live plan (write_todos): the running task's checklist, else the most
  // recent task that has one. Pinned to the top of the chat via StudioTodoBar so
  // it stays visible as the conversation grows.
  const currentTodos = useMemo<TodoItem[]>(() => {
    const running = tasks.find((t) => t.status === 'running' && (t.todos?.length ?? 0) > 0)
    if (running?.todos) return running.todos
    for (let i = tasks.length - 1; i >= 0; i--) {
      const t = tasks[i]
      if (t?.todos && t.todos.length > 0) return t.todos
    }
    return []
  }, [tasks])
  const provider = useProviderControls()
  const streamRef = useRef<HTMLDivElement>(null)
  const runningTask = tasks.find((t) => t.status === 'running')
  const agentBusy = runningTask !== undefined
  const activity = deriveAgentActivity(runningTask)

  // Shared render-dock surfaces for the studio workspace: the agent's browser,
  // whiteboard, opened files, and streamed artifacts all render in the studio's
  // OWN render area (alongside Preview + Timeline) instead of yanking the user
  // to another view — this is the studio's rendering area for browser + docs.
  const browserCtrl = useAgentControl('studio', 'browser')
  const whiteboardCtrl = useAgentControl('studio', 'whiteboard')
  const fileTabs = useFileTabs('studio')
  const artifactTabs = useRenderArtifacts('studio')

  // Export container / quality for render + export.
  const [format, setFormat] = useState<RenderFormat>('mp4')

  // Resizable columns (chat | preview | dock). Widths persist across sessions and
  // are re-clamped to the container so the side panels can never squeeze the
  // center to nothing or push the dock off-screen.
  //
  // Defaults give BOTH side panels room to breathe out of the box: a chat wide
  // enough for its full suggestion row, and a dock wide enough that the
  // timeline's Video/Audio/Captions columns stay readable instead of squeezing
  // to a few pixels each. The `.v2` key suffix supersedes the earlier, narrower
  // saved widths once so this balanced default actually takes effect (the user
  // can still resize afterward — that persists under the same v2 key).
  const gridRef = useRef<HTMLDivElement>(null)
  const [chatW, setChatW] = useState<number>(() => clampNum(readNum('cdx.studio.chatW.v2', 380), 240, 680))
  const [dockW, setDockW] = useState<number>(() => clampNum(readNum('cdx.studio.dockW.v2', 480), 300, 760))
  const widthsRef = useRef({ chatW, dockW })
  widthsRef.current = { chatW, dockW }

  useEffect(() => {
    try { localStorage.setItem('cdx.studio.chatW.v2', String(Math.round(chatW))) } catch (err) { swallow(err, 'studio.ls_write_failed', {}) }
  }, [chatW])
  useEffect(() => {
    try { localStorage.setItem('cdx.studio.dockW.v2', String(Math.round(dockW))) } catch (err) { swallow(err, 'studio.ls_write_failed', {}) }
  }, [dockW])
  // Persist the project→session map so switching projects restores the right
  // chat across reloads.
  useEffect(() => {
    try { localStorage.setItem('cdx.studio.projectSessions', JSON.stringify(projectSessions)) } catch (err) { swallow(err, 'studio.ls_write_failed', {}) }
  }, [projectSessions])

  // Keep both side columns within the container (min 280px center) on window resize.
  useEffect(() => {
    const reclamp = (): void => {
      const grid = gridRef.current
      if (!grid) return
      const w = grid.getBoundingClientRect().width
      setChatW((c) => clampNum(c, 240, Math.max(240, w - widthsRef.current.dockW - MIN_CENTER_W)))
      setDockW((d) => clampNum(d, 300, Math.max(300, w - widthsRef.current.chatW - MIN_CENTER_W)))
    }
    reclamp()
    window.addEventListener('resize', reclamp)
    return () => window.removeEventListener('resize', reclamp)
  }, [])

  const beginResize = (which: 'chat' | 'dock') => (e: ReactPointerEvent<HTMLDivElement>): void => {
    e.preventDefault()
    const grid = gridRef.current
    if (!grid) return
    const onMove = (ev: PointerEvent): void => {
      const rect = grid.getBoundingClientRect()
      if (which === 'chat') {
        const max = Math.max(240, rect.width - widthsRef.current.dockW - MIN_CENTER_W)
        setChatW(clampNum(ev.clientX - rect.left, 240, max))
      } else {
        const max = Math.max(300, rect.width - widthsRef.current.chatW - MIN_CENTER_W)
        setDockW(clampNum(rect.right - ev.clientX, 300, max))
      }
    }
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      document.body.classList.remove('cdx-col-resizing')
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    document.body.classList.add('cdx-col-resizing')
  }

  const refreshList = useCallback(async () => {
    if (!hasBridge) return
    try {
      const items = await codexa.listTimelines()
      if (!alive.current) return
      setTimelines(items)
      setSelectedId((cur) => cur ?? items[0]?.id ?? null)
    } catch (err) {
      pushToast(errorText(err, 'Could not load timelines'), 'error')
    }
  }, [])

  const loadDetail = useCallback(async (id: string) => {
    if (!hasBridge) return
    try {
      const t = await codexa.getTimeline(id)
      if (alive.current) setDetail(t)
    } catch (err) {
      pushToast(errorText(err, 'Could not load the timeline'), 'error')
    }
  }, [])

  useEffect(() => {
    alive.current = true
    void refreshList()
    return () => { alive.current = false }
  }, [refreshList])

  // Live-refresh whenever the agent edits/renders a timeline — and FOLLOW the
  // timeline it just touched. The studio agent drives its OWN timeline (it
  // creates/edits by id in its conversation), which is usually a different id
  // than whatever the UI happens to have selected. Without following the event's
  // id, the user watches an empty selected timeline while the agent fills a
  // different one. Switching selection to the changed id makes the timeline
  // track + preview reflect exactly what the agent is doing.
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onStudioChanged((p) => {
      const changedId = p?.id
      void refreshList()
      setSelectedId((cur) => {
        // A different timeline changed → follow it. The [selectedId] effect then
        // loads its detail and resets the preview for the new selection.
        if (changedId && changedId !== cur) return changedId
        // Same timeline (or no id) → reload the current detail live so newly
        // added clips/overlays/renders show without a manual refresh.
        if (cur) void loadDetail(cur)
        return cur
      })
    })
  }, [refreshList, loadDetail])

  useEffect(() => {
    if (selectedId) void loadDetail(selectedId)
    else setDetail(null)
    setPreviewUrl(null)
    setAssetPreview(null)
    previewedAtRef.current = 0
  }, [selectedId, loadDetail])

  // Surface the studio agent's continuing conversation on mount (so switching
  // into the workspace re-shows the transcript, incl. background turns).
  useEffect(() => {
    if (!hasBridge) return
    void codexa.restoreWorkspaceSession('studio').catch((err) => swallow(err, 'studio.restore_session_failed', {}, 'warn'))
  }, [])

  // Reset the transcript when a genuinely fresh studio session starts.
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onSessionCreated((id) => {
      if (parseSessionWorkspace(id) === 'studio') clear()
    })
  }, [clear])

  // Auto-follow the conversation while it streams, unless scrolled up to read.
  useEffect(() => {
    const el = streamRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 160
    if (nearBottom) el.scrollTop = el.scrollHeight
  }, [tasks])

  // Backfill state for projects with no stored session mapping (see below).
  const resolvingRef = useRef<Set<string>>(new Set())
  const noSessionRef = useRef<Set<string>>(new Set())
  const selectedIdRef = useRef<string | null>(selectedId)
  selectedIdRef.current = selectedId

  // Find (once, then cache) the studio session that actually worked on a
  // timeline, by scanning persisted transcripts for its id in the tool trail.
  // This is what lets an OLDER project — one created before the per-project
  // session map existed, or by the agent mid-conversation — still restore its
  // original conversation instead of leaving the chat unchanged. Bounded to
  // studio sessions and run at most once per project.
  const resolveProjectSession = useCallback(async (id: string): Promise<void> => {
    if (!hasBridge || resolvingRef.current.has(id) || noSessionRef.current.has(id)) return
    resolvingRef.current.add(id)
    try {
      const sessions = await codexa.listSessions(300)
      const studio = sessions.filter((s) => s.workspace === 'studio').sort((a, b) => b.createdAt - a.createdAt)
      let best: { sid: string; hits: number } | null = null
      for (const s of studio) {
        const msgs = await codexa.getSessionMessages(s.id)
        if (!alive.current) return
        let hits = 0
        for (const m of msgs) {
          if (m.content.includes(id)) hits += 1
          // The timeline id shows up in video_* tool inputs/results.
          const trail = `${JSON.stringify(m.toolUses ?? [])}${JSON.stringify(m.toolResults ?? [])}`
          if (trail.includes(id)) hits += 1
        }
        if (hits > 0 && (best === null || hits > best.hits)) best = { sid: s.id, hits }
      }
      if (best) {
        const sid = best.sid
        setProjectSessions((map) => ({ ...map, [id]: sid }))
        // Only swap the transcript if the user is still on this project.
        if (selectedIdRef.current === id) await codexa.restoreSession(sid)
      } else {
        // Nothing ever worked on this timeline → don't rescan on every click.
        noSessionRef.current.add(id)
      }
    } catch (err) {
      swallow(err, 'studio.resolve_project_session_failed', { id }, 'warn')
    } finally {
      resolvingRef.current.delete(id)
    }
  }, [])

  // Selecting a project loads its timeline (preview + tracks) AND restores its
  // own chat session so the conversation on screen matches the project.
  //   • Projects made via "+ New" carry a stored session id → restore directly.
  //   • Older / agent-created projects have none → resolve it from the backend
  //     transcripts (cached), so their chat still comes back.
  const selectProject = useCallback((id: string | null): void => {
    setSelectedId(id)
    if (!id || !hasBridge) return
    const sid = projectSessions[id]
    if (sid) {
      void codexa.restoreSession(sid).catch((err) => swallow(err, 'studio.restore_project_session_failed', { id }, 'warn'))
    } else {
      void resolveProjectSession(id).catch((err) => swallow(err, 'studio.resolve_project_session_failed', { id }, 'warn'))
    }
  }, [projectSessions, resolveProjectSession])

  const createTimeline = async (): Promise<void> => {
    setBusy('create')
    try {
      const t = await codexa.createTimeline({ aspect })
      // A new PROJECT starts a fresh studio SESSION, and we REMEMBER which
      // session belongs to which project so re-selecting the project later
      // restores its own conversation (previously "+ New" spawned a project but
      // left the old chat, decoupling the two, and switching projects never
      // brought a project's thread back). onSessionCreated resets the transcript
      // for 'studio'. Best-effort: a session hiccup must not block creation.
      try {
        const s = await codexa.startNewSession('studio')
        if (s.sessionId) setProjectSessions((m) => ({ ...m, [t.id]: s.sessionId }))
      } catch (err) {
        swallow(err, 'studio.new_session_failed', {})
      }
      await refreshList()
      setSelectedId(t.id)
      pushToast(`Created "${t.title}" — new session started`, 'success')
    } catch (err) {
      pushToast(errorText(err, 'Could not create a timeline'), 'error')
    } finally {
      setBusy(null)
    }
  }

  const removeTimeline = async (id: string): Promise<void> => {
    if (!window.confirm('Delete this timeline and its renders?')) return
    try {
      await codexa.deleteTimeline(id)
      if (selectedId === id) setSelectedId(null)
      // Drop the deleted project's session mapping so the map can't grow stale.
      setProjectSessions((m) => {
        if (!(id in m)) return m
        const next = { ...m }
        delete next[id]
        return next
      })
      await refreshList()
    } catch (err) {
      pushToast(errorText(err, 'Could not delete the timeline'), 'error')
    }
  }

  // Pull the last render into the inline player (data URL). Null = none yet or
  // too large to inline — we tell the user to open the file instead.
  const loadPreview = useCallback(async (id: string): Promise<void> => {
    try {
      const r = await codexa.previewRender(id)
      if (!alive.current) return
      setPreviewUrl(r?.dataUrl ?? null)
      if (!r) pushToast('Render is too large to preview inline — open it from the saved file path.', 'info', 6000)
    } catch (err) {
      swallow(err, 'studio.preview_load_failed', {})
      if (alive.current) setPreviewUrl(null)
    }
  }, [])

  // Auto-refresh the inline player whenever a NEW render lands for the selected
  // timeline. The agent renders via its own tools (not the UI Render button), so
  // without this the player keeps showing the previous cut until a manual reload.
  useEffect(() => {
    const at = detail?.lastRender?.at ?? 0
    if (!selectedId || at === 0 || at === previewedAtRef.current) return
    previewedAtRef.current = at
    void loadPreview(selectedId)
  }, [detail?.lastRender?.at, selectedId, loadPreview])

  // ── File dock wiring ────────────────────────────────────────────────────────
  const refreshAssets = useCallback(async (id: string): Promise<void> => {
    if (!hasBridge) return
    try {
      const list = await codexa.listStudioAssets(id)
      if (alive.current) setAssets(list)
    } catch (err) {
      swallow(err, 'studio.assets_load_failed', {})
    }
  }, [])

  useEffect(() => {
    if (selectedId) void refreshAssets(selectedId)
    else setAssets([])
  }, [selectedId, refreshAssets])

  // Live: the agent recorded a new asset (download / generated image / voiceover /
  // captured frame / render) → the dock updates itself, no manual refresh.
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onStudioAsset((p) => {
      if (!p?.timelineId) return
      setSelectedId((cur) => {
        if (p.timelineId === cur) void refreshAssets(cur)
        return cur
      })
    })
  }, [refreshAssets])

  // Live: in-flight gathering (downloading / generating). Auto-clears shortly
  // after it finishes so the strip doesn't linger.
  useEffect(() => {
    if (!hasBridge) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsub = codexa.onStudioGathering((p) => {
      if (!p) return
      setGathering(p)
      if (timer) clearTimeout(timer)
      if (p.state !== 'start') timer = setTimeout(() => setGathering(null), p.state === 'error' ? 8000 : 2500)
    })
    return () => {
      if (timer) clearTimeout(timer)
      unsub()
    }
  }, [])

  useEffect(() => {
    try {
      localStorage.setItem('cdx.studio.filesX', String(Math.round(filesPos.x)))
      localStorage.setItem('cdx.studio.filesY', String(Math.round(filesPos.y)))
    } catch (err) {
      swallow(err, 'studio.ls_write_failed', {})
    }
  }, [filesPos])

  /** Drag the File dock anywhere by its header (it is a free-floating panel). */
  const beginFilesDrag = (e: ReactPointerEvent<HTMLDivElement>): void => {
    e.preventDefault()
    const startX = e.clientX
    const startY = e.clientY
    const from = { ...filesPos }
    const onMove = (ev: PointerEvent): void => {
      setFilesPos({ x: from.x + (ev.clientX - startX), y: from.y + (ev.clientY - startY) })
    }
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      document.body.classList.remove('cdx-col-resizing')
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    document.body.classList.add('cdx-col-resizing')
  }

  /** Click an asset → preview that exact file in the center panel. */
  const openAsset = async (a: StudioAsset): Promise<void> => {
    if (!hasBridge) return
    try {
      const r = await codexa.previewStudioAsset(a.timelineId, a.path)
      if (!alive.current) return
      if (!r) {
        pushToast(`${a.name} can't be previewed inline — open it from ${a.path}`, 'info', 6000)
        return
      }
      setAssetPreview({ dataUrl: r.dataUrl, kind: r.kind, name: a.name })
    } catch (err) {
      swallow(err, 'studio.asset_preview_failed', {})
      pushToast('Could not preview that file', 'error')
    }
  }

  // ── Inspector: hand-drive the op catalog on the selected clip ────────────────
  // Every mutation reloads the timeline detail, so the effect stack, the timeline
  // lanes and the agent's own view of the project stay in lockstep.
  const afterOpChange = useCallback(async (): Promise<void> => {
    setSelectedId((cur) => {
      if (cur) void loadDetail(cur)
      return cur
    })
  }, [loadDetail])

  const applyOp = useCallback(async (clipId: string, op: string): Promise<void> => {
    if (!hasBridge || !selectedId) return
    try {
      const res = await codexa.applyClipOp(selectedId, clipId, op)
      await afterOpChange()
      pushToast(`Added ${res.label}`, 'success', 2500)
    } catch (err) {
      pushToast(errorText(err, 'Could not apply that effect'), 'error')
    }
  }, [selectedId, afterOpChange])

  const updateOp = useCallback(async (clipId: string, opId: string, patch: { params?: Record<string, unknown>; enabled?: boolean }): Promise<void> => {
    if (!hasBridge || !selectedId) return
    try {
      await codexa.updateClipOp(selectedId, clipId, opId, patch)
      await afterOpChange()
    } catch (err) {
      pushToast(errorText(err, 'Could not update that effect'), 'error')
    }
  }, [selectedId, afterOpChange])

  const removeOp = useCallback(async (clipId: string, opId?: string): Promise<void> => {
    if (!hasBridge || !selectedId) return
    try {
      await codexa.removeClipOp(selectedId, clipId, opId)
      await afterOpChange()
    } catch (err) {
      pushToast(errorText(err, 'Could not remove that effect'), 'error')
    }
  }, [selectedId, afterOpChange])

  /** Seek the player to a timeline position (clicking a portion of the timeline). */
  const seekPreview = useCallback((sec: number): void => {
    const v = videoRef.current
    if (!v) {
      pushToast('Load the preview first, then click the timeline to jump to a moment.', 'info', 5000)
      return
    }
    try {
      v.currentTime = Math.max(0, sec)
    } catch (err) {
      swallow(err, 'studio.seek_failed', {})
    }
  }, [])

  const doRender = async (): Promise<void> => {
    if (!selectedId) return
    setBusy('render')
    try {
      const res = await codexa.renderTimeline(selectedId, format)
      pushToast(res.ok ? 'Rendered' : res.message, res.ok ? 'success' : 'error', res.ok ? 3000 : 9000)
      if (res.ok) await loadPreview(selectedId)
    } catch (err) {
      pushToast(errorText(err, 'Render failed'), 'error')
    } finally {
      setBusy(null)
    }
  }

  const doExport = async (): Promise<void> => {
    if (!selectedId) return
    setBusy('export')
    try {
      const res = await codexa.exportTimeline(selectedId, format)
      pushToast(res.ok ? `Saved to ${res.path}` : res.message, res.ok ? 'success' : 'error', res.ok ? 5000 : 9000)
      if (res.ok) await loadPreview(selectedId)
    } catch (err) {
      pushToast(errorText(err, 'Export failed'), 'error')
    } finally {
      setBusy(null)
    }
  }

  // User upload: open the native picker and import the chosen media into the
  // selected timeline (copied into the project + added as clips).
  const doImport = async (): Promise<void> => {
    if (!selectedId) return
    setBusy('import')
    try {
      const t = await codexa.importMedia(selectedId)
      if (t) {
        setDetail(t)
        await refreshList()
        pushToast('Imported media into the timeline', 'success')
      }
    } catch (err) {
      pushToast(errorText(err, 'Import failed'), 'error')
    } finally {
      setBusy(null)
    }
  }

  // Send a prompt to the studio agent (its own workspace conversation).
  const sendToStudio = (text: string, attachments?: ChatAttachment[]): void => {
    if (!hasBridge) {
      pushToast('Backend bridge unavailable', 'error')
      return
    }
    void codexa.sendTaskToWorkspace('studio', text, attachments).catch(() => pushToast('Failed to reach the studio agent', 'error'))
  }

  return (
    <div className="cdx-studio">
      <header className="cdx-studio__bar">
        <div className="cdx-studio__brand"><Clapperboard size={16} /><span>Content Studio</span></div>

        <div className="cdx-studio__bar-group">
          {timelines.length > 0 && (
            <select className="cdx-studio__sel cdx-studio__sel--project" value={selectedId ?? ''}
              onChange={(e) => selectProject(e.target.value || null)} aria-label="Select a timeline project" title="Project">
              {timelines.map((t) => (<option key={t.id} value={t.id}>{t.title}</option>))}
            </select>
          )}
          <select className="cdx-studio__sel" value={aspect} onChange={(e) => setAspect(e.target.value as AspectRatio)}
            aria-label="Aspect ratio for a new timeline" title="Aspect ratio (new timeline)">
            {ASPECT_RATIOS.map((a) => (<option key={a} value={a}>{a} · {ASPECT_PLATFORMS[a]}</option>))}
          </select>
          <Button size="sm" variant="solid" disabled={busy === 'create'}
            leading={busy === 'create' ? <Loader2 size={14} className="cdx-spin" /> : <Plus size={14} />}
            onClick={() => void createTimeline()}>New</Button>
        </div>

        <span className="cdx-studio__bar-sep" />

        <div className="cdx-studio__bar-group">
          <Button size="sm" variant="ghost" disabled={!detail || busy === 'import'}
            leading={busy === 'import' ? <Loader2 size={14} className="cdx-spin" /> : <Upload size={14} />}
            onClick={() => void doImport()} title="Import media into the timeline">Import</Button>
          <Button size="sm" variant="solid" disabled={!detail || busy === 'render' || (detail?.video.length ?? 0) === 0}
            leading={busy === 'render' ? <Loader2 size={14} className="cdx-spin" /> : <Play size={14} />}
            onClick={() => void doRender()} title="Render the timeline">Render</Button>
          <select className="cdx-studio__sel" value={format} onChange={(e) => setFormat(e.target.value as RenderFormat)}
            aria-label="Export format and quality" title="Export format / quality">
            <option value="mp4">MP4 · H.264</option>
            <option value="webm">WebM · VP9</option>
            <option value="mov">MOV · H.264</option>
          </select>
          <Button size="sm" variant="outline" disabled={!detail || busy === 'export' || (detail?.video.length ?? 0) === 0}
            leading={busy === 'export' ? <Loader2 size={14} className="cdx-spin" /> : <Download size={14} />}
            onClick={() => void doExport()} title="Render and save to a file">Export</Button>
          <Button size="sm" variant="ghost" iconOnly aria-label="Delete timeline" title="Delete timeline"
            disabled={!detail} onClick={() => { if (detail) void removeTimeline(detail.id) }}><Trash2 size={14} /></Button>
          <Button
            size="sm"
            variant={filesOpen ? 'solid' : 'ghost'}
            leading={<FolderOpen size={14} />}
            disabled={!detail}
            onClick={() => { setFilesOpen((v) => !v); setFilesMin(false) }}
            title="Files gathered and produced for this reel"
          >
            Files{assets.length > 0 ? ` ${assets.length}` : ''}
          </Button>
          <Button size="sm" variant="ghost" iconOnly aria-label="Refresh" title="Refresh"
            onClick={() => { void refreshList(); if (selectedId) void refreshAssets(selectedId) }}>
            <RefreshCw size={14} />
          </Button>
        </div>
      </header>

      {/* Live gathering strip — what the agent is fetching/making right now. */}
      {gathering && (
        <div className={`cdx-studio__gather cdx-studio__gather--${gathering.state}`} role="status" aria-live="polite">
          {gathering.state === 'start' ? <Loader2 size={13} className="cdx-spin" /> : gathering.state === 'error' ? <X size={13} /> : <Globe size={13} />}
          <span>{gathering.label}</span>
          {gathering.detail && <em>{gathering.detail}</em>}
        </div>
      )}

      {/* Free-floating, draggable, minimizable File dock (drop-down style). */}
      {filesOpen && detail && (
        <StudioFileDock
          assets={assets}
          minimized={filesMin}
          pos={filesPos}
          onDragStart={beginFilesDrag}
          onToggleMin={() => setFilesMin((v) => !v)}
          onClose={() => setFilesOpen(false)}
          onPick={(a) => void openAsset(a)}
        />
      )}

      <div
        className="cdx-studio__grid"
        ref={gridRef}
        style={{ gridTemplateColumns: `${chatW}px 6px minmax(0, 1fr) 6px ${dockW}px` }}
      >
        {/* LEFT — the studio agent conversation, next to the app sidebar. */}
        <aside className="cdx-studio__chat">
          <header className="cdx-studio__chat-head">
            <Sparkles size={16} />
            <div>
              <h2>Studio agent</h2>
              <p>Describe the video — it plans, edits the timeline, and renders.</p>
            </div>
          </header>
          <div className="cdx-studio__chat-stream" role="log" aria-live="polite" ref={streamRef}>
            {tasks.length === 0 ? (
              <div className="cdx-studio__empty cdx-studio__empty--chat">
                <Clapperboard size={22} />
                <p>Ask the studio agent to create, edit, caption, or render a video. It drives the timeline with tools — no manual editing.</p>
              </div>
            ) : (
              <>
                {currentTodos.length > 0 && <StudioTodoBar todos={currentTodos} />}
                <MessageList tasks={tasks} hideTodos />
              </>
            )}
          </div>
          <div className="cdx-studio__chat-composer">
            <Composer
              onSend={(t, _ctx, atts) => sendToStudio(t, atts)}
              suggestions={STUDIO_SUGGESTIONS}
              placeholder="Make a 30s reel about…"
              busy={agentBusy}
              workspace="studio"
              onCancel={() => void codexa.cancelWorkspace('studio').catch(() => pushToast('Failed to stop the studio agent', 'error'))}
              onBrowser={browserCtrl.open}
              onWhiteboard={whiteboardCtrl.open}
              models={provider.models}
              activeModel={provider.activeModel}
              onModelChange={provider.setModel}
              effort={provider.effort}
              onEffortChange={provider.setEffort}
              supportsReasoning={provider.supportsReasoning}
              efforts={provider.efforts}
              activity={activity}
            />
          </div>
        </aside>

        <div className="cdx-studio__rz cdx-studio__rz--chat" onPointerDown={beginResize('chat')}
          role="separator" aria-orientation="vertical" aria-label="Resize the chat panel" />

        {/* CENTER — a single preview panel that plays the rendered result. */}
        <section className="cdx-studio__preview-panel">
          {!detail ? (
            <div className="cdx-studio__empty"><Clapperboard size={28} /><p>Create or pick a timeline, then render to preview it here.</p></div>
          ) : (
            <>
              <div className="cdx-studio__preview-bar">
                <span className="cdx-studio__preview-title" title={detail.title}>{detail.title}</span>
                <span className="cdx-studio__badge">{detail.aspect} · {ASPECT_PLATFORMS[detail.aspect]} · {detail.fps}fps · {fmtDur(timelineDuration(detail))}</span>
              </div>
              <StudioPreview
                timeline={detail}
                previewUrl={previewUrl}
                asset={assetPreview}
                videoRef={videoRef}
                busy={busy === 'render' || busy === 'export'}
                onLoad={() => void loadPreview(detail.id)}
                onBackToRender={() => setAssetPreview(null)}
              />
            </>
          )}
        </section>

        <div className="cdx-studio__rz cdx-studio__rz--dock" onPointerDown={beginResize('dock')}
          role="separator" aria-orientation="vertical" aria-label="Resize the render dock" />

        {/* RIGHT — the render dock: the timeline plus the agent's browser,
            whiteboard, opened files, and streamed artifacts, all as tabs. */}
        <aside className="cdx-studio__dock">
          <RenderDock
            workspace="studio"
            browser={browserCtrl}
            whiteboard={whiteboardCtrl}
            files={fileTabs.files}
            onCloseFile={fileTabs.close}
            artifacts={artifactTabs.artifacts}
            onCloseArtifact={artifactTabs.close}
            leadingTabs={[
              {
                id: 'timeline',
                label: 'Timeline',
                icon: <Film size={12} />,
                render: () =>
                  detail ? (
                    <div className="cdx-studio__tracks-wrap">
                      <TimelineTracks
                        timeline={detail}
                        onSeek={seekPreview}
                        selectedClipId={inspectClipId}
                        onSelectClip={(id, atSec) => { setInspectClipId(id); seekPreview(atSec) }}
                      />
                    </div>
                  ) : (
                    <div className="cdx-studio__empty cdx-studio__empty--tracks"><p>No timeline selected. Create one or pick a project above.</p></div>
                  )
              },
              {
                id: 'inspector',
                label: 'Inspector',
                icon: <Sliders size={12} />,
                render: () =>
                  detail ? (
                    <StudioInspector
                      timeline={detail}
                      clipId={inspectClipId}
                      onSelectClip={setInspectClipId}
                      onApply={(clipId, op) => void applyOp(clipId, op)}
                      onUpdate={(clipId, opId, patch) => void updateOp(clipId, opId, patch)}
                      onRemove={(clipId, opId) => void removeOp(clipId, opId)}
                    />
                  ) : (
                    <div className="cdx-studio__empty cdx-studio__empty--tracks"><p>No timeline selected.</p></div>
                  )
              }
            ]}
          />
        </aside>
      </div>
    </div>
  )
}

/**
 * The live PLAN pinned to the top of the studio chat. It sticks to the top of
 * the scrolling transcript (so it never scrolls out of view as the conversation
 * grows) and collapses to a one-line "now" summary. Fed by the agent's
 * `write_todos` checklist (the running task's, else the most recent one).
 */
function StudioTodoBar({ todos }: { todos: TodoItem[] }) {
  const [collapsed, setCollapsed] = useState(false)
  const done = todos.filter((t) => t.status === 'completed').length
  const current = todos.find((t) => t.status === 'in_progress')
  return (
    <div className="cdx-studio__todos">
      <button
        type="button"
        className="cdx-studio__todos-head"
        onClick={() => setCollapsed((v) => !v)}
        aria-expanded={!collapsed}
        title={collapsed ? 'Expand the plan' : 'Collapse the plan'}
      >
        <ListChecks size={13} />
        <span className="cdx-studio__todos-title">Plan</span>
        <span className="cdx-studio__todos-count">{done}/{todos.length}</span>
        {collapsed && current && <span className="cdx-studio__todos-now" title={current.text}>{current.text}</span>}
        <ChevronDown size={14} className={`cdx-studio__todos-chev${collapsed ? ' is-collapsed' : ''}`} />
      </button>
      {!collapsed && (
        <ul className="cdx-studio__todos-list">
          {todos.map((t, i) => (
            <li key={i} className={`cdx-studio__todo cdx-studio__todo--${t.status}`}>
              {t.status === 'completed' ? (
                <CheckCircle2 size={13} className="cdx-studio__todo-ic cdx-studio__todo-ic--done" />
              ) : t.status === 'in_progress' ? (
                <Loader2 size={13} className="cdx-spin cdx-studio__todo-ic cdx-studio__todo-ic--now" />
              ) : (
                <Circle size={13} className="cdx-studio__todo-ic" />
              )}
              <span className="cdx-studio__todo-text">{t.text}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/**
 * The center preview panel: plays the last render inline once loaded (data URL),
 * else offers a one-click load when a render exists, else nudges the user to
 * render. Kept dumb — the parent owns loading so the heavy data URL is only
 * fetched on demand.
 */
function StudioPreview({
  timeline,
  previewUrl,
  asset,
  videoRef,
  busy,
  onLoad,
  onBackToRender
}: {
  timeline: Timeline
  previewUrl: string | null
  asset: { dataUrl: string; kind: string; name: string } | null
  videoRef: { current: HTMLVideoElement | null }
  busy: boolean
  onLoad: () => void
  onBackToRender: () => void
}) {
  // A file clicked in the File dock takes over the panel until dismissed, so the
  // user can inspect any gathered image/clip/voiceover in place.
  if (asset) {
    return (
      <div className="cdx-studio__preview">
        <div className="cdx-studio__asset-head">
          <Button size="sm" variant="ghost" leading={<ArrowLeft size={13} />} onClick={onBackToRender}>
            Back to render
          </Button>
          <span className="cdx-studio__asset-name" title={asset.name}>{asset.name}</span>
        </div>
        {asset.kind === 'image' ? (
          <img className="cdx-studio__player" src={asset.dataUrl} alt={asset.name} />
        ) : asset.kind === 'audio' ? (
          <audio className="cdx-studio__audio" src={asset.dataUrl} controls />
        ) : (
          <video className="cdx-studio__player" src={asset.dataUrl} controls playsInline />
        )}
      </div>
    )
  }
  if (previewUrl) {
    return (
      <div className="cdx-studio__preview">
        <video ref={videoRef} className="cdx-studio__player" src={previewUrl} controls playsInline />
      </div>
    )
  }
  const hasRender = Boolean(timeline.lastRender)
  return (
    <div className="cdx-studio__preview cdx-studio__preview--empty">
      <Clapperboard size={30} />
      {hasRender ? (
        <>
          <p>A render is ready to preview.</p>
          <Button
            size="sm"
            variant="solid"
            disabled={busy}
            leading={busy ? <Loader2 size={14} className="cdx-spin" /> : <Play size={14} />}
            onClick={onLoad}
          >
            Load preview
          </Button>
        </>
      ) : (
        <p>{busy ? 'Rendering…' : 'Render the timeline to preview it here.'}</p>
      )}
    </div>
  )
}

/**
 * COLUMN-WISE timeline: time runs top→bottom and each track is its own vertical
 * column (Video / Audio / Captions / Overlays), so the tall narrow dock is fully
 * used instead of squeezing every clip into a few pixels of a horizontal row.
 * Clicking anywhere in a column seeks the preview player to that exact moment.
 */
function TimelineTracks({
  timeline,
  onSeek,
  selectedClipId,
  onSelectClip
}: {
  timeline: Timeline
  onSeek: (sec: number) => void
  selectedClipId?: string | null
  /** Clicking a clip selects it for the Inspector and jumps the preview to it. */
  onSelectClip?: (clipId: string, atSec: number) => void
}) {
  const total = Math.max(timelineDuration(timeline), 0.001)
  const pct = (v: number): string => `${Math.max(0, Math.min(100, (v / total) * 100))}%`
  const overlays = timeline.overlays ?? []

  if (timeline.video.length === 0 && timeline.audio.length === 0 && overlays.length === 0 && timeline.subtitles.length === 0) {
    return <div className="cdx-studio__empty cdx-studio__empty--tracks"><p>Empty timeline. The Studio agent adds clips with <code>video_add_clip</code>.</p></div>
  }

  /** Map a click's vertical position inside a column to a timeline second. */
  const seekFrom = (e: ReactMouseEvent<HTMLDivElement>): void => {
    const r = e.currentTarget.getBoundingClientRect()
    if (r.height <= 0) return
    onSeek(((e.clientY - r.top) / r.height) * total)
  }

  // A handful of evenly-spaced time labels down the left edge.
  const ticks = Array.from({ length: 5 }, (_, i) => (total * i) / 4)

  return (
    <div className="cdx-studio__cols">
      <div className="cdx-studio__ruler" aria-hidden="true">
        {ticks.map((t) => (
          <span key={t} className="cdx-studio__tick" style={{ top: pct(t) }}>{fmtDur(t)}</span>
        ))}
      </div>

      <div className="cdx-studio__col">
        <header className="cdx-studio__col-head"><Film size={12} /> Video</header>
        <div className="cdx-studio__col-body" onClick={seekFrom} role="presentation" title="Click to jump the preview to this moment">
          {[...timeline.video].sort((a, b) => a.start - b.start).map((c) => (
            <div
              key={c.id}
              role="button"
              tabIndex={0}
              className={`cdx-studio__vclip cdx-studio__vclip--pick${selectedClipId === c.id ? ' is-selected' : ''}`}
              style={{ top: pct(c.start), height: pct(c.duration) }}
              title={`${c.source} (${fmtDur(c.duration)}) — click to inspect`}
              onClick={(e) => { e.stopPropagation(); onSelectClip?.(c.id, c.start) }}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelectClip?.(c.id, c.start) } }}
            >
              {c.kind === 'image' ? <ImageIcon size={11} /> : <Film size={11} />}
              <span>{c.label || basename(c.source)}</span>
              {c.effects && c.effects.length > 0 && <em className="cdx-studio__fxbadge">{c.effects.length}</em>}
            </div>
          ))}
        </div>
      </div>

      {timeline.audio.length > 0 && (
        <div className="cdx-studio__col">
          <header className="cdx-studio__col-head"><Music size={12} /> Audio</header>
          <div className="cdx-studio__col-body" onClick={seekFrom} role="presentation">
            {timeline.audio.map((a) => (
              <div
                key={a.id}
                role="button"
                tabIndex={0}
                className={`cdx-studio__vclip cdx-studio__vclip--audio cdx-studio__vclip--pick cdx-studio__vclip--${a.role}${selectedClipId === a.id ? ' is-selected' : ''}`}
                style={{ top: pct(a.start), height: pct(a.duration ?? total - a.start) }}
                title={`${a.role}: ${a.source} — click to inspect`}
                onClick={(e) => { e.stopPropagation(); onSelectClip?.(a.id, a.start) }}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelectClip?.(a.id, a.start) } }}
              >
                <Music size={11} /><span>{a.role}</span>
                {a.effects && a.effects.length > 0 && <em className="cdx-studio__fxbadge">{a.effects.length}</em>}
              </div>
            ))}
          </div>
        </div>
      )}

      {timeline.subtitles.length > 0 && (
        <div className="cdx-studio__col">
          <header className="cdx-studio__col-head"><TypeIcon size={12} /> Captions</header>
          <div className="cdx-studio__col-body" onClick={seekFrom} role="presentation">
            {timeline.subtitles.map((s) => (
              <div
                key={s.id}
                className="cdx-studio__vclip cdx-studio__vclip--caption"
                style={{ top: pct(s.start), height: pct(s.end - s.start) }}
                title={s.text}
              >
                <span>{s.text}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {overlays.length > 0 && (
        <div className="cdx-studio__col">
          <header className="cdx-studio__col-head"><Sparkles size={12} /> Overlays</header>
          <div className="cdx-studio__col-body" onClick={seekFrom} role="presentation">
            {overlays.map((o) => (
              <div
                key={o.id}
                className="cdx-studio__vclip cdx-studio__vclip--overlay"
                style={{ top: pct(o.start), height: pct(Math.max(0.05, o.end - o.start)) }}
                title={o.kind === 'text' ? o.text ?? '' : o.source ?? ''}
              >
                {o.kind === 'text' ? <TypeIcon size={11} /> : <ImageIcon size={11} />}
                <span>{o.kind === 'text' ? o.text ?? 'text' : basename(o.source ?? 'image')}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * The File dock: a free-floating, draggable, minimizable panel listing every file
 * the studio GATHERED or PRODUCED for this reel (downloads, generated images,
 * voiceovers, captured frames, uploads, renders) with its provenance. It updates
 * itself live off `studio:asset`, and clicking an entry previews that exact file.
 */
function StudioFileDock({
  assets,
  minimized,
  pos,
  onDragStart,
  onToggleMin,
  onClose,
  onPick
}: {
  assets: StudioAsset[]
  minimized: boolean
  pos: { x: number; y: number }
  onDragStart: (e: ReactPointerEvent<HTMLDivElement>) => void
  onToggleMin: () => void
  onClose: () => void
  onPick: (a: StudioAsset) => void
}) {
  return (
    <section
      className={`cdx-studio__files${minimized ? ' cdx-studio__files--min' : ''}`}
      style={{ transform: `translate(${pos.x}px, ${pos.y}px)` }}
      aria-label="Project files"
    >
      <div className="cdx-studio__files-head" onPointerDown={onDragStart} title="Drag to move">
        <FolderOpen size={13} />
        <strong>Project files</strong>
        <span className="cdx-studio__files-count">{assets.length}</span>
        <span className="cdx-studio__files-actions">
          <button type="button" onClick={onToggleMin} aria-label={minimized ? 'Expand' : 'Minimize'} title={minimized ? 'Expand' : 'Minimize'}>
            {minimized ? <ChevronDown size={12} /> : <Minus size={12} />}
          </button>
          <button type="button" onClick={onClose} aria-label="Close the file dock" title="Close">
            <X size={12} />
          </button>
        </span>
      </div>
      {!minimized && (
        <div className="cdx-studio__files-body">
          {assets.length === 0 ? (
            <p className="cdx-studio__files-empty">
              Nothing gathered yet. Downloads, generated images, voiceovers, captured frames and renders appear
              here as the agent works.
            </p>
          ) : (
            assets.map((a) => (
              <button key={a.id} type="button" className="cdx-studio__file" onClick={() => onPick(a)} title={a.path}>
                <span className="cdx-studio__file-icon">{assetIcon(a)}</span>
                <span className="cdx-studio__file-main">
                  <span className="cdx-studio__file-name">{a.name}</span>
                  <span className="cdx-studio__file-meta">
                    {a.origin} · {a.kind}
                    {typeof a.bytes === 'number' ? ` · ${fmtBytes(a.bytes)}` : ''}
                    {typeof a.durationSec === 'number' ? ` · ${fmtDur(a.durationSec)}` : ''}
                  </span>
                  {a.sourceUrl && <span className="cdx-studio__file-src">{a.sourceUrl}</span>}
                </span>
              </button>
            ))
          )}
        </div>
      )}
    </section>
  )
}

/**
 * The INSPECTOR: hand-drive the studio's operation catalog on one clip.
 *
 * The catalog is shared data (`@shared/studio/ops`), so this panel is generated
 * from it rather than hand-written per effect — every op the render engine gains
 * shows up here automatically, with the right control for each parameter type and
 * the spec's own ranges as slider bounds. That is the point of the op refactor:
 * the agent and the human drive the SAME instruction set.
 */
function StudioInspector({
  timeline,
  clipId,
  onSelectClip,
  onApply,
  onUpdate,
  onRemove
}: {
  timeline: Timeline
  clipId: string | null
  onSelectClip: (id: string) => void
  onApply: (clipId: string, op: string) => void
  onUpdate: (clipId: string, opId: string, patch: { params?: Record<string, unknown>; enabled?: boolean }) => void
  onRemove: (clipId: string, opId?: string) => void
}) {
  const [addOpen, setAddOpen] = useState(false)
  const video = timeline.video.find((c) => c.id === clipId)
  const audio = timeline.audio.find((c) => c.id === clipId)
  const clip = video ?? audio
  const target: 'video' | 'audio' = video ? 'video' : 'audio'

  // No selection yet → offer the clip list, so the Inspector is usable without
  // hunting for a clip in the timeline first.
  if (!clip) {
    const all = [
      ...timeline.video.map((c) => ({ id: c.id, label: c.label || basename(c.source), kind: c.kind, fx: c.effects?.length ?? 0 })),
      ...timeline.audio.map((a) => ({ id: a.id, label: a.role, kind: 'audio' as const, fx: a.effects?.length ?? 0 }))
    ]
    return (
      <div className="cdx-studio__insp">
        <p className="cdx-studio__insp-hint">Pick a clip to design its look — or click one in the Timeline.</p>
        {all.length === 0 ? (
          <p className="cdx-studio__insp-hint">This timeline has no clips yet.</p>
        ) : (
          <div className="cdx-studio__insp-list">
            {all.map((c) => (
              <button key={c.id} type="button" className="cdx-studio__insp-pick" onClick={() => onSelectClip(c.id)}>
                {c.kind === 'audio' ? <Music size={12} /> : c.kind === 'image' ? <ImageIcon size={12} /> : <Film size={12} />}
                <span>{c.label}</span>
                {c.fx > 0 && <em>{c.fx} fx</em>}
              </button>
            ))}
          </div>
        )}
      </div>
    )
  }

  const stack = clip.effects ?? []
  const groups = opsByCategory(target)

  return (
    <div className="cdx-studio__insp">
      <header className="cdx-studio__insp-head">
        {target === 'audio' ? <Music size={13} /> : <Film size={13} />}
        <strong>{video ? video.label || basename(video.source) : audio?.role}</strong>
        <span className="cdx-studio__insp-id">{clip.id}</span>
        <button type="button" className="cdx-studio__insp-back" onClick={() => onSelectClip('')}>Change</button>
      </header>

      <div className="cdx-studio__insp-row">
        <button type="button" className="cdx-studio__insp-add" onClick={() => setAddOpen((v) => !v)}>
          <Plus size={12} /> Add effect
        </button>
        {stack.length > 0 && (
          <button type="button" className="cdx-studio__insp-clear" onClick={() => onRemove(clip.id)}>Clear all</button>
        )}
      </div>

      {addOpen && (
        <div className="cdx-studio__insp-catalog">
          {groups.map((g) => (
            <details key={g.category}>
              <summary>{g.label} <em>{g.ops.length}</em></summary>
              {g.ops.map((o) => (
                <button
                  key={o.id}
                  type="button"
                  className="cdx-studio__insp-op"
                  title={o.summary}
                  onClick={() => { onApply(clip.id, o.id); setAddOpen(false) }}
                >
                  <span>{o.label}</span>
                  {o.cost === 'high' && <em title="CPU-heavy">slow</em>}
                </button>
              ))}
            </details>
          ))}
        </div>
      )}

      {stack.length === 0 ? (
        <p className="cdx-studio__insp-hint">No effects on this clip yet. Everything in the catalog is free and runs locally.</p>
      ) : (
        <div className="cdx-studio__insp-stack">
          {stack.map((fx, i) => {
            const spec = OP_BY_ID[fx.op]
            const on = fx.enabled !== false
            return (
              <section key={fx.id} className={`cdx-studio__fx${on ? '' : ' is-off'}`}>
                <header>
                  <span className="cdx-studio__fx-n">{i + 1}</span>
                  <strong title={spec?.summary}>{spec?.label ?? fx.op}</strong>
                  <button type="button" onClick={() => onUpdate(clip.id, fx.id, { enabled: !on })} title={on ? 'Bypass' : 'Enable'} aria-label={on ? 'Bypass' : 'Enable'}>
                    {on ? <Eye size={12} /> : <EyeOff size={12} />}
                  </button>
                  <button type="button" onClick={() => onRemove(clip.id, fx.id)} title="Remove" aria-label="Remove effect">
                    <Trash size={12} />
                  </button>
                </header>
                {spec?.params.map((p) => (
                  <ParamRow
                    key={p.key}
                    param={p}
                    value={fx.params[p.key]}
                    onCommit={(v) => onUpdate(clip.id, fx.id, { params: { [p.key]: v } })}
                  />
                ))}
              </section>
            )
          })}
        </div>
      )}
    </div>
  )
}

/**
 * One parameter control, generated from its spec. Numbers keep a local draft while
 * dragging and only COMMIT on release/blur — a slider that fired IPC per pixel
 * would flood the main process and thrash the timeline file.
 */
function ParamRow({
  param,
  value,
  onCommit
}: {
  param: OpParam
  value: number | boolean | string | undefined
  onCommit: (v: number | boolean | string) => void
}) {
  const current = value ?? param.default
  const [draft, setDraft] = useState<string>(String(current))
  // Re-sync when the committed value changes underneath (e.g. the agent edited it).
  useEffect(() => { setDraft(String(value ?? param.default)) }, [value, param.default])

  if (param.type === 'boolean') {
    return (
      <label className="cdx-studio__param cdx-studio__param--bool">
        <input type="checkbox" checked={current === true} onChange={(e) => onCommit(e.target.checked)} />
        <span>{param.label}</span>
      </label>
    )
  }
  if (param.type === 'enum') {
    return (
      <label className="cdx-studio__param">
        <span>{param.label}</span>
        <select value={String(current)} onChange={(e) => onCommit(e.target.value)}>
          {(param.options ?? []).map((o) => (<option key={o} value={o}>{o}</option>))}
        </select>
      </label>
    )
  }
  if (param.type === 'string') {
    return (
      <label className="cdx-studio__param">
        <span>{param.label}</span>
        <input
          type="text"
          value={draft}
          placeholder={param.hint ?? ''}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => onCommit(draft)}
          onKeyDown={(e) => { if (e.key === 'Enter') onCommit(draft) }}
        />
      </label>
    )
  }
  const min = param.min ?? 0
  const max = param.max ?? 1
  const span = Math.abs(max - min)
  const step = span <= 2 ? 0.01 : span <= 50 ? 0.1 : 1
  return (
    <label className="cdx-studio__param">
      <span>{param.label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={Number(draft)}
        onChange={(e) => setDraft(e.target.value)}
        onPointerUp={() => onCommit(Number(draft))}
        onKeyUp={() => onCommit(Number(draft))}
        onBlur={() => onCommit(Number(draft))}
      />
      <em>{draft}</em>
    </label>
  )
}

/** Provenance-first icon for a ledger entry. */
function assetIcon(a: StudioAsset) {
  if (a.origin === 'download') return <Globe size={13} />
  if (a.origin === 'generated') return <Wand2 size={13} />
  if (a.origin === 'capture') return <Scissors size={13} />
  if (a.kind === 'image') return <ImageIcon size={13} />
  if (a.kind === 'audio') return <Music size={13} />
  return <Film size={13} />
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n}B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)}KB`
  return `${(n / (1024 * 1024)).toFixed(1)}MB`
}

function fmtDur(sec: number): string {
  const s = Math.max(0, Math.round(sec))
  const m = Math.floor(s / 60)
  return m > 0 ? `${m}:${String(s % 60).padStart(2, '0')}` : `${s}s`
}
function basename(p: string): string {
  const clean = p.split(/[?#]/)[0] ?? p
  const parts = clean.split(/[\\/]/)
  return parts[parts.length - 1] || p
}
function errorText(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  if (!raw) return fallback
  return raw.replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^Error:\s*/, '').trim() || fallback
}
/** Read a positive number from localStorage, or a default when absent/invalid. */
function readNum(key: string, def: number): number {
  try {
    const v = Number(localStorage.getItem(key))
    return Number.isFinite(v) && v > 0 ? v : def
  } catch (err) {
    swallow(err, 'studio.ls_read_failed', { key })
    return def
  }
}
/** Read a possibly-negative stored offset (0 when absent/invalid). */
function readSigned(key: string): number {
  try {
    const v = Number(localStorage.getItem(key))
    return Number.isFinite(v) ? v : 0
  } catch (err) {
    swallow(err, 'studio.ls_read_failed', { key })
    return 0
  }
}
/** Read the persisted project→session map (timelineId → studio sessionId). */
function readProjectSessions(): Record<string, string> {
  try {
    const raw = localStorage.getItem('cdx.studio.projectSessions')
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v) out[k] = v
    }
    return out
  } catch (err) {
    swallow(err, 'studio.ls_read_failed', { key: 'cdx.studio.projectSessions' })
    return {}
  }
}
function clampNum(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Number.isFinite(n) ? n : min))
}

import { app, ipcMain, dialog, BrowserWindow } from 'electron'
import { IPC, type WindowControl, type VoiceControl, type ChatAttachment, type KgFilter, type AddMcpInput } from '@shared/ipc'
import type { DeepPartialSettings } from '@shared/settings'
import { isWorkspaceId, type WorkspaceId } from '@shared/types'
import { createLogger, logEvent } from '@shared/logger'
import {
  KEYS,
  type IChatService, type IConfigService, type IEventBus, type IFileService, type IIslandController,
  type IMcpService, type IProviderService, type ISessionService, type ITerminalService, type IVoiceEngine,
  type IWorkspaceService, type IAppIndexer, type IApprovalService, type IKnowledgeService,
  type IEpisodeService, type ISubAgentService, type ArtifactPersistence, type IMarketplaceService,
  type IOrchestrationService
} from '../contracts'
import type { Container } from '../di/Container'
import type { CuaDriverService } from '../system/cua/CuaDriverService'
import type { SecurityGateway } from '../security/SecurityGateway'
import type { PathValidator } from '../security/PathValidator'
import { IpcGuard, RateLimiter, assertTrustedIpcSender } from '../security'
import { sanitizeVoiceAudioPayload } from '../voice/audioPayload'
import { sanitizeAttachments } from './attachmentFirewall'
import { reportError } from '../core/ErrorReporter'
import type { IChannelHealthRegistry } from '../core/channelHealth'
import type { DocumentService } from '../documents/DocumentService'
import type { FileViewer } from '../documents/FileViewer'
import type { WhiteboardDrawBuffer } from '../documents/WhiteboardDrawBuffer'

const log = createLogger('ipc')

/**
 * Registers every renderer→main invoke channel as a thin controller: validate
 * input, call the owning service, return a DTO. No business logic lives here.
 * Main→renderer push events are handled by RendererFanout, not this module.
 */
export function registerIpc(c: Container): void {
  const config = c.resolve<IConfigService>(KEYS.config)
  const bus = c.resolve<IEventBus>(KEYS.eventBus)
  const channelHealth = c.resolve<IChannelHealthRegistry>(KEYS.channelHealth)
  const security = c.resolve<SecurityGateway>(KEYS.security)
  const paths = c.resolve<PathValidator>(KEYS.pathValidator)
  const chat = c.resolve<IChatService>(KEYS.chat)
  const session = c.resolve<ISessionService>(KEYS.session)
  const approval = c.resolve<IApprovalService>(KEYS.approval)
  const provider = c.resolve<IProviderService>(KEYS.provider)
  const workspace = c.resolve<IWorkspaceService>(KEYS.workspace)
  const island = c.resolve<IIslandController>(KEYS.island)
  const voice = c.resolve<IVoiceEngine>(KEYS.voice)
  const mcp = c.resolve<IMcpService>(KEYS.mcp)
  const appIndexer = c.resolve<IAppIndexer>(KEYS.appIndexer)
  const file = c.resolve<IFileService>(KEYS.file)
  const terminal = c.resolve<ITerminalService>(KEYS.terminal)

  // One guard instance for every channel: the per-channel rate checks (`rl`
  // below) feed denials into it, and the wrapper enforces the resulting
  // lockout + channel allow-list — controls that were previously DEAD (only
  // checkRate was ever called, so a flooding/abusive renderer was never
  // actually locked out).
  const guardRateLimiter = new RateLimiter()
  const guard = new IpcGuard(guardRateLimiter)

  // Trusted-sender gate + guard + error boundary applied to EVERY channel: each
  // invoke must originate from the main frame of one of our own renderer entry
  // points (never a subframe, never an arbitrary page), pass the lockout/
  // allow-list checks, and any thrown error is logged in full but returned to
  // the renderer as a message only (no stack/internal paths leak).
  const handle: typeof ipcMain.handle = (channel, listener) => {
    guard.registerChannel(channel)
    ipcMain.handle(channel, async (e, ...args) => {
      assertTrustedIpcSender(e, channel)
      guard.checkLockout(e.sender.id)
      guard.checkChannel(e.sender.id, channel)
      try {
        return await listener(e, ...args)
      } catch (err) {
        log.error(`ipc "${channel}" failed:`, err)
        throw new Error(err instanceof Error ? err.message : String(err))
      }
    })
  }

  /** Coerce an untrusted Rect to finite, non-negative numbers so a malformed
   *  payload can't push NaN into the view layer (which can throw). */
  const sanitizeRect = (v: unknown): import('@shared/types').Rect => {
    const r = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>
    const n = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? Math.min(x, 100_000) : 0)
    return { x: n(r.x), y: n(r.y), width: n(r.width), height: n(r.height) }
  }

  const ws = (v: unknown): WorkspaceId => (isWorkspaceId(v) ? v : 'assistant')
  const str = (v: unknown): string => (typeof v === 'string' ? security.clamp(v, 100_000) : '')
  /** Coerce an untrusted list/paging limit to a sane bounded integer so a
   *  renderer bug (or a huge/negative/NaN value) can't request an unbounded
   *  scan. Falls back to `fallback` when absent/invalid. */
  const clampLimit = (v: unknown, fallback: number, max = 1_000): number => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 1) return fallback
    return Math.min(Math.floor(v), max)
  }

  // Attachment firewall (bound count, well-formed base64 data: URLs, size caps).
  // Extracted into a pure, unit-tested module (attachmentFirewall.ts). Unlike
  // the previous inline version it CARRIES kind:'file' (PDF/audio/binary)
  // through to the gateway instead of silently dropping it, and accepts a
  // generous image size (the provider gateway downscales every image up front),
  // so valid photos are never silently stripped at ingress.
  const attachments = (v: unknown): ChatAttachment[] => sanitizeAttachments(v, security)
  // File bodies must NOT be length-clamped — clamping silently truncates and
  // corrupts large files on save. PathValidator still gates which paths are
  // writable; the body itself is passed through verbatim.
  const body = (v: unknown): string => (typeof v === 'string' ? v : '')

  // Per-window rate limiting on abuse-prone channels (a runaway or compromised
  // renderer frame can't flood the agent, filesystem, or connectors). Throws →
  // the invoke rejects and the renderer surfaces it. Limits are generous so
  // normal interactive use is never affected. Denials accumulate in `guard`
  // and trip the lockout enforced by the wrapper above.
  const rl = (e: Electron.IpcMainInvokeEvent, channel: string, limit: number, windowMs = 10_000): void =>
    guard.checkRate(e.sender.id, channel, limit, windowMs)

  // ── app ─────────────────────────────────────────────────────────────────
  handle(IPC.appPing, () => ({
    pong: true as const,
    versions: {
      app: app.getVersion(),
      electron: process.versions.electron ?? '',
      chrome: process.versions.chrome ?? '',
      node: process.versions.node ?? '',
      platform: `${process.platform} ${process.arch}`
    }
  }))

  // Renderer → main structured log. Closes the "renderer never logs" gap so
  // route/view changes and UI faults land in the same persisted trace as the
  // backend. Hardened against an abusive/looping renderer: rate-limited, the
  // category/event are clamped, only PRIMITIVE fields are forwarded (never a
  // nested object/body), the field count is capped, and everything is emitted
  // under a fixed `renderer.` namespace so a client can't forge another
  // subsystem's events. logEvent then redacts secret-ish keys + truncates values.
  handle(IPC.logClient, (e, category: unknown, event: unknown, fields: unknown) => {
    rl(e, 'log:client', 600)
    const cat = security.clamp(str(category), 32)
    const ev = security.clamp(str(event), 48)
    const safeFields: Record<string, unknown> = {}
    if (fields && typeof fields === 'object' && !Array.isArray(fields)) {
      let n = 0
      for (const [k, v] of Object.entries(fields as Record<string, unknown>)) {
        if (n++ >= 20) break
        if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          safeFields[security.clamp(k, 64)] = typeof v === 'string' ? security.clamp(v, 200) : v
        }
      }
    }
    logEvent('renderer', ev ? `${cat}.${ev}` : cat, safeFields)
  })

  // Persist a rasterized whiteboard PNG (data URL from the mounted tldraw editor,
  // approach A) into the CALLING workspace's data folder, then reveal it in the
  // viewer. Returns the saved relative path so the agent can then deliver it to
  // WhatsApp/Telegram via the existing media tools. The image bytes are written
  // through DocumentService (same jail + PathValidator firewall + size cap as
  // every other document write), scoped to the workspace.
  handle(IPC.whiteboardSave, async (_e, w: unknown, dataUrl: unknown) => {
    const workspace = ws(w)
    const url = str(dataUrl)
    // Bound the payload before decoding so a runaway data URL can't be inflated.
    if (url.length > 40 * 1024 * 1024) throw new Error('whiteboard image too large')
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(url)
    if (!m?.[1]) throw new Error('expected a PNG data URL (data:image/png;base64,…)')
    const buf = Buffer.from(m[1], 'base64')
    const documents = c.resolve<DocumentService>(KEYS.documents)
    const rel = `whiteboard-${Date.now()}.png`
    const doc = await documents.writeBinary(rel, buf, false, workspace)
    c.resolveOptional<FileViewer>(KEYS.fileViewer)?.open(doc.path, workspace)
    return doc.path
  })

  // Whiteboard document (.tldr) two-way sync. Load hydrates the canvas from the
  // workspace's shared board file (so a diagram drawn by the tldraw MCP server /
  // file tools appears); save persists the canvas' current snapshot back to it.
  const wbDocs = c.resolve<DocumentService>(KEYS.documents)
  handle(IPC.whiteboardLoadDoc, (_e, w: unknown) => wbDocs.readWhiteboard(ws(w)))
  handle(IPC.whiteboardSaveDoc, (_e, w: unknown, json: unknown) => {
    const body = str(json)
    if (body.length > 40 * 1024 * 1024) throw new Error('whiteboard document too large')
    return wbDocs.writeWhiteboard(body, ws(w))
  })
  // Drain the workspace's buffered agent draw spec(s) (mount-race safe): the
  // whiteboard_draw tool enqueues here + pokes; the open canvas pulls on mount
  // and on each poke, then creates editable tldraw shapes on the shared board.
  const wbDraws = c.resolveOptional<WhiteboardDrawBuffer>('whiteboard.draws')
  handle(IPC.whiteboardPullDraw, (_e, w: unknown) => (wbDraws ? wbDraws.drain(ws(w)) : []))

  // Export a live artifact (a render_document's streamed content) to a real
  // PDF/DOCX in the workspace's artifacts/ folder, then reveal it in the viewer.
  // Markdown exports as a rich document; every other kind (code/mermaid/svg/html)
  // is wrapped in a fenced block so its SOURCE is preserved in the document.
  // Never throws to the renderer — a failure returns { ok:false } for a toast.
  handle(IPC.artifactExport, async (_e, raw: unknown) => {
    const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const workspace = ws(input.workspace)
    const kind = str(input.kind) || 'markdown'
    const title = security.clamp(str(input.title) || 'artifact', 200)
    const content = str(input.content)
    const format = str(input.format) === 'docx' ? 'docx' : 'pdf'
    if (!content.trim()) return { ok: false, error: 'Nothing to export (the artifact is empty).' }
    const fence = kind === 'svg' ? 'xml' : kind === 'html' ? 'html' : kind === 'mermaid' ? 'mermaid' : ''
    const md = kind === 'markdown' ? content : `\`\`\`${fence}\n${content}\n\`\`\``
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'artifact'
    const rel = `artifacts/${slug}-${Date.now().toString(36)}.${format}`
    try {
      const doc =
        format === 'docx'
          ? await wbDocs.createDocx(rel, md, { title, ws: workspace })
          : await wbDocs.createPdf(rel, md, { title, ws: workspace })
      c.resolveOptional<FileViewer>(KEYS.fileViewer)?.open(doc.path, workspace)
      return { ok: true, path: doc.path }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  // Capture a rectangular region of the calling renderer's OWN page (including
  // the file/artifact viewer iframes) as a PNG data URL. Powers the render-area
  // clip tool — the DOM analogue of the browser's native-view screenshot, since
  // files are rendered in this window rather than a separate WebContentsView.
  // `e.sender` is the invoking renderer's webContents; a failure returns null.
  handle(IPC.windowCaptureRegion, async (e, r: unknown) => {
    const rect = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>
    const x = Math.max(0, Math.round(Number(rect.x) || 0))
    const y = Math.max(0, Math.round(Number(rect.y) || 0))
    const width = Math.max(1, Math.round(Number(rect.width) || 0))
    const height = Math.max(1, Math.round(Number(rect.height) || 0))
    try {
      const img = await e.sender.capturePage({ x, y, width, height })
      return img.isEmpty() ? null : img.toDataURL()
    } catch {
      return null
    }
  })

  // ── settings ──────────────────────────────────────────────────────────────
  handle(IPC.settingsGet, () => config.redacted())
  handle(IPC.settingsSave, (e, patch: DeepPartialSettings) => {
    rl(e, 'settings:save', 120)
    config.save(security.sanitize(patch))
    const redacted = config.redacted()
    bus.emit('settings:changed', redacted)
    return redacted
  })

  // ── window / island ────────────────────────────────────────────────────────
  handle(IPC.windowControl, (e, action: WindowControl) => {
    const sender = BrowserWindow.fromWebContents(e.sender)
    const main = c.resolveOptional<BrowserWindow>(KEYS.windowMain)
    const islandWin = c.resolveOptional<BrowserWindow>(KEYS.windowIsland)
    const alive = (w: BrowserWindow | null): w is BrowserWindow => !!w && !w.isDestroyed()
    switch (action) {
      // Guard the sender window too: calling close/minimize/maximize on an
      // already-destroyed BrowserWindow throws ("Object has been destroyed").
      case 'close': if (alive(sender)) sender.close(); break
      case 'minimize': if (alive(sender)) sender.minimize(); break
      case 'maximize': if (alive(sender)) (sender.isMaximized() ? sender.unmaximize() : sender.maximize()); break
      case 'to-island':
        // Ensure the island is visible even if the user set it to "hidden",
        // otherwise minimizing to a blank island leaves no way back.
        if (island.state().mode === 'hidden') island.setMode('compact')
        if (alive(main)) main.hide()
        if (alive(islandWin)) islandWin.showInactive()
        // Entering the island auto-starts the hands-free voice experience:
        // the agent greets, then continuous wake-word listening begins. No
        // manual mic click. (No-op when voice is disabled.)
        voice.enterIslandMode()
        break
      case 'restore':
        if (alive(islandWin)) islandWin.hide()
        if (alive(main)) { main.show(); main.focus() }
        // Leaving the island for the main window ends hands-free voice control:
        // stop listening / barge in on any spoken reply so no hot mic or JARVIS
        // island session lingers behind the restored app.
        void voice.stop()
        break
    }
  })
  handle(IPC.islandSetMode, (_e, mode) => {
    // Validate against the enum BEFORE mutating any state — an out-of-range
    // value from a renderer bug would otherwise put the island in an undefined
    // mode and persist it.
    if (mode !== 'hidden' && mode !== 'compact' && mode !== 'persistent') {
      log.warn('ignoring invalid island mode', mode)
      return
    }
    island.setMode(mode)
    config.save({ island: { mode } })
    // Broadcast so the Settings view (and any other listeners) stay in sync.
    bus.emit('settings:changed', config.redacted())
  })

  // ── chat ────────────────────────────────────────────────────────────────────
  handle(IPC.chatSend, (e, text: string, atts: unknown) => { rl(e, 'chat:send', 40); return chat.start('assistant', str(text), { attachments: attachments(atts) }) })
  handle(IPC.chatSendToWorkspace, (e, w: unknown, text: string, atts: unknown) => { rl(e, 'chat:send-ws', 40); return chat.start(ws(w), str(text), { attachments: attachments(atts) }) })
  handle(IPC.chatCancel, (_e, taskId: string) => chat.cancel(str(taskId)))
  handle(IPC.chatCancelWorkspace, (_e, w: unknown) => chat.cancelWorkspace(ws(w)))

  // ── workspace ─────────────────────────────────────────────────────────────
  handle(IPC.workspaceSwitch, (_e, w: unknown) => workspace.switch(ws(w)))

  // ── permissions (per-workspace Full-Access toggle) ──────────────────────────
  // Runtime-only holder (registered by the composition root). `set` flips a
  // workspace between "ask" (approval-gated + jailed) and "full" (no prompts,
  // no jail). Never persisted — resets to "ask" on restart.
  const access = c.resolveOptional<{ full: Partial<Record<WorkspaceId, boolean>> }>(KEYS.access)
  handle(IPC.permissionsGet, () => ({ ...(access?.full ?? {}) }))
  handle(IPC.permissionsSet, (_e, w: unknown, full: unknown) => {
    if (access) access.full[ws(w)] = Boolean(full)
  })

  // ── sessions ──────────────────────────────────────────────────────────────
  handle(IPC.sessionList, (_e, limit: number) => session.list(clampLimit(limit, 20)))
  handle(IPC.sessionListState, () => session.listState())
  // system-stability spine: seeds useActivitySnapshot() before it subscribes to
  // the activity:changed pushes forwarded by RendererFanout (defect 1.7 / 2.7).
  handle(IPC.activitySnapshot, () => session.activitySnapshot())
  // system-stability spine: seeds useChannelHealth() before it subscribes to the
  // channel:health pushes forwarded by RendererFanout (defect 1.3 / 2.3). The
  // registry is a passive bus-subscriber that cached transitions since boot.
  handle(IPC.channelGetHealth, () => channelHealth.snapshot())
  // Seeds useAgentComm() with recent inter-agent exchanges before it subscribes
  // to the live agent:comm pushes forwarded by RendererFanout.
  handle(IPC.agentCommList, () => c.resolveOptional<import('../contracts').IAgentCommService>(KEYS.agentComm)?.recent(100) ?? [])
  handle(IPC.sessionMessages, (_e, id: string) => session.messages(str(id)))
  handle(IPC.sessionNew, (_e, w: unknown) => session.create(ws(w)))
  handle(IPC.sessionRestore, (_e, id: string) => session.restore(str(id)))
  // Authoritative per-workspace restore for channel views (Telegram): resolves
  // the CONTINUING session the backend owns (active → latestForWorkspace) and
  // re-emits its history, so the desktop transcript survives workspace switches
  // and reflects turns processed on the device while the view was unmounted.
  handle(IPC.sessionRestoreWorkspace, (_e, w: unknown) => session.restoreWorkspace(ws(w)))
  handle(IPC.usageTotal, () => session.usageTotal())
  handle(IPC.usageSession, (_e, id: string) => session.usageForSession(str(id)))
  handle(IPC.usageLastTurn, (_e, id: string) => session.lastTurnUsage(str(id)))
  handle(IPC.usageStats, () => session.usageStats())

  // ── episodic memory ─────────────────────────────────────────────────────────
  const episodes = c.resolve<IEpisodeService>(KEYS.episodes)
  handle(IPC.episodesList, (_e, w: unknown, limit: unknown) =>
    episodes.recent(isWorkspaceId(w) ? w : undefined, clampLimit(limit, 20))
  )

  // ── subagents ────────────────────────────────────────────────────────────
  const subAgents = c.resolve<ISubAgentService>(KEYS.subAgents)
  handle(IPC.subagentPrompt, (e, subAgentId: string, text: string) => {
    rl(e, 'subagent:prompt', 60)
    return subAgents.prompt(str(subAgentId), security.clamp(str(text), 8_000))
  })

  // ── shared artifacts ───────────────────────────────────────────────────────
  const artifacts = c.resolveOptional<ArtifactPersistence>(KEYS.artifacts)
  handle(IPC.artifactsList, (_e, scope: unknown) =>
    artifacts ? artifacts.list(str(scope) || 'assistant', 200) : []
  )

  // ── marketplace (MCP servers + ClawHub skills) ──────────────────────────────
  const marketplace = c.resolve<IMarketplaceService>(KEYS.marketplace)
  const sanitizeAddMcp = (v: unknown): AddMcpInput => {
    const s = (typeof v === 'object' && v !== null ? security.sanitize(v) : {}) as Record<string, unknown>
    const args = Array.isArray(s.args)
      ? s.args.filter((a): a is string => typeof a === 'string').map((a) => security.clamp(a, 400)).slice(0, 40)
      : undefined
    const env =
      s.env && typeof s.env === 'object'
        ? Object.fromEntries(
            Object.entries(s.env as Record<string, unknown>)
              .filter(([, val]) => typeof val === 'string')
              .slice(0, 40)
              .map(([k, val]) => [security.clamp(k, 80), security.clamp(val as string, 2000)])
          )
        : undefined
    return {
      name: typeof s.name === 'string' ? security.clamp(s.name, 80) : 'Custom MCP',
      ...(typeof s.command === 'string' ? { command: security.clamp(s.command, 200) } : {}),
      ...(args && args.length ? { args } : {}),
      ...(typeof s.cwd === 'string' ? { cwd: security.clamp(s.cwd, 500) } : {}),
      ...(typeof s.url === 'string' ? { url: security.clamp(s.url, 500) } : {}),
      ...(env && Object.keys(env).length ? { env } : {})
    }
  }
  handle(IPC.marketplaceCatalog, () => marketplace.catalog())
  handle(IPC.marketplaceInstall, (e, id: string) => { rl(e, 'mp:install', 30); return marketplace.install(str(id)) })
  handle(IPC.marketplaceUninstall, (_e, id: string) => marketplace.uninstall(str(id)))
  handle(IPC.marketplaceSetEnabled, (_e, id: string, enabled: unknown) => marketplace.setEnabled(str(id), Boolean(enabled)))
  handle(IPC.marketplaceAddMcp, (e, input: unknown) => { rl(e, 'mp:add', 20); return marketplace.addMcpServer(sanitizeAddMcp(input)) })
  handle(IPC.marketplaceBrowseSkills, (e, q: unknown, sort: unknown, cursor: unknown) => {
    rl(e, 'mp:browse', 90)
    return marketplace.browseSkills(security.clamp(str(q), 120), str(sort) || undefined, str(cursor) || undefined)
  })
  handle(IPC.marketplaceInstallSkill, (e, slug: unknown) => { rl(e, 'mp:install-skill', 30); return marketplace.installSkill(str(slug)) })

  // ── models / apps ─────────────────────────────────────────────────────────
  handle(IPC.modelsList, () => provider.listModels())
  handle(IPC.appsList, (_e, query?: string) => appIndexer.list(typeof query === 'string' ? query : undefined))

  // ── files / project ─────────────────────────────────────────────────────────
  handle(IPC.projectOpen, async () => {
    // Non-parented dialog: a modal parented to a window that hosts a
    // WebContentsView can hard-crash Electron on Linux.
    const res = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    const dir = res.filePaths[0]
    if (res.canceled || !dir) return null
    try {
      paths.grantRoot(dir)
    } catch (err) {
      log.error('grantRoot failed:', err)
      return null
    }
    // Re-point the agent's file/shell/search tools at the opened folder so the
    // agent operates on the project the user just loaded (not the home dir).
    const projectRoot = c.resolveOptional<{ path: string }>(KEYS.projectRoot)
    if (projectRoot) {
      projectRoot.path = dir
      log.info('workspace root set to', dir)
    }
    return dir
  })
  handle(IPC.fileRead, (e, p: string) => { rl(e, 'file:read', 240); return file.read(str(p)) })
  handle(IPC.fileWrite, (e, p: string, content: string) => { rl(e, 'file:write', 120); return file.write(str(p), body(content)) })
  handle(IPC.fileTree, (e, root: string) => { rl(e, 'file:tree', 120); return file.tree(str(root)) })
  handle(IPC.fileGetOpen, (_e, w: unknown) => c.resolveOptional<import('../documents/FileViewer').FileViewer>(KEYS.fileViewer)?.getOpen(ws(w)) ?? null)
  // Per-workspace central file store (the right-side Files dock): list the
  // workspace's dedicated data folder as a tree, and open one of its files by
  // path in the render pane. Root is resolved server-side (the renderer never
  // sees the absolute root). Listing an absent/never-used store yields [].
  const workspaceRootFor = c.resolveOptional<(w?: WorkspaceId) => string>('workspace.root')
  handle(IPC.workspaceFilesList, async (e, w: unknown) => {
    rl(e, 'workspace:files-list', 120)
    if (!workspaceRootFor) return []
    try {
      return await file.tree(workspaceRootFor(ws(w)))
    } catch {
      return []
    }
  })
  handle(IPC.workspaceOpenFile, (e, w: unknown, p: unknown) => {
    rl(e, 'workspace:open-file', 240)
    return c.resolveOptional<import('../documents/FileViewer').FileViewer>(KEYS.fileViewer)?.open(str(p), ws(w)) ?? undefined
  })

  // ── terminal ──────────────────────────────────────────────────────────────
  // terminal:create is capped low (a real user opens a handful of shells); input
  // is high-volume (every keystroke) so it gets a generous window.
  handle(IPC.terminalCreate, (e, cwd?: string) => { rl(e, 'terminal:create', 20); return terminal.create(typeof cwd === 'string' ? cwd : undefined) })
  handle(IPC.terminalInput, (e, id: string, data: string) => { rl(e, 'terminal:input', 2000); return terminal.input(str(id), str(data)) })
  handle(IPC.terminalResize, (_e, id: string, cols: number, rows: number) => terminal.resize(str(id), cols, rows))
  handle(IPC.terminalKill, (_e, id: string) => terminal.kill(str(id)))

  // ── voice / mcp / approval ──────────────────────────────────────────────────
  handle(IPC.voiceControl, (_e, action: VoiceControl) => {
    if (action === 'start') return voice.start()
    // Barge-in: the user started talking over a spoken reply. Cut the reply +
    // its agent turn and return to listening so their words become the next
    // input — WITHOUT tearing down island mode the way 'stop' does.
    if (action === 'bargein') {
      voice.bargeIn()
      return Promise.resolve()
    }
    return voice.stop()
  })
  handle(IPC.voiceAudio, (e, audioBase64: string) => {
    rl(e, 'voice:audio', 30)
    const b64 = sanitizeVoiceAudioPayload(audioBase64, config.get().limits.voiceAudioMaxBytes)
    if (!b64) {
      log.warn('invalid or oversized voice:audio payload dropped')
      return Promise.resolve()
    }
    return voice.ingestAudio(b64)
  })
  handle(IPC.voiceAudioInterim, (e, audioBase64: string) => {
    // Interim clips arrive frequently (once per second mid-utterance) so allow a
    // higher rate than final utterances, but still clamp the payload size.
    rl(e, 'voice:audio-interim', 120)
    const b64 = sanitizeVoiceAudioPayload(audioBase64, config.get().limits.voiceAudioMaxBytes)
    if (!b64) return Promise.resolve()
    return voice.ingestInterim(b64)
  })
  handle(IPC.voicePlaybackIdle, (e) => {
    rl(e, 'voice:playback-idle', 120)
    voice.onPlaybackIdle()
  })
  handle(IPC.voiceListVoices, () => voice.listVoices())
  handle(IPC.voiceCatalog, (e) => {
    rl(e, 'voice:catalog', 30)
    return voice.catalog()
  })
  handle(IPC.voicePreview, (_e, v: string) => voice.preview(str(v)))
  handle(IPC.mcpList, () => mcp.list())
  handle(IPC.toolApprovalRespond, (_e, taskId: string, toolId: string, approved: boolean) =>
    approval.respond(str(taskId), str(toolId), Boolean(approved))
  )

  // ── embedded browser (per-workspace views) ──────────────────────────────────
  const browser = c.resolve<import('../contracts').IBrowserController>(KEYS.browser)
  // Coerce the optional trailing workspace arg; an invalid/missing value falls
  // back to the controller's default ('assistant') rather than throwing.
  const bws = (w: unknown): WorkspaceId | undefined => (isWorkspaceId(w) ? w : undefined)
  handle(IPC.browserNavigate, (e, url: string, w: unknown) => { rl(e, 'browser:navigate', 60); return browser.navigate(str(url), bws(w)) })
  handle(IPC.browserSetBounds, (_e, rect: unknown, w: unknown) => browser.setBounds(sanitizeRect(rect), bws(w)))
  handle(IPC.browserShow, (_e, visible: boolean, w: unknown) => browser.show(Boolean(visible), bws(w)))
  handle(IPC.browserBack, (_e, w: unknown) => browser.goBack(bws(w)))
  handle(IPC.browserForward, (_e, w: unknown) => browser.goForward(bws(w)))
  handle(IPC.browserReload, (_e, w: unknown) => browser.reload(bws(w)))
  handle(IPC.browserGetState, (_e, w: unknown) => browser.state(bws(w)))
  handle(IPC.browserScreenshot, (e, w: unknown) => { rl(e, 'browser:screenshot', 60); return browser.screenshot(bws(w)) })
  handle(IPC.browserInspectAt, (e, nx: number, ny: number, w: unknown) => {
    rl(e, 'browser:inspect', 120)
    return browser.inspectAt(typeof nx === 'number' ? nx : 0, typeof ny === 'number' ? ny : 0, bws(w))
  })

  // ── desktop control (cua-driver background engine) ────────────────────────
  const cuaDriver = c.resolve<CuaDriverService>(KEYS.cuaDriver)
  handle(IPC.desktopCuaStatus, () => cuaDriver.status())
  // Install is heavy + touches the network (fetches trycua's official
  // installer), so it is tightly rate-limited. It is USER-INITIATED here (the
  // Settings button) — never auto-run.
  handle(IPC.desktopCuaInstall, (e) => { rl(e, 'desktop:cua-install', 3, 60_000); return cuaDriver.install() })

  // ── whatsapp workspace ────────────────────────────────────────────────────
  const whatsapp = c.resolve<import('../contracts').IWhatsAppService>(KEYS.whatsapp)
  handle(IPC.whatsappConnect, () => whatsapp.connect())
  handle(IPC.whatsappDisconnect, () => whatsapp.disconnect())
  handle(IPC.whatsappGetState, () => whatsapp.state())
  handle(IPC.whatsappListContacts, () => whatsapp.contacts())
  handle(IPC.whatsappListMessages, (_e, jid: string) => whatsapp.messages(str(jid)))
  handle(IPC.whatsappPauseContact, (_e, jid: string, paused: boolean) => whatsapp.setPaused(str(jid), Boolean(paused)))
  handle(IPC.whatsappSetAutoReply, (_e, on: boolean) => whatsapp.setAutoReply(Boolean(on)))

  // ── knowledge graph ─────────────────────────────────────────────────────────
  const knowledge = c.resolve<IKnowledgeService>(KEYS.knowledge)
  // Sanitize (prototype-pollution firewall) then coerce to a bounded filter.
  const kfilter = (v: unknown): KgFilter => {
    const s = (typeof v === 'object' && v !== null ? security.sanitize(v) : {}) as Record<string, unknown>
    const filter: KgFilter = {}
    if (Array.isArray(s.workspaces)) filter.workspaces = s.workspaces.filter(isWorkspaceId).slice(0, 8)
    if (Array.isArray(s.types)) filter.types = s.types.filter((t): t is string => typeof t === 'string').map((t) => security.clamp(t, 40)).slice(0, 24)
    if (typeof s.since === 'number') filter.since = s.since
    if (typeof s.until === 'number') filter.until = s.until
    if (typeof s.includePrivate === 'boolean') filter.includePrivate = s.includePrivate
    if (typeof s.query === 'string') filter.query = security.clamp(s.query, 200)
    if (typeof s.limit === 'number') filter.limit = clampLimit(s.limit, 100, 2_000)
    return filter
  }
  handle(IPC.knowledgeGraph, (_e, filter: unknown) => knowledge.graph(kfilter(filter)))
  handle(IPC.knowledgeNode, (_e, id: string) => knowledge.node(str(id)))
  handle(IPC.knowledgeSearch, (e, q: string, f: unknown) => {
    rl(e, 'knowledge:search', 60)
    return knowledge.search(security.clamp(str(q), 200), kfilter(f))
  })
  handle(IPC.knowledgeReindex, (e) => {
    rl(e, 'knowledge:reindex', 4, 60_000)
    return knowledge.reindex()
  })

  // Delete a session — but map its content into the knowledge graph FIRST, so
  // the people/decisions/facts the agent learned survive the transcript's
  // deletion (the KB is the durable memory; the transcript is disposable).
  // reindex() runs the bounded backfill that ingests any not-yet-processed
  // messages (including this session's) before we drop the rows.
  handle(IPC.sessionDelete, async (e, id: string) => {
    rl(e, 'session:delete', 30, 60_000)
    const sid = str(id)
    if (!sid) return
    try {
      await knowledge.reindex()
    } catch (err) {
      // Don't block deletion on a KB hiccup, but surface it — the user asked to
      // delete, and the mapping is best-effort insurance, not a hard gate.
      reportError(bus, {
        code: 'session.kb_map_failed',
        source: 'session',
        severity: 'warning',
        userMessage: 'Could not fully map this session into the knowledge graph before deleting it.',
        error: err,
        recoverable: true
      })
    }
    session.deleteSession(sid)
  })

  // ── multi-agent orchestration (Swarm) ───────────────────────────────────────
  const orchestration = c.resolve<IOrchestrationService>(KEYS.orchestration)
  handle(IPC.orchestrationStart, (e, goal: unknown, opts: unknown) => {
    rl(e, 'orchestration:start', 12, 60_000)
    const o = (typeof opts === 'object' && opts !== null ? opts : {}) as { deep?: unknown; fix?: unknown; commit?: unknown }
    return orchestration.start(security.clamp(str(goal), 2_000), {
      deep: o.deep === true,
      fix: o.fix === true,
      commit: o.commit === true
    })
  })
  handle(IPC.orchestrationCancel, () => orchestration.cancel())
  handle(IPC.orchestrationState, () => orchestration.state())
  handle(IPC.orchestrationClear, () => orchestration.clear())

  // Remove every handler + dispose the guard's rate limiter on shutdown so a
  // re-init (tests / hot restart) can't hit "second handler for X" and the
  // guard's GC interval doesn't linger.
  c.registerDisposable('ipc-handlers', () => {
    for (const ch of Object.values(IPC)) {
      try { ipcMain.removeHandler(ch as string) } catch { /* not a handle channel */ }
    }
    guardRateLimiter.dispose()
  })

  log.info('ipc handlers registered')
}

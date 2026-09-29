import { app, ipcMain, dialog, BrowserWindow } from 'electron'
import { stat } from 'node:fs/promises'
import { IPC, type WindowControl, type VoiceControl, type ChatAttachment, type KgFilter, type AddMcpInput, type KnowledgeHealth } from '@shared/ipc'
import type { GenerationSnapshotService } from '../agent/GenerationSnapshotService'
import type { DeepPartialSettings } from '@shared/settings'
import { autonomyFor, isWorkspaceId, type WorkspaceId } from '@shared/types'
import { createLogger, logEvent } from '@shared/logger'
import {
  KEYS,
  type IChatService, type IConfigService, type IEventBus, type IFileService, type IIslandController,
  type IMcpService, type IProviderService, type ISessionService, type ITerminalService, type IVoiceEngine,
  type IWorkspaceService, type IAppIndexer, type IApprovalService, type IAskService, type IKnowledgeService,
  type IEpisodeService, type ArtifactPersistence, type IMarketplaceService,
  type ISwarmService, type IMemoryService, type IOrchestrator,
  type IKnowledgeFabric, type IKnowledgeFabricIngestor, type IEmbeddingService
} from '../contracts'
import type { Container } from '../di/Container'
import type { SecurityGateway } from '../security/SecurityGateway'
import type { PathValidator } from '../security/PathValidator'
import { IpcGuard, RateLimiter, assertIpcWindowAuthorized, assertTrustedIpcSender, estimatePayloadBytes } from '../security'
import { optionalWorkspaceFilter, strictWorkspace } from './workspaceScope'
import { sanitizeVoiceAudioPayload } from '../voice/audioPayload'
import { DictationService } from '../voice/DictationService'
import { sanitizeAttachments } from './attachmentFirewall'
import { flushPreSinkErrors, reportError } from '../core/ErrorReporter'
import { withCorrelation } from '../core/correlation'
import type { IChannelHealthRegistry } from '../core/channelHealth'
import {
  diagnosticsSnapshot,
  type IErrorLogRegistry,
  type IMetricsRegistry
} from '../core/diagnostics'
import type { IIssueRegistry } from '../core/controlRoom'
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
  const errorLog = c.resolve<IErrorLogRegistry>(KEYS.errorLog)
  const metrics = c.resolve<IMetricsRegistry>(KEYS.metrics)
  const issues = c.resolve<IIssueRegistry>(KEYS.issues)
  const security = c.resolve<SecurityGateway>(KEYS.security)
  const paths = c.resolve<PathValidator>(KEYS.pathValidator)
  const chat = c.resolve<IChatService>(KEYS.chat)
  const session = c.resolve<ISessionService>(KEYS.session)
  const approval = c.resolve<IApprovalService>(KEYS.approval)
  const ask = c.resolve<IAskService>(KEYS.ask)
  const provider = c.resolve<IProviderService>(KEYS.provider)
  const memory = c.resolve<IMemoryService>(KEYS.memory)
  // Composer dictation. A leaf with no lifecycle (no timers, no subprocess, no
  // bus subscriptions), so it is constructed here rather than registered in the
  // container — it holds nothing that would need disposing.
  const dictation = new DictationService(config, provider)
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
  c.registerDisposable('ipc-handlers', () => {
    for (const ch of Object.values(IPC)) {
      // SILENT-OK (Wave 2.4): IPC contains both invoke and push channel names,
      // and removeHandler on a push channel is a no-op/throw with nothing to
      // report — the loop is deliberately indiscriminate.
      try {
        ipcMain.removeHandler(ch)
      } catch (err) {
        void err
      }
    }
    guardRateLimiter.dispose()
  })
  const guard = new IpcGuard(guardRateLimiter)

  /**
   * Default per-invoke payload ceiling.
   *
   * Deliberately GENEROUS (not IpcGuard's 5 MiB default). Enabling a control that
   * has never run risks breaking whatever legitimately exceeded it while nobody
   * was looking, and a wrong rejection here is a broken feature, not a warning.
   * The channels known to carry bulk data get explicit caps below; everything
   * else gets a ceiling that no interactive payload plausibly reaches, which is
   * enough to stop the unbounded case while staying safe to turn on.
   */
  const DEFAULT_CHANNEL_PAYLOAD_CAP = 24 * 1024 * 1024

  /**
   * Channels that legitimately carry bulk data, capped at what their OWN
   * downstream guard already permits — so the ceiling agrees with the validator
   * instead of contradicting it:
   *  - chat:send — the attachment firewall allows MAX_ATTACHMENTS (12) ×
   *    MAX_FILE_DATA_URL (17 MiB); this is the ~204 MB worst case the audit named.
   *  - whiteboard writes — both handlers enforce their own 40 MiB limit.
   *  - file:write — a file body is passed through verbatim (never clamped).
   *  - voice audio — bounded by `limits.voiceAudioMaxBytes`, checked in-handler.
   */
  const PAYLOAD_CAPS: Readonly<Record<string, number>> = {
    // 24 MiB, down from 224 MiB. The old ceiling was not a protection, it was a
    // documented OOM: the check runs AFTER Electron has structured-cloned the
    // arguments into the main process and after the renderer inflated the bytes
    // ~33% as base64, so two concurrent 200 MB sends cost well over 500 MB of
    // transient main-process heap before either was rejected. 24 MiB comfortably
    // covers the real attachment caps enforced downstream (12 files, 16 MB each
    // pre-encode) while keeping the worst case bounded.
    //
    // Genuinely large payloads belong on the file-handoff path (`fileWrite` +
    // a path reference), not inside an invoke argument.
    [IPC.chatSend]: 24 * 1024 * 1024,
    [IPC.chatSendToWorkspace]: 24 * 1024 * 1024,
    [IPC.whiteboardSave]: 48 * 1024 * 1024,
    [IPC.whiteboardSaveDoc]: 48 * 1024 * 1024,
    [IPC.fileWrite]: 64 * 1024 * 1024,
    [IPC.voiceAudio]: 64 * 1024 * 1024,
    [IPC.voiceAudioInterim]: 64 * 1024 * 1024
  }

  /**
   * Default per-window rate limit applied to EVERY channel, in calls per 10s.
   *
   * Rate limiting used to be opt-in: a handler called `rl(...)` or it did not,
   * and roughly 40% did not — including `permissions:set`, `toolApprovalRespond`,
   * `swarmCancel`, `voiceControl`, `terminalResize` and `terminalKill`. An opt-in
   * control that is missing from the privileged handlers is the wrong way round.
   *
   * This is a ceiling, not a policy: it is high enough that no interactive use
   * can reach it, and handlers that need a TIGHTER limit still call `rl()`
   * explicitly (which is additive — both counters apply).
   */
  const DEFAULT_RATE_LIMIT = 300
  const DEFAULT_RATE_WINDOW_MS = 10_000

  /**
   * Channels exempt from the default ceiling because they are legitimately
   * high-frequency streams driven by input events rather than user intent.
   * Each still has its own explicit `rl()` where a tighter bound is wanted.
   */
  const RATE_EXEMPT: ReadonlySet<string> = new Set<string>([
    IPC.voiceAudioInterim,
    IPC.whiteboardPullDraw
  ])

  /**
   * The Container-registered window identities, read at INVOKE time.
   *
   * Not captured once at registration: `registerIpc` runs after both windows are
   * registered today, but a window can be destroyed and (for the island) hidden/
   * shown across a session, and a stale captured reference would keep authorizing
   * a window that no longer exists.
   */
  const registeredWindows = (): { main: BrowserWindow | null; island: BrowserWindow | null } => ({
    main: c.resolveOptional<BrowserWindow>(KEYS.windowMain) ?? null,
    island: c.resolveOptional<BrowserWindow>(KEYS.windowIsland) ?? null
  })

  // Trusted-sender gate + window-ROLE authorization + guard + error boundary
  // applied to EVERY channel: each invoke must originate from the main frame of
  // one of our own renderer entry points (never a subframe, never an arbitrary
  // page), must come from a window whose ROLE is allowed to call that specific
  // channel, must pass the lockout/allow-list checks, and any thrown error is
  // logged in full but returned to the renderer as a message only (no stack or
  // internal paths leak).
  //
  // Role authorization is the addition. Sender trust answers "is this one of our
  // renderer entries?" — and BOTH windows are, because both load the same
  // privileged preload. So the 220×420 always-on-top island pill, whose renderer
  // genuinely calls seven channels, could invoke `file:write`, `terminal:create`,
  // `project:open` and `permissions:set`. It runs before the guard checks so an
  // unauthorized window's call is refused before it consumes any budget.
  const handle: typeof ipcMain.handle = (channel, listener) => {
    guard.registerChannel(channel, { maxPayloadBytes: PAYLOAD_CAPS[channel] ?? DEFAULT_CHANNEL_PAYLOAD_CAP })
    ipcMain.handle(channel, async (e, ...args) => {
      assertTrustedIpcSender(e, channel)
      assertIpcWindowAuthorized(e.sender, channel, registeredWindows())
      guard.checkLockout(e.sender.id)
      guard.checkChannel(e.sender.id, channel)
      // Payload ceiling — previously DEAD (`checkPayloadSize` had zero call
      // sites, so no invoke was size-bounded at all). Enforced here for every
      // channel so it cannot be forgotten per handler.
      guard.checkPayloadSize(e.sender.id, channel, estimatePayloadBytes(args))
      // Default rate ceiling for EVERY channel (see DEFAULT_RATE_LIMIT). Applied
      // here rather than per handler so a new or privileged channel cannot ship
      // without one — which is how `permissions:set` came to have no limit at all.
      if (!RATE_EXEMPT.has(channel)) {
        guard.checkRate(e.sender.id, `${channel}#default`, DEFAULT_RATE_LIMIT, DEFAULT_RATE_WINDOW_MS)
      }
      // Establish the correlation scope for the whole handler: every structured
      // log line and every `swallow()` reached from this invoke — however many
      // awaits deep — is stamped `ch=<channel>`, so a failure inside a service
      // can be traced back to the renderer action that triggered it.
      return withCorrelation({ channel }, async () => {
        try {
          return await listener(e, ...args)
        } catch (err) {
          log.error(`ipc "${channel}" failed:`, err)
          throw new Error(err instanceof Error ? err.message : String(err))
        }
      })
    })
  }


  /** Coerce an untrusted, CALLER-SUPPLIED workspace selector — throwing on
   *  anything unrecognized.
   *
   *  This replaced a fail-OPEN `ws()` that mapped any unknown value to
   *  `assistant`, the owner's most privileged surface. Sixteen channels take a
   *  workspace from the renderer, and in every one of them the value selects a
   *  capability: a memory scope, a tool policy, a filesystem root, a transcript,
   *  an access flag. A renderer that sends `'whatsap'` (typo), `{}` (shape bug) or
   *  `undefined` (mount race) has to get an error, not the owner's data.
   *
   *  The policy of which channels are strict — and the deliberately-empty set of
   *  channels where permissiveness would be legitimate — lives in
   *  `workspaceScope.ts` and is pinned by `ipc-workspace-scope.test.ts`. Optional
   *  workspace FILTERS (list-everything reads) use `optionalWorkspaceFilter`,
   *  which widens a result set instead of choosing a scope. */
  const wsStrict = (v: unknown, channel: string): WorkspaceId => strictWorkspace(v, channel)
  /**
   * Clamp an untrusted string AND strip the control characters that corrupt
   * downstream sinks.
   *
   * The clamp alone was not enough: these values reach the persisted log, the
   * agent's prompt and (for some) a terminal. A raw `\r`/`\x1b[2J` lets a renderer
   * forge log lines or repaint a terminal, and a NUL truncates C-string consumers
   * mid-value. Tab and newline are preserved — they are legitimate in message text
   * and the log sink already collapses whitespace per field.
   */
  const str = (v: unknown): string => {
    if (typeof v !== 'string') return ''
     
    return security.clamp(v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ''), 100_000)
  }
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

  /**
   * The MAIN renderer announcing that it has subscribed to its push channels.
   *
   * Boot errors are reported before any `app:error` subscriber exists — the
   * database above all, which reports `db.unavailable` and then runs the whole app
   * in degraded mode — so `ErrorReporter` queues them. That queue used to be
   * drained inside `createBackend`, BEFORE a window existed: the main-process
   * sinks (error log, metrics) were seeded, but the `app:error` push went to a
   * renderer that had not been created, let alone mounted its listener. The single
   * most diagnostic report we produce never reached a toast.
   *
   * Draining here instead means the renderer has provably subscribed first. Only
   * the main window may call this (the window-role gate above refuses the island
   * and any auxiliary window), and `flushPreSinkErrors` splices the queue, so a
   * remount/reload replays nothing twice. `flushed` additionally records that the
   * boot replay already happened, so the diagnostics/metrics seeding is a
   * once-per-boot event rather than a per-mount one.
   */
  let bootErrorsReplayed = false
  handle(IPC.rendererReady, () => {
    if (bootErrorsReplayed) return { replayed: 0 }
    bootErrorsReplayed = true
    const replayed = flushPreSinkErrors(bus)
    if (replayed > 0) log.info(`replayed ${replayed} boot error report(s) to the main renderer`)
    return { replayed }
  })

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
  handle(IPC.whiteboardSave, async (e, w: unknown, dataUrl: unknown) => {
    // Rate-limited: this decodes a multi-MB data URL and writes a file, so an
    // unthrottled caller could pin a core and fill the disk.
    rl(e, 'whiteboard:save', 60)
    const workspace = wsStrict(w, 'whiteboard:save')
    // `body()`, NOT `str()`: str() clamps to 100 000 chars, which is far smaller
    // than any real whiteboard PNG. The clamp truncated the data URL mid-base64,
    // the regex below still matched (the remaining prefix is all valid base64
    // characters), and the decode produced a short buffer — so every save wrote a
    // CORRUPT PNG while reporting success. It also made the 40 MB guard below
    // dead code, since a clamped string can never exceed it.
    const url = body(dataUrl)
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
  handle(IPC.whiteboardLoadDoc, (_e, w: unknown) => wbDocs.readWhiteboard(wsStrict(w, 'whiteboard:load-doc')))
  handle(IPC.whiteboardSaveDoc, (e, w: unknown, json: unknown) => {
    // Same rationale as whiteboard:save ??? a large document write per call.
    rl(e, 'whiteboard:save-doc', 60)
    // Same reason as whiteboard:save above — `str()` clamped the .tldr snapshot
    // to 100 000 chars, writing syntactically invalid JSON OVER the user's saved
    // board. A truncated document is worse than a rejected one, so take the body
    // verbatim and let the (now reachable) size guard reject genuinely huge ones.
    const doc = body(json)
    if (doc.length > 40 * 1024 * 1024) throw new Error('whiteboard document too large')
    return wbDocs.writeWhiteboard(doc, wsStrict(w, 'whiteboard:save-doc'))
  })
  // Drain the workspace's buffered agent draw spec(s) (mount-race safe): the
  // whiteboard_draw tool enqueues here + pokes; the open canvas pulls on mount
  // and on each poke, then creates editable tldraw shapes on the shared board.
  const wbDraws = c.resolveOptional<WhiteboardDrawBuffer>('whiteboard.draws')
  handle(IPC.whiteboardPullDraw, (e, w: unknown) => {
    // EXPLICIT limit. This channel is exempt from the default per-channel ceiling
    // because the canvas pulls on mount and on every agent poke, which is
    // legitimately bursty — but "exempt from the default" had been read as "no
    // limit at all", leaving the one drain channel with an unbounded call rate. A
    // drain both mutates the buffer and returns its contents, so an unthrottled
    // caller can spin the main process and starve every other invoke. 600 per 10s
    // is two orders of magnitude above any real mount/poke pattern.
    rl(e, 'whiteboard:pull-draw', 600)
    return wbDraws ? wbDraws.drain(wsStrict(w, 'whiteboard:pull-draw')) : []
  })

  // Export a live artifact (a render_document's streamed content) to a real
  // PDF/DOCX in the workspace's artifacts/ folder, then reveal it in the viewer.
  // Markdown exports as a rich document; every other kind (code/mermaid/svg/html)
  // is wrapped in a fenced block so its SOURCE is preserved in the document.
  // Never throws to the renderer — a failure returns { ok:false } for a toast.
  handle(IPC.artifactExport, async (e, raw: unknown) => {
    // Renders + writes a document (PDF/DOCX) per call ??? expensive, so bounded.
    rl(e, 'artifact:export', 30)
    const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const workspace = wsStrict(input.workspace, 'artifact:export')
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
    // A screen capture per call. Unbounded, this is both a CPU sink and a way to
    // continuously exfiltrate window contents.
    // 20 per 10s, down from 120. This is a user gesture (drag a region, click
    // capture) — a dozen per minute is already generous — and each call returns a
    // full PNG data URL. At the old limit an unbounded rectangle could stream
    // roughly 288 MB/min of window contents out through the bridge.
    rl(e, 'window:capture-region', 20)
    const rect = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>
    const x = Math.max(0, Math.round(Number(rect.x) || 0))
    const y = Math.max(0, Math.round(Number(rect.y) || 0))
    // CLAMP the dimensions. `capturePage` was handed whatever arrived, so
    // `{width: 100000, height: 100000}` asked Chromium to rasterize a 10-gigapixel
    // surface — a main-process memory spike and CPU stall from one invoke. 4096 is
    // beyond any real display dimension, so no legitimate capture is affected.
    const MAX_CAPTURE_PX = 4096
    const width = Math.min(MAX_CAPTURE_PX, Math.max(1, Math.round(Number(rect.width) || 0)))
    const height = Math.min(MAX_CAPTURE_PX, Math.max(1, Math.round(Number(rect.height) || 0)))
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
        // manual mic click. (No-op when voice is disabled.) The island binds to
        // the workspace the user is currently in, so the spoken conversation
        // continues THAT workspace's active session/context rather than a fixed
        // one.
        voice.enterIslandMode(workspace.active())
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
  handle(IPC.chatSendToWorkspace, (e, w: unknown, text: string, atts: unknown) => { rl(e, 'chat:send-ws', 40); return chat.start(wsStrict(w, 'chat:send-ws'), str(text), { attachments: attachments(atts) }) })
  handle(IPC.chatCancel, (_e, taskId: string) => chat.cancel(str(taskId)))
  handle(IPC.chatCancelWorkspace, (_e, w: unknown) => chat.cancelWorkspace(wsStrict(w, 'chat:cancel-workspace')))
  // Conversation revert: truncate a turn (+ everything after) from the transcript
  // and the live LLM window. `conversationId` is optional (bare-key workspaces
  // pass undefined); the index is coerced to a non-negative integer.
  handle(IPC.chatRevertTo, (e, w: unknown, conversationId: unknown, index: unknown) => {
    rl(e, 'chat:revert-to', 60)
    const cid = typeof conversationId === 'string' && conversationId ? str(conversationId) : undefined
    const idx = typeof index === 'number' && Number.isFinite(index) && index >= 0 ? Math.floor(index) : -1
    if (idx < 0) return { text: '' }
    return chat.revertTo?.(wsStrict(w, 'chat:revert-to'), cid, idx) ?? { text: '' }
  })

  // ── workspace ─────────────────────────────────────────────────────────────
  handle(IPC.workspaceSwitch, (_e, w: unknown) => workspace.switch(wsStrict(w, 'workspace:switch')))

  // ── permissions (per-workspace Full-Access toggle) ──────────────────────────
  // Runtime-only holder (registered by the composition root). `set` flips a
  // workspace between "ask" (approval-gated + jailed) and "full" (no prompts,
  // no jail). Never persisted — resets to "ask" on restart.
  const access = c.resolveOptional<{ full: Partial<Record<WorkspaceId, boolean>> }>(KEYS.access)
  handle(IPC.permissionsGet, () => ({ ...(access?.full ?? {}) }))
  /**
   * Set the Full-Access flag for one workspace (the composer's Ask/Full toggle).
   *
   * This is the single most privileged channel in the app: `full` disables the
   * filesystem jail, the approval prompt and the credential deny-scan for that
   * workspace. It had NO rate limit, NO workspace validation beyond a
   * fail-OPEN `ws()`, and no record that it happened — so any script running in
   * the renderer (an XSS in rendered content, a compromised dependency) could
   * silently grant itself full system reach and then act, with the UI toggle
   * still displaying "Ask".
   *
   * Three changes:
   *  1. `wsStrict` — a malformed workspace is an error, not a grant on the
   *     owner's primary surface;
   *  2. a tight rate limit — a legitimate user toggles this a handful of times,
   *     never in a loop;
   *  3. every transition is logged at warn with the workspace and direction, so
   *     a grant the user did not make is visible after the fact.
   *
   * A grant is also refused outright for a workspace that is not owner-driven:
   * `WORKSPACE_AUTONOMY` decides who may hold this flag, so a stale renderer (or
   * a forged call) cannot mark `whatsapp` full and have any later check honour it.
   */
  handle(IPC.permissionsSet, (e, w: unknown, full: unknown) => {
    rl(e, 'permissions:set', 20, 60_000)
    if (!access) return
    const target = wsStrict(w, 'permissions:set')
    const next = Boolean(full)
    if (next && autonomyFor(target) !== 'prompt') {
      // Only the workspaces that HAVE an owner-answerable prompt can have that
      // prompt waived. Telegram is auto-approved by design and does not read the
      // flag; whatsapp must never be full.
      log.warn(`refused Full-Access grant for non-prompt workspace "${target}"`)
      logEvent('permissions', 'grant_refused', { workspace: target }, 'warn')
      return
    }
    const prev = access.full[target] === true
    access.full[target] = next
    if (prev !== next) {
      log.warn(`Full-Access ${next ? 'GRANTED' : 'revoked'} for workspace "${target}"`)
      logEvent('permissions', next ? 'granted' : 'revoked', { workspace: target }, 'warn')
    }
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
  // Diagnostics (2.7). Read-only in-memory snapshots — no DB access, so a
  // diagnostics surface can never corrupt user data. Rate-limited because it is
  // cheap but not free: the error ring is copied on every call.
  handle(IPC.diagnosticsSnapshot, (e) => {
    rl(e, 'diagnostics:snapshot', 120)
    return diagnosticsSnapshot(errorLog, metrics)
  })
  // Control Room: the agent-reported-issue ring. Same read-only in-memory shape
  // as diagnostics (no DB). The rest of the Control Room reuses existing getters
  // (diagnostics, usage:stats, agent:comm) rather than adding channels here.
  handle(IPC.reportedIssues, (e) => {
    rl(e, 'controlroom:issues', 120)
    return issues.snapshot()
  })
  // Seeds useAgentComm() with recent inter-agent exchanges before it subscribes
  // to the live agent:comm pushes forwarded by RendererFanout.
  handle(IPC.agentCommList, () => c.resolveOptional<import('../contracts').IAgentCommService>(KEYS.agentComm)?.recent(100) ?? [])
  handle(IPC.sessionMessages, (_e, id: string) => session.messages(str(id)))
  handle(IPC.sessionChildren, (e, parentSessionId: unknown) => {
    rl(e, 'session:children', 120)
    return session.listChildren(security.clamp(str(parentSessionId), 200))
  })
  handle(IPC.sessionNew, (_e, w: unknown) => session.create(wsStrict(w, 'session:new')))
  handle(IPC.sessionRestore, (_e, id: string) => session.restore(str(id)))
  // Authoritative per-workspace restore for channel views (Telegram): resolves
  // the CONTINUING session the backend owns (active → latestForWorkspace) and
  // re-emits its history, so the desktop transcript survives workspace switches
  // and reflects turns processed on the device while the view was unmounted.
  handle(IPC.sessionRestoreWorkspace, (_e, w: unknown) => session.restoreWorkspace(wsStrict(w, 'session:restore-workspace')))
  handle(IPC.usageTotal, () => session.usageTotal())
  handle(IPC.usageSession, (_e, id: string) => session.usageForSession(str(id)))
  handle(IPC.usageLastTurn, (_e, id: string) => session.lastTurnUsage(str(id)))
  // The persisted live-context ledger for a session — what the gauge showed when
  // the session was last used (see ContextState). Read-only; null before any turn.
  handle(IPC.contextState, (_e, id: unknown) => {
    const sid = typeof id === 'string' ? id.trim() : ''
    if (!sid) return null
    return c.resolveOptional<IOrchestrator>(KEYS.orchestrator)?.contextStateForSession?.(sid) ?? null
  })
  handle(IPC.usageStats, () => session.usageStats())
  // Latest cached compaction report for a workspace — seeds the per-workspace
  // compaction dropdown on mount; live updates arrive as `compaction_report` events.
  handle(IPC.compactionReport, (_e, w: unknown, s: unknown) =>
    memory.getCompactionReport?.(wsStrict(w, 'compaction:report'), typeof s === 'string' && s ? s : undefined) ?? null
  )

  // ── episodic memory ─────────────────────────────────────────────────────────
  const episodes = c.resolve<IEpisodeService>(KEYS.episodes)
  handle(IPC.episodesList, (_e, w: unknown, limit: unknown) =>
    episodes.recent(optionalWorkspaceFilter(w), clampLimit(limit, 20))
  )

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
  /**
   * Clamp + shape a renderer-supplied skill edit. Every field is optional so an
   * omitted key means "leave unchanged"; only keys actually present are forwarded.
   * The body cap is generous (a real SKILL.md averages ~6k chars) but bounded so a
   * runaway paste can't be persisted.
   */
  const sanitizeSkillUpdate = (v: unknown): import('@shared/ipc').SkillUpdate => {
    const s = (typeof v === 'object' && v !== null ? security.sanitize(v) : {}) as Record<string, unknown>
    const list = (raw: unknown, cap: number, len: number): string[] | undefined =>
      Array.isArray(raw)
        ? raw.filter((x): x is string => typeof x === 'string').slice(0, cap).map((x) => security.clamp(x, len))
        : undefined
    const topics = list(s.topics, 24, 40)
    const workspaces = list(s.workspaces, 8, 20) as import('@shared/types').WorkspaceId[] | undefined
    return {
      ...(typeof s.name === 'string' ? { name: security.clamp(s.name, 120) } : {}),
      ...(typeof s.summary === 'string' ? { summary: security.clamp(s.summary, 400) } : {}),
      ...(typeof s.category === 'string' ? { category: security.clamp(s.category, 60) } : {}),
      ...(topics ? { topics } : {}),
      ...(workspaces ? { workspaces } : {}),
      ...(typeof s.enabled === 'boolean' ? { enabled: s.enabled } : {}),
      ...(typeof s.body === 'string' ? { body: security.clamp(s.body, 262_144) } : {})
    }
  }
  handle(IPC.marketplaceCatalog, () => marketplace.catalog())
  handle(IPC.marketplaceInstall, (e, id: string) => { rl(e, 'mp:install', 30); return marketplace.install(str(id)) })
  handle(IPC.marketplaceUninstall, (_e, id: string) => marketplace.uninstall(str(id)))
  handle(IPC.marketplaceSetEnabled, (e, id: string, enabled: unknown) => {
    // Persists settings + can reconnect MCP servers.
    rl(e, 'marketplace:set-enabled', 60)
    return marketplace.setEnabled(str(id), Boolean(enabled))
  })
  handle(IPC.marketplaceAddMcp, (e, input: unknown) => { rl(e, 'mp:add', 20); return marketplace.addMcpServer(sanitizeAddMcp(input)) })
  handle(IPC.marketplaceBrowseSkills, (e, q: unknown, sort: unknown, cursor: unknown) => {
    rl(e, 'mp:browse', 90)
    return marketplace.browseSkills(security.clamp(str(q), 120), str(sort) || undefined, str(cursor) || undefined)
  })
  handle(IPC.marketplaceInstallSkill, (e, slug: unknown) => {
    rl(e, 'mp:install-skill', 30)
    // Clamp the slug like the browse query does — this was unbounded.
    return marketplace.installSkill(security.clamp(str(slug), 200))
  })
  // Installing a repo clones over the network, so it is rate-limited harder than
  // a single-skill install.
  handle(IPC.marketplaceInstallSkillRepo, (e, ref: unknown) => {
    rl(e, 'mp:install-skill-repo', 10)
    return marketplace.installSkillRepo(security.clamp(str(ref), 300))
  })
  // Discovery is a read (a single GitHub search) — cheaper than a clone, so a
  // higher per-window budget than install-skill-repo.
  handle(IPC.marketplaceDiscoverSkillRepos, (e, q: unknown, limit: unknown) => {
    rl(e, 'mp:discover-skill-repos', 30)
    const n = typeof limit === 'number' && Number.isFinite(limit) ? limit : undefined
    return marketplace.discoverSkillRepos(security.clamp(str(q), 200), n)
  })
  handle(IPC.marketplaceSyncLocalSkills, (e) => {
    rl(e, 'mp:sync-local-skills', 10)
    return marketplace.syncLocalSkills()
  })
  // ── local skills manager (list / edit / delete) ────────────────────────────
  handle(IPC.marketplaceListSkills, (e) => {
    rl(e, 'mp:list-skills', 120)
    return marketplace.listInstalledSkills()
  })
  handle(IPC.marketplaceUpdateSkill, (e, id: unknown, patch: unknown) => {
    rl(e, 'mp:update-skill', 60)
    return marketplace.updateSkill(str(id), sanitizeSkillUpdate(patch))
  })
  handle(IPC.marketplaceDeleteSkill, (e, id: unknown) => {
    rl(e, 'mp:delete-skill', 60)
    return marketplace.deleteSkill(str(id))
  })

  // ── models / apps ─────────────────────────────────────────────────────────
  handle(IPC.modelsList, (e) => {
    // `listModels()` can fan out to one upstream GET per model to enrich missing
    // context windows, so an unthrottled caller turns a UI refresh into a
    // hundreds-of-requests burst against the provider.
    rl(e, 'models:list', 30)
    return provider.listModels()
  })
  // Authoritative active-model capabilities. Reads warm caches only (no probe),
  // so it is safe to call on every settings change / usage event without the
  // rate limit `models:list` needs.
  handle(IPC.modelsActive, () => provider.activeModelInfo?.() ?? null)
  handle(IPC.appsList, (_e, query?: string) => appIndexer.list(typeof query === 'string' ? query : undefined))

  // ── files / project ─────────────────────────────────────────────────────────
  // Persist an opened folder as the last project + push it onto the bounded,
  // deduped, most-recent-first recents history so a restart can auto-reopen it
  // and the UI can offer click-to-reimport. Paths only (never file contents).
  const RECENTS_MAX = 12
  const rememberProject = (dir: string): void => {
    const prev = config.get().code
    const recent = [dir, ...prev.recentProjects.filter((p) => p !== dir)].slice(0, RECENTS_MAX)
    config.save({ code: { lastProjectDir: dir, recentProjects: recent } })
  }
  // Drop a folder from the persisted recents/last (a stale entry the user can no
  // longer open) so it stops resurfacing in the list and on the next boot.
  const forgetProject = (dir: string): void => {
    const prev = config.get().code
    if (prev.lastProjectDir !== dir && !prev.recentProjects.includes(dir)) return
    config.save({
      code: {
        lastProjectDir: prev.lastProjectDir === dir ? '' : prev.lastProjectDir,
        recentProjects: prev.recentProjects.filter((p) => p !== dir)
      }
    })
  }
  // Grant a PathValidator root + re-point the agent's file/shell/search tools at
  // `dir` so the agent operates on the folder the user loaded (not the home dir),
  // then record it in recents. Shared by the picker and click-to-reimport.
  // Returns false if the grant fails (invalid/removed path) so callers surface it.
  const pointAtProject = (dir: string): boolean => {
    try {
      paths.grantRoot(dir)
    } catch (err) {
      log.error('grantRoot failed:', err)
      return false
    }
    const projectRoot = c.resolveOptional<{ path: string }>(KEYS.projectRoot)
    if (projectRoot) {
      projectRoot.path = dir
      log.info('workspace root set to', dir)
    }
    rememberProject(dir)
    return true
  }
  handle(IPC.projectOpen, async (e) => {
    // Opens a native picker and grants a new PathValidator root.
    rl(e, 'project:open', 30)
    // Non-parented dialog: a modal parented to a window that hosts a
    // WebContentsView can hard-crash Electron on Linux.
    const res = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    const dir = res.filePaths[0]
    if (res.canceled || !dir) return null
    return pointAtProject(dir) ? dir : null
  })
  // Re-import a KNOWN folder by path (a recents click). Validates it still exists
  // and is a directory; a deleted/renamed folder is pruned from recents (so the
  // list self-heals) instead of poisoning every future boot.
  handle(IPC.projectOpenPath, async (e, p: unknown) => {
    rl(e, 'project:open-path', 60)
    const dir = str(p)
    if (!dir) return null
    // Only ever re-open a path the user ALREADY chose through the directory
    // dialog. The handler used to call `pointAtProject(dir)` — which grants the
    // filesystem jail a new root — for any absolute path the renderer sent, and
    // its `existsSync` also answered "does this path exist?" for arbitrary paths,
    // which is an oracle in its own right. Checking membership in the persisted
    // set first makes this a re-open of a prior user decision rather than a new
    // grant.
    //
    // Allow BOTH `recentProjects` AND `lastProjectDir`: on restart the renderer
    // reopens `lastProjectDir`, but recents are bounded/rotated (RECENTS_MAX), so
    // the last-open folder can drift OUT of the list. Refusing it then returned
    // null, which the Code workspace surfaced as "project is no longer available"
    // and unlinked the folder on EVERY restart. `lastProjectDir` is only ever
    // written by `pointAtProject` (the dialog or a prior gated open), so it can
    // never be an arbitrary renderer path — re-opening it is a re-grant of an
    // existing user decision, exactly like the boot re-grant in createBackend.
    const { recentProjects, lastProjectDir } = config.get().code
    const allowed = (recentProjects ?? []).includes(dir) || (!!lastProjectDir && dir === lastProjectDir)
    if (!allowed) {
      log.warn('refused project:open-path for a directory that is neither in recents nor the last project')
      logEvent('project', 'open_path_refused', {}, 'warn')
      return null
    }
    try {
      // Async stat: `existsSync`/`statSync` blocked the main process (and therefore
      // every window's IPC and the whole event loop) on a network or spun-down disk.
      const st = await stat(dir)
      if (!st.isDirectory()) {
        forgetProject(dir)
        return null
      }
    } catch {
      forgetProject(dir)
      return null
    }
    return pointAtProject(dir) ? dir : null
  })
  handle(IPC.projectRecents, () => {
    const { recentProjects, lastProjectDir } = config.get().code
    return { recent: recentProjects, last: lastProjectDir || null }
  })
  handle(IPC.fileRead, (e, p: string) => { rl(e, 'file:read', 240); return file.read(str(p)) })
  handle(IPC.fileWrite, (e, p: string, content: string) => { rl(e, 'file:write', 120); return file.write(str(p), body(content)) })
  handle(IPC.fileTree, (e, root: string) => { rl(e, 'file:tree', 120); return file.tree(str(root)) })
  handle(IPC.fileGetOpen, (_e, w: unknown) => c.resolveOptional<import('../documents/FileViewer').FileViewer>(KEYS.fileViewer)?.getOpen(wsStrict(w, 'file:get-open')) ?? null)
  // Per-workspace central file store (the right-side Files dock): list the
  // workspace's dedicated data folder as a tree, and open one of its files by
  // path in the render pane. Root is resolved server-side (the renderer never
  // sees the absolute root). Listing an absent/never-used store yields [].
  const workspaceRootFor = c.resolveOptional<(w?: WorkspaceId) => string>(KEYS.workspaceRootResolver)
  handle(IPC.workspaceFilesList, async (e, w: unknown) => {
    rl(e, 'workspace:files-list', 120)
    if (!workspaceRootFor) return []
    // wsStrict, not ws: this argument selects a FILESYSTEM ROOT. Defaulting a
    // malformed value to `assistant` listed the owner's tree for whatever the
    // caller actually meant.
    const scope = wsStrict(w, 'workspace:files-list')
    try {
      return await file.tree(workspaceRootFor(scope))
    } catch {
      return []
    }
  })
  handle(IPC.workspaceOpenFile, (e, w: unknown, p: unknown) => {
    rl(e, 'workspace:open-file', 240)
    // wsStrict: this argument selects which jail the path is resolved inside.
    const scope = wsStrict(w, 'workspace:open-file')
    return c.resolveOptional<import('../documents/FileViewer').FileViewer>(KEYS.fileViewer)?.open(str(p), scope) ?? undefined
  })

  // ── generation revert / undo ────────────────────────────────────────────────
  // A generation = one agent run (taskId). The snapshot service captured the
  // pre-write state of every file the run touched, keyed by that id, so a run's
  // file changes can be rolled back as a unit (or safely refused on a conflict).
  const generationSnapshots = c.resolveOptional<GenerationSnapshotService>(KEYS.generationSnapshots)
  handle(IPC.generationList, (_e, w?: unknown) =>
    generationSnapshots ? generationSnapshots.list(optionalWorkspaceFilter(w)) : []
  )
  handle(IPC.generationRevert, (e, id: unknown, opts?: unknown) => {
    rl(e, 'generation:revert', 60)
    if (!generationSnapshots) {
      return { ok: false, status: 'not-found' as const, reverted: false, restored: [], deleted: [], conflicts: [], message: 'Revert is unavailable.' }
    }
    const force = typeof opts === 'object' && opts !== null && (opts as { force?: unknown }).force === true
    return generationSnapshots.apply(str(id), { force })
  })

  // ── terminal ──────────────────────────────────────────────────────────────
  // terminal:create is capped low (a real user opens a handful of shells); input
  // is high-volume (every keystroke) so it gets a generous window.
  // A PTY belongs to the window that created it. `e.sender.id` is threaded
  // through every call so `TerminalService` can refuse a window that asks to
  // drive (or kill, or resize) a terminal it does not own — previously any window
  // could write to any PTY, and those shells carry the user's full environment.
  //
  // `str()` is NOT used for terminal input: it strips control characters, and
  // control characters are exactly what a terminal needs (Ctrl-C is \x03, arrow
  // keys are escape sequences). The write is instead bounded by
  // `MAX_INPUT_BYTES` + the per-terminal input rate limit inside the service.
  handle(IPC.terminalCreate, (e, cwd?: string) => {
    rl(e, 'terminal:create', 20)
    const requested = typeof cwd === 'string' && cwd ? cwd : undefined
    // Default to the CURRENT project root (boot-restored to the last-opened
    // folder in createBackend), not $HOME. The Code workspace opens its terminal
    // on mount while the renderer's project root is still resolving async, so it
    // passed no cwd and every terminal spawned in the home dir — "the terminal is
    // pointing to the default one" after a restart. Falling back to the granted
    // project root here makes the shell start in the user's project immediately,
    // regardless of when the renderer finishes restoring.
    const projectRoot = c.resolveOptional<{ path: string }>(KEYS.projectRoot)?.path
    return terminal.create(requested ?? projectRoot, e.sender.id)
  })
  handle(IPC.terminalInput, (e, id: string, data: string) => {
    rl(e, 'terminal:input', 2000)
    return terminal.input(str(id), typeof data === 'string' ? data : '', e.sender.id)
  })
  handle(IPC.terminalResize, (e, id: string, cols: number, rows: number) => {
    rl(e, 'terminal:resize', 240)
    return terminal.resize(str(id), cols, rows, e.sender.id)
  })
  handle(IPC.terminalKill, (e, id: string) => {
    rl(e, 'terminal:kill', 60)
    return terminal.kill(str(id), e.sender.id)
  })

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
  // The owner started / stopped talking (renderer VAD). Tiny, frequent, and on
  // the latency path — validated, rate-limited generously, never awaited.
  handle(IPC.voiceActivity, (e, raw: unknown) => {
    rl(e, 'voice:activity', 240)
    const a = raw as { phase?: unknown; duringPlayback?: unknown; kept?: unknown } | null
    if (!a || (a.phase !== 'start' && a.phase !== 'end')) return
    voice.activity({
      phase: a.phase,
      ...(a.duringPlayback === true ? { duringPlayback: true } : {}),
      ...(a.kept === true ? { kept: true } : {})
    })
  })
  handle(IPC.voicePlaybackIdle, (e) => {
    rl(e, 'voice:playback-idle', 120)
    voice.onPlaybackIdle()
  })
  // ── dictation (speech → composer text) ──────────────────────────────────────
  // Separate from voice:audio on purpose: that path ALWAYS ends in an agent turn
  // plus a spoken reply. Dictation returns the transcript to the caller and does
  // nothing else. Same payload sanitizer and cap; the partial rate matches
  // voice:audio-interim because partials arrive at the same ~1/s cadence.
  handle(IPC.voiceDictate, (e, audioBase64: unknown, final: unknown) => {
    const isFinal = final === true
    rl(e, isFinal ? 'voice:dictate' : 'voice:dictate-interim', isFinal ? 30 : 120)
    const b64 = sanitizeVoiceAudioPayload(str(audioBase64), config.get().limits.voiceAudioMaxBytes)
    if (!b64) {
      log.warn('invalid or oversized voice:dictate payload dropped')
      return Promise.resolve('')
    }
    return dictation.transcribeClip(b64, isFinal)
  })
  handle(IPC.voiceDictateRefine, (e, text: unknown) => {
    // One call per dictation session, so a low cap is generous. It reaches the
    // provider, hence a tighter limit than the transcription channels.
    rl(e, 'voice:dictate-refine', 20)
    return dictation.refine(str(text))
  })
  handle(IPC.voiceListVoices, () => voice.listVoices())
  handle(IPC.voiceCatalog, (e) => {
    rl(e, 'voice:catalog', 30)
    return voice.catalog()
  })
  handle(IPC.voicePreview, (e, v: string) => {
    // Each call runs a TTS synthesis pass through the local model.
    rl(e, 'voice:preview', 30)
    return voice.preview(str(v))
  })
  handle(IPC.voiceCloudProbe, (e) => {
    // Hits the remote server's /health + /voices; cheap but network-bound.
    rl(e, 'voice:cloud-probe', 30)
    return voice.probeCloud()
  })
  handle(IPC.voiceCloudApply, (e, patch: import('@shared/types').CloudServerConfigPatch) => {
    // Switches the server's active model / defaults (a model load can be slow).
    rl(e, 'voice:cloud-apply', 20)
    return voice.applyCloud(patch ?? {})
  })
  handle(IPC.mcpList, () => mcp.list())
  handle(IPC.toolApprovalRespond, (_e, taskId: string, toolId: string, approved: boolean) =>
    approval.respond(str(taskId), str(toolId), Boolean(approved))
  )
  // ask_questions: the owner's submitted answers for a pending question batch.
  // Bounded/sanitized here (untrusted renderer payload) before it reaches the
  // service, which resolves the parked tool call.
  handle(IPC.askRespond, (e, id: unknown, answers: unknown) => {
    rl(e, 'ask:respond', 120)
    const list = Array.isArray(answers) ? answers : []
    const clean = list.slice(0, 20).flatMap((a): import('@shared/ipc').AskAnswer[] => {
      if (!a || typeof a !== 'object') return []
      const rec = a as Record<string, unknown>
      const aid = typeof rec.id === 'string' ? rec.id.slice(0, 64) : ''
      if (!aid) return []
      const values = Array.isArray(rec.values)
        ? rec.values.filter((v): v is string => typeof v === 'string').slice(0, 24).map((v) => v.slice(0, 2000))
        : []
      const text = typeof rec.text === 'string' ? rec.text.slice(0, 8000) : undefined
      return [{ id: aid, values, ...(text ? { text } : {}) }]
    })
    ask.respond(str(id), clean)
  })

  // ── whatsapp workspace ────────────────────────────────────────────────────
  const whatsapp = c.resolve<import('../contracts').IWhatsAppService>(KEYS.whatsapp)
  // Connect/disconnect drive a real socket handshake and an auth-state teardown;
  // hammering them is how the bridge ends up flapping.
  handle(IPC.whatsappConnect, (e) => {
    rl(e, 'whatsapp:connect', 10)
    return whatsapp.connect()
  })
  handle(IPC.whatsappDisconnect, (e) => {
    rl(e, 'whatsapp:disconnect', 10)
    return whatsapp.disconnect()
  })
  handle(IPC.whatsappGetState, () => whatsapp.state())
  handle(IPC.whatsappListContacts, () => whatsapp.contacts())
  handle(IPC.whatsappListMessages, (_e, jid: string) => whatsapp.messages(str(jid)))
  // Media view: decrypt + download one message's attachment on demand. Bounded
  // (the bridge caps size); rate-limited so a scroll can't stampede downloads.
  handle(IPC.whatsappDownloadMedia, (e, jid: unknown, waId: unknown) => {
    rl(e, 'whatsapp:download-media', 120)
    return whatsapp.downloadMedia(security.clamp(str(jid), 128), security.clamp(str(waId), 256))
  })
  // Per-conversation context-window fill for the WhatsApp context bar: each JID
  // owns a durable session (`whatsapp#<jid>`), so its last turn's input tokens
  // are that conversation's window fill. Read-only, in-memory — no socket work.
  handle(IPC.whatsappContextUsage, (e) => {
    rl(e, 'whatsapp:context-usage', 120)
    const orchestrator = c.resolveOptional<IOrchestrator>(KEYS.orchestrator)
    return whatsapp.contacts().map((cn) => {
      const scope = `whatsapp#${cn.jid}`
      // Prefer the conversation's LEDGER reading: the same calibrated persistent
      // context over the same usable capacity as the desktop gauge (the raw last
      // input over the raw window disagreed with it, and swung with one-off
      // payloads). Falls back to the last turn's input for a conversation that
      // has not run since the ledger existed.
      const state = orchestrator?.contextStateForScope?.(scope) ?? null
      if (state && state.usableContext > 0) {
        return {
          jid: cn.jid,
          inputTokens: state.lastInputTokens,
          contextTokens: state.contextTokens,
          usableContext: state.usableContext,
          calibrated: state.calibrated
        }
      }
      const sid = session.sessionForConversation(scope)
      const last = sid ? session.lastTurnUsage(sid) : null
      return { jid: cn.jid, inputTokens: last?.inputTokens ?? 0 }
    })
  })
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
  // RAG health: the embedder, both fabric backends and the ingest progress in
  // one read, so the Knowledge view can say WHY recall is degraded (and when it
  // will retry) instead of the failure being invisible.
  const knowledgeHealth = (): KnowledgeHealth => {
    const fabric = c.resolveOptional<IKnowledgeFabric>(KEYS.knowledgeFabric)
    const ingestor = c.resolveOptional<IKnowledgeFabricIngestor>(KEYS.knowledgeFabricIngestor)
    const embeddings = c.resolveOptional<IEmbeddingService>(KEYS.embeddings)
    const off = { configured: false, state: 'off' as const }
    const base: KnowledgeHealth = fabric?.status?.() ?? { enabled: false, qdrant: off, lightrag: off }
    return {
      ...base,
      ...(base.embeddings || !embeddings?.status ? {} : { embeddings: embeddings.status() }),
      ...(ingestor ? { ingest: ingestor.status() } : {})
    }
  }
  handle(IPC.knowledgeHealth, (e) => {
    rl(e, 'knowledge:health', 120)
    return knowledgeHealth()
  })
  handle(IPC.knowledgeRetryIngest, async (e) => {
    rl(e, 'knowledge:retry-ingest', 6, 60_000)
    await c.resolveOptional<IKnowledgeFabricIngestor>(KEYS.knowledgeFabricIngestor)?.retryNow()
    return knowledgeHealth()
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

  // ── swarm (multi-agent work on the Code workspace's open project) ───────────
  // Read-only getters plus two control verbs. There is no "start" channel on
  // purpose: the swarm is launched by the CODE AGENT via its `swarm_dispatch`
  // tool, so the panel's Run button just sends that agent a directive through the
  // existing chat path. That keeps one orchestrator (a real agent making real
  // decisions) instead of a second, hardcoded pipeline behind an IPC call.
  const swarm = c.resolve<ISwarmService>(KEYS.swarm)
  handle(IPC.swarmState, (e) => {
    rl(e, 'swarm:state', 120)
    return swarm.state()
  })
  handle(IPC.swarmMap, (e) => {
    rl(e, 'swarm:map', 12, 60_000)
    return swarm.map()
  })
  handle(IPC.swarmTrace, (e, agentId: unknown) => {
    rl(e, 'swarm:trace', 200)
    return swarm.trace(security.clamp(str(agentId), 80))
  })
  handle(IPC.swarmSteer, (e, agentId: unknown, text: unknown) => {
    rl(e, 'swarm:steer', 60)
    return swarm.steer(security.clamp(str(agentId), 80), security.clamp(str(text), 8_000))
  })
  handle(IPC.swarmNote, (e, raw: unknown) => {
    rl(e, 'swarm:note', 60)
    const o = (typeof raw === 'object' && raw !== null ? security.sanitize(raw) : {}) as Record<string, unknown>
    const refs = Array.isArray(o.refs)
      ? o.refs.filter((r): r is string => typeof r === 'string').map((r) => security.clamp(r, 300)).slice(0, 24)
      : []
    return swarm.note(
      security.clamp(str(o.section) || 'progress', 40),
      security.clamp(str(o.title) || 'note', 160),
      security.clamp(str(o.body), 4_000),
      refs
    )
  })
  handle(IPC.swarmCancel, () => swarm.cancel())
  handle(IPC.swarmClear, () => swarm.clear())

  // Remove every handler + dispose the guard's rate limiter on shutdown so a
  log.info('ipc handlers registered')
}

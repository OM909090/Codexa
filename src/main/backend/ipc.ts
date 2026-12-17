import type { WhatsAppMasterFacade } from '../services/whatsapp/master/WhatsAppMasterFacade'
import { app, ipcMain, dialog, shell, clipboard, BrowserWindow } from 'electron'
import { readdir, readFile, stat } from 'node:fs/promises'
import { existsSync, unlinkSync } from 'node:fs'
import { basename, extname, join, relative, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { IPC, type WindowControl, type VoiceControl, type ChatAttachment, type KgFilter, type AddMcpInput, type KnowledgeHealth, type FileContentSearchMatch, type FileContentSearchResult } from '@shared/ipc'
import { EXPLORER_SKIP_DIRS } from '@shared/fileTree'
import { refreshToday, isEventOngoing, isEventSoon, formatEventTime } from '../welcome/calendar'
import type { GenerationSnapshotService } from '../agent/GenerationSnapshotService'
import type { DeepPartialSettings, ReasoningEffort } from '@shared/settings'
import { autonomyFor, isWorkspaceId, type WorkspaceId } from '@shared/types'
import { createLogger, logEvent } from '@shared/logger'
import { swallow } from '@shared/swallow'
import {
  KEYS,
  type IChatService, type IConfigService, type IEventBus, type IFileService, type IFileWatcher, type IIslandController,
  type IMcpService, type IProviderService, type ISessionService, type ITerminalService, type IVoiceEngine,
  type IWorkspaceService, type IAppIndexer, type IApprovalService, type IAskService, type IKnowledgeService,
  type IEpisodeService, type ArtifactPersistence, type IMarketplaceService,
  type IMemoryService, type IOrchestrator,
  type IKnowledgeFabric, type IKnowledgeFabricIngestor, type IEmbeddingService
} from '../contracts'
import type { Container } from '../di/Container'
import type { SecurityGateway } from '../security/SecurityGateway'
import type { PathValidator } from '../security/PathValidator'
import {
  IpcGuard,
  RateLimiter,
  assertIpcWindowAuthorized,
  assertTrustedIpcSender,
  compileSafeSearchRegex,
  compileSearchGlobs,
  estimatePayloadBytes,
  resolveIpcWindowRole,
  sanitizeIpcErrorMessage
} from '../security'
import { optionalWorkspaceFilter, strictWorkspace } from './workspaceScope'

import { sanitizeVoiceAudioPayload } from '../voice/audioPayload'
import { runBenchmark } from '../voice/VoiceBenchmark'
import { synthesizeToFile } from '../voice/synthToFile'
import { PIPER_VOICES_DIR, safePiperVoice } from '../voice/plugins/PiperPlugin'
import { DEFAULT_KOKORO_VOICE } from '../voice/plugins/KokoroPlugin'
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
import type { CallGatewayServer } from '../calls/CallGatewayServer'
import type { DocumentService } from '../documents/DocumentService'
import type { FileViewer } from '../documents/FileViewer'
import type { WhiteboardDrawBuffer } from '../documents/WhiteboardDrawBuffer'
import type { MemoryBookService } from '../knowledge/MemoryBookService'
import { GitService } from '../services/GitService'
import { type WorkspaceGitService, emptyRepoState } from '../services/WorkspaceGitService'
import { sanitizeGraphQuery } from '../services/gitParsers'
import type { GitWatcher } from '../services/GitWatcher'
import type { ChangeAttribution } from '../services/ChangeAttribution'
import type { TeamService } from '../team/TeamService'
import type { GitOperation } from '@shared/gitTypes'
import type { TeamDocName } from '@shared/team'
import type { AgentWorkspaceManager } from '../services/AgentWorkspaceManager'
import type { IntegrationPipeline } from '../services/IntegrationPipeline'
import type { BackgroundCommands } from '../services/BackgroundCommands'

const log = createLogger('ipc')

/**
 * Registers every renderer→main invoke channel as a thin controller: validate
 * input, call the owning service, return a DTO. No business logic lives here.
 * Main→renderer push events are handled by RendererFanout, not this module.
 */
/**
 * The speech clip the STT benchmark transcribes, rendered once per session.
 *
 * Measuring on a silent or synthetic clip would flatter every model (nothing to
 * decode), so this is real speech of a known length, produced by the app's own
 * TTS. Cached because re-synthesizing on every button press would double the
 * cost of a run and pollute the measurement with generation work.
 */
let benchSamplePath: string | null = null
let benchSamplePending: Promise<string> | null = null
let benchCleanupRegistered = false

function registerBenchSampleCleanup(): void {
  if (benchCleanupRegistered) return
  benchCleanupRegistered = true
  app?.once?.('will-quit', () => {
    const p = benchSamplePath
    benchSamplePath = null
    if (p && existsSync(p)) {
      try {
        unlinkSync(p)
      } catch (err) {
        swallow(err, 'ipc.bench_sample_cleanup', { path: p }, 'debug')
      }
    }
  })
}

async function benchSampleWav(): Promise<string> {
  if (benchSamplePath) {
    if (existsSync(benchSamplePath)) return benchSamplePath
    // OS tmp cleaner removed the cached WAV — regenerate below.
    benchSamplePath = null
  }
  if (benchSamplePending) return benchSamplePending
  const text =
    'Hey, this is a low latency voice pipeline test for the desktop assistant.'
  benchSamplePending = (async () => {
    const out = join(tmpdir(), `codexa-bench-sample-${process.pid}.wav`)
    const res = await synthesizeToFile(text, out, { voice: DEFAULT_KOKORO_VOICE })
    if (!res.ok) throw new Error(res.reason ?? 'could not render the benchmark sample')
    benchSamplePath = out
    registerBenchSampleCleanup()
    return out
  })()
  try {
    return await benchSamplePending
  } finally {
    benchSamplePending = null
  }
}

/** Piper voice files live beside the app's data dir, not in a temp location. */
function piperDir(): string {
  return PIPER_VOICES_DIR
}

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
   * `voiceControl`, `terminalResize` and `terminalKill`. An opt-in
   * control that is missing from the privileged handlers is the wrong way round.
   *
   * This is a ceiling, not a policy: it is high enough that no interactive use
   * can reach it, and handlers that need a TIGHTER limit still call `rl()`
   * explicitly (which is additive — both counters apply).
   */
  const DEFAULT_RATE_LIMIT = 300
  const DEFAULT_RATE_WINDOW_MS = 10_000

  /**
   * Channels whose handlers declare a HIGHER explicit limit than the default
   * ceiling. The wrapper's check runs BEFORE the handler's own `rl()`, so
   * without this the default silently overruled the handler's stated intent:
   * `log:client` is documented as 600/10s in both its handler and the
   * renderer's batching log sink, `file:list-dir` and `whiteboard:pull-draw`
   * as 600/10s, and `terminal:input` as 2000/10s for pastes — but the wrapper
   * rejected everything past 300/10s first, so those limits were dead and the
   * rejected calls were the denials that fed the guard lockout. The override
   * makes the wrapper agree with the handler; the tighter explicit `rl()`
   * still applies on top where one exists.
   */
  const DEFAULT_RATE_OVERRIDES: Readonly<Record<string, number>> = {
    [IPC.logClient]: 600,
    [IPC.fileListDir]: 600,
    [IPC.fileReadMedia]: 600,
    [IPC.whiteboardPullDraw]: 600,
    [IPC.terminalInput]: 2000
  }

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
      guard.trackSender(e.sender)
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
        guard.checkRate(
          e.sender.id,
          channel,
          DEFAULT_RATE_OVERRIDES[channel] ?? DEFAULT_RATE_LIMIT,
          DEFAULT_RATE_WINDOW_MS,
          'default'
        )
      }
      // Establish the correlation scope for the whole handler: every structured
      // log line and every `swallow()` reached from this invoke — however many
      // awaits deep — is stamped `ch=<channel>`, so a failure inside a service
      // can be traced back to the renderer action that triggered it.
      return withCorrelation({ channel }, async () => {
        try {
          return await listener(e, ...args)
        } catch (err) {
          // Expected 'missing file' on read paths is NOT an error worth a stack
          // trace: the renderer reconciles it itself and shows a targeted toast
          // only when the user actually asked for that file. Downgrade to debug.
          const isNotFound =
            err instanceof Error &&
            (/ENOENT|ENOTDIR/.test(err.message) ||
              (typeof (err as NodeJS.ErrnoException).code === 'string' &&
                /^(ENOENT|ENOTDIR)$/.test((err as NodeJS.ErrnoException).code as string)))
          if (isNotFound && (channel === 'file:read' || channel === 'file:tree' || channel === 'file:list-dir')) {
            log.debug(`ipc "${channel}": file gone`)
          } else {
            log.error(`ipc "${channel}" failed:`, err)
          }
          throw new Error(sanitizeIpcErrorMessage(err))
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

  /** Project a call record onto the desktop history DTO (no internal `detail`). */
  const toCallListEntry = (call: import('@shared/callModel').CallRecord): import('@shared/ipc').CallListEntry => ({
    callId: call.callId,
    correlationId: call.correlationId,
    workspaceId: call.workspace,
    agentId: call.agentId,
    taskId: call.taskId,
    direction: call.direction,
    status: call.status,
    endReason: call.endReason,
    purpose: call.purpose,
    priority: call.requestedPriority,
    createdAt: call.createdAt,
    answeredAt: call.answeredAt,
    endedAt: call.endedAt
  })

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

  /**
   * The local file paths the OS clipboard holds right now — what the user
   * copied in a file manager (a `text/uri-list` of file:// URLs). Empty when
   * the clipboard holds text, or when the platform cannot read it (Wayland).
   * That is never an error: paste simply has nothing to paste.
   */
  const clipboardFilePaths = (): string[] => {
    try {
      const raw = clipboard.readBuffer('text/uri-list').toString('utf8')
      const out: string[] = []
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('file://')) continue
        try {
          const p = decodeURIComponent(new URL(trimmed).pathname)
          if (p) out.push(p)
        } catch (err) {
          log.debug('clipboard uri line skipped', trimmed, err)
        }
      }
      return out
    } catch (err) {
      log.debug('clipboard file list unavailable', err)
      return []
    }
  }

  // Per-window rate limiting on abuse-prone channels (a runaway or compromised
  // renderer frame can't flood the agent, filesystem, or connectors). Throws →
  // the invoke rejects and the renderer surfaces it. Limits are generous so
  // normal interactive use is never affected. A rate denial is backpressure
  // only — the invoke rejects and the renderer surfaces it — and is NOT
  // counted toward the guard lockout (see IpcGuard.checkRate): only
  // abuse-class denials (unregistered channel, ownership mismatch, oversized
  // payload) trip the lockout enforced by the wrapper above.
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
    // Crash lines (unhandled_rejection / script_error) surface at ERROR level —
    // they must be impossible to miss in the persisted trace, not buried at
    // debug (which is how "logs looked clean while the UI was broken" happened).
    const full = ev ? `${cat}.${ev}` : cat
    const level = /crash(\.|_|$)|error/i.test(full) ? 'error' : 'debug'
    logEvent('renderer', full, safeFields, level)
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
    c.resolveOptional<FileViewer>(KEYS.fileViewer)
      ?.open(doc.path, workspace)
      .catch((err: unknown) => swallow(err, 'ipc.whiteboard_viewer_open', { workspace }, 'debug'))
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
      c.resolveOptional<FileViewer>(KEYS.fileViewer)
        ?.open(doc.path, workspace)
        .catch((err: unknown) => swallow(err, 'ipc.artifact_viewer_open', { workspace }, 'debug'))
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
    } catch (err) {
      swallow(err, 'ipc.window_capture_region', {}, 'debug')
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
        voice.stop().catch((err: unknown) => swallow(err, 'ipc.window_restore_voice_stop', {}, 'debug'))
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
  handle(IPC.chatSendToWorkspace, (e, w: unknown, text: string, atts: unknown, opts?: unknown) => {
    rl(e, IPC.chatSendToWorkspace, 40)
    const targetWs = wsStrict(w, IPC.chatSendToWorkspace)
    const rawMode = typeof opts === 'object' && opts !== null ? (opts as { mode?: unknown }).mode : undefined
    const mode = targetWs === 'code' && rawMode === 'collaborative' ? 'collaborative' : 'default'
    return chat.start(targetWs, str(text), {
      attachments: attachments(atts),
      ...(mode === 'collaborative' ? { mode: 'collaborative' } : {})
    })
  })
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
  // The destination is passed through EXPLICITLY so the handover cannot be
  // redirected by a session switch while the summary is being written.
  const migrateSession = async (
    _e: Electron.IpcMainInvokeEvent,
    sessionId: unknown,
    workspace: unknown,
    title?: unknown,
    destinationSessionId?: unknown
  ) => {
    rl(_e, 'session:migrate', 30)
    const id = typeof sessionId === 'string' ? sessionId : ''
    if (!id) return { ok: false, message: 'No session to migrate.' }
    const ws = wsStrict(workspace, 'session:migrate')
    const chat = c.resolveOptional<IChatService>(KEYS.chat)
    if (!chat?.migrate) return { ok: false, message: 'Migration is not available here.' }
    // The handover is written by the MODEL, so this is a bounded model call.
    return chat.migrate(
      id,
      ws,
      typeof title === 'string' ? title : undefined,
      typeof destinationSessionId === 'string' && destinationSessionId ? destinationSessionId : undefined
    )
  }
  handle(IPC.sessionMigrate, migrateSession)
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
    const accounting =
      c.resolveOptional<IOrchestrator>(KEYS.orchestrator)?.ledgerAccounting?.() ?? undefined
    return diagnosticsSnapshot(errorLog, metrics, accounting ?? undefined)
  })
  // Control Room: native desktop-control engine status (Cua Driver). Read-only,
  // rate-limited, no DB. `status()` reads live engine state — safe and cheap.
  handle(IPC.computerUseStatus, (e) => {
    rl(e, 'computer-use:status', 60)
    const engine = c.resolveOptional<import('../system/ComputerUseEngine').ComputerUseEngine>(KEYS.computerUse)
    if (!engine) return null
    const s = engine.status()
    return { enabled: s.enabled, running: s.running, mcpConnected: s.mcpConnected, driverVersion: engine.driverVersion() }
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
  // Schedule audit trail for the Control Room: pending wakes (who scheduled
  // what, where, when, how many runs) + the run ledger (what fired, where it
  // ran, what came out). Session ids resolve lazily via the task→session
  // binding so a run drills down to its transcript.
  handle(IPC.scheduleList, () => {
    const scheduler = c.resolveOptional<import('../schedule/SchedulerService').SchedulerService>('schedule.service')
    const session = c.resolveOptional<ISessionService>(KEYS.session)
    const wakes = scheduler?.list() ?? []
    const runs = scheduler?.runs(200) ?? []
    const runCount = new Map<string, number>()
    for (const r of runs) runCount.set(r.wakeId, (runCount.get(r.wakeId) ?? 0) + 1)
    return wakes.map((w) => {
      const base = w as typeof w & { creatorSessionId?: string }
      const creatorSid =
        !base.creatorSessionId && base.creatorTaskId
          ? session?.sessionForTask(base.creatorTaskId)
          : undefined
      return {
        ...w,
        runCount: runCount.get(w.id) ?? 0,
        // Backfill the scheduling turn's session while its binding still exists.
        ...(creatorSid ? { creatorSessionId: creatorSid } : {}),
      }
    })
  })
  handle(IPC.scheduleRuns, (_e, limit: unknown) => {
    const scheduler = c.resolveOptional<import('../schedule/SchedulerService').SchedulerService>('schedule.service')
    const session = c.resolveOptional<ISessionService>(KEYS.session)
    const n = typeof limit === 'number' && Number.isFinite(limit) ? Math.min(200, Math.max(1, Math.floor(limit))) : 100
    return (scheduler?.runs(n) ?? []).map((r) => {
      const base = r as typeof r & { creatorSessionId?: string }
      // Prefer the session captured at fire time (the binding is deleted on
      // settle, so a lazy lookup alone would miss settled runs); fall back to
      // the live task→session binding for runs still in flight.
      const lazy = !base.sessionId && base.taskId ? session?.sessionForTask(base.taskId) : undefined
      const creatorLazy =
        !base.creatorSessionId && base.creatorTaskId ? session?.sessionForTask(base.creatorTaskId) : undefined
      return {
        ...r,
        ...(lazy ? { sessionId: lazy } : {}),
        ...(creatorLazy ? { creatorSessionId: creatorLazy } : {}),
      }
    })
  })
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
    // Add-time workspace scoping (AddMcpInput.workspaces). It was dropped here,
    // so a server the owner scoped to one workspace was installed into ALL of
    // them — every workspace's catalog (WhatsApp's included) got its tools.
    const workspaces = Array.isArray(s.workspaces)
      ? [...new Set(s.workspaces.filter(isWorkspaceId))]
      : undefined
    return {
      name: typeof s.name === 'string' ? security.clamp(s.name, 80) : 'Custom MCP',
      ...(typeof s.command === 'string' ? { command: security.clamp(s.command, 200) } : {}),
      ...(args && args.length ? { args } : {}),
      ...(typeof s.cwd === 'string' ? { cwd: security.clamp(s.cwd, 500) } : {}),
      ...(typeof s.url === 'string' ? { url: security.clamp(s.url, 500) } : {}),
      ...(env && Object.keys(env).length ? { env } : {}),
      ...(workspaces && workspaces.length ? { workspaces } : {})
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
    } catch (err) {
      swallow(err, 'ipc.project_open_path_stat', {}, 'debug')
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
  handle(IPC.fileWrite, async (e, p: string, content: string) => {
    rl(e, 'file:write', 120)
    await file.write(str(p), body(content))
    // The editor's own save is the owner's edit — attributed as such, never guessed.
    c.resolveOptional<ChangeAttribution>(KEYS.changeAttribution)?.recordUser(str(p))
  })
  handle(IPC.fileTree, (e, root: string) => { rl(e, 'file:tree', 120); return file.tree(str(root)) })
  handle(IPC.fileListDir, (e, p: string, opts?: unknown) => {
    rl(e, 'file:list-dir', 600)
    const o = (typeof opts === 'object' && opts !== null ? opts : {}) as { offset?: unknown; limit?: unknown }
    const offset = typeof o.offset === 'number' && Number.isFinite(o.offset) && o.offset > 0 ? Math.floor(o.offset) : 0
    return file.listDir(str(p), { offset, limit: clampLimit(o.limit, 1000, 5000) })
  })
  const SEARCH_MAX_FILE_BYTES = 1024 * 1024
  const SEARCH_MAX_SCANNED_FILES = 20_000
  const SEARCH_BINARY_EXTS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.avif',
    '.mp3', '.wav', '.ogg', '.flac', '.m4a', '.mp4', '.webm', '.mov', '.mkv', '.avi',
    '.pdf', '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar',
    '.woff', '.woff2', '.ttf', '.otf', '.eot',
    '.exe', '.dll', '.so', '.dylib', '.bin', '.o', '.a', '.pyc', '.class', '.jar', '.wasm',
    '.db', '.sqlite', '.sqlite3', '.sqlite-wal', '.sqlite-shm', '.lockb'
  ])
  const compileGlobs = (raw: string): Array<{ re: RegExp; hasSlash: boolean }> =>
    compileSearchGlobs(raw)
  const matchesGlobs = (globs: Array<{ re: RegExp; hasSlash: boolean }>, relPosix: string): boolean => {
    const base = basename(relPosix)
    for (const g of globs) {
      if (g.hasSlash ? g.re.test(relPosix) : g.re.test(base) || g.re.test(relPosix)) return true
    }
    return false
  }
  handle(IPC.fileSearchContent, async (e, root: unknown, query: unknown, opts?: unknown): Promise<FileContentSearchResult> => {
    rl(e, 'file:search-content', 60)
    const q = str(query)
    if (!q) return { matches: [], truncated: false, scannedFiles: 0 }
    const validatedRoot = paths.validate(str(root))
    const o = (typeof opts === 'object' && opts !== null ? opts : {}) as {
      regex?: unknown
      caseSensitive?: unknown
      include?: unknown
      exclude?: unknown
      maxResults?: unknown
    }
    const useRegex = o.regex === true
    const caseSensitive = o.caseSensitive === true
    const maxResults = clampLimit(o.maxResults, 250, 1000)
    const includeGlobs = typeof o.include === 'string' && o.include.trim() ? compileGlobs(str(o.include)) : []
    const excludeGlobs = typeof o.exclude === 'string' && o.exclude.trim() ? compileGlobs(str(o.exclude)) : []
    let regex: RegExp | null = null
    if (useRegex) {
      regex = compileSafeSearchRegex(q, caseSensitive)
    }
    const needle = caseSensitive ? q : q.toLowerCase()
    const matches: FileContentSearchMatch[] = []
    let scannedFiles = 0
    let truncated = false
    const stack: string[] = [validatedRoot]
    while (stack.length > 0 && !truncated) {
      const dir = stack.pop()
      if (dir === undefined) break
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch (err) {
        swallow(err, 'ipc.search_readdir', {}, 'debug')
        continue
      }
      for (const entry of entries) {
        if (truncated) break
        if (entry.isSymbolicLink()) continue
        const full = join(dir, entry.name)
        const relPosix = relative(validatedRoot, full).split(sep).join('/')
        if (entry.isDirectory()) {
          if (EXPLORER_SKIP_DIRS.has(entry.name)) continue
          if (excludeGlobs.length > 0 && matchesGlobs(excludeGlobs, relPosix)) continue
          stack.push(full)
          continue
        }
        if (!entry.isFile()) continue
        if (SEARCH_BINARY_EXTS.has(extname(entry.name).toLowerCase())) continue
        if (excludeGlobs.length > 0 && matchesGlobs(excludeGlobs, relPosix)) continue
        if (includeGlobs.length > 0 && !matchesGlobs(includeGlobs, relPosix)) continue
        if (scannedFiles >= SEARCH_MAX_SCANNED_FILES) {
          truncated = true
          break
        }
        let st
        try {
          st = await stat(full)
        } catch (err) {
          swallow(err, 'ipc.search_stat', {}, 'debug')
          continue
        }
        if (st.size === 0 || st.size > SEARCH_MAX_FILE_BYTES) continue
        let buf: Buffer
        try {
          buf = await readFile(full)
        } catch (err) {
          swallow(err, 'ipc.search_read', {}, 'debug')
          continue
        }
        const sampleLen = Math.min(buf.length, 8192)
        let isBinary = false
        for (let i = 0; i < sampleLen; i++) {
          if (buf[i] === 0) {
            isBinary = true
            break
          }
        }
        if (isBinary) continue
        scannedFiles++
        const lines = buf.toString('utf8').split(/\r?\n/)
        for (let lineIdx = 0; lineIdx < lines.length && !truncated; lineIdx++) {
          const lineText = lines[lineIdx] ?? ''
          if (regex) {
            regex.lastIndex = 0
            let m: RegExpExecArray | null
            while ((m = regex.exec(lineText)) !== null) {
              matches.push({
                path: full,
                relPath: relPosix,
                line: lineIdx + 1,
                col: m.index + 1,
                text: lineText.slice(0, 300)
              })
              if (matches.length >= maxResults) {
                truncated = true
                break
              }
              if (m[0].length === 0) regex.lastIndex++
            }
          } else {
            const hay = caseSensitive ? lineText : lineText.toLowerCase()
            let from = 0
            while (from <= hay.length) {
              const hit = hay.indexOf(needle, from)
              if (hit < 0) break
              matches.push({
                path: full,
                relPath: relPosix,
                line: lineIdx + 1,
                col: hit + 1,
                text: lineText.slice(0, 300)
              })
              if (matches.length >= maxResults) {
                truncated = true
                break
              }
              from = hit + Math.max(1, needle.length)
            }
          }
        }
      }
    }
    return { matches, truncated, scannedFiles }
  })
  handle(IPC.fileReadMedia, async (e, p: string, kind: unknown) => {
    rl(e, 'file:read-media', 600)
    const k = kind === 'image' || kind === 'video' || kind === 'audio' ? kind : 'image'
    return file.readMedia(str(p), k)
  })
  // Download a REMOTE image (a web-search thumbnail) and hand back the bytes.
  //
  // WHY: the chat page may not load a third-party host — its CSP allows only
  // `data:`/`blob:` — so the thumbnail is fetched by the APP (through the SSRF
  // firewall) and drawn from a Blob URL. It also keeps the owner's read of the
  // owner's page from being reported to whoever hosts the image.
  handle(IPC.mediaFetchRemote, async (e, url: string) => {
    rl(e, 'media:fetch-remote', 60)
    const media = c.resolveOptional<import('../media/MediaStore').MediaStore>(KEYS.media)
    if (!media) throw new Error('media fetching is not available')
    const target = str(url)
    if (!/^https?:\/\//i.test(target)) throw new Error('only http(s) urls can be fetched')
    // A thumbnail is small; the cap keeps a hostile "image" from being a
    // 100 MB download.
    const res = await media.fetchRemote(target, { maxBytes: 6 * 1024 * 1024 })
    return { bytes: new Uint8Array(res.buffer), mime: res.contentType || 'image/jpeg', size: res.buffer.length }
  })
  handle(IPC.fileCopy, async (e, from: string, to: string) => {
    rl(e, 'file:copy', 120)
    await file.copy(str(from), str(to))
  })
  handle(IPC.fileClipboardFiles, (e) => {
    rl(e, 'file:clipboard-files', 30)
    return clipboardFilePaths()
  })
  handle(IPC.fileRename, async (e, from: string, to: string) => {
    rl(e, 'file:rename', 60)
    await file.rename(str(from), str(to))
  })
  handle(IPC.fileWatch, (e, root: string) => {
    rl(e, 'file:watch', 60)
    c.resolve<IFileWatcher>(KEYS.fileWatcher).watch(str(root))
  })
  handle(IPC.fileUnwatch, (e, root: string) => {
    rl(e, 'file:unwatch', 60)
    c.resolve<IFileWatcher>(KEYS.fileWatcher).unwatch(str(root))
  })
  handle(IPC.shellReveal, (e, p: string) => {
    rl(e, 'shell:reveal', 60)
    // Only a path inside a granted root may be handed to the OS file manager.
    shell.showItemInFolder(paths.validate(str(p)))
  })
  handle(IPC.backgroundList, (e, taskId?: unknown) => {
    rl(e, 'background:list', 120)
    return c.resolve<BackgroundCommands>(KEYS.background).views(typeof taskId === 'string' ? taskId : undefined)
  })
  handle(IPC.backgroundTerminate, (e, id: string) => {
    rl(e, 'background:terminate', 60)
    return c.resolve<BackgroundCommands>(KEYS.background).terminate(str(id))
  })
  handle(IPC.dirCreate, async (e, p: string) => { rl(e, 'dir:create', 60); await file.createDirectory(str(p)) })
  handle(IPC.fileDelete, async (e, p: string) => { rl(e, 'file:delete', 60); await file.delete(str(p)) })

  const gitService = new GitService(paths)
  handle(IPC.gitStatus, async (e, root?: unknown) => {
    rl(e, 'git:status', 60)
    const targetRoot = typeof root === 'string' && root ? str(root) : (c.resolveOptional<{ path: string }>(KEYS.projectRoot)?.path || '')
    if (!targetRoot) return { isRepo: false, branch: '', clean: true, files: [] }
    return gitService.status(targetRoot)
  })
  handle(IPC.gitDiff, async (e, root?: unknown, path?: unknown) => {
    rl(e, 'git:diff', 60)
    const targetRoot = typeof root === 'string' && root ? str(root) : (c.resolveOptional<{ path: string }>(KEYS.projectRoot)?.path || '')
    if (!targetRoot) return ''
    return gitService.diff(targetRoot, typeof path === 'string' && path ? str(path) : undefined)
  })
  handle(IPC.gitHead, async (e, root?: unknown, path?: unknown) => {
    rl(e, 'git:head', 60)
    const targetRoot = typeof root === 'string' && root ? str(root) : (c.resolveOptional<{ path: string }>(KEYS.projectRoot)?.path || '')
    if (!targetRoot || typeof path !== 'string' || !path) return ''
    return gitService.headContent(targetRoot, str(path))
  })
  handle(IPC.gitRestore, async (e, root?: unknown, path?: unknown) => {
    rl(e, 'git:restore', 60)
    const targetRoot = typeof root === 'string' && root ? str(root) : (c.resolveOptional<{ path: string }>(KEYS.projectRoot)?.path || '')
    if (!targetRoot) return { success: false, message: 'No project open.' }
    return gitService.restore(targetRoot, typeof path === 'string' && path ? str(path) : undefined)
  })
  // ── Source Control (workspace view) ───────────────────────────────────────
  // ONE WorkspaceGitService for the whole app (created in createBackend): the
  // per-repository operation queue only serializes writers that share it.
  const repoGit = c.resolve<WorkspaceGitService>(KEYS.workspaceGit)
  /** Resolve the repo root: explicit argument wins, else the open project. */
  const gitRoot = (root?: unknown): string =>
    typeof root === 'string' && root ? str(root) : (c.resolveOptional<{ path: string }>(KEYS.projectRoot)?.path || '')
  handle(IPC.gitRepoStatus, async (e, root?: unknown) => {
    rl(e, 'git:repo-status', 120)
    const targetRoot = gitRoot(root)
    return targetRoot ? repoGit.status(targetRoot) : []
  })
  handle(IPC.gitRepoBranches, async (e, root?: unknown) => {
    rl(e, 'git:repo-branches', 120)
    const targetRoot = gitRoot(root)
    return targetRoot ? repoGit.branches(targetRoot) : { local: [], remote: [] }
  })
  handle(IPC.gitRepoLog, async (e, root?: unknown, limit?: unknown, skip?: unknown) => {
    rl(e, 'git:repo-log', 120)
    const targetRoot = gitRoot(root)
    return targetRoot
      ? repoGit.log(targetRoot, typeof limit === 'number' ? limit : 100, typeof skip === 'number' ? skip : 0)
      : []
  })
  handle(IPC.gitRepoCommitStat, async (e, root?: unknown, sha?: unknown) => {
    rl(e, 'git:repo-commit-stat', 120)
    const targetRoot = gitRoot(root)
    return targetRoot && typeof sha === 'string'
      ? repoGit.commitStat(targetRoot, str(sha))
      : { sha: '', shortSha: '', added: 0, removed: 0, files: [] }
  })
  handle(IPC.gitRepoAheadBehind, async (e, root?: unknown) => {
    rl(e, 'git:repo-ahead-behind', 120)
    const targetRoot = gitRoot(root)
    return targetRoot ? repoGit.aheadBehind(targetRoot) : { branch: '', upstream: '', ahead: 0, behind: 0, isRepo: false }
  })
  handle(IPC.gitRepoRemotes, async (e, root?: unknown) => {
    rl(e, 'git:repo-remotes', 60)
    const targetRoot = gitRoot(root)
    return targetRoot ? repoGit.remotes(targetRoot) : []
  })
  handle(IPC.gitRepoStashList, async (e, root?: unknown) => {
    rl(e, 'git:repo-stash-list', 120)
    const targetRoot = gitRoot(root)
    return targetRoot ? repoGit.stashList(targetRoot) : []
  })
  handle(IPC.gitRepoTags, async (e, root?: unknown) => {
    rl(e, 'git:repo-tags', 60)
    const targetRoot = gitRoot(root)
    return targetRoot ? repoGit.tags(targetRoot) : []
  })
  handle(IPC.gitRepoCompare, async (e, root?: unknown, base?: unknown) => {
    rl(e, 'git:repo-compare', 60)
    const targetRoot = gitRoot(root)
    return targetRoot ? repoGit.branchCompare(targetRoot, typeof base === 'string' ? base : 'main') : { ahead: 0, behind: 0, aheadSha: '', behindSha: '' }
  })
  handle(IPC.gitRepoBlame, async (e, root?: unknown, path?: unknown, maxLines?: unknown) => {
    rl(e, 'git:repo-blame', 120)
    const targetRoot = gitRoot(root)
    return targetRoot && typeof path === 'string' ? repoGit.blame(targetRoot, str(path), typeof maxLines === 'number' ? maxLines : 2000) : []
  })
  handle(IPC.gitRepoSetStaged, async (e, root?: unknown, path?: unknown, staged?: unknown) => {
    rl(e, 'git:repo-set-staged', 120)
    const targetRoot = gitRoot(root)
    return targetRoot && typeof path === 'string'
      ? repoGit.setStaged(targetRoot, str(path), staged === true)
      : { ok: false, message: 'Missing path.' }
  })
  handle(IPC.gitRepoCommit, async (e, root?: unknown, message?: unknown) => {
    rl(e, 'git:repo-commit', 30)
    const targetRoot = gitRoot(root)
    return targetRoot && typeof message === 'string' ? repoGit.commit(targetRoot, message) : { ok: false, message: 'Missing message.' }
  })
  handle(IPC.gitRepoBranchCreate, async (e, root?: unknown, name?: unknown, baseRef?: unknown) => {
    rl(e, 'git:repo-branch-create', 30)
    const targetRoot = gitRoot(root)
    return targetRoot && typeof name === 'string'
      ? repoGit.createBranch(targetRoot, str(name), typeof baseRef === 'string' && baseRef.trim() ? baseRef : undefined)
      : { ok: false, message: 'Missing branch name.' }
  })
  handle(IPC.gitRepoCheckout, async (e, root?: unknown, name?: unknown, create?: unknown) => {
    rl(e, 'git:repo-checkout', 30)
    const targetRoot = gitRoot(root)
    return targetRoot && typeof name === 'string' ? repoGit.checkout(targetRoot, str(name), { create: create === true }) : { ok: false, message: 'Missing branch name.' }
  })
  handle(IPC.gitRepoBranchRename, async (e, root?: unknown, oldName?: unknown, newName?: unknown) => {
    rl(e, 'git:repo-branch-rename', 30)
    const targetRoot = gitRoot(root)
    return targetRoot && typeof oldName === 'string' && typeof newName === 'string'
      ? repoGit.renameBranch(targetRoot, str(oldName), str(newName))
      : { ok: false, message: 'Missing branch names.' }
  })
  handle(IPC.gitRepoBranchDelete, async (e, root?: unknown, name?: unknown, force?: unknown) => {
    rl(e, 'git:repo-branch-delete', 30)
    const targetRoot = gitRoot(root)
    return targetRoot && typeof name === 'string' ? repoGit.deleteBranch(targetRoot, str(name), { force: force === true }) : { ok: false, message: 'Missing branch name.' }
  })
  handle(IPC.gitRepoPush, async (e, root?: unknown) => {
    rl(e, 'git:repo-push', 30)
    const targetRoot = gitRoot(root)
    return targetRoot ? repoGit.push(targetRoot) : { ok: false, message: 'No project open.' }
  })
  handle(IPC.gitRepoPull, async (e, root?: unknown) => {
    rl(e, 'git:repo-pull', 30)
    const targetRoot = gitRoot(root)
    return targetRoot ? repoGit.pull(targetRoot) : { ok: false, message: 'No project open.' }
  })
  handle(IPC.gitRepoFetch, async (e, root?: unknown) => {
    rl(e, 'git:repo-fetch', 30)
    const targetRoot = gitRoot(root)
    return targetRoot ? repoGit.fetch(targetRoot) : { ok: false, message: 'No project open.' }
  })
  handle(IPC.gitRepoApplyPatch, async (e, root?: unknown, patch?: unknown, mode?: unknown) => {
    rl(e, 'git:repo-apply-patch', 120)
    const targetRoot = gitRoot(root)
    const resolvedMode = mode === 'cached' || mode === 'index' || mode === 'worktree' ? mode : 'worktree'
    return targetRoot && typeof patch === 'string'
      ? repoGit.applyPatch(targetRoot, patch, { mode: resolvedMode })
      : { ok: false, message: 'Missing patch.', files: [] }
  })
  handle(IPC.gitRepoStashPush, async (e, root?: unknown, message?: unknown) => {
    rl(e, 'git:repo-stash-push', 30)
    const targetRoot = gitRoot(root)
    return targetRoot ? repoGit.stashPush(targetRoot, typeof message === 'string' ? message : undefined) : { ok: false, message: 'No project open.' }
  })
  handle(IPC.gitRepoStashPop, async (e, root?: unknown) => {
    rl(e, 'git:repo-stash-pop', 30)
    const targetRoot = gitRoot(root)
    return targetRoot ? repoGit.stashPop(targetRoot) : { ok: false, message: 'No project open.' }
  })
  handle(IPC.gitRepoStashDrop, async (e, root?: unknown, index?: unknown) => {
    rl(e, 'git:repo-stash-drop', 30)
    const targetRoot = gitRoot(root)
    return targetRoot && typeof index === 'number' ? repoGit.stashDrop(targetRoot, index) : { ok: false, message: 'Missing stash index.' }
  })
  handle(IPC.gitRepoWorktrees, async (e, root?: unknown) => {
    rl(e, 'git:repo-worktrees', 60)
    const targetRoot = gitRoot(root)
    return targetRoot ? repoGit.worktrees(targetRoot) : []
  })
  handle(IPC.gitRepoWorktreeCreate, async (e, root?: unknown, req?: unknown) => {
    rl(e, 'git:repo-worktree-create', 30)
    const targetRoot = gitRoot(root)
    if (!targetRoot) return { ok: false, message: 'No project open.' }
    const r = (typeof req === 'object' && req !== null ? req : {}) as { branch?: unknown; baseRef?: unknown; existingBranch?: unknown }
    const branch = typeof r.branch === 'string' ? r.branch : ''
    if (!branch.trim()) return { ok: false, message: 'A branch name is required.' }
    return repoGit.createWorktree(targetRoot, {
      branch,
      baseRef: typeof r.baseRef === 'string' && r.baseRef.trim() ? r.baseRef : undefined,
      existingBranch: r.existingBranch === true
    })
  })
  // ── Git workspace: typed reads, ONE serialized operation channel, the watcher,
  //    and change attribution. The renderer never receives raw git output.
  const gitWatcherSvc = c.resolve<GitWatcher>(KEYS.gitWatcher)
  const attributionSvc = c.resolve<ChangeAttribution>(KEYS.changeAttribution)
  const teamSvc = c.resolve<TeamService>(KEYS.teams)
  handle(IPC.gitRepoState, async (e, root?: unknown) => {
    rl(e, 'git:repo-state', 120)
    const r = gitRoot(root)
    return r ? repoGit.repoState(r) : emptyRepoState()
  })
  handle(IPC.gitGraph, async (e, root?: unknown, query?: unknown) => {
    rl(e, 'git:graph', 120)
    const r = gitRoot(root)
    if (!r) return { commits: [], hasMore: false, headSha: '', argsPreview: '' }
    const q = typeof query === 'object' && query !== null ? (query as Record<string, unknown>) : {}
    return repoGit.graph(r, sanitizeGraphQuery(q))
  })
  handle(IPC.gitCommitDetails, async (e, root?: unknown, sha?: unknown) => {
    rl(e, 'git:commit-details', 120)
    const r = gitRoot(root)
    return r && typeof sha === 'string' ? repoGit.commitDetails(r, str(sha)) : null
  })
  handle(IPC.gitWorkingTree, async (e, root?: unknown) => {
    rl(e, 'git:working-tree', 120)
    const r = gitRoot(root)
    return r ? repoGit.workingTree(r) : { isRepo: false, files: [] }
  })
  handle(IPC.gitDiffSides, async (e, root?: unknown, target?: unknown) => {
    rl(e, 'git:diff-sides', 120)
    const r = gitRoot(root)
    if (!r || typeof target !== 'object' || target === null) return null
    return repoGit.diffSides(r, target as Parameters<WorkspaceGitService['diffSides']>[1])
  })
  handle(IPC.gitFilePatch, async (e, root?: unknown, path?: unknown, staged?: unknown) => {
    rl(e, 'git:file-patch', 120)
    const r = gitRoot(root)
    return r && typeof path === 'string' ? repoGit.filePatch(r, str(path), staged === true) : null
  })
  handle(IPC.gitCompareRefs, async (e, root?: unknown, from?: unknown, to?: unknown) => {
    rl(e, 'git:compare-refs', 60)
    const r = gitRoot(root)
    return r && typeof from === 'string' && typeof to === 'string' ? repoGit.compareRefs(r, str(from), str(to)) : null
  })
  handle(IPC.gitStashDetails, async (e, root?: unknown, index?: unknown) => {
    rl(e, 'git:stash-details', 60)
    const r = gitRoot(root)
    return r && typeof index === 'number' ? repoGit.stashDetails(r, index) : null
  })
  handle(IPC.gitAttribution, async (e, root?: unknown) => {
    rl(e, 'git:attribution', 120)
    const r = gitRoot(root)
    if (!r) return []
    const top = await repoGit.toplevel(r)
    return top ? attributionSvc.forRepo(top) : []
  })
  handle(IPC.gitOp, async (e, root?: unknown, op?: unknown) => {
    rl(e, 'git:op', 60)
    const r = gitRoot(root)
    if (!r) return { ok: false, code: 'not_repo' as const, message: 'No project is open.' }
    if (typeof op !== 'object' || op === null || typeof (op as { op?: unknown }).op !== 'string') {
      return { ok: false, code: 'invalid' as const, message: 'Malformed Git operation.' }
    }
    const result = await repoGit.runOp(r, op as GitOperation)
    if (result.ok) {
      const top = await repoGit.toplevel(r)
      if (top) gitWatcherSvc.notify(top, 'operation')
    }
    return result
  })
  handle(IPC.gitWatch, async (e, root?: unknown) => {
    rl(e, 'git:watch', 60)
    const r = gitRoot(root)
    return r ? gitWatcherSvc.watch(r) : null
  })
  handle(IPC.gitUnwatch, async (e, root?: unknown) => {
    rl(e, 'git:unwatch', 60)
    const r = gitRoot(root)
    if (r) await gitWatcherSvc.unwatch(r)
  })
  // ── Subagent teams ───────────────────────────────────────────────────────
  handle(IPC.teamList, (e, filter?: unknown) => {
    rl(e, 'team:list', 120)
    const f = (typeof filter === 'object' && filter !== null ? filter : {}) as { parentSessionId?: unknown; workspace?: unknown }
    return teamSvc.list({
      ...(typeof f.parentSessionId === 'string' && f.parentSessionId ? { parentSessionId: str(f.parentSessionId) } : {}),
      ...(isWorkspaceId(f.workspace) ? { workspace: f.workspace } : {})
    })
  })
  handle(IPC.teamGet, (e, teamId: unknown) => {
    rl(e, 'team:get', 120)
    return teamSvc.get(str(teamId))
  })
  handle(IPC.teamCancel, (e, teamId: unknown, agentId?: unknown) => {
    rl(e, 'team:cancel', 30)
    return teamSvc.cancel(str(teamId), typeof agentId === 'string' ? str(agentId) : undefined, 'stopped by the owner')
  })
  handle(IPC.teamDelete, (e, teamId: unknown) => {
    rl(e, 'team:delete', 30)
    return teamSvc.deleteTeam(str(teamId))
  })
  handle(IPC.teamClearFinished, (e, w?: unknown) => {
    rl(e, 'team:clear-finished', 20)
    return teamSvc.clearFinishedTeams(optionalWorkspaceFilter(w))
  })
  handle(IPC.teamResume, (e, teamId: unknown, agentId?: unknown, instruction?: unknown) => {
    rl(e, 'team:resume', 30)
    return teamSvc.resume({
      teamId: str(teamId),
      agentId: typeof agentId === 'string' && agentId.trim() ? str(agentId) : undefined,
      instruction: typeof instruction === 'string' && instruction.trim() ? str(instruction) : undefined,
      by: 'owner'
    })
  })
  handle(IPC.teamSetModel, async (e, teamId: unknown, agentId: unknown, model: unknown, effort?: unknown) => {
    rl(e, 'team:set-model', 30)
    const allowedEfforts = new Set(['off', 'low', 'medium', 'high', 'xhigh', 'max'])
    const reasoningEffort = typeof effort === 'string' && allowedEfforts.has(effort) ? (effort as ReasoningEffort) : undefined
    return teamSvc.setMemberModelInTeam(str(teamId), str(agentId), str(model), reasoningEffort)
  })
  handle(IPC.teamDoc, (e, teamId: unknown, doc: unknown) => {
    rl(e, 'team:doc', 120)
    const d: TeamDocName | null = doc === 'tasks' || doc === 'ownership' || doc === 'board' || doc === 'changes' || doc === 'plan' || doc === 'contracts' || doc === 'dossiers' ? doc : null
    return d ? teamSvc.doc(str(teamId), d) : ''
  })
  handle(IPC.teamPrivateFiles, (e, teamId: unknown, agentId: unknown) => {
    rl(e, 'team:private-files', 60)
    return teamSvc.privateFiles(str(teamId), str(agentId))
  })
  handle(IPC.teamReadPrivate, (e, teamId: unknown, agentId: unknown, rel: unknown) => {
    rl(e, 'team:read-private', 120)
    return teamSvc.readPrivate(str(teamId), str(agentId), str(rel))
  })
  handle(IPC.teamFileDiff, (e, teamId: unknown, agentId: unknown, p: unknown) => {
    rl(e, 'team:file-diff', 120)
    return teamSvc.fileDiff(str(teamId), str(agentId), str(p))
  })
  handle(IPC.teamIntegrationDiff, (e, teamId: unknown) => {
    rl(e, 'team:integration-diff', 60)
    return teamSvc.integrationDiff(str(teamId))
  })
  handle(IPC.teamPromoteIntegration, async (e, teamId: unknown, mode?: unknown) => {
    rl(e, 'team:promote-integration', 20)
    const id = str(teamId)
    const promoteMode = mode === 'squash' ? 'squash' : 'merge'
    const result = await teamSvc.promoteIntegration(id, promoteMode)
    if (result.ok) {
      const team = teamSvc.get(id)
      if (team?.projectRoot) {
        const top = await repoGit.toplevel(team.projectRoot)
        if (top) gitWatcherSvc.notify(top, 'operation')
      }
    }
    return result
  })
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
    } catch (err) {
      swallow(err, 'ipc.workspace_files_list', { scope }, 'debug')
      return []
    }
  })
  handle(IPC.workspaceOpenFile, (e, w: unknown, p: unknown) => {
    rl(e, 'workspace:open-file', 240)
    // wsStrict: this argument selects which jail the path is resolved inside.
    const scope = wsStrict(w, 'workspace:open-file')
    return c.resolveOptional<import('../documents/FileViewer').FileViewer>(KEYS.fileViewer)?.open(str(p), scope, undefined, true) ?? undefined
  })

  // ── Welcome greeting & suggestions — real Google Calendar via REST ─────────
  // Served as IPC rather than injected into the stable system prompt: the stable
  // prefix is cache-frozen and the model would pay for the calendar bytes on
  // every step. Instead the welcome screen calls this handler directly — same
  // data, same freshness, no cache cost. The volatile "Today …" injection in
  // IdentityService.contextFor tracks the same calendar so the agent knows
  // what day and meetings the owner sees.
  let cachedWelcomeGreeting: { dateKey: string; data: import('@shared/ipc').WelcomeGreeting } | null = null
  let cachedWelcomeSuggestions: { dateKey: string; suggestions: string[] } | null = null

  const localDateKey = (): string => {
    const d = new Date()
    const p = (n: number): string => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  }

  handle(IPC.welcomeGreeting, async (e) => {
    rl(e, 'welcome:greeting', 30)
    const dateKey = localDateKey()
    if (cachedWelcomeGreeting && cachedWelcomeGreeting.dateKey === dateKey) {
      return cachedWelcomeGreeting.data
    }

    const identity = c.resolveOptional<import('../identity/IdentityService').IdentityService>(KEYS.identity)
    const owner = identity?.getOwner()
    const name = owner?.callMe?.trim() || owner?.name?.trim() || 'Om'
    const today = await refreshToday()
    const hours = new Date().getHours()
    const slot = hours < 5 ? 'late night' : hours < 12 ? 'morning' : hours < 17 ? 'afternoon' : hours < 21 ? 'evening' : 'night'
    const weekday = (today?.weekday) ?? new Date().toLocaleDateString('en-US', { weekday: 'long' })
    const monthDay = (today?.monthDay) ?? new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric' })

    const greeting = `Good ${slot}, ${name}`
    let subtext = `${weekday}, ${monthDay}`
    let calendarSummary = ''
    let eventsCount = 0
    let events: import('@shared/ipc').WelcomeEvent[] | undefined
    if (today && today.events.length > 0) {
      eventsCount = today.events.length
      events = today.events.map((v) => ({ startMs: v.start, endMs: v.end, summary: v.summary }))
      const ongoing = today.events.find((e2) => isEventOngoing(e2))
      const nextOne = today.events.find((e2) => e2.start > Date.now())
      if (ongoing) {
        const meta = `In progress: ${ongoing.summary} (${formatEventTime(ongoing.start)})`
        subtext = `${weekday}, ${monthDay} · ${meta}`
        calendarSummary = 'In progress'
      } else if (nextOne) {
        const meta = `Next: ${nextOne.summary} (${formatEventTime(nextOne.start)})`
        subtext = `${weekday}, ${monthDay} · ${meta}`
        calendarSummary = 'Upcoming event'
      } else {
        subtext = `${weekday}, ${monthDay}`
        calendarSummary = `${eventsCount} event${eventsCount === 1 ? '' : 's'} today`
      }
    } else if (today && today.synced) {
      subtext = `${weekday}, ${monthDay} · Calendar synced — free today`
      calendarSummary = 'Calendar synced'
    } else {
      subtext = `${weekday}, ${monthDay}`
    }

    const result: import('@shared/ipc').WelcomeGreeting = {
      greeting,
      date: `${weekday}, ${monthDay}`,
      subtext,
      eventsCount,
      calendarSummary,
      ...(events ? { events } : {})
    }
    cachedWelcomeGreeting = { dateKey, data: result }
    return result
  })

  handle(IPC.welcomeSuggestions, async (e) => {
    rl(e, 'welcome:suggestions', 30)
    const dateKey = localDateKey()
    if (cachedWelcomeSuggestions && cachedWelcomeSuggestions.dateKey === dateKey) {
      return cachedWelcomeSuggestions.suggestions
    }

    const today = await refreshToday()
    const identity = c.resolveOptional<import('../identity/IdentityService').IdentityService>(KEYS.identity)
    const owner = identity?.getOwner()
    const ownerName = owner?.callMe?.trim() || owner?.name?.trim() || 'Om'
    const hourNow = new Date().getHours()

    const suggestions: string[] = []
    const push = (text: string): void => {
      const t = text.trim()
      if (t && !suggestions.includes(t)) suggestions.push(t)
    }

    // 1. Today's calendar — concrete, personalized starters.
    if (today && today.events.length > 0) {
      const ongoing = today.events.find((e2) => isEventOngoing(e2))
      if (ongoing) {
        push(`Help me from the ${ongoing.summary} meeting — capture notes and decisions`)
      }
      const nextSoon = today.events.find((e2) => e2.start > Date.now() && isEventSoon(e2, 6 * 60))
      if (nextSoon) {
        push(`Help me prepare for the ${nextSoon.summary} meeting at ${formatEventTime(nextSoon.start)}`)
      }
      const laterToday = today.events.find((e2) => e2.start > Date.now() + 6 * 60_000)
      if (laterToday) {
        push(`Brief me on ${laterToday.summary} at ${formatEventTime(laterToday.start)}`)
      }
      if (today.events.length > 1) {
        push(`Summarize today's ${today.events.length} meetings and what's expected of me`)
      }
    } else if (today && today.synced) {
      if (hourNow < 11) push('Help me lay out my morning and prioritize the day')
      else if (hourNow < 15) push('What is left on my plate today — a quick check')
      else push('Wrap up — help me close today cleanly')
    } else {
      if (hourNow < 11) push('Help me start the day with a clear plan')
      else push('Help me plan the rest of today')
    }

    // 2. Cross-workspace continuity from episodes.
    const episodes = c.resolveOptional<import('../contracts').IEpisodeService>(KEYS.episodes)
    if (episodes) {
      try {
        const recent = episodes.recent(undefined, 6)
        for (const ep of recent) {
          if (suggestions.length >= 3) break
          const g = (ep.goal ?? '').trim()
          if (g.length < 4) continue
          const clean = g.replace(/^Continue:\s*/i, '').trim().slice(0, 64)
          if (clean) push(`Continue: ${clean}`)
        }
      } catch (err) {
        // best-effort — episodes unavailable on a fresh workspace
        swallow(err, 'ipc.welcome_episodes', {}, 'debug')
      }
    }

    // 3. Time-of-day flavour — only if we need more suggestions.
    if (suggestions.length < 3) {
      if (hourNow < 6) push('Help me set up tomorrow — quiet, focused, one thing first')
      else if (hourNow < 11) push('Write a short status update for whoever needs it today')
      else if (hourNow < 15) push('Pick the next thing — small win or deep work?')
      else if (hourNow < 19) push('Pick one thing to ship before end of day')
      else push("Unwind — list what's left and I'll help you triage")
    }

    if (suggestions.length < 3) push(`Help ${ownerName} plan the day`)

    const result = suggestions.slice(0, 3)
    cachedWelcomeSuggestions = { dateKey, suggestions: result }
    return result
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
    const file = typeof opts === 'object' && opts !== null && typeof (opts as { file?: unknown }).file === 'string'
      ? str((opts as { file?: unknown }).file)
      : undefined
    return generationSnapshots.apply(str(id), { force, ...(file ? { file } : {}) })
  })
  // ── REVIEW lifecycle (per-file approve/reject) ───────────────────────────
  handle(IPC.generationReviewList, (_e, w?: unknown) =>
    generationSnapshots ? generationSnapshots.listReview(optionalWorkspaceFilter(w)) : []
  )
  handle(IPC.generationReviewFile, (_e, id: unknown, absPath: unknown) => {
    if (!generationSnapshots) return null
    return generationSnapshots.getReviewFile(str(id), str(absPath))
  })
  // Hunk-level review apply: reverts ONLY the rejected hunks, conflicted-checked.
  handle(IPC.generationReviewApplyHunks, async (e, id: unknown, absPath: unknown, rejected: unknown, force: unknown) => {
    rl(e, 'git:repo-apply-patch', 120)
    if (!generationSnapshots) return { applied: -1, conflicts: [], message: 'Review unavailable.' }
    const list = Array.isArray(rejected) ? rejected.filter((n): n is number => typeof n === 'number' && Number.isFinite(n)) : []
    return generationSnapshots.applyHunks(str(id), str(absPath), list, force === true)
  })
  handle(IPC.generationReviewSet, async (_e, id: unknown, absPath: unknown, decision: unknown) => {
    if (!generationSnapshots) return false
    const d = decision as { status?: unknown; hunks?: unknown }
    if (d?.status !== 'pending' && d?.status !== 'approved' && d?.status !== 'rejected') return false
    const hunks = Array.isArray(d.hunks)
      ? d.hunks
          .filter((h) => typeof h === 'object' && h !== null && typeof (h as { index?: unknown }).index === 'number')
          .map((h) => ({ index: (h as { index: number }).index, status: (h as { status?: unknown }).status === 'rejected' ? ('rejected' as const) : ('approved' as const) }))
      : undefined
    return generationSnapshots.setReviewFile(str(id), str(absPath), { status: d.status, ...(hunks ? { hunks } : {}) })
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
  handle(IPC.voiceControl, (e, action: VoiceControl) => {
    if (action === 'start') {
      // Starting voice from the floating island must enter hands-free live
      // conversation (`continuous` + `island`) rather than single-shot
      // push-to-talk, so VAD, barge-in, and background-task narration work.
      if (resolveIpcWindowRole(e.sender, registeredWindows()) === 'island') {
        voice.enterIslandMode(workspace.active())
        return Promise.resolve()
      }
      return voice.start()
    }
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
  // ── voice calling: pair a phone ──────────────────────────────────────────
  // Minting the pairing code is the one action that AUTHORISES a device, so it
  // lives here — on the trusted desktop renderer — and is deliberately not an
  // HTTP endpoint. A code is single-use and expires in 60s, and it carries no
  // credential: the long-lived token is returned exactly once, to the phone that
  // redeems it.
  handle(IPC.callPairingCode, (e, label: unknown) => {
    rl(e, 'call:pairing-code', 5, 60_000)
    const gateway = c.resolveOptional<CallGatewayServer>(KEYS.callGateway)
    if (!gateway) return Promise.resolve({ error: 'gateway_unavailable' })
    const deviceLabel = str(label).trim().slice(0, 60) || 'Codexa phone'
    return Promise.resolve(gateway.createPairingCode(deviceLabel))
  })
  handle(IPC.callGatewayInfo, (e) => {
    rl(e, 'call:gateway-info', 30)
    const gateway = c.resolveOptional<CallGatewayServer>(KEYS.callGateway)
    if (!gateway) return Promise.resolve({ running: false })
    return Promise.resolve({ running: true, ...gateway.address() })
  })
  // ── voice calling: desktop calls panel ───────────────────────────────────
  // Read-only history + device list for the desktop UI, plus hang-up. All
  // resolve through the same orchestrator the gateway uses, so the panel can
  // never disagree with the phone about what a call is doing.
  handle(IPC.callList, (e, limit: unknown) => {
    rl(e, 'call:list', 30)
    const calls = c.resolveOptional<import('../calls/CallOrchestrator').CallOrchestrator>(KEYS.calls)
    if (!calls) return Promise.resolve([])
    const n = typeof limit === 'number' && Number.isFinite(limit) ? Math.min(Math.max(Math.floor(limit), 1), 100) : 25
    return Promise.resolve(calls.history().slice(0, n).map(toCallListEntry))
  })
  handle(IPC.callDevices, (e) => {
    rl(e, 'call:devices', 30)
    const calls = c.resolveOptional<import('../calls/CallOrchestrator').CallOrchestrator>(KEYS.calls)
    if (!calls) return Promise.resolve([])
    return Promise.resolve(calls.devices().map((d) => ({
      deviceId: d.deviceId,
      label: d.label,
      platform: d.platform,
      lastSeenAt: d.lastSeenAt,
      createdAt: d.createdAt
    })))
  })
  handle(IPC.callEnd, async (e, callId: unknown) => {
    rl(e, 'call:end', 20)
    const calls = c.resolveOptional<import('../calls/CallOrchestrator').CallOrchestrator>(KEYS.calls)
    if (!calls) return { ok: false }
    const id = str(callId)
    if (!id) return { ok: false }
    await calls.cancel(id)
    return { ok: true }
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
  // ── latency / CPU benchmark ────────────────────────────────────────────────
  // Spawns a real python process per candidate, so this is genuinely expensive
  // (seconds per model, tens of seconds for `medium`). Deliberately rate-limited
  // well below the other voice channels: a user mashing "run all" would saturate
  // the very CPU the benchmark is trying to measure, and every result after the
  // first would be garbage.
  handle(IPC.voiceBenchmark, async (e, req: unknown) => {
    rl(e, 'voice:benchmark', 4)
    const r = (req ?? {}) as Record<string, unknown>
    const kind = r.kind === 'tts' ? 'tts' : 'stt'
    const target = str(r.target).slice(0, 64)
    const budget = clampLimit(r.budgetPct, 20, 100)
    if (!target) return { kind, target, ok: false, error: 'no target' }

    if (kind === 'stt') {
      // Transcribe a rendered sample so the cost is measured on real speech of a
      // known length, rather than a silent clip that would flatter the model.
      const wav = await benchSampleWav()
      return runBenchmark({ kind, target, budgetPct: budget, wavPath: wav })
    }

    const voiceId = str(r.voice).slice(0, 64)
    // Piper needs a real file on disk; Kokoro/KittenTTS take a voice id.
    const voicePath =
      target === 'piper' ? join(piperDir(), `${safePiperVoice(voiceId)}.onnx`) : undefined
    return runBenchmark({ kind, target, voice: voiceId, voicePath, budgetPct: budget })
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

  // ── WhatsApp master–worker control surface ─────────────────────────────────
  // Every action is a thin, bounded call into the facade. The facade owns the
  // rules (scope, approval, idempotency), so this layer only shapes the input.
  const waMaster = c.resolve<WhatsAppMasterFacade>(KEYS.whatsappMasterFacade)
  const priorityOf = (v: unknown): 'low' | 'normal' | 'high' => (v === 'high' || v === 'low' ? v : 'normal')
  handle(IPC.whatsappMasterSnapshot, (e) => {
    rl(e, 'whatsapp:master:snapshot', 120)
    return waMaster.snapshot()
  })
  handle(IPC.whatsappMasterWorker, (e, jid: unknown) => {
    rl(e, 'whatsapp:master:worker', 120)
    return waMaster.workerDetail(str(jid))
  })
  handle(IPC.whatsappMasterInstruct, (e, scope: unknown, jid: unknown, text: unknown) => {
    rl(e, 'whatsapp:master:instruct', 60)
    return waMaster.addInstruction(scope === 'worker' ? 'worker' : 'all', typeof jid === 'string' ? jid : undefined, str(text))
  })
  handle(IPC.whatsappMasterRevoke, (e, id: unknown) => {
    rl(e, 'whatsapp:master:revoke', 60)
    return waMaster.revokeInstruction(str(id))
  })
  handle(IPC.whatsappMasterAssign, (e, jid: unknown, text: unknown, priority: unknown) => {
    rl(e, 'whatsapp:master:assign', 60)
    return waMaster.assignTask(str(jid), str(text), priorityOf(priority))
  })
  handle(IPC.whatsappMasterCancelTask, (e, taskId: unknown) => {
    rl(e, 'whatsapp:master:cancel-task', 60)
    return waMaster.cancelTask(str(taskId))
  })
  handle(IPC.whatsappMasterControl, (e, jid: unknown, action: unknown) => {
    rl(e, 'whatsapp:master:control', 60)
    if (action !== 'pause' && action !== 'resume' && action !== 'restart') throw new Error('Unknown worker action.')
    return waMaster.control(str(jid), action)
  })
  handle(IPC.whatsappMasterDecideReply, (e, taskId: unknown, approve: unknown) => {
    rl(e, 'whatsapp:master:decide-reply', 60)
    return waMaster.decideReply(str(taskId), approve === true)
  })
  handle(IPC.whatsappMasterDecideRelay, async (e, relayId: unknown, approve: unknown) => {
    rl(e, 'whatsapp:master:decide-relay', 60)
    const r = await waMaster.decideRelay(str(relayId), approve === true)
    return r ? { kind: r.kind, relay: r.relay } : null
  })
  handle(IPC.whatsappMasterArchive, (e, q: unknown) => {
    rl(e, 'whatsapp:master:archive', 120)
    const o = q && typeof q === 'object' ? (q as Record<string, unknown>) : {}
    return waMaster.archiveSearch({
      query: str(o.query),
      ...(typeof o.chatJid === 'string' ? { chatJid: o.chatJid } : {}),
      ...(o.author === 'contact' || o.author === 'owner' || o.author === 'agent' ? { author: o.author } : {}),
      ...(typeof o.mediaType === 'string' ? { mediaType: o.mediaType } : {}),
      ...(typeof o.after === 'number' ? { after: o.after } : {}),
      ...(typeof o.before === 'number' ? { before: o.before } : {}),
      ...(typeof o.limit === 'number' ? { limit: o.limit } : {})
    })
  })
  handle(IPC.whatsappMasterChat, (e, text: unknown, atts: unknown, sessionId?: unknown) => {
    rl(e, 'whatsapp:master:chat', 40)
    return waMaster.masterChat(
      str(text),
      attachments(atts),
      typeof sessionId === 'string' && sessionId.trim() ? str(sessionId) : undefined
    )
  })
  handle(IPC.whatsappMasterSessionsList, (e) => {
    rl(e, 'whatsapp:master:sessions:list', 120)
    return waMaster.listMasterSessions()
  })
  handle(IPC.whatsappMasterSessionCreate, (e, title?: unknown) => {
    rl(e, 'whatsapp:master:sessions:create', 60)
    return waMaster.createMasterSession(typeof title === 'string' && title.trim() ? str(title) : undefined)
  })
  handle(IPC.whatsappMasterSessionLoad, (e, sessionId: unknown) => {
    rl(e, 'whatsapp:master:sessions:load', 120)
    return waMaster.loadMasterSession(str(sessionId))
  })
  handle(IPC.whatsappMasterSessionDelete, (e, sessionId: unknown) => {
    rl(e, 'whatsapp:master:sessions:delete', 60)
    return waMaster.deleteMasterSession(str(sessionId))
  })
  handle(IPC.whatsappOwnerSend, (e, jid: unknown, text: unknown) => {
    rl(e, 'whatsapp:owner-send', 60)
    return waMaster.ownerSend(str(jid), str(text))
  })

  // ── whatsapp workspace ────────────────────────────────────────────────────
  const whatsapp = c.resolve<import('../contracts').IWhatsAppService>(KEYS.whatsapp)
  ;(whatsapp as unknown as { setSessionService?: (s: ISessionService) => void }).setSessionService?.(session)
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
  // Force a full re-sync (contacts + history + transcripts) from the on-disk
  // synced store — works offline. The UI refresh button calls this first so a
  // refresh actually pulls new chats, not just re-reads memory.
  handle(IPC.whatsappSync, (e) => {
    rl(e, 'whatsapp:sync', 4, 60_000)
    return whatsapp.syncNow()
  })
  // Owner-only turn trace: tool calls + local token accounting + the external
  // gate the turn ran under. Never message bodies / tool args / result text.
  handle(IPC.whatsappProbe, (e, jid: unknown) => {
    rl(e, 'whatsapp:probe', 120)
    return whatsapp.getProbe(security.clamp(str(jid), 128))
  })
  // Owner-only read of what the proxy has learned about ONE contact — per-contact
  // profile lines (name / relation / callThem / notes) and the notes the proxy
  // wrote scoped to THIS chat (`whatsapp#<jid>`). Read-only; scoped exactly to the
  // one JID passed in — never another chat, never the owner's global scope.
  handle(IPC.whatsappGetContactLearning, (e, jid: unknown) => {
    rl(e, 'whatsapp:get-contact-learning', 120)
    const j = security.clamp(str(jid), 128)
    const scope = `whatsapp#${j}`
    const identity = c.resolveOptional<import('../identity/IdentityService').IdentityService>(KEYS.identity)
    if (!identity) return null
    const profile = (() => {
      try { return identity.getProfile(scope) } catch (err) { swallow(err, 'ipc.wa_contact_profile', {}, 'debug'); return undefined }
    })()
    const notes = (() => {
      try { return identity.listMemories(scope) ?? [] } catch (err) { swallow(err, 'ipc.wa_contact_notes', {}, 'debug'); return [] }
    })()
    const last = notes.reduce((m, n) => (n.createdAt && n.createdAt > m ? n.createdAt : m), 0)
    // Scoped memory-book TOC (books + chapters) for the same scope.
    // Bounded to 20 books and their chapter lists — a counterparty's full
    // personal library would be a privacy leak if returned unsorted.
    const books = (() => {
      try {
        const lib = c.resolveOptional<MemoryBookService>(KEYS.memoryBook)?.getLibrary(scope)
        if (!lib) return []
        return (lib.books ?? []).slice(0, 20).map((b) => ({
          title: b.title,
          kind: b.kind,
          entryCount: b.entryCount,
          chapters: (b.chapters ?? []).slice(0, 20).map((ch) => ({ title: ch.title, entryCount: ch.entries.length }))
        }))
      } catch (err) { swallow(err, 'ipc.wa_contact_books', {}, 'debug'); return [] }
    })()
    // Staged (pending) profile writes — owner hasn't accepted yet. Bounded
    // to 8 rows so the panel doesn't grow unwieldy. Each carries provenance
    // and stagedAt so the UI can render a sortable queue.
    const staged = (() => {
      try { return identity.listStagedWrites(scope).slice(0, 8) } catch (err) { swallow(err, 'ipc.wa_contact_staged', {}, 'debug'); return [] }
    })()
    return {
      jid: j,
      ...(profile ? { profile: {
        name: profile.name,
        callThem: profile.callThem,
        relation: profile.relation,
        notes: profile.notes,
        updatedAt: profile.updatedAt
      } } : {}),
      notes: notes.slice(-32).map((n) => ({ id: n.id, label: n.label, text: n.text, createdAt: n.createdAt })),
      books,
      staged,
      lastLearned: last
    }
  })
  // Owner accepts a staged profile write for ONE contact. Scoped exactly; no
  // cross-contact reach. Returns the applied profile (or null if rejected).
  handle(IPC.whatsappAcceptStagedWrite, (e, jid: unknown, stagedId: unknown) => {
    rl(e, 'whatsapp:accept-staged', 30)
    const j = security.clamp(str(jid), 128)
    const id = str(stagedId)
    const scope = `whatsapp#${j}`
    const identity = c.resolveOptional<import('../identity/IdentityService').IdentityService>(KEYS.identity)
    if (!identity) return null
    try { return identity.acceptStagedWrite(scope, id) ?? null } catch (err) { swallow(err, 'ipc.wa_accept_staged', {}, 'debug'); return null }
  })
  // Owner rejects a staged profile write. No mutation to the contact profile.
  handle(IPC.whatsappRejectStagedWrite, (e, jid: unknown, stagedId: unknown) => {
    rl(e, 'whatsapp:reject-staged', 30)
    const j = security.clamp(str(jid), 128)
    const id = str(stagedId)
    const scope = `whatsapp#${j}`
    const identity = c.resolveOptional<import('../identity/IdentityService').IdentityService>(KEYS.identity)
    if (!identity) return false
    try { return identity.rejectStagedWrite(scope, id) } catch (err) { swallow(err, 'ipc.wa_reject_staged', {}, 'debug'); return false }
  })
  // Owner-only hard forget for ONE contact — notes scoped to THIS chat,
  // the per-contact profile, and the scoped memory-book entries all go. After
  // this the proxy meets the person effectively for the first time on the next
  // inbound message — the correct, honest slate for "forget everything about
  // this person".
  handle(IPC.whatsappForgetContact, (e, jid: unknown) => {
    rl(e, 'whatsapp:forget-contact', 8)
    const j = security.clamp(str(jid), 128)
    const scope = `whatsapp#${j}`
    const identity = c.resolveOptional<import('../identity/IdentityService').IdentityService>(KEYS.identity)
    const knowledge = c.resolveOptional<import('../contracts').IKnowledgeService>(KEYS.knowledge)
    // 1. Wipe scoped memory-book entries (books, chapters, revisions, branches).
    try {
      const book = c.resolveOptional<MemoryBookService>(KEYS.memoryBook)
      book?.removeScope?.(scope)
    } catch (err) { swallow(err, 'ipc.wa_forget_books', {}, 'debug') }
    // 2. Wipe scoped identity notes (the `remember`-tool surface persisted under this scope).
    if (identity) {
      try { identity.forgetMemory(scope) } catch (err) { swallow(err, 'ipc.wa_forget_memory', {}, 'debug') }
    }
    // 3. Tear down KG nodes/edges scoped to this jid;
    //    stays auditable in provenance but never surfaces again.
    try { knowledge?.forgetScope?.(scope) } catch (err) { swallow(err, 'ipc.wa_forget_kg', {}, 'debug') }
    // 3. Erase the per-contact profile file (name, relation, callThem, notes).
    try {
      const { dataDir } = require('../core/paths')
      const { unlink } = require('node:fs/promises')
      const safe = scope.replace(/[^a-zA-Z0-9._@-]/g, '_').slice(0, 80) || 'unknown'
      const file = join(dataDir(), 'identity', 'contacts', `${safe}.json`)
      if (existsSync(file)) {
        void unlink(file).catch((err: unknown) => swallow(err, 'ipc.wa_forget_profile_unlink', {}, 'debug'))
      }
    } catch (err) { swallow(err, 'ipc.wa_forget_profile', {}, 'debug') }
    // 4. The WhatsApp master forgets this chat's worker: its identity, its own
    //    standing instructions, tasks and events. Global instructions and the
    //    message archive are not touched.
    try {
      c.resolveOptional<import('../services/whatsapp/master/WhatsAppMasterService').WhatsAppMasterService>(KEYS.whatsappMaster)?.forgetWorker(j)
    } catch (err) { swallow(err, 'ipc.wa_forget_worker', {}, 'debug') }
    logEvent('whatsapp', 'contact_forgotten', { jidSuffix: j.slice(-6) })
  })
  // Media view: decrypt + download one message's attachment on demand. Bounded
  // (the bridge caps size); rate-limited so a scroll can't stampede downloads.
  handle(IPC.whatsappDownloadMedia, (e, jid: unknown, waId: unknown) => {
    rl(e, 'whatsapp:download-media', 120)
    return whatsapp.downloadMedia(security.clamp(str(jid), 128), security.clamp(str(waId), 256))
  })
  // 'Saved in Codexa' badge (Item 4 (b)): is THIS chat's media message durably
  // stored (`ukg_assets`)? Chat-scoped — a waId from another chat never reads
  // as saved — and read-only. False when the bridge has no such seam yet.
  handle(IPC.whatsappMediaSaved, (e, jid: unknown, waId: unknown) => {
    rl(e, 'whatsapp:media-saved', 120)
    return whatsapp.isMediaSaved?.(security.clamp(str(jid), 128), security.clamp(str(waId), 256)) ?? false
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
  // Per-chat knowledge-graph node count for the WhatsApp Memory panel (Item 4
  // (a)): live nodes in this chat's EXACT scope (`whatsapp#<jid>`) — never a
  // prefix, so one chat's count can never include another chat's nodes.
  // Read-only, one COUNT(*) over the existing kg_nodes table. Resolves the
  // service inline (like whatsappForgetContact) because the `knowledge` const
  // lives in the section below. A null count means the store cannot count —
  // the panel keeps its '—' rather than showing an invented number.
  handle(IPC.whatsappKnowledgeCount, (e, jid: unknown) => {
    rl(e, 'whatsapp:knowledge-count', 120)
    const j = security.clamp(str(jid), 128)
    const scope = `whatsapp#${j}`
    const count = c.resolveOptional<import('../contracts').IKnowledgeService>(KEYS.knowledge)?.countForScope?.(scope) ?? null
    return { jid: j, scope, count }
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
  handle(IPC.embeddingsTest, async (e) => {
    rl(e, 'embeddings:test', 10, 60_000)
    const { getEmbeddingProviderRegistry } = await import('../memory/embedding/EmbeddingProviderRegistry')
    return getEmbeddingProviderRegistry().testPrimary()
  })
  handle(IPC.embeddingsStats, async (e) => {
    rl(e, 'embeddings:stats', 60, 60_000)
    const { getEmbeddingProviderRegistry } = await import('../memory/embedding/EmbeddingProviderRegistry')
    return getEmbeddingProviderRegistry().stats()
  })
  // RAG health: the embedder, both fabric backends, the ingest progress and
  // the unified source archive in one read, so the Knowledge view can say
  // WHY recall is degraded (and when it will retry) instead of the failure
  // being invisible.
  const knowledgeHealth = (): KnowledgeHealth => {
    const fabric = c.resolveOptional<IKnowledgeFabric>(KEYS.knowledgeFabric)
    const ingestor = c.resolveOptional<IKnowledgeFabricIngestor>(KEYS.knowledgeFabricIngestor)
    const embeddings = c.resolveOptional<IEmbeddingService>(KEYS.embeddings)
    // Optional so non-db builds (tests, headless) compose without a source store.
    const unifiedSource = c.resolveOptional<import('../db/repositories/UnifiedSourceRepository').UnifiedSourceRepository>(KEYS.unifiedSources)?.stats()
    const off = { configured: false, state: 'off' as const }
    const base: KnowledgeHealth = fabric?.status?.() ?? { enabled: false, qdrant: off, lightrag: off }
    return {
      ...base,
      ...(base.embeddings || !embeddings?.status ? {} : { embeddings: embeddings.status() }),
      ...(ingestor ? { ingest: ingestor.status() } : {}),
      ...(unifiedSource ? { unifiedSource } : {})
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

  // Durable session rename / pin / archive (schema v42). Thin controllers —
  // validate + coerce here, the service owns the write (store + in-memory
  // record). No knowledge-graph mapping is needed first: unlike a delete,
  // these change no content, only how a session is displayed and ordered.
  // Rate-limited like the other session mutations; the title is clamped like
  // every other renderer-supplied label. An empty title clears the rename
  // override (the service treats blank as null).
  handle(IPC.sessionRename, (e, id: unknown, title: unknown) => {
    rl(e, 'session:rename', 60)
    const sid = str(id)
    if (!sid) return
    session.renameSession?.(sid, security.clamp(str(title), 200))
  })
  handle(IPC.sessionSetPinned, (e, id: unknown, pinned: unknown) => {
    rl(e, 'session:set-pinned', 60)
    const sid = str(id)
    if (!sid) return
    session.setSessionPinned?.(sid, pinned === true)
  })
  handle(IPC.sessionSetArchived, (e, id: unknown, archived: unknown) => {
    rl(e, 'session:set-archived', 60)
    const sid = str(id)
    if (!sid) return
    session.setSessionArchived?.(sid, archived === true)
  })

  // ── agent workspaces (parallel-task isolation + the integration pipeline) ──
  // The controlled path a completed coding task's changes take into the
  // owner's branch: review → validate → promote. Every failure path
  // PRESERVES the candidate — nothing is reset, and the agent's branch still
  // holds every commit.
  const agentWorkspaces = c.resolveOptional<AgentWorkspaceManager>(KEYS.agentWorkspaces)
  const integration = c.resolveOptional<IntegrationPipeline>(KEYS.integration)
  handle(IPC.agentWorkspaces, (e) => {
    rl(e, 'agent-workspaces:list', 60)
    return agentWorkspaces?.listViews() ?? []
  })
  handle(IPC.agentWorkspaceReview, async (e, taskId: unknown) => {
    rl(e, 'agent-workspaces:review', 30)
    const id = security.clamp(str(taskId), 120)
    if (!id) return { taskId: '', stage: 'failed', branchName: '', baseCommit: '', headCommit: '', files: [], diff: '', totalAdded: 0, totalRemoved: 0, conflicts: [], unexpectedFiles: [], mergeable: false, message: 'No task was named.' }
    if (!integration) {
      return { taskId: id, stage: 'failed', branchName: '', baseCommit: '', headCommit: '', files: [], diff: '', totalAdded: 0, totalRemoved: 0, conflicts: [], unexpectedFiles: [], mergeable: false, message: 'The integration pipeline is not available.' }
    }
    const review = await integration.review(id)
    return {
      taskId: review.taskId,
      stage: review.stage,
      branchName: review.branchName,
      baseCommit: review.baseCommit.slice(0, 8),
      headCommit: review.headCommit.slice(0, 8),
      files: review.files,
      // The unified diff is NOT sent. It can be megabytes, it crossed the IPC
      // boundary on every open, and the panel never rendered it — the per-file
      // list carries the same information in a form the panel actually uses.
      diff: '',
      totalAdded: review.totalAdded,
      totalRemoved: review.totalRemoved,
      conflicts: review.conflicts.map((x) => ({ kind: x.kind, detail: x.detail })),
      unexpectedFiles: review.unexpectedFiles,
      mergeable: review.mergeable,
      message: review.message
    }
  })
  handle(IPC.agentWorkspaceChecks, async (e, taskId: unknown) => {
    rl(e, 'agent-workspaces:checks', 6, 60_000)
    const id = security.clamp(str(taskId), 120)
    if (!id || !integration) return { ok: false, results: [] }
    const outcome = await integration.runChecks(id)
    return {
      ok: outcome.ok,
      results: outcome.results.map((r) => ({ label: r.label, ok: r.ok, output: r.output.slice(0, 8000) }))
    }
  })
  handle(IPC.agentWorkspacePromote, async (e, taskId: unknown, opts?: unknown) => {
    rl(e, 'agent-workspaces:promote', 6, 60_000)
    const id = security.clamp(str(taskId), 120)
    if (!id || !integration) return { ok: false, reason: 'The integration pipeline is not available.' }
    const o = (typeof opts === 'object' && opts !== null ? security.sanitize(opts) : {}) as Record<string, unknown>
    const target = typeof o.target === 'string' && o.target ? security.clamp(o.target, 120) : undefined
    const result = await integration.promote(id, target ? { target } : undefined)
    return {
      ok: result.ok,
      ...(result.target ? { target: result.target } : {}),
      ...(result.commit ? { commit: result.commit } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.preservedCandidate ? { preservedCandidate: result.preservedCandidate } : {})
    }
  })
  handle(IPC.agentWorkspaceRelease, async (e, taskId: unknown, opts?: unknown) => {
    rl(e, 'agent-workspaces:release', 30)
    const id = security.clamp(str(taskId), 120)
    if (!id || !agentWorkspaces) return { ok: false, reason: 'No task was named.' }
    const o = (typeof opts === 'object' && opts !== null ? security.sanitize(opts) : {}) as Record<string, unknown>
    const force = o.force === true
    const result = await agentWorkspaces.releaseWorktree(id, { force })
    return { ok: result.ok, ...(result.reason ? { reason: result.reason } : {}) }
  })

  // Remove every handler + dispose the guard's rate limiter on shutdown so a
  log.info('ipc handlers registered')
}

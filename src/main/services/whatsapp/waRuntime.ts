import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { existsSync } from 'node:fs'
import { mkdir, cp, readFile, writeFile, rm } from 'node:fs/promises'
import { delimiter, join, sep } from 'node:path'
import { homedir } from 'node:os'
import { createInterface } from 'node:readline'
import { createLogger, logEvent } from '@shared/logger'
import { dataSubdir, augmentedPath } from '../../core/paths'
import { scrubSecretEnv } from '../../security/EnvScrubber'
import { normalizeJid } from '../waJid'

const log = createLogger('whatsapp:runtime')

/**
 * Bumped whenever the vendored Go/Python source changes so the runtime re-copies
 * the sources into the writable data dir and rebuilds the Go bridge binary.
 */
const RUNTIME_VERSION = '2026.12-whatsmeow-latest-10-auth-hardened'

/** The stdout sentinel the patched Go bridge prefixes every structured event with. */
const EVENT_PREFIX = '@@WA_EVT@@ '

/** A live inbound message surfaced by the Go bridge. */
export interface WaRuntimeMessage {
  type: 'message'
  id: string
  chatJid: string
  sender: string
  senderUser: string
  senderName: string
  fromMe: boolean
  isGroup: boolean
  chatName: string
  content: string
  /** Epoch ms. */
  timestamp: number
  mediaType: string
  filename: string
  mentions: string[]
  /** Id of the message this one QUOTES (a WhatsApp "reply"), '' when none. */
  quotedId?: string
  /** Text (or a `[kind]` marker) of the quoted message. */
  quotedText?: string
}

/** Someone reacted to a message with an emoji ('' = reaction removed). */
export interface WaRuntimeReaction {
  type: 'reaction'
  chatJid: string
  sender: string
  senderName: string
  fromMe: boolean
  targetId: string
  emoji: string
  timestamp: number
}

export type WaRuntimeEvent =
  | { type: 'qr'; code: string }
  | { type: 'connected'; jid: string; pushName: string; lid?: string }
  | { type: 'logged_out' }
  | { type: 'disconnected' }
  | { type: 'qr_timeout' }
  | { type: 'history_synced'; count: number }
  | { type: 'process_exit'; code: number | null }
  | { type: 'message_edit'; id: string; chatJid: string; content: string }
  | { type: 'message_revoke'; id: string; chatJid: string }
  /** Periodic proof of life from the Go process (supervised liveness). */
  | { type: 'heartbeat'; connected: boolean; loggedIn: boolean; lastEventAt: number; handlerBusyMs: number }
  /** A whatsmeow connection transition the bridge used to swallow silently. */
  | { type: 'connection'; state: WaConnectionState; detail: string }
  /** The runtime's own watchdog decided the process is wedged and restarted it. */
  | { type: 'stalled'; reason: string }
  | WaRuntimeReaction
  | WaRuntimeMessage

export type WaConnectionState =
  | 'disconnected'
  | 'keepalive_timeout'
  | 'keepalive_restored'
  | 'stream_replaced'
  | 'stream_error'
  | 'connect_failure'
  | 'temporary_ban'
  | 'client_outdated'

/** No heartbeat for this long from a heartbeat-capable bridge ⇒ wedged. */
export const HEARTBEAT_STALE_MS = 90_000
/** A whatsmeow event handler busy this long blocks every later event ⇒ wedged. */
export const HANDLER_WEDGED_MS = 150_000
/** The Go client reporting "not connected" this long while alive ⇒ reconnect by restart. */
export const DISCONNECTED_RESTART_MS = 10 * 60_000

/** How a media file is presented in the chat. Overrides the bridge's
 *  extension-based guess (see `SendMessageRequest.MediaType` in main.go). */
export type WaSendMediaType = 'image' | 'video' | 'gif' | 'audio' | 'voice' | 'document' | 'sticker'

/** Who produced a send, recorded in the store so the agent's words and the
 *  owner's words stay distinguishable (WhatsApp marks both as "from me"). */
export type WaSendOrigin = 'agent' | 'owner'

export interface WaSendOptions {
  recipient: string
  message?: string
  mediaPath?: string
  editId?: string
  mediaType?: WaSendMediaType
  fileName?: string
  /** Quote this message id (WhatsApp "reply"). */
  replyTo?: string
  /** The quoted message's sender JID (groups). */
  replyToSender?: string
  origin?: WaSendOrigin
}

export interface WaSendResult {
  ok: boolean
  id?: string
  message: string
}

export interface WaGroupInfo {
  jid: string
  subject: string
  count: number
  participants: Array<{ jid: string; user: string; name: string; isAdmin: boolean }>
}

export interface WaRuntimeReadiness {
  ok: boolean
  reason?: string
}

/** Find an ephemeral free TCP port on loopback. */
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

/** Locate an executable on PATH; null when absent. */
function whichCmd(cmd: string): Promise<string | null> {
  return new Promise((resolve) => {
    const finder = process.platform === 'win32' ? 'where' : 'which'
    execFile(
      finder,
      [cmd],
      { timeout: 5_000, env: { ...scrubSecretEnv(process.env), PATH: goAugmentedPath() } },
      (err, stdout) => {
        const first = String(stdout || '').trim().split(/\r?\n/)[0]?.trim()
        resolve(!err && first ? first : null)
      }
    )
  })
}

/** PATH augmented with the usual Go / uv install locations a GUI-launched app
 *  does not inherit, so `go` and `uv` are found even off a bare login PATH. */
function goAugmentedPath(): string {
  return augmentedPath([
    '/usr/local/go/bin',
    join(homedir(), 'go', 'bin'),
    join(homedir(), '.local', 'bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin'
  ])
}

/**
 * Resolve the `go` binary to an ABSOLUTE path.
 *
 * A GUI-launched app frequently inherits a stripped PATH, and Node resolves a
 * bare command name against the PARENT process PATH (not `options.env.PATH`), so
 * spawning a bare `go` can ENOENT even when Go is installed. Probing known
 * install locations first — then falling back to `which`/`where` — yields an
 * absolute path that spawns reliably regardless of the inherited PATH.
 */
async function resolveGoBin(): Promise<string | null> {
  const candidates =
    process.platform === 'win32'
      ? ['C:\\Program Files\\Go\\bin\\go.exe', join(homedir(), 'go', 'bin', 'go.exe')]
      : [
          '/usr/local/go/bin/go',
          '/usr/lib/go/bin/go',
          '/usr/bin/go',
          '/bin/go',
          '/snap/bin/go',
          '/opt/homebrew/bin/go',
          join(homedir(), 'go', 'bin', 'go'),
          join(homedir(), '.local', 'bin', 'go')
        ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return whichCmd(process.platform === 'win32' ? 'go.exe' : 'go')
}

/** Record of a media download that failed definitively. */
export interface WaFailedMediaEntry {
  chatJid: string
  messageId: string
  reason?: string
  failedAt: number
  /**
   * True when the failure was TRANSIENT (transport/timeout/bridge 5xx) rather
   * than a definitive decline. A transient entry expires after
   * {@link TRANSIENT_MEDIA_TTL_MS} (about a minute) so the next fetch retries
   * it; only a definitive decline gets the 14-day tombstone. Absent/false ⇒
   * definitive (the pre-split shape).
   */
  transient?: boolean
}

/**
 * Detect whether a bridge download decline message represents a definitive
 * CDN expiration, missing media metadata, or hash mismatch (stale/dead media).
 *
 * DEFINITIVE ONLY. Transport/timeout failures are NOT definitive and must
 * never land here: `timed out waiting for media retry` / `media retry also
 * failed` are what whatsmeow reports when the RETRY path times out (often a
 * transient socket stall, not an expired file), a bare `hash` substring
 * matches unrelated text, and `download failed with status code` with no
 * code matches ANY status including a transient 500/429. Only an explicit
 * 403/404/410 status, an expiry notice, a hash-MISMATCH phrase, or a
 * missing/not-media verdict counts — everything else is retryable and gets
 * the short transient TTL instead (see `markMediaFailed`).
 */
export function isStaleMediaDecline(message: string): boolean {
  if (!message) return false
  const m = message.toLowerCase()
  if (/\b(403|404|410)\b/.test(m)) return true
  return (
    m.includes('hash of media') ||
    m.includes('hash mismatch') ||
    m.includes("doesn't match") ||
    m.includes('incomplete media') ||
    m.includes('not a media message') ||
    m.includes('unsupported media type') ||
    m.includes('failed to find message') ||
    m.includes('expired') ||
    m.includes('directpath')
  )
}

/** How long a TRANSIENT media failure blocks retries (short — the next fetch
 *  after this should try the CDN again, not wait out a 14-day tombstone). */
export const TRANSIENT_MEDIA_TTL_MS = 60_000

/**
 * Supervises the two processes of the lharries/whatsapp-mcp integration:
 *   • the Go WhatsApp bridge (whatsmeow) — connection, QR pairing, message store,
 *     and a small REST surface (/api/send, /api/download, /api/group);
 *   • (indirectly) the Python MCP server, which the McpService launches — this
 *     runtime just supplies the resolved store path + REST base URL it needs.
 *
 * The Go bridge is copied from the app's bundled `resources/whatsapp-mcp` into a
 * writable data dir and compiled once (cached by {@link RUNTIME_VERSION}). Its
 * structured stdout events are parsed and forwarded to the bridge via `onEvent`.
 */
export class WhatsAppMcpRuntime {
  private proc: ChildProcess | null = null
  private port = 0
  private starting = false
  /** Deliberately stopped (stop()/unlink): blocks auto-restart. */
  private stopped = true
  /** Set on logged_out / qr_timeout: a fresh start() is required (no auto-restart). */
  private noRestart = false
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private restartDelay = 2_000
  private prepared: Promise<WaRuntimeReadiness> | null = null
  // ── supervised liveness (the "connected but dead after a day" fix) ──────────
  /** Last heartbeat line from the CURRENT process. */
  private lastHeartbeatAt = 0
  /** This process has sent at least one heartbeat — only then may the watchdog
   *  judge it (an older bridge build without heartbeats is never killed for it). */
  private heartbeatCapable = false
  /** When the Go client last started reporting `connected: false` (0 = connected). */
  private disconnectedSince = 0
  private lastHandlerBusyMs = 0
  private watchdogTimer: ReturnType<typeof setInterval> | null = null
  private readonly root = dataSubdir('whatsapp-mcp')
  private readonly bridgeToken = randomBytes(32).toString('hex')

  constructor(private readonly onEvent: (e: WaRuntimeEvent) => void) {}

  get authToken(): string {
    return this.bridgeToken
  }
  get serverDir(): string {
    return join(this.root, 'whatsapp-mcp-server')
  }
  get bridgeDir(): string {
    return join(this.root, 'whatsapp-bridge')
  }
  get binPath(): string {
    return join(this.bridgeDir, process.platform === 'win32' ? 'whatsapp-bridge.exe' : 'whatsapp-bridge')
  }
  get messagesDbPath(): string {
    return join(this.bridgeDir, 'store', 'messages.db')
  }
  get restPort(): number {
    return this.port
  }
  get apiBaseUrl(): string {
    return `http://127.0.0.1:${this.port}/api`
  }
  isRunning(): boolean {
    return this.proc !== null && this.port > 0
  }

  /** Resolve the bundled vendor source dir (packaged extraResources → dev repo). */
  private vendorDir(): string | null {
    const dirName = typeof __dirname !== 'undefined' ? __dirname : process.cwd()
    const candidates = [
      process.resourcesPath ? join(process.resourcesPath, 'whatsapp-mcp') : '',
      // Bundled main lives at <root>/out/main/*, resources at <root>/resources.
      join(dirName, '..', '..', 'resources', 'whatsapp-mcp'),
      join(process.cwd(), 'resources', 'whatsapp-mcp')
    ].filter(Boolean)
    for (const c of candidates) {
      if (existsSync(join(c, 'whatsapp-bridge', 'main.go'))) return c
    }
    return null
  }

  /**
   * Ensure the sources are copied into the writable data dir and the Go bridge
   * binary is built. Idempotent + cached; never throws (returns a reason).
   */
  ensurePrepared(): Promise<WaRuntimeReadiness> {
    if (this.prepared) return this.prepared
    this.prepared = (async (): Promise<WaRuntimeReadiness> => {
      const vendor = this.vendorDir()
      if (!vendor) return { ok: false, reason: 'bundled whatsapp-mcp source not found' }
      try {
        await mkdir(this.root, { recursive: true })
        const marker = join(this.root, '.codexa-wa-version')
        let fresh = false
        try {
          const prev = (await readFile(marker, 'utf8')).trim()
          fresh = prev === RUNTIME_VERSION && existsSync(this.binPath)
        } catch (err) {
          log.debug('whatsapp runtime version marker not readable, rebuilding:', err)
          fresh = false
        }
        if (!fresh) {
          // (Re)copy the vendored sources into the writable runtime dir. The
          // filter excludes ONLY a `store` directory's CONTENTS — it must never
          // match the source ROOT (`…/whatsapp-bridge`) itself, or fs.cp skips
          // the whole copy and the bridge dir is never created (a later spawn
          // with cwd=bridgeDir then fails with a misleading "spawn go ENOENT").
          await cp(join(vendor, 'whatsapp-bridge'), this.bridgeDir, {
            recursive: true,
            force: true,
            filter: (src) => !src.includes(`${sep}store${sep}`) && !src.endsWith(`${sep}store`)
          })
          await cp(join(vendor, 'whatsapp-mcp-server'), this.serverDir, {
            recursive: true,
            force: true,
            filter: (src) => !src.includes('__pycache__') && !src.includes(`${sep}.venv`)
          })
          // The Go sources MUST exist now — a missing build cwd otherwise shows
          // up as a confusing spawn ENOENT rather than a clear provisioning error.
          if (!existsSync(join(this.bridgeDir, 'main.go')) || !existsSync(join(this.bridgeDir, 'go.mod'))) {
            return { ok: false, reason: `WhatsApp bridge sources were not provisioned into ${this.bridgeDir}` }
          }
          const goBin = await resolveGoBin()
          if (!goBin) {
            return { ok: false, reason: 'Go toolchain not found (needed to build the WhatsApp bridge). Install Go and reconnect.' }
          }
          const built = await this.buildBridge(goBin)
          if (!built.ok) return built
          await writeFile(marker, RUNTIME_VERSION)
        }
        if (!existsSync(this.binPath)) return { ok: false, reason: 'WhatsApp bridge binary missing after build' }
        return { ok: true }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    })()
    return this.prepared
  }

  private buildBridge(goBin: string): Promise<WaRuntimeReadiness> {
    return new Promise((resolve) => {
      log.info('building whatsapp bridge binary with', goBin, '(first run / version change)…')
      execFile(
        goBin,
        ['build', '-o', this.binPath, '.'],
        { cwd: this.bridgeDir, timeout: 8 * 60_000, env: { ...scrubSecretEnv(process.env), PATH: goAugmentedPath() } },
        (err, _stdout, stderr) => {
          if (err) {
            log.error('go build failed', stderr || err.message)
            resolve({ ok: false, reason: `Go build failed: ${(stderr || err.message).slice(0, 400)}` })
          } else {
            log.info('whatsapp bridge binary built')
            resolve({ ok: true })
          }
        }
      )
    })
  }

  /** Prepare (build if needed) then spawn the Go bridge. Returns readiness. */
  async start(): Promise<WaRuntimeReadiness> {
    if (this.starting) return { ok: true }
    if (this.isRunning()) return { ok: true }
    this.starting = true
    this.stopped = false
    this.noRestart = false
    try {
      const ready = await this.ensurePrepared()
      if (!ready.ok) return ready
      if (this.port === 0) this.port = await findFreePort()
      this.spawnProcess()
      return { ok: true }
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) }
    } finally {
      this.starting = false
    }
  }

  /**
   * Liveness watchdog. Before this the ONLY supervision was "restart when the
   * process exits" — but the failure mode in the field is a process that stays
   * alive while its WhatsApp socket or event handler is dead (stream replaced,
   * connect failure after a network change, a handler blocked on a network
   * call). The Go bridge now emits a heartbeat every 20 s carrying its own
   * `IsConnected()` and how long its event handler has been busy; this loop
   * restarts the process (single-flight, backed-off) when that proof goes stale.
   */
  private ensureWatchdog(): void {
    if (this.watchdogTimer) return
    this.watchdogTimer = setInterval(() => this.checkLiveness(), 30_000)
    this.watchdogTimer.unref?.()
  }

  /** Exposed for tests; called by the interval. */
  checkLiveness(now = Date.now()): string | null {
    const proc = this.proc
    if (!proc || this.stopped || !this.heartbeatCapable) return null
    let reason: string | null = null
    if (now - this.lastHeartbeatAt > HEARTBEAT_STALE_MS) {
      reason = `no heartbeat for ${Math.round((now - this.lastHeartbeatAt) / 1000)}s`
    } else if (this.lastHandlerBusyMs > HANDLER_WEDGED_MS) {
      reason = `event handler blocked for ${Math.round(this.lastHandlerBusyMs / 1000)}s`
    } else if (this.disconnectedSince > 0 && now - this.disconnectedSince > DISCONNECTED_RESTART_MS) {
      reason = `socket not connected for ${Math.round((now - this.disconnectedSince) / 60_000)} min`
    }
    if (!reason) return null
    log.warn('whatsapp bridge wedged — restarting process:', reason)
    this.onEvent({ type: 'stalled', reason })
    this.heartbeatCapable = false
    this.disconnectedSince = 0
    try {
      proc.kill('SIGKILL')
    } catch (err) {
      log.debug('watchdog SIGKILL failed (process may have already exited):', err)
    }
    return reason
  }

  /** Liveness facts for the bridge's health report. */
  liveness(): { lastHeartbeatAt: number; supervised: boolean; disconnectedSince: number; handlerBusyMs: number } {
    return {
      lastHeartbeatAt: this.lastHeartbeatAt,
      supervised: this.heartbeatCapable,
      disconnectedSince: this.disconnectedSince,
      handlerBusyMs: this.lastHandlerBusyMs
    }
  }

  private spawnProcess(): void {
    if (this.proc) return
    log.info('starting whatsapp bridge process on port', this.port)
    this.heartbeatCapable = false
    this.lastHeartbeatAt = Date.now()
    this.disconnectedSince = 0
    this.lastHandlerBusyMs = 0
    this.ensureWatchdog()
    const allowedMediaDirs = [
      join(this.bridgeDir, 'store'),
      dataSubdir('whatsapp'),
      join(homedir(), '.codexa', 'workspaces', 'whatsapp')
    ].join(delimiter)
    const proc = spawn(this.binPath, [], {
      cwd: this.bridgeDir,
      env: {
        ...scrubSecretEnv(process.env),
        WA_REST_PORT: String(this.port),
        WA_BRIDGE_TOKEN: this.bridgeToken,
        WA_STORE_DIR: join(this.bridgeDir, 'store'),
        WA_ALLOWED_MEDIA_DIRS: allowedMediaDirs
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    this.proc = proc

    const rl = createInterface({ input: proc.stdout })
    rl.on('line', (line) => this.onStdoutLine(line))
    // Bridge/whatsmeow diagnostics land on stderr — traced at debug, never fatal.
    if (proc.stderr) {
      const erl = createInterface({ input: proc.stderr })
      erl.on('line', (line) => {
        if (line.trim()) logEvent('whatsapp', 'bridge.stderr', { line: line.slice(0, 300) }, 'debug')
      })
    }

    proc.on('error', (err) => {
      log.error('whatsapp bridge process error', err)
    })
    proc.on('exit', (code) => {
      log.info('whatsapp bridge process exited', code)
      this.proc = null
      this.onEvent({ type: 'process_exit', code })
      if (!this.stopped && !this.noRestart) this.scheduleRestart()
    })
  }

  private onStdoutLine(line: string): void {
    if (!line.startsWith(EVENT_PREFIX)) return
    const json = line.slice(EVENT_PREFIX.length)
    let raw: unknown
    try {
      raw = JSON.parse(json)
    } catch (err) {
      log.warn('malformed JSON event from whatsapp bridge stdout:', err)
      return
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      log.warn('unexpected non-object event from whatsapp bridge stdout')
      return
    }
    const obj = raw as Record<string, unknown>
    const type = typeof obj.type === 'string' ? obj.type : ''
    switch (type) {
      case 'qr':
        this.onEvent({ type: 'qr', code: String(obj.code ?? '') })
        break
      case 'connected':
        this.restartDelay = 2_000 // healthy connect resets the backoff
        this.onEvent({
          type: 'connected',
          jid: String(obj.jid ?? ''),
          pushName: String(obj.push_name ?? ''),
          lid: String(obj.lid ?? '')
        })
        break
      case 'logged_out':
        this.noRestart = true
        this.onEvent({ type: 'logged_out' })
        break
      case 'qr_timeout':
        this.noRestart = true
        this.onEvent({ type: 'qr_timeout' })
        break
      case 'disconnected':
        this.onEvent({ type: 'disconnected' })
        break
      case 'heartbeat': {
        const connected = Boolean(obj.connected)
        this.heartbeatCapable = true
        this.lastHeartbeatAt = Date.now()
        this.lastHandlerBusyMs = Number(obj.handler_busy_ms ?? 0) || 0
        if (connected) this.disconnectedSince = 0
        else if (this.disconnectedSince === 0) this.disconnectedSince = Date.now()
        this.onEvent({
          type: 'heartbeat',
          connected,
          loggedIn: Boolean(obj.logged_in),
          lastEventAt: Number(obj.last_event_ms ?? 0) || 0,
          handlerBusyMs: this.lastHandlerBusyMs
        })
        break
      }
      case 'connection': {
        const state = String(obj.state ?? '') as WaConnectionState
        if (state === 'keepalive_restored') this.disconnectedSince = 0
        this.onEvent({ type: 'connection', state, detail: String(obj.detail ?? '').slice(0, 300) })
        break
      }
      case 'history_synced':
        this.onEvent({ type: 'history_synced', count: Number(obj.count ?? 0) })
        break
      case 'message_edit':
        this.onEvent({
          type: 'message_edit',
          id: String(obj.id ?? ''),
          chatJid: String(obj.chat_jid ?? ''),
          content: String(obj.content ?? '')
        })
        break
      case 'message_revoke':
        this.onEvent({ type: 'message_revoke', id: String(obj.id ?? ''), chatJid: String(obj.chat_jid ?? '') })
        break
      case 'reaction':
        this.onEvent({
          type: 'reaction',
          chatJid: String(obj.chat_jid ?? ''),
          sender: String(obj.sender ?? ''),
          senderName: String(obj.sender_name ?? ''),
          fromMe: Boolean(obj.is_from_me),
          targetId: String(obj.target_id ?? ''),
          emoji: String(obj.emoji ?? ''),
          timestamp: Number(obj.timestamp ?? Date.now())
        })
        break
      case 'message':
        this.onEvent({
          type: 'message',
          id: String(obj.id ?? ''),
          chatJid: String(obj.chat_jid ?? ''),
          sender: String(obj.sender ?? ''),
          senderUser: String(obj.sender_user ?? ''),
          senderName: String(obj.sender_name ?? ''),
          fromMe: Boolean(obj.is_from_me),
          isGroup: Boolean(obj.is_group),
          chatName: String(obj.chat_name ?? ''),
          content: String(obj.content ?? ''),
          timestamp: Number(obj.timestamp ?? Date.now()),
          mediaType: String(obj.media_type ?? ''),
          filename: String(obj.filename ?? ''),
          mentions: Array.isArray(obj.mentions) ? obj.mentions.map((m) => String(m)) : [],
          quotedId: String(obj.quoted_id ?? ''),
          quotedText: String(obj.quoted_text ?? '')
        })
        break
      default:
        break
    }
  }

  private scheduleRestart(): void {
    if (this.restartTimer) return
    const delay = this.restartDelay
    this.restartDelay = Math.min(this.restartDelay * 2, 30_000)
    log.info('scheduling whatsapp bridge restart in', delay, 'ms')
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.stopped || this.noRestart) return
      this.spawnProcess()
    }, delay)
    this.restartTimer.unref?.()
  }

  /** Stop the process WITHOUT wiping the paired session (settings toggle off). */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer)
      this.watchdogTimer = null
    }
    this.heartbeatCapable = false
    const proc = this.proc
    this.proc = null
    if (proc) {
      try {
        proc.kill('SIGTERM')
      } catch (err) {
        log.debug('whatsapp bridge SIGTERM failed:', err)
      }
    }
  }

  /** Stop the process AND wipe the local session + message store (unlink). */
  async wipe(): Promise<void> {
    await this.stop()
    WhatsAppMcpRuntime.clearFailedMedia()
    try {
      await rm(join(this.bridgeDir, 'store'), { recursive: true, force: true })
    } catch (err) {
      log.warn('failed to wipe whatsapp store', err)
    }
  }

  // ── REST surface (talks to the Go bridge) ──────────────────────────────────

  async send(opts: WaSendOptions): Promise<WaSendResult> {
    if (!this.isRunning()) return { ok: false, message: 'WhatsApp bridge is not running' }
    try {
      const res = await fetch(`${this.apiBaseUrl}/send`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.bridgeToken}`
        },
        body: JSON.stringify({
          recipient: opts.recipient,
          message: opts.message ?? '',
          ...(opts.mediaPath ? { media_path: opts.mediaPath } : {}),
          ...(opts.editId ? { edit_id: opts.editId } : {}),
          ...(opts.mediaType ? { media_type: opts.mediaType } : {}),
          ...(opts.fileName ? { file_name: opts.fileName } : {}),
          ...(opts.replyTo ? { reply_to: opts.replyTo } : {}),
          ...(opts.replyToSender ? { reply_to_sender: opts.replyToSender } : {}),
          origin: opts.origin ?? 'agent'
        }),
        // Media sends can include an ffmpeg conversion (GIF → MP4, audio → Opus)
        // before the upload, so they get more headroom than a text send.
        signal: AbortSignal.timeout(opts.mediaPath ? 110_000 : 45_000)
      })
      const data = await parseBridgeJson<{ success?: boolean; id?: string; message?: string }>(res, 'send')
      return {
        ok: Boolean(data?.success),
        id: typeof data?.id === 'string' && data.id ? data.id : undefined,
        message: String(data?.message ?? (res.ok ? 'ok' : `HTTP ${res.status}`))
      }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }

  /** POST a small JSON body to a Codexa bridge endpoint → `{ ok, id?, message }`. */
  private async postJson(path: string, body: Record<string, unknown>, timeoutMs = 20_000): Promise<WaSendResult> {
    if (!this.isRunning()) return { ok: false, message: 'WhatsApp bridge is not running' }
    try {
      const res = await fetch(`${this.apiBaseUrl}/${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.bridgeToken}`
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      })
      const data = await parseBridgeJson<{ success?: boolean; id?: string; message?: string }>(res, path)
      return {
        ok: Boolean(data?.success),
        id: typeof data?.id === 'string' && data.id ? data.id : undefined,
        message: String(data?.message ?? (res.ok ? 'ok' : `HTTP ${res.status}`))
      }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }

  /** React to a message with an emoji ('' removes our reaction). */
  react(opts: { chatJid: string; messageId: string; emoji: string; senderJid?: string; fromMe?: boolean }): Promise<WaSendResult> {
    return this.postJson('react', {
      chat_jid: opts.chatJid,
      message_id: opts.messageId,
      emoji: opts.emoji,
      ...(opts.senderJid ? { sender_jid: opts.senderJid } : {}),
      ...(opts.fromMe ? { from_me: true } : {})
    })
  }

  /** Delete one of our own messages for everyone. */
  revoke(chatJid: string, messageId: string): Promise<WaSendResult> {
    return this.postJson('revoke', { chat_jid: chatJid, message_id: messageId })
  }

  /** Ask the owner's phone for older history of one chat (arrives async). */
  requestHistory(chatJid: string, count = 50): Promise<WaSendResult> {
    return this.postJson('history', { chat_jid: chatJid, count })
  }

  /** Download a message's media via the bridge; returns the local file path.
   *
   * Retry policy: transport failures (fetch throw / timeout / abort — the
   * `fetch failed` and `TimeoutError` lines that dominate the logs) are
   * retried with backoff, because a single 60s attempt turns every transient
   * bridge hiccup into a lost download. A bridge `success:false` response is
   * DEFINITIVE only when it matches a stale-media signature (expired on the
   * sender's phone / not a media message / hash mismatch) and is returned
   * immediately — retrying that is pointless. Any OTHER decline is recorded
   * as a TRANSIENT failure with a ~60 s TTL, so the next fetch retries it
   * instead of reading a 14-day tombstone for a hiccup.
   *
   * Single-flight per message: concurrent callers for the same message share
   * one attempt instead of stampeding the bridge. */
  // ── Negative cache / tombstone for permanently failed media downloads ────
  private static readonly failedMediaCache = new Map<string, WaFailedMediaEntry>()
  private static readonly failedMessageIds = new Map<string, string>()
  private static readonly MAX_FAILED_MEDIA_CACHE = 10_000
  private static readonly FAILED_MEDIA_TTL_MS = 14 * 24 * 60 * 60_000

  private static failedMediaKey(chatJid: string, messageId: string): string {
    let c = chatJid || ''
    let m = messageId || ''
    if (c.length > 0 && !c.includes('@') && m.includes('@')) {
      const tmp = c
      c = m
      m = tmp
    }
    const cleanJid = normalizeJid(c) || c.trim().toLowerCase()
    return `${cleanJid}|${m.trim()}`
  }

  static isMediaFailed(chatJid: string, messageId: string): boolean {
    const cleanId = (messageId || '').trim()
    if (!cleanId) return false
    const key = WhatsAppMcpRuntime.failedMediaKey(chatJid, cleanId)
    let entry = WhatsAppMcpRuntime.failedMediaCache.get(key)
    if (!entry) {
      const altKey = WhatsAppMcpRuntime.failedMessageIds.get(cleanId)
      if (altKey) entry = WhatsAppMcpRuntime.failedMediaCache.get(altKey)
    }
    if (!entry) return false
    // Split TTL: a transient failure (transport/timeout) blocks retries only
    // for TRANSIENT_MEDIA_TTL_MS; only a definitive decline gets the 14-day
    // tombstone. A transient entry that outlived its window is dropped here
    // so the next fetch retries the CDN instead of reading a stale failure.
    const ttl = entry.transient ? TRANSIENT_MEDIA_TTL_MS : WhatsAppMcpRuntime.FAILED_MEDIA_TTL_MS
    if (Date.now() - entry.failedAt > ttl) {
      WhatsAppMcpRuntime.failedMediaCache.delete(key)
      WhatsAppMcpRuntime.failedMessageIds.delete(cleanId)
      return false
    }
    return true
  }

  /**
   * Record a failed download. `transient = true` marks a transport/timeout/
   * bridge-5xx failure: retryable after {@link TRANSIENT_MEDIA_TTL_MS}, never
   * a 14-day tombstone. Callers MUST pass `transient: true` for anything that
   * is not a definitive decline (see {@link isStaleMediaDecline}) — the old
   * behaviour of tombstoning every exhausted retry for 14 days is what made a
   * single bridge hiccup lose media for two weeks.
   */
  static markMediaFailed(chatJid: string, messageId: string, reason?: string, transient = false): void {
    const cleanId = (messageId || '').trim()
    if (!cleanId) return
    const key = WhatsAppMcpRuntime.failedMediaKey(chatJid, cleanId)
    if (WhatsAppMcpRuntime.failedMediaCache.size >= WhatsAppMcpRuntime.MAX_FAILED_MEDIA_CACHE) {
      const oldest = WhatsAppMcpRuntime.failedMediaCache.keys().next().value
      if (oldest) {
        WhatsAppMcpRuntime.failedMediaCache.delete(oldest)
      }
    }
    let c = chatJid || ''
    const m = messageId || ''
    if (c.length > 0 && !c.includes('@') && m.includes('@')) {
      c = m
    }
    const cleanJid = normalizeJid(c) || c.trim().toLowerCase()
    WhatsAppMcpRuntime.failedMediaCache.set(key, {
      chatJid: cleanJid,
      messageId: cleanId,
      reason,
      failedAt: Date.now(),
      ...(transient ? { transient: true } : {})
    })
    WhatsAppMcpRuntime.failedMessageIds.set(cleanId, key)
  }

  static unmarkMediaFailed(chatJid: string, messageId: string): void {
    const cleanId = (messageId || '').trim()
    if (!cleanId) return
    const key = WhatsAppMcpRuntime.failedMediaKey(chatJid, cleanId)
    WhatsAppMcpRuntime.failedMediaCache.delete(key)
    WhatsAppMcpRuntime.failedMessageIds.delete(cleanId)
  }

  static clearFailedMedia(): void {
    WhatsAppMcpRuntime.failedMediaCache.clear()
    WhatsAppMcpRuntime.failedMessageIds.clear()
  }

  static getFailedMedia(chatJid: string, messageId: string): WaFailedMediaEntry | undefined {
    const cleanId = (messageId || '').trim()
    if (!cleanId) return undefined
    const key = WhatsAppMcpRuntime.failedMediaKey(chatJid, cleanId)
    return WhatsAppMcpRuntime.failedMediaCache.get(key)
  }

  isMediaFailed(chatJid: string, messageId: string): boolean {
    return WhatsAppMcpRuntime.isMediaFailed(chatJid, messageId)
  }

  markMediaFailed(chatJid: string, messageId: string, reason?: string, transient = false): void {
    WhatsAppMcpRuntime.markMediaFailed(chatJid, messageId, reason, transient)
  }

  unmarkMediaFailed(chatJid: string, messageId: string): void {
    WhatsAppMcpRuntime.unmarkMediaFailed(chatJid, messageId)
  }

  /** Download a message's media via the bridge; returns the local file path.
   *
   * Retry policy: transport failures (fetch throw / timeout / abort — the
   * `fetch failed` and `TimeoutError` lines that dominate the logs) are
   * retried with backoff, because a single 60s attempt turns every transient
   * bridge hiccup into a lost download. A bridge `success:false` response is
   * DEFINITIVE only when it matches a stale-media signature (expired on the
   * sender's phone / not a media message / hash mismatch) and is returned
   * immediately — retrying that is pointless. Any other decline is a
   * TRANSIENT failure with a ~60 s TTL, so the next fetch retries it.
   *
   * Single-flight per message: concurrent callers for the same message share
   * one attempt instead of stampeding the bridge. */
  async download(messageId: string, chatJid: string, force = false): Promise<string | null> {
    if (!messageId) return null
    if (!force && this.isMediaFailed(chatJid, messageId)) {
      return null
    }
    if (force) {
      this.unmarkMediaFailed(chatJid, messageId)
    }
    if (!this.isRunning()) {
      if (this.starting) {
        for (let w = 0; w < 10; w++) {
          await new Promise((r) => setTimeout(r, 500))
          if (this.isRunning()) break
        }
      }
      if (!this.isRunning()) return null
    }
    const key = `${chatJid}|${messageId}`
    const pending = WhatsAppMcpRuntime.downloadInflight.get(key)
    if (pending) {
      try {
        return await pending
      } catch (err) {
        log.debug('shared inflight media download rejected:', err)
        return null
      }
    }
    const attempt = this.downloadWithRetry(messageId, chatJid)
    WhatsAppMcpRuntime.downloadInflight.set(key, attempt)
    try {
      return await attempt
    } finally {
      WhatsAppMcpRuntime.downloadInflight.delete(key)
    }
  }

  private static readonly downloadInflight = new Map<string, Promise<string | null>>()
  private static readonly DOWNLOAD_ATTEMPTS = 3
  private static readonly DOWNLOAD_RETRY_DELAYS_MS = [1_000, 3_000]

  private async downloadOnce(messageId: string, chatJid: string): Promise<string | null | undefined> {
    const res = await fetch(`${this.apiBaseUrl}/download`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.bridgeToken}`
      },
      body: JSON.stringify({ message_id: messageId, chat_jid: chatJid }),
      signal: AbortSignal.timeout(60_000)
    })
    const data = await parseBridgeJson<{ success?: boolean; path?: string; message?: string }>(res, 'download')
    if (data?.success && typeof data.path === 'string') return data.path
    // Bridge said no. Definitive ONLY when the decline matches a stale-media
    // signature; otherwise it is a transient failure (short TTL, retryable).
    const msg = data?.message ?? (res.ok ? 'unknown' : `HTTP ${res.status}`)
    const definitive = isStaleMediaDecline(msg)
    this.markMediaFailed(chatJid, messageId, msg, !definitive)
    if (definitive) {
      log.debug('media download declined by bridge (stale/expired)', { chatJid, messageId, message: msg })
    } else {
      log.warn('media download declined by bridge (transient — retryable)', { chatJid, messageId, message: msg })
    }
    return undefined
  }

  private async downloadWithRetry(messageId: string, chatJid: string): Promise<string | null> {
    let lastErr: unknown = null
    for (let i = 0; i < WhatsAppMcpRuntime.DOWNLOAD_ATTEMPTS; i++) {
      if (i > 0) {
        const delay = WhatsAppMcpRuntime.DOWNLOAD_RETRY_DELAYS_MS[i - 1] ?? 3_000
        await new Promise((r) => setTimeout(r, delay))
      }
      try {
        const got = await this.downloadOnce(messageId, chatJid)
        if (got === undefined) return null // definitive decline — no retry
        if (got) return got
        // Empty-but-not-declined: treat as transient, fall through to retry.
        lastErr = new Error('empty download path')
      } catch (err) {
        lastErr = err
      }
    }
    log.warn('media download failed after retries', lastErr)
    // Transport failures exhausted: TRANSIENT, not a 14-day tombstone — the
    // next fetch (after TRANSIENT_MEDIA_TTL_MS) must retry the CDN.
    this.markMediaFailed(chatJid, messageId, lastErr instanceof Error ? lastErr.message : String(lastErr), true)
    return null
  }

  /** Fetch a group's subject + participant roster. */
  async groupInfo(jid: string): Promise<WaGroupInfo | null> {
    if (!this.isRunning()) return null
    try {
      const res = await fetch(`${this.apiBaseUrl}/group?jid=${encodeURIComponent(jid)}`, {
        headers: { authorization: `Bearer ${this.bridgeToken}` },
        signal: AbortSignal.timeout(15_000)
      })
      const data = await parseBridgeJson<{
        success?: boolean
        jid?: string
        subject?: string
        count?: number
        participants?: Array<{ jid?: string; user?: string; name?: string; is_admin?: boolean }>
      }>(res, 'group')
      if (!data?.success) return null
      return {
        jid: String(data.jid ?? jid),
        subject: String(data.subject ?? 'Group chat'),
        count: Number(data.count ?? 0),
        participants: (data.participants ?? []).map((p) => ({
          jid: String(p.jid ?? ''),
          user: String(p.user ?? ''),
          name: String(p.name ?? ''),
          isAdmin: Boolean(p.is_admin)
        }))
      }
    } catch (err) {
      log.warn('group info fetch failed', err)
      return null
    }
  }
}

async function parseBridgeJson<T extends Record<string, unknown>>(res: Response, endpoint: string): Promise<T> {
  try {
    const parsed: unknown = await res.json()
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as T
    }
    log.warn(`whatsapp bridge /${endpoint} returned non-object JSON payload`)
    return {} as T
  } catch (err) {
    log.debug(`whatsapp bridge /${endpoint} JSON parse failed (HTTP ${res.status}):`, err)
    return {} as T
  }
}

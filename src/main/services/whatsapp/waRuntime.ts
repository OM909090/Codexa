import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { existsSync } from 'node:fs'
import { mkdir, cp, readFile, writeFile, rm } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { homedir } from 'node:os'
import { createInterface } from 'node:readline'
import { createLogger, logEvent } from '@shared/logger'
import { dataSubdir, augmentedPath } from '../../core/paths'

const log = createLogger('whatsapp:runtime')

/**
 * Bumped whenever the vendored Go/Python source changes so the runtime re-copies
 * the sources into the writable data dir and rebuilds the Go bridge binary.
 */
const RUNTIME_VERSION = '2026.09-whatsmeow-current-4-origin-react-history'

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
  | WaRuntimeReaction
  | WaRuntimeMessage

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
    execFile(finder, [cmd], { timeout: 5_000, env: { ...process.env, PATH: goAugmentedPath() } }, (err, stdout) => {
      const first = String(stdout || '').trim().split(/\r?\n/)[0]?.trim()
      resolve(!err && first ? first : null)
    })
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
  private readonly root = dataSubdir('whatsapp-mcp')

  constructor(private readonly onEvent: (e: WaRuntimeEvent) => void) {}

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
        } catch {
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
        { cwd: this.bridgeDir, timeout: 8 * 60_000, env: { ...process.env, PATH: goAugmentedPath() } },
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

  private spawnProcess(): void {
    if (this.proc) return
    log.info('starting whatsapp bridge process on port', this.port)
    const proc = spawn(this.binPath, [], {
      cwd: this.bridgeDir,
      env: { ...process.env, WA_REST_PORT: String(this.port) },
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
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(json) as Record<string, unknown>
    } catch {
      return
    }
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
    const proc = this.proc
    this.proc = null
    if (proc) {
      try {
        proc.kill('SIGTERM')
      } catch {
        /* best-effort */
      }
    }
  }

  /** Stop the process AND wipe the local session + message store (unlink). */
  async wipe(): Promise<void> {
    await this.stop()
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
        headers: { 'content-type': 'application/json' },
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
      const data = (await res.json().catch(() => ({}))) as { success?: boolean; id?: string; message?: string }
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
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      })
      const data = (await res.json().catch(() => ({}))) as { success?: boolean; id?: string; message?: string }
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

  /** Download a message's media via the bridge; returns the local file path. */
  async download(messageId: string, chatJid: string): Promise<string | null> {
    if (!this.isRunning()) return null
    try {
      const res = await fetch(`${this.apiBaseUrl}/download`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message_id: messageId, chat_jid: chatJid }),
        signal: AbortSignal.timeout(60_000)
      })
      const data = (await res.json().catch(() => ({}))) as { success?: boolean; path?: string }
      return data?.success && typeof data.path === 'string' ? data.path : null
    } catch (err) {
      log.warn('media download failed', err)
      return null
    }
  }

  /** Fetch a group's subject + participant roster. */
  async groupInfo(jid: string): Promise<WaGroupInfo | null> {
    if (!this.isRunning()) return null
    try {
      const res = await fetch(`${this.apiBaseUrl}/group?jid=${encodeURIComponent(jid)}`, {
        signal: AbortSignal.timeout(15_000)
      })
      const data = (await res.json().catch(() => ({}))) as {
        success?: boolean
        jid?: string
        subject?: string
        count?: number
        participants?: Array<{ jid?: string; user?: string; name?: string; is_admin?: boolean }>
      }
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

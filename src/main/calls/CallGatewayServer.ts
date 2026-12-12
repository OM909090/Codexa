import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { randomBytes, randomUUID, createHash, createHmac, timingSafeEqual } from 'node:crypto'
import {
  readFileSync,
  openSync,
  writeSync,
  fsyncSync,
  closeSync,
  unlinkSync,
  mkdirSync,
  renameSync,
  existsSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import { networkInterfaces } from 'node:os'
import { createLogger, logEvent } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { isWorkspaceId, WORKSPACE_IDS, type WorkspaceId } from '@shared/types'

/**
 * The machine's LAN addresses for the pairing panel.
 *
 * Skips loopback and IPv6-link-local, and de-duplicates: a phone on the same
 * network needs exactly the addresses it can dial. An empty list means no LAN
 * interface is up — the panel must say so rather than printing a dead address.
 */
function lanAddresses(): string[] {
  const found: string[] = []
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const entry of list ?? []) {
        if (!entry || entry.internal) continue
        if (entry.family !== 'IPv4') continue
        if (!found.includes(entry.address)) found.push(entry.address)
      }
    }
  } catch (err) {
    swallow(err, 'calls.lan_addresses_failed', {})
  }
  return found
}
import type { CallOrchestrator, AgentDirectory } from './CallOrchestrator'
import type { CallRepository } from './CallRepository'
import {
  CallAudioBridge,
  FrameOp,
  PLAY_FRAME_MS,
  logMedia,
  safeSend
} from './CallAudioBridge'
import { CallVoiceSession, type TurnPhase } from './CallVoiceSession'
import { RuntimeAgent, createSettingsVoicePorts, type SettingsTts } from './SettingsVoicePorts'
import { dataSubdir } from '../core/paths'
import { RateLimiter } from '../security/RateLimiter'
import type { IConfigService } from '../contracts'
import { isCallStatus, isTerminalStatus, type CallRecord } from '@shared/callModel'

const log = createLogger('calls:gateway')

/**
 * THE VOICE GATEWAY — the authenticated control plane the phone talks to.
 *
 * ── Why this is not inside the agent engine ─────────────────────────────────
 * The spec's hard rule is that "the agent runtime must not own the phone
 * connection", so this is a SEPARATE, long-lived server that happens to run in
 * the same process as the desktop for the first release. It holds no media and
 * no push client; the phone reaches it over HTTP + WebSocket, and the media path
 * (WebRTC) is negotiated separately and never traverses here. That separation is
 * what lets an agent turn crash, a workspace switch, or a model request aborting
 * leave a live call untouched.
 *
 * ── What the push notification is, and is not ──────────────────────────────
 * A push is a WAKE-UP HINT, never proof a call is live. Every mobile-facing
 * endpoint therefore returns authoritative state fetched from the database, and
 * every mutating endpoint is idempotent — a duplicated or retried request after a
 * flaky network must not produce a second ring or a second call.
 */
export interface GatewayOptions {
  orchestrator: CallOrchestrator
  repo: CallRepository
  directory: AgentDirectory
  bus: { emit(event: string, payload: unknown): void }
  /** Defaults to loopback `127.0.0.1`. Non-loopback binds require `tls` or explicit `allowInsecureLan`. */
  host?: string
  port?: number
  /** Optional TLS credentials for encrypted HTTPS/WSS transport on non-loopback interfaces. */
  tls?: { key: string | Buffer; cert: string | Buffer }
  /** Explicit opt-in required to bind plaintext HTTP/WS on a non-loopback address (e.g. trusted tunnel/LAN). */
  allowInsecureLan?: boolean
  /** Optional allowlist of WebSocket `Origin` headers. By default, browser cross-origin upgrades are rejected. */
  allowedOrigins?: readonly string[]
  /**
   * Whether this request source is the owner, who may revoke OTHER devices. The
   * phone's own credential only ever revokes itself, so a stolen phone cannot be
   * used to unpair the owner's tablet.
   */
  isOwner?: boolean
  /**
   * The conversation itself.
   *
   * Optional only so a gateway can run the CONTROL PLANE alone (the pairing and
   * state endpoints, which are useful in their own right) — but a gateway
   * without this accepts microphone audio it can never answer, which is why
   * every frame without it is dropped loudly rather than buffered.
   */
  voice?: GatewayVoiceOptions
  /**
   * The owner's conversations, so the phone can offer "talk to the session I
   * was already in" instead of forcing a blank one. Supplied by the backend:
   * the gateway deliberately holds no session logic of its own, it only
   * projects whatever it is handed.
   */
  sessions?: GatewaySessions
}

/** The subset of a desktop session a phone needs to list and dial. */
export interface GatewaySession {
  id: string
  title: string
  workspace: string
  createdAt: number
  platform?: string
}

/** Where the gateway reads sessions from. Injected, never constructed here. */
export interface GatewaySessions {
  list(limit: number): GatewaySession[]
}

/** What a call needs to actually hold a conversation. */
export interface GatewayVoiceOptions {
  /** Settings the call's STT/TTS follow — the same engines the desktop uses. */
  config: IConfigService
  /**
   * One conversational turn. The `AbortSignal` fires when the owner BARGE-INS,
   * so a slow generation stops instead of talking over them. `ctx` names the
   * call's workspace — the authorization boundary for the whole call — and a
   * task id unique to this turn, so the run's events can be matched to it.
   */
  turn: (
    text: string,
    signal: AbortSignal,
    ctx: { workspace: WorkspaceId; taskId: string }
  ) => Promise<string>
}

const PAIRING_TTL_MS = 60_000

/** Ping cadence, and how long a socket may go without answering before it is
 *  declared dead. Half-open TCP (the phone went into a tunnel) never fires
 *  'close', so without this a device stays "connected" forever and the owner
 *  believes a call is live when it is not. */
const HEARTBEAT_MS = 15_000
const PONG_TIMEOUT_MS = 10_000

/** How much queued event history a resuming device may replay. */
const REPLAY_BUFFER = 512

/** Maximum accepted HTTP request body (256 KiB). */
const MAX_BODY_BYTES = 256 * 1024

/** Maximum accepted WebSocket frame payload (256 KiB, preventing 100 MiB OOM frames). */
export const MAX_WS_PAYLOAD_BYTES = 256 * 1024

/** Normalize IPv4-mapped IPv6 addresses (`::ffff:127.0.0.1` → `127.0.0.1`) so
 *  dual-stack sockets share a single rate-limit bucket. */
export function normalizeRemoteIp(addr?: string): string {
  const raw = (addr ?? '').trim().toLowerCase()
  if (!raw) return 'unknown'
  if (raw.startsWith('::ffff:')) return raw.slice(7)
  if (raw === '::1') return '127.0.0.1'
  return raw
}

/** True when `host` is strictly a loopback address. */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase()
  return h === '127.0.0.1' || h === '::1' || h === 'localhost'
}

/** Safely parse request path/query using a fixed dummy base so a malformed
 *  `Host` header can never throw `TypeError: Invalid URL`. */
export function parseRequestUrl(rawUrl?: string): URL {
  try {
    return new URL(rawUrl ?? '/', 'http://localhost')
  } catch {
    return new URL('/', 'http://localhost')
  }
}

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' }

/** A device's issued credential. Only the HASH is kept — the token itself is
 *  returned to the phone once and never stored or logged. */
interface DeviceAuth {
  deviceId: string
  token: string
  /** The label from the pairing QR, for diagnostics. Never an authorisation input. */
  label?: string
}

/**
 * A pairing in progress.
 *
 * Deliberately short-lived and SINGLE USE. A code that lingers, or can be
 * replayed, turns a screenshot of the pairing QR into a permanent credential for
 * the owner's phone.
 */
interface PendingPairing {
  code: string
  deviceLabel: string
  expiresAt: number
  used: boolean
}

/** Injectable clock, so pairing expiry is testable without waiting 60 real seconds. */
export interface CallGatewayServerContext {
  now?: () => number
  /** Where paired credentials are persisted. Defaults to the app data dir. */
  deviceStorePath?: string
  /** Heartbeat cadence. 0 disables the liveness sweep entirely. */
  heartbeatMs?: number
}

/** A live conversation: one session per active call, nothing shared. */
interface ActiveVoice {
  session: CallVoiceSession
  tts: SettingsTts
  /** The device whose socket this call's audio belongs to. */
  deviceId: string
  /** Frames of THIS turn already handed to the socket. */
  sent: number
  /** Timer that releases the floor once the last frame has been played out. */
  playbackTimer: NodeJS.Timeout | null
}

export class CallGatewayServer {
  private readonly now: () => number
  private readonly deviceStorePath: string
  private readonly heartbeatMs: number
  private readonly devices = new Map<string, DeviceAuth>()
  /** Last sequence each device acknowledged, for snapshot-and-resume (§10). */
  private readonly cursors = new Map<string, number>()
  /** Monotonic event sequence, so replay is a real sequence rather than a guess. */
  private seq = 0
  /** Recent state-change frames, replayed to a device that resumes. */
  private readonly replayBuffer: Array<{ seq: number; workspace: string; payload: string }> = []
  private readonly pairings = new Map<string, PendingPairing>()
  private readonly sockets = new Map<string, Set<WebSocket>>()
  /** Which call each connected device currently owns for audio. */
  private readonly audioClaim = new Map<string, string>()
  /** The live voice conversation for each active call. */
  private readonly voices = new Map<string, ActiveVoice>()
  /** Per-socket liveness bookkeeping for the ping/pong sweep. */
  private readonly alive = new WeakMap<WebSocket, boolean>()
  /** When WE last pinged this socket. The silence rule is measured from here. */
  private readonly pingedAt = new WeakMap<WebSocket, number | undefined>()
  private readonly lastSeen = new WeakMap<WebSocket, number>()
  /** The audio transport. Injected so tests can drive frames without a phone. */
  private readonly audio: CallAudioBridge
  private http: HttpServer | HttpsServer | null = null
  private boundPort: number | null = null
  private wss: WebSocketServer | null = null
  private heartbeat: NodeJS.Timeout | null = null
  /** Pumps queued agent audio out at PLAY_FRAME_MS so a reply is not a burst. */
  private pump: NodeJS.Timeout | null = null
  /** Unsubscribe handle for orchestrator.onStateChange, released in stop(). */
  private unsubOrchestrator: (() => void) | null = null
  /** Per-IP brute-force guard for the unauthenticated /v1/devices/pair endpoint. */
  private readonly pairLimiter = new RateLimiter()

  constructor(
    private readonly opts: GatewayOptions,
    ctx: CallGatewayServerContext = {},
    audio?: CallAudioBridge
  ) {
    this.now = ctx.now ?? Date.now
    this.heartbeatMs = ctx.heartbeatMs ?? HEARTBEAT_MS
    this.deviceStorePath = ctx.deviceStorePath ?? join(dataSubdir('calls'), 'devices.json')
    this.loadDevices()
    this.audio = audio ?? new CallAudioBridge(
      // Microphone audio goes to the call's live voice session. With no session
      // there is nobody to transcribe it, so it is dropped LOUDLY rather than
      // buffered — a buffered frame would be transcribed seconds later, into a
      // turn the owner has already moved on from.
      (callId, pcm) => this.onMicAudio(callId, pcm),
      (callId, reason) => this.onAudioFailure(callId, reason)
    )
  }

  /** The bridge, so a voice session can attach itself after construction. */
  audioBridge(): CallAudioBridge {
    return this.audio
  }

  /** A device may only send audio while it is in a call the gateway confirms. */
  private deviceMaySpeak(deviceId: string): boolean {
    const callId = this.audioClaim.get(deviceId)
    if (!callId) return false
    const call = this.opts.repo.getCall(callId)
    return !!call && (call.status === 'active' || call.status === 'connecting')
  }

  // ── the conversation ──────────────────────────────────────────────────────

  /**
   * Start the voice session for a call, once a phone has claimed it.
   *
   * The session is created HERE — at the claim — rather than at answer time,
   * because the claim is the moment a socket exists to carry audio. Constructing
   * it per call (not once per gateway) is what keeps two conversations from ever
   * sharing a transcript buffer.
   */
  private startVoice(callId: string, deviceId: string): void {
    if (this.voices.has(callId)) return
    const voice = this.opts.voice
    if (!voice) {
      // A control-plane-only gateway. Say it ONCE per call rather than per frame:
      // at 50 frames a second a per-frame warning is log spam that hides the
      // real problem.
      log.warn(`call ${callId} claimed audio but the gateway has no voice pipeline attached`)
      return
    }
    const ports = createSettingsVoicePorts(voice.config)
    // The call's workspace is resolved from real state here rather than trusted
    // from the socket: it decides which memory, tools and project a spoken
    // request may touch.
    const call = this.opts.repo.getCall(callId)
    const workspace = (call?.workspace ?? 'code') as WorkspaceId
    let turnSeq = 0
    const session = new CallVoiceSession({
      callId,
      bridge: this.audio,
      stt: ports.stt,
      tts: ports.tts,
      agent: new RuntimeAgent((text, signal) =>
        voice.turn(text, signal, { workspace, taskId: `call-${callId}-${++turnSeq}` })
      ),
      onPhase: (phase) => this.onVoicePhase(callId, phase),
      onTranscript: (text, speaker) => this.recordCallTranscript(callId, text, speaker),
      onFailure: (reason) => this.onAudioFailure(callId, reason)
    })
    this.voices.set(callId, { session, tts: ports.tts, deviceId, sent: 0, playbackTimer: null })
    logMedia(callId, 'audio_started', `device=${deviceId}`)
    logEvent('calls', 'voice_started', { callId, deviceId })
    this.ensurePump()
  }

  /**
   * Mirror an orchestrator transition onto the stream.
   *
   * Subscribing at construction means a device learns a call went live in the
   * same tick it happened; polling would add latency to a ring, which is the
   * one thing here that a user is staring at.
   */
  private onCallStateChange(change: { callId: string; correlationId: string; status: CallRecord['status'] }): void {
    this.broadcast(change)
    const call = this.opts.repo.getCall(change.callId)
    if (!call) return
    if (call.status === 'ended' || call.status === 'rejected' || call.status === 'missed' || call.status === 'cancelled') {
      // A call that is over must stop holding a socket, a session and a claim:
      // an ended call with a live audio session keeps transcribing into a
      // conversation nobody is in.
      this.endVoice(call.callId)
      for (const [deviceId, claimed] of [...this.audioClaim]) {
        if (claimed !== call.callId) continue
        this.audioClaim.delete(deviceId)
        this.audio.close(call.callId)
      }
    }
  }

  /** Release a call's conversation and everything it holds open. */
  private endVoice(callId: string): void {
    const live = this.voices.get(callId)
    if (!live) return
    this.voices.delete(callId)
    if (live.playbackTimer) clearTimeout(live.playbackTimer)
    live.playbackTimer = null
    live.session.dispose()
    void Promise.resolve(live.tts.dispose()).catch((err) => swallow(err, 'calls.gateway_tts_dispose_failed', { callId }))
    this.stopPumpIfIdle()
    logMedia(callId, 'audio_ended')
  }

  /** Microphone audio for a call, routed to that call's own session. */
  private onMicAudio(callId: string, pcm: Buffer): void {
    const live = this.voices.get(callId)
    if (!live) {
      log.warn(`audio frame for ${callId} with no voice session attached`)
      return
    }
    // Deliberately NOT awaited: the socket handler must return immediately, and
    // `onMicFrame` can block on STT for seconds. The session serialises its own
    // turn state, so overlapping frames are absorbed rather than raced.
    void Promise.resolve(live.session.onMicFrame(pcm)).catch((err) =>
      swallow(err, 'calls.gateway_mic_frame_failed', { callId })
    )
  }

  /** A failure the call cannot continue past: media failure, agent failure, etc. */
  private onAudioFailure(callId: string, reason: string): void {
    log.warn(`call ${callId} failed over audio: ${reason}`)
    logMedia(callId, 'audio_failed', reason)
    this.endVoice(callId)
    void Promise.resolve(this.opts.orchestrator.onMediaLost(callId, `Audio failed: ${reason}`)).catch((err) =>
      swallow(err, 'calls.gateway_media_lost_failed', { callId })
    )
  }

  /** Persist both sides of the exchange so the call has a transcript afterwards. */
  private recordCallTranscript(callId: string, text: string, speaker: 'user' | 'agent'): void {
    try {
      this.opts.orchestrator.recordTranscript({ callId, at: this.nowMs(), speaker, kind: 'verbatim', text })
    } catch (err) {
      // A transcript that cannot be written must never take the call down — the
      // owner is mid-conversation and the text is still worth hearing.
      swallow(err, 'calls.gateway_transcript_failed', { callId, speaker })
    }
  }

  /**
   * Tell the phone who has the floor, and drive playback accounting.
   *
   * Entering `speaking` is the moment queued audio starts moving; leaving it
   * without a completed turn is a barge-in, which must clear the frames already
   * in flight rather than let them finish over the owner.
   */
  private onVoicePhase(callId: string, phase: TurnPhase): void {
    const live = this.voices.get(callId)
    logEvent('calls', 'voice_phase', { callId, phase })
    this.sendToClaimant(callId, { type: 'call.phase', callId, phase })
    if (!live) return
    if (phase === 'speaking') {
      // Reset per-turn. Playback is only "complete" once this turn has actually
      // put audio on the wire — otherwise the window between entering `speaking`
      // and TTS returning a buffer would read as an instant completion.
      live.sent = 0
      this.ensurePump()
      return
    }
    if (phase === 'closed') {
      this.endVoice(callId)
      return
    }
    // Any other phase means the agent's turn is over — completed OR interrupted.
    if (live.sent > 0) {
      live.sent = 0
      if (live.playbackTimer) clearTimeout(live.playbackTimer)
      live.playbackTimer = null
      this.audio.drain(callId)
      // Frames already handed to the socket cannot be unsent, so the phone is
      // told explicitly to drop what it is playing. Without this a barge-in
      // appears to do nothing for as long as the rest of the reply would have
      // played, which is the whole point of interrupting.
      this.sendToClaimant(callId, { type: 'call.playback_stop', callId })
    }
  }

  /**
   * Push queued agent audio to the phone, paced.
   *
   * Paced rather than dumped, for one reason: a burst of a whole reply would
   * arrive at the phone faster than it can play it, so the owner could not barge
   * in for the whole utterance. One {@link PLAY_FRAME_MS} frame per tick means
   * audio leaves the gateway at roughly the rate it plays, which is what makes
   * interruption land while the agent is still talking.
   */
  private pumpAudio(): void {
    const entries = [...this.voices.entries()]
    for (const [callId, live] of entries) {
      if (!this.voices.has(callId)) continue
      if (live.session.currentPhase() !== 'speaking') continue
      const frames = this.audio.take(callId, 1)
      if (frames.length === 0) {
        // Nothing queued AND this turn already played something out: playback is
        // genuinely finished, so release the floor. Without this the session
        // stays pinned in `speaking` and the call can never take another turn.
        if (live.sent > 0) {
          live.sent = 0
          if (live.playbackTimer) clearTimeout(live.playbackTimer)
          live.playbackTimer = null
          live.session.onPlaybackComplete()
        }
        continue
      }
      for (const frame of frames) {
        const sent = this.sendAudioToClaimant(callId, FrameOp.Speak, frame.payload)
        if (!sent) {
          this.endVoice(callId)
          void Promise.resolve(this.opts.orchestrator.onMediaLost(callId, 'The phone stopped accepting audio.')).catch(
            (err) => swallow(err, 'calls.gateway_media_lost_failed', { callId })
          )
          break
        }
        live.sent++
      }
    }
    this.stopPumpIfIdle()
  }

  private ensurePump(): void {
    if (this.pump || this.voices.size === 0) return
    this.pump = setInterval(() => this.pumpAudio(), PLAY_FRAME_MS)
    this.pump.unref?.()
  }

  private stopPumpIfIdle(): void {
    if (this.voices.size > 0 || !this.pump) return
    clearInterval(this.pump)
    this.pump = null
  }

  /** Send one binary audio frame to the device that owns this call's media. */
  private sendAudioToClaimant(callId: string, op: number, payload: Buffer): boolean {
    const socket = this.claimantSocket(callId)
    if (!socket) return false
    return safeSend((data) => socket.send(data), CallAudioBridge.encode(op, payload))
  }

  private sendToClaimant(callId: string, payload: unknown): void {
    const socket = this.claimantSocket(callId)
    if (!socket) return
    this.send(socket, payload)
  }

  private claimantSocket(callId: string): WebSocket | null {
    const live = this.voices.get(callId)
    const deviceId = live?.deviceId ?? this.claimantDeviceId(callId)
    if (!deviceId) return null
    for (const socket of this.sockets.get(deviceId) ?? []) {
      if (socket.readyState === socket.OPEN) return socket
    }
    return null
  }

  /** The device whose audio claim names this call. */
  private claimantDeviceId(callId: string): string | null {
    for (const [deviceId, claimed] of this.audioClaim) if (claimed === callId) return deviceId
    return null
  }

  private nowMs(): number {
    return this.now()
  }

  private get host(): string {
    return this.opts.host ?? '127.0.0.1'
  }

  private get port(): number {
    return this.opts.port ?? 8787
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────

  start(): Promise<{ port: number }> {
    if (this.http) {
      const addr = this.http.address()
      const bound = typeof addr === 'object' && addr ? addr.port : this.port
      return Promise.resolve({ port: bound })
    }

    if (!isLoopbackHost(this.host) && !this.opts.tls && !this.opts.allowInsecureLan) {
      return Promise.reject(
        new Error(
          `Refusing plaintext CallGatewayServer bind on non-loopback host "${this.host}" without TLS or explicit allowInsecureLan opt-in.`
        )
      )
    }

    const requestListener = (req: IncomingMessage, res: ServerResponse): void => {
      this.handle(req, res).catch((err) => {
        log.error('gateway request failed:', (err as Error).message)
        if (res.writableEnded) return
        if (!res.headersSent) {
          this.json(res, 500, { error: 'internal_error' })
        } else {
          res.end()
        }
      })
    }

    const server: HttpServer | HttpsServer = this.opts.tls
      ? createHttpsServer(this.opts.tls, requestListener)
      : createServer(requestListener)
    this.http = server

    const allowedOrigins = this.opts.allowedOrigins ? new Set(this.opts.allowedOrigins) : null
    const wss = new WebSocketServer({
      server,
      path: '/v1/stream',
      maxPayload: MAX_WS_PAYLOAD_BYTES,
      verifyClient: (info, done) => {
        const origin = typeof info.req.headers.origin === 'string' ? info.req.headers.origin.trim() : ''
        // Native mobile and Node clients omit Origin; reject cross-site browser pages unless explicitly allowlisted.
        if (origin && (!allowedOrigins || !allowedOrigins.has(origin))) {
          log.warn('rejected WebSocket upgrade with disallowed Origin', { origin })
          done(false, 403, 'Forbidden')
          return
        }
        done(true)
      }
    })
    this.wss = wss
    // `ws` attaches an internal listener to the HTTP server that RE-EMITS its
    // 'error' on the wss. Without an error listener here, the re-emit throws,
    // which unwinds the HTTP server's emit('error') before the promise's own
    // once('error', reject) can run — so a port conflict reached the process-wide
    // uncaughtException handler instead of the graceful degradation path.
    wss.on('error', (err) => swallow(err, 'calls.gateway_websocket_error', { host: this.host, port: this.port }))
    wss.on('connection', (socket, req) => this.onSocket(socket, req))

    // Bridge orchestrator transitions onto the live stream. Subscribing here
    // rather than polling means the phone sees a status change in the same tick.
    this.unsubOrchestrator?.()
    this.unsubOrchestrator = this.opts.orchestrator.onStateChange((change) => this.onCallStateChange(change))

    if (this.heartbeatMs > 0) {
      this.heartbeat = setInterval(() => this.sweepSockets(), this.heartbeatMs)
      this.heartbeat.unref?.()
    }

    return new Promise((resolve, reject) => {
      const onError = (err: Error): void => {
        // Tear down every partially initialized resource so a failed listen
        // (e.g. EADDRINUSE) never leaves stale state or leaked timers behind.
        this.unsubOrchestrator?.()
        this.unsubOrchestrator = null
        if (this.heartbeat) {
          clearInterval(this.heartbeat)
          this.heartbeat = null
        }
        if (this.wss === wss) this.wss = null
        try {
          wss.close()
        } catch (closeErr) {
          swallow(closeErr, 'calls.gateway_wss_cleanup', {})
        }
        if (this.http === server) this.http = null
        try {
          server.close()
        } catch (closeErr) {
          swallow(closeErr, 'calls.gateway_http_cleanup', {})
        }
        reject(err)
      }
      server.once('error', onError)
      server.listen(this.port, this.host, () => {
        server.off('error', onError)
        // The ACTUAL bound port, not the configured one. With `port: 0` the OS
        // picks a free port, and resolving with the configured value hands the
        // caller a URL nothing is listening on.
        const address = server.address()
        const bound = typeof address === 'object' && address ? address.port : this.port
        this.boundPort = bound
        const proto = this.opts.tls ? 'https' : 'http'
        log.info(`voice gateway listening on ${proto}://${this.host}:${bound}`)
        logEvent('calls', 'gateway_started', { port: bound })
        resolve({ port: bound })
      })
    })
  }

  /** Ping every open socket; terminate the ones that stopped answering. */
  private sweepSockets(): void {
    const now = this.nowMs()
    for (const set of this.sockets.values()) {
      for (const socket of set) {
        if (socket.readyState !== socket.OPEN) {
          socket.terminate()
          continue
        }
        // A socket is dead ONLY if it failed to answer a ping we actually sent.
        //
        // The previous rule also killed on "silent for longer than
        // PONG_TIMEOUT", measured from `lastSeen`. That can never be satisfied:
        // `lastSeen` only advances when a pong arrives, and we ping once per
        // HEARTBEAT_MS — which is LONGER than PONG_TIMEOUT. So every socket was
        // already stale by the next sweep and was terminated, healthy or not.
        // (With HEARTBEAT 15s / timeout 10s that killed the phone within ~15s of
        // pairing — the app could never hold a connection.)
        //
        // An unanswered ping is the honest liveness test, and it bounds detection
        // at HEARTBEAT_MS + PONG_TIMEOUT_MS rather than being wrong every round.
        const pingedAt = this.pingedAt.get(socket)
        if (pingedAt !== undefined && now - pingedAt > PONG_TIMEOUT_MS) {
          log.warn('a stream socket did not answer a ping; terminating it')
          logEvent('calls', 'socket_unresponsive', {}, 'warn')
          socket.terminate()
          continue
        }
        this.alive.set(socket, false)
        this.lastSeen.set(socket, now)
        this.pingedAt.set(socket, now)
        try {
          socket.ping()
        } catch (err) {
          swallow(err, 'calls.gateway_ping_failed', {})
          socket.terminate()
        }
      }
    }
  }

  async stop(): Promise<void> {
    this.unsubOrchestrator?.()
    this.unsubOrchestrator = null
    this.pairLimiter.dispose()
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
    if (this.pump) clearInterval(this.pump)
    this.pump = null
    for (const callId of [...this.voices.keys()]) this.endVoice(callId)
    for (const set of this.sockets.values()) for (const s of set) s.close()
    this.sockets.clear()
    this.wss?.close()
    this.wss = null
    await new Promise<void>((resolve) => (this.http ? this.http.close(() => resolve()) : resolve()))
    this.http = null
    this.boundPort = null
  }

  // ── pairing ───────────────────────────────────────────────────────────────

  /** Drop expired/used pairing codes so pending entries stay bounded. */
  private prunePairings(now: number): void {
    for (const [key, entry] of this.pairings) {
      if (entry.used || entry.expiresAt < now) this.pairings.delete(key)
    }
    while (this.pairings.size >= 64) {
      const oldest = this.pairings.keys().next().value
      if (oldest === undefined) break
      this.pairings.delete(oldest)
    }
  }

  /**
   * Mint a single-use pairing code. Called from the DESKTOP UI only — it is the
   * authenticated action that authorises a phone, so it must never be reachable
   * over the network.
   */
  createPairingCode(deviceLabel: string, now = this.now()): { code: string; expiresAt: number } {
    this.prunePairings(now)
    const code = randomUUID().replace(/-/g, '')
    this.pairings.set(code, { code, deviceLabel, expiresAt: now + PAIRING_TTL_MS, used: false })
    return { code, expiresAt: now + PAIRING_TTL_MS }
  }

  /**
   * How a phone reaches this gateway, for the desktop's pairing panel.
   *
   * Reports every LAN address rather than guessing one: the phone is given a
   * code, not an address, so the owner must type whichever address is actually
   * reachable from their network — and on a machine with both Wi-Fi and
   * Ethernet there are several. `host` and `port` are included so the UI can
   * state whether it is listening at all, rather than printing an address that
   * a phone cannot connect to.
   */
  address(): { host: string; port: number; urls: string[] } {
    const hosts = lanAddresses()
    const activePort = this.boundPort ?? this.port
    const proto = this.opts.tls ? 'https' : 'http'
    return {
      host: this.host,
      port: activePort,
      urls: hosts.length > 0
        ? hosts.map((h) => `${proto}://${h}:${activePort}`)
        : [`${proto}://localhost:${activePort}`]
    }
  }

  /**
   * Redeem a code exactly once. Returns the device's long-lived credential.
   *
   * The token is only ever returned HERE — the QR code carries the short code,
   * never the credential itself, so a screenshot of the pairing QR does not
   * grant permanent access.
   */
  private redeemPairing(
    code: string,
    rawPlatform?: unknown,
    now = this.now()
  ): { deviceId: string; token: string } | null {
    this.prunePairings(now)
    const pending = this.pairings.get(code)
    if (!pending || pending.used || pending.expiresAt < now) return null
    pending.used = true
    this.pairings.delete(code)
    const deviceId = `dev_${randomUUID().slice(0, 12)}`
    const token = randomBytes(32).toString('base64url')
    const platform = normalizeDevicePlatform(rawPlatform)
    this.devices.set(deviceId, { deviceId, token: this.hashTokenSalted(token), label: pending.deviceLabel })
    // A pairing that lives only in this process is a pairing that ends at the
    // next restart: the phone's credential silently stops working and the owner
    // has to scan the QR again. The HASH is what is persisted, so the file on
    // disk is not itself a credential.
    this.persistDevices()
    // ALSO register the row in the call repository: the orchestrator's device
    // picker reads from SQLite, not from this map. Without this, a phone that
    // paired but never completed push-token registration would authenticate
    // fine yet be invisible to `pickDevice` — paired but uncallable.
    this.opts.repo.upsertDevice({
      deviceId,
      label: pending.deviceLabel,
      platform,
      pushToken: null,
      pushTokenAt: null,
      revokedAt: null,
      createdAt: now,
      lastSeenAt: now
    })
    logEvent('calls', 'device_paired', { deviceId, label: pending.deviceLabel, platform })
    return { deviceId, token }
  }

  /**
   * Reload paired devices from disk.
   *
   * Best-effort by design: an unreadable or corrupt file must not stop the
   * gateway from serving the phones it already knows about in this process, so a
   * failure is logged and the (empty) in-memory map is used.
   */
  private loadDevices(): void {
    try {
      if (!existsSync(this.deviceStorePath)) return
      const raw = JSON.parse(readFileSync(this.deviceStorePath, 'utf8')) as unknown
      if (!Array.isArray(raw)) return
      for (const entry of raw) {
        const e = entry as { deviceId?: unknown; token?: unknown; label?: unknown }
        const deviceId = typeof e.deviceId === 'string' ? e.deviceId : ''
        const token = typeof e.token === 'string' ? e.token : ''
        if (!deviceId || !token) continue
        // A device revoked while the gateway was DOWN must stay revoked. The
        // database is the authority on that, not this file.
        if (this.opts.repo.getDevice(deviceId)?.revokedAt) {
          log.warn(`dropping persisted credential for revoked device ${deviceId}`)
          continue
        }
        this.devices.set(deviceId, {
          deviceId,
          token,
          ...(typeof e.label === 'string' ? { label: e.label } : {})
        })
      }
      if (this.devices.size) log.info(`restored ${this.devices.size} paired device(s) from ${this.deviceStorePath}`)
    } catch (err) {
      log.warn('could not read the paired-device store:', (err as Error).message)
    }
  }

  /**
   * Write the credential store atomically.
   *
   * Write-to-temp-then-rename, because a crash mid-write otherwise leaves a
   * truncated file that unpairs every phone on the NEXT start — the exact failure
   * this store exists to prevent.
   */
  private persistDevices(): void {
    const tmp = `${this.deviceStorePath}.${process.pid}.${randomUUID()}.tmp`
    try {
      mkdirSync(dirname(this.deviceStorePath), { recursive: true })
      const payload = JSON.stringify(
        [...this.devices.values()].map((d) => ({ deviceId: d.deviceId, token: d.token, label: d.label })),
        null,
        2
      )
      const fd = openSync(tmp, 'w', 0o600)
      try {
        writeSync(fd, payload, undefined, 'utf8')
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(tmp, this.deviceStorePath)
    } catch (err) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp)
      } catch (unlinkErr) {
        swallow(unlinkErr, 'calls.gateway_tmp_unlink', {})
      }
      // Pairing still succeeded in memory; losing the file only costs a re-pair
      // after a restart, which is far better than failing the pairing outright.
      log.warn('could not persist the paired-device store:', (err as Error).message)
    }
  }

  /** Salted per-device HMAC-SHA256 credential hash (`v2:<saltHex>:<macHex>`). */
  private hashTokenSalted(token: string, saltHex = randomBytes(16).toString('hex')): string {
    const mac = createHmac('sha256', Buffer.from(saltHex, 'hex')).update(token).digest('hex')
    return `v2:${saltHex}:${mac}`
  }

  private hashLegacy(token: string): string {
    return createHash('sha256').update(token).digest('hex')
  }

  /** Constant-time compare so a wrong token cannot be narrowed byte by byte. */
  private authMatches(deviceId: string, token: string): boolean {
    const device = this.devices.get(deviceId)
    if (!device || !token) return false
    const stored = device.token
    if (stored.startsWith('v2:')) {
      const parts = stored.split(':')
      const saltHex = parts[1]
      const expectedHex = parts[2]
      if (!saltHex || !expectedHex) return false
      const actualHex = createHmac('sha256', Buffer.from(saltHex, 'hex')).update(token).digest('hex')
      const a = Buffer.from(expectedHex, 'utf8')
      const b = Buffer.from(actualHex, 'utf8')
      return a.length === b.length && timingSafeEqual(a, b)
    }
    // Backwards compatibility for legacy unsalted SHA-256 device store entries.
    const a = Buffer.from(stored, 'utf8')
    const b = Buffer.from(this.hashLegacy(token), 'utf8')
    return a.length === b.length && timingSafeEqual(a, b)
  }

  revokeDevice(deviceId: string): void {
    this.devices.delete(deviceId)
    this.persistDevices()
    this.dropDeviceSockets(deviceId)
    this.cursors.delete(deviceId)
    logEvent('calls', 'device_revoked', { deviceId })
  }

  /** Close every socket a device holds, ending any call it was carrying. */
  private dropDeviceSockets(deviceId: string, code = 4001, reason = 'revoked'): void {
    for (const socket of this.sockets.get(deviceId) ?? []) socket.close(code, reason)
    this.sockets.delete(deviceId)
    const callId = this.audioClaim.get(deviceId)
    if (!callId) return
    this.audioClaim.delete(deviceId)
    this.endVoice(callId)
    this.audio.close(callId)
    const call = this.opts.repo.getCall(callId)
    if (call && (call.status === 'active' || call.status === 'connecting')) {
      void Promise.resolve(this.opts.orchestrator.onMediaLost(callId, 'The phone disconnected.')).catch((err) =>
        swallow(err, 'calls.gateway_media_lost_failed', { callId })
      )
    }
  }

  // ── HTTP ──────────────────────────────────────────────────────────────────

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = parseRequestUrl(req.url)
    const path = url.pathname
    const method = req.method ?? 'GET'

    // Native mobile clients do not require cross-origin browser access. Reject
    // CORS preflight grants (no wildcard Access-Control-Allow-Origin) so LAN
    // web pages cannot silently probe or brute-force this gateway.
    if (method === 'OPTIONS') {
      res.writeHead(204, this.responseHeaders())
      res.end()
      return
    }

    // ── unauthenticated: pairing only (rate-limited per normalized remote IP) ──
    if (method === 'POST' && path === '/v1/devices/pair') {
      const ip = normalizeRemoteIp(req.socket.remoteAddress)
      if (!this.pairLimiter.check(`pair:${ip}`, 10, 60_000)) {
        return this.json(res, 429, { error: 'rate_limited' })
      }
      const body = await this.body(req)
      if (!body) return this.json(res, 413, { error: 'body_too_large' })
      const result = this.redeemPairing(String(body.code ?? ''), body.platform)
      if (!result) return this.json(res, 401, { error: 'pairing_code_invalid_or_used' })
      return this.json(res, 200, result)
    }

    if (method === 'GET' && path === '/v1/health') {
      return this.json(res, 200, { ok: true, devices: this.devices.size })
    }

    // Everything below requires a device credential.
    const deviceId = this.header(req, 'x-codexa-device')
    const token = this.header(req, 'authorization').replace(/^Bearer\s+/i, '')
    if (!deviceId || !this.authMatches(deviceId, token)) {
      return this.json(res, 401, { error: 'unauthorized' })
    }

    if (method === 'GET' && path === '/v1/me/workspaces') {
      return this.json(res, 200, { workspaces: this.opts.directory.workspaces() })
    }

    // The owner's conversations, newest first. This is what lets a phone call
    // INTO a session it was already using, instead of always starting a blank
    // one — the difference between "call my agent" and "continue where I left
    // off, out loud". Subagent runs are excluded by the session store itself.
    if (method === 'GET' && path === '/v1/me/sessions') {
      const rawLimit = Number(url.searchParams.get('limit'))
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 200) : 50
      return this.json(res, 200, { sessions: this.opts.sessions?.list(limit) ?? [] })
    }

    // Revoke this device, or any device the owner names. A revoked device loses
    // access immediately AND its live sockets are closed, so a phone that is
    // currently streaming call state stops receiving it at once.
    const revoke = /^\/v1\/devices\/([^/]+)$/.exec(path)
    if (revoke && method === 'DELETE' && revoke[1]) {
      const target = revoke[1]
      // A device may always revoke ITSELF; revoking another requires the owner,
      // which in this single-user build is the same credential.
      if (target !== deviceId && !this.opts.isOwner) {
        return this.json(res, 403, { error: 'cannot_revoke_another_device' })
      }
      if (!this.devices.has(target)) return this.json(res, 404, { error: 'unknown_device' })
      this.revokeDevice(target)
      return this.json(res, 200, { revoked: target })
    }

    // Push-token refresh: Firebase rotates registration tokens, so the app calls
    // this whenever it receives a new one rather than being re-paired.
    if (method === 'POST' && path === '/v1/devices/register') {
      const body = (await this.body(req)) as { pushToken?: unknown; platform?: unknown } | null
      if (!body) return this.json(res, 413, { error: 'body_too_large' })
      const token = typeof body.pushToken === 'string' ? body.pushToken.trim() : ''
      if (!token) return this.json(res, 400, { error: 'push_token_required' })
      const platform = typeof body.platform === 'string' && body.platform ? body.platform : 'android'
      // The device keeps its identity; only its delivery credential rotates.
      this.opts.repo.upsertDevice({
        deviceId,
        label: this.opts.repo.getDevice(deviceId)?.label ?? deviceId,
        platform,
        pushToken: token,
        pushTokenAt: this.nowMs(),
        revokedAt: null,
        createdAt: this.opts.repo.getDevice(deviceId)?.createdAt ?? this.nowMs(),
        lastSeenAt: this.nowMs()
      })
      logEvent('calls', 'push_token_refreshed', { deviceId })
      return this.json(res, 200, { deviceId, pushTokenAt: this.nowMs() })
    }

    const agents = /^\/v1\/workspaces\/([^/]+)\/agents$/.exec(path)
    if (method === 'GET' && agents && agents[1]) {
      const ws = agents[1]
      if (!isWorkspaceId(ws)) return this.json(res, 404, { error: 'unknown_workspace' })
      return this.json(res, 200, { agents: this.opts.directory.listAgents(ws) })
    }

    if (method === 'POST' && path === '/v1/calls') {
      return this.createCall(req, res)
    }

    const callMatch = /^\/v1\/calls\/([^/]+)(\/[a-z]+)?$/.exec(path)
    if (callMatch && callMatch[1]) {
      const callId = callMatch[1]
      const action = callMatch[2]?.slice(1)
      const call = this.opts.repo.getCall(callId)
      // A call that does not exist is 404, not 403 — and a call belonging to a
      // workspace this device may not see is 404 too, so the endpoint cannot be
      // used to probe which calls exist.
      if (!call || !this.deviceMaySee(call)) return this.json(res, 404, { error: 'unknown_call' })

      if (!action && method === 'GET') return this.json(res, 200, { call: this.publicCall(call) })
      if (method === 'POST' && action) return this.callAction(action, call, req, res)
    }

    if (method === 'GET' && path === '/v1/calls') {
      const list = this.opts.repo
        .listCalls(50)
        .filter((c) => this.deviceMaySee(c))
        .map((c) => this.publicCall(c))
      return this.json(res, 200, { calls: list })
    }

    return this.json(res, 404, { error: 'not_found' })
  }

  private async createCall(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await this.body(req))
    if (!body) return this.json(res, 413, { error: 'body_too_large' })
    const workspace = String(body.workspaceId ?? '')
    if (!isWorkspaceId(workspace)) return this.json(res, 400, { error: 'unknown_workspace' })

    const agentId = String(body.agentId ?? '')
    // §12: an agentId is a RESOURCE IDENTIFIER, not an authorisation credential.
    // Resolution happens in the orchestrator against the directory, so naming
    // another workspace's agent yields a 404-ish denial rather than a call.
    const result = await this.opts.orchestrator.requestCall({
      direction: 'user_to_agent',
      workspace,
      agentId,
      ...(typeof body.taskId === 'string' ? { taskId: body.taskId } : {}),
      // Call INTO an existing conversation when the owner picked one on their
      // phone. Absent ⇒ the agent starts a fresh session, which stays the
      // default so an older client is unaffected.
      ...(typeof body.sessionId === 'string' && body.sessionId
        ? { sessionId: body.sessionId }
        : {}),
      summary: typeof body.purpose === 'string' ? body.purpose : 'User-initiated call',
      // The client's idempotency key IS the correlation id, so a retry after a
      // dropped connection returns the original call instead of a second ring.
      correlationId: typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined,
      callerIdentity: 'owner'
    })
    if (!result.ok) return this.json(res, 400, { error: result.reason, message: result.message })
    return this.json(res, 201, { call: this.publicCall(result.call) })
  }

  private async callAction(action: string, call: CallRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const orch = this.opts.orchestrator
    // Every mutating action is idempotent by construction: the orchestrator
    // returns the existing record when the call is already in a terminal state,
    // so a retried `answer` cannot revive a call the owner already declined.
    if (action === 'answer') {
      const answered = await orch.onAnswered(call.callId)
      // Publish the transition: a phone must learn the call went live without
      // polling, and `broadcast` is the only path that does that. It is also
      // what the replay buffer records, so a device that resumes later sees the
      // same transition in the same order as one that was connected.
      if (answered) this.broadcast(answered)
      return this.json(res, 200, { call: this.publicCall(answered ?? call) })
    }
    if (action === 'decline') return this.json(res, 200, { call: this.publicCall((await orch.onRejected(call.callId)) ?? call) })
    if (action === 'end') return this.json(res, 200, { call: this.publicCall((await orch.cancel(call.callId)) ?? call) })
    if (action === 'resume') return this.json(res, 200, { call: this.publicCall(call) })
    // The owner's EXPLICIT decision, recorded mid- or post-call. Stored as a
    // `decision` transcript row — the only register ever read back as an
    // instruction — and delivered to the originating task when the call ends.
    // A decision on a terminal call is still recorded (the owner may confirm
    // after hanging up); it is delivered on the NEXT completion only when one
    // happens, otherwise it stays in history.
    if (action === 'decision') {
      const body = await this.body(req)
      if (!body) return this.json(res, 413, { error: 'body_too_large' })
      const text = typeof body.text === 'string' ? body.text : ''
      const ok = orch.recordDecision(call.callId, text)
      if (!ok) return this.json(res, 400, { error: 'decision_not_recorded' })
      return this.json(res, 200, { call: this.publicCall(call), decisions: orch.decisions(call.callId).map((d) => d.text) })
    }
    return this.json(res, 404, { error: 'unknown_action' })
  }

  /**
   * Workspace scoping for a device.
   *
   * The owner is currently a single-user desktop, so every paired device can see
   * the owner's workspaces — but the CHECK lives here, in one place, so adding
   * per-device workspace grants later is a change to this predicate rather than
   * an audit of every endpoint.
   */
  private deviceMaySee(call: CallRecord): boolean {
    return WORKSPACE_IDS.includes(call.workspace as WorkspaceId)
  }

  /** The same check, for a replay frame that carries a workspace rather than a call. */
  private deviceMaySeeWorkspace(workspace: string): boolean {
    return WORKSPACE_IDS.includes(workspace as WorkspaceId)
  }

  /**
   * The device-facing projection. Never includes internal `detail`.
   *
   * Truthfulness fields (`agentSpeaking` / `reconnecting` / `finished`) carry
   * the OBSERVED state only — see `toCallUiState` in `@shared/callModel` for
   * the contract they fulfil (`codexa-android/SNAPSHOT_MAPPING.md` maps every
   * field to the Android `CallUiState.Live`):
   *   • `agentSpeaking` is true only while this call's live voice session is
   *     observably in its `speaking` phase. Silence about who has the floor is
   *     honest; claiming speech when nothing plays is invention.
   *   • `reconnecting` is true only for `connecting` — the one state where
   *     media is pending but recoverable. Media loss elsewhere ENDS the call
   *     (`onMediaLost`), so there is nothing to "reconnect" and the flag stays
   *     false rather than implying recovery is in progress.
   *   • `finished` is true exactly for terminal statuses, so the phone stops
   *     showing the call as live.
   *
   * Unknown-status rule: a stored status this build does not recognise (a newer
   * build wrote it, or a restored row from an upgrade) is projected VERBATIM —
   * never coerced into a known status. The phone's `fromWire` returns null for
   * it and folds to `CallUiState.Unknown`, which forces a snapshot re-fetch
   * instead of rendering the live conversation as Idle. Coercing here would
   * make a live call vanish.
   *
   * Additive only: every previously-projected field is unchanged, so older
   * clients (which ignore unknown JSON keys) keep working.
   */
  private publicCall(call: CallRecord): Record<string, unknown> {
    const live = this.voices.get(call.callId)
    const agentSpeaking = live?.session.currentPhase() === 'speaking'
    const statusKnown = isCallStatus(call.status)
    return {
      callId: call.callId,
      correlationId: call.correlationId,
      workspaceId: call.workspace,
      agentId: call.agentId,
      taskId: call.taskId,
      direction: call.direction,
      status: call.status,
      // Echo the verbatim status for an unrecognised row so the Unknown path
      // above is provable from the payload itself, not just from absence.
      ...(!statusKnown ? { rawStatus: String(call.status) } : {}),
      agentSpeaking,
      reconnecting: call.status === 'connecting',
      finished: isTerminalStatus(call.status),
      endReason: call.endReason,
      purpose: call.purpose,
      priority: call.requestedPriority,
      createdAt: call.createdAt,
      answeredAt: call.answeredAt,
      endedAt: call.endedAt
    }
  }

  // ── WebSocket ─────────────────────────────────────────────────────────────

  private onSocket(socket: WebSocket, req: IncomingMessage): void {
    // Parse with fixed dummy base so a malformed Host header can never crash the upgrade handler.
    parseRequestUrl(req.url)
    // Authenticate strictly via request headers — never accept long-lived bearer
    // credentials in URL query strings where proxies/logs can expose them.
    const deviceId = this.header(req, 'x-codexa-device').trim()
    const token = this.header(req, 'authorization').replace(/^Bearer\s+/i, '').trim()
    if (!deviceId || !token || !this.authMatches(deviceId, token)) {
      socket.close(4001, 'unauthorized')
      return
    }
    const set = this.sockets.get(deviceId) ?? new Set<WebSocket>()
    set.add(socket)
    this.sockets.set(deviceId, set)
    // A fresh socket starts ALIVE: the sweep must not terminate one before it
    // has had a chance to answer its first ping.
    this.alive.set(socket, true)
    this.lastSeen.set(socket, this.nowMs())
    // No ping is outstanding yet. Until the sweep sends one, the silence rule
    // must not apply — that is what killed healthy sockets on their first sweep.
    this.pingedAt.set(socket, undefined)
    socket.on('pong', () => {
      this.alive.set(socket, true)
      this.lastSeen.set(socket, this.nowMs())
      // The ping we were waiting on is answered: no longer outstanding, so the
      // next sweep judges this socket by its NEXT ping rather than by this one.
      this.pingedAt.set(socket, undefined)
    })

    socket.on('message', (raw: Buffer | string, isBinary: boolean) => {
      // AUDIO arrives as BINARY frames with an opcode byte; JSON control
      // messages arrive as text. Mixing them on one socket would mean base64
      // for audio, which inflates 24 kHz PCM by ~33% before it even leaves the
      // phone — and a stalled peer then buffers megabytes.
      if (isBinary && Buffer.isBuffer(raw)) {
        const frame = CallAudioBridge.decode(raw)
        if (!frame || !this.deviceMaySpeak(deviceId)) return
        const callId = this.audioClaim.get(deviceId)
        if (!callId) return
        if (frame.op === FrameOp.Mic) this.audio.acceptMic(callId, deviceId, frame.payload)
        return
      }
      try {
        const msg = JSON.parse(String(raw)) as { type?: string; seq?: number; callId?: string }
        // Snapshot-and-resume: the phone reports the last sequence it saw, and
        // gets anything newer. It never assumes the socket delivered everything
        // while it was asleep (§10).
        if (msg.type === 'ack' && typeof msg.seq === 'number') this.cursors.set(deviceId, msg.seq)
        if (msg.type === 'claim' && typeof msg.callId === 'string') {
          // The device asserts it owns this call. Verified against real state
          // before it may send audio, so a stale client cannot claim a call that
          // has already been answered by someone else.
          const call = this.opts.repo.getCall(msg.callId)
          if (call && call.deviceId === deviceId && (call.status === 'active' || call.status === 'connecting')) {
            this.audio.claim(call.callId, deviceId)
            this.audioClaim.set(deviceId, call.callId)
            // The claim is the first moment a socket exists to carry audio, so
            // this is where the conversation is built. Starting it earlier had
            // no transport; starting it later dropped the opening seconds.
            this.startVoice(call.callId, deviceId)
          }
        }
        if (msg.type === 'resume') {
          const since = this.cursors.get(deviceId) ?? 0
          // A REAL resume, not a re-listing. The device reports the last sequence
          // it durably saw and receives only what is NEWER, in order, carrying
          // those sequences — so it can resume again from wherever it stopped.
          //
          // If its cursor predates the retained buffer the gap cannot be filled
          // honestly, so the buffer is discarded and a fresh SNAPSHOT is sent
          // instead: a silent hole in a call's history is worse than a full
          // resync the device can see it took.
          const oldest = this.replayBuffer[0]?.seq ?? 0
          if (since > 0 && since + 1 < oldest) {
            this.send(socket, { type: 'snapshot', reason: 'cursor_expired', calls: this.visibleCalls() })
            return
          }
          let lastDelivered = since
          let failed = false
          for (const frame of this.replayBuffer) {
            if (frame.seq <= since) continue
            if (!this.deviceMaySeeWorkspace(frame.workspace)) continue
            if (socket.readyState !== socket.OPEN) {
              failed = true
              break
            }
            const ok = safeSend((data) => socket.send(data), frame.payload)
            if (!ok) {
              failed = true
              break
            }
            lastDelivered = frame.seq
          }
          this.cursors.set(deviceId, failed ? lastDelivered : this.seq)
          if (!failed) {
            this.send(socket, { type: 'resumed', since, now: this.seq })
          }
        }
      } catch (err) {
        swallow(err, 'calls.gateway_malformed_ws_frame', { deviceId }, 'debug')
      }
    })
    socket.on('close', () => {
      set.delete(socket)
      if (set.size > 0) return
      this.sockets.delete(deviceId)
      const callId = this.audioClaim.get(deviceId)
      if (!callId) return
      this.audioClaim.delete(deviceId)
      // A socket that closed while carrying a call IS the media disappearing.
      // Without this the claim and the audio queue are cleared but the call row
      // stays `active` forever: the owner sees a live call with nobody on it, the
      // concurrency limiter holds the line, and the next call queues behind a
      // conversation that ended hours ago. `terminate()` from the heartbeat lands
      // here too, so half-open TCP ends the call exactly once, by this one path.
      this.endVoice(callId)
      this.audio.close(callId)
      const call = this.opts.repo.getCall(callId)
      if (call && (call.status === 'active' || call.status === 'connecting')) {
        logMedia(callId, 'audio_failed', 'socket_closed')
        void Promise.resolve(this.opts.orchestrator.onMediaLost(callId, 'The phone disconnected.')).catch((err) =>
          swallow(err, 'calls.gateway_media_lost_failed', { callId })
        )
      }
    })
    socket.on('error', (err) => swallow(err, 'calls.gateway_socket_error', {}))

    this.send(socket, { type: 'connected', deviceId })
  }

  /**
   * Publish one state change as a SEQUENCE NUMBERED event.
   *
   * Every transition gets the next sequence and is retained, so `resume` can
   * replay exactly what a device missed. The cursor is the device's own high-water
   * mark: it advances only on an explicit `ack` from that device, because the
   * gateway cannot know whether a `send` actually reached the phone — assuming
   * it did is exactly the bug that made `resume` replay nothing after a gap.
   */
  private broadcast(change: { callId: string; correlationId: string; status: CallRecord['status'] }): void {
    const call = this.opts.repo.getCall(change.callId)
    if (!call) return
    const seq = ++this.seq
    const payload = JSON.stringify({ type: 'call.state_changed', seq, ...this.publicCall(call) })
    this.replayBuffer.push({ seq, workspace: call.workspace, payload })
    while (this.replayBuffer.length > REPLAY_BUFFER) this.replayBuffer.shift()
    for (const set of this.sockets.values()) {
      if (!this.deviceMaySee(call)) continue
      // The SAME bytes the replay buffer holds, so a device that receives this
      // live and one that receives it after a resume cannot disagree.
      for (const socket of set) if (socket.readyState === socket.OPEN) socket.send(payload)
    }
  }

  /** The device-facing call list, for a full resync. */
  private visibleCalls(): Array<Record<string, unknown>> {
    return this.opts.repo
      .listCalls(50)
      .filter((c) => this.deviceMaySee(c))
      .map((c) => this.publicCall(c))
  }

  private send(socket: WebSocket, payload: unknown): void {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(payload))
  }

  /**
   * Push an arbitrary frame to a paired device's OPEN sockets.
   *
   * The delivery port's ring path. Returns true when at least one socket
   * accepted the frame — "no socket open" is a distinct, expected outcome
   * (the phone is offline), not an error.
   */
  sendToDevice(deviceId: string, payload: unknown): boolean {
    const raw = JSON.stringify(payload)
    let reached = false
    for (const socket of this.sockets.get(deviceId) ?? []) {
      try {
        if (socket.readyState === socket.OPEN) {
          socket.send(raw)
          reached = true
        }
      } catch (err) {
        swallow(err, 'calls.push_to_device_failed', { deviceId })
      }
    }
    return reached
  }

  /** Every device id with at least one socket in the map, open or dead. */
  connectedDeviceIds(): readonly string[] {
    return [...this.sockets.keys()]
  }

  // ── plumbing ──────────────────────────────────────────────────────────────

  private responseHeaders(): Record<string, string> {
    return {
      ...JSON_HEADERS,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff'
    }
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    if (res.writableEnded) return
    const payload = JSON.stringify(body)
    if (!res.headersSent) {
      res.writeHead(status, { ...this.responseHeaders(), 'content-length': Buffer.byteLength(payload) })
    }
    res.end(payload)
  }

  private header(req: IncomingMessage, name: string): string {
    const value = req.headers[name]
    return Array.isArray(value) ? (value[0] ?? '') : (value ?? '')
  }

  private async body(req: IncomingMessage): Promise<Record<string, unknown> | null> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      const buf = chunk as Buffer
      size += buf.length
      if (size > MAX_BODY_BYTES) return null
      chunks.push(buf)
    }
    const raw = Buffer.concat(chunks).toString('utf8')
    if (!raw) return {}
    try {
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      const clean: Record<string, unknown> = Object.create(null) as Record<string, unknown>
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
        clean[k] = v
      }
      return clean
    } catch (err) {
      swallow(err, 'calls.gateway_invalid_json_body', {}, 'debug')
      return {}
    }
  }
}

/** Normalize a pairing device platform string to a supported value. */
export function normalizeDevicePlatform(raw: unknown): 'android' | 'ios' | 'desktop' {
  if (typeof raw !== 'string') return 'android'
  const lower = raw.trim().toLowerCase()
  if (lower === 'ios' || lower === 'iphone' || lower === 'ipad') return 'ios'
  if (lower === 'desktop' || lower === 'linux' || lower === 'macos' || lower === 'darwin' || lower === 'win32') {
    return 'desktop'
  }
  return 'android'
}

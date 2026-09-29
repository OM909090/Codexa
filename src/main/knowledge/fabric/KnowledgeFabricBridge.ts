import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { createLogger } from '@shared/logger'
import type { ChatMessage, ChatRole } from '@shared/types'
import type { IEmbeddingService, IKnowledgeFabricBridge, IProviderService } from '../../contracts'

const log = createLogger('kg:bridge')

/** Max request body accepted (LightRAG bounds its own to ~50 MiB on inserts). */
const MAX_BODY_BYTES = 16 * 1024 * 1024
/** Concurrent LLM calls the bridge forwards to the provider. LightRAG is also
 *  configured for one (MAX_ASYNC), this is the belt to that pair of braces. */
const MAX_CONCURRENT_CHAT = 1

/** Persisted bridge endpoint so a LightRAG sidecar that outlived a crashed
 *  Codexa (it keeps the env it was spawned with) still reaches a live bridge. */
interface BridgeState {
  port: number
  token: string
}

/**
 * KNOWLEDGE FABRIC BRIDGE — a tiny LOOPBACK, OpenAI-compatible HTTP server that
 * lets the LightRAG sidecar use Codexa's OWN brains instead of a separate stack:
 *
 *   POST /v1/chat/completions  →  ProviderService.stream(...)   (your connected LLM)
 *   POST /v1/embeddings        →  EmbeddingService.embed(...)   (the LOCAL bge-small)
 *   GET  /health               →  liveness
 *
 * BACKGROUND WORK: every request here is graph extraction / indexing for a
 * backfill, so it runs at `background` priority — the provider only gives it a
 * slot while one stays free for the owner's chats, the local embedder serves it
 * after any interactive query, and extraction runs at LOW reasoning effort (it is
 * structured entity extraction, not a hard problem; `high` just made each call
 * minutes long and tripped LightRAG's 480 s worker timeout).
 *
 * STABLE ENDPOINT: the port + token are persisted (0600) and reused, so a
 * LightRAG server left running by a crashed Codexa — which still carries the env
 * it was spawned with — keeps working instead of failing every extraction with
 * "Connection error".
 *
 * SECURITY: bound to 127.0.0.1 ONLY and gated by a random bearer token handed
 * exclusively to the child sidecar via its env. It proxies the (possibly paid)
 * provider, so the token is what stops any other local process from spending
 * against it; requests without it get 401.
 */
export class KnowledgeFabricBridge implements IKnowledgeFabricBridge {
  private server: Server | null = null
  private token = ''
  private baseUrl = ''
  private startPromise: Promise<{ baseUrl: string; token: string } | null> | null = null
  private activeChats = 0
  private readonly chatWaiters: Array<() => void> = []

  constructor(
    private readonly provider: IProviderService,
    private readonly embeddings: IEmbeddingService | null,
    /** Where the endpoint is persisted (null ⇒ ephemeral, e.g. in tests). */
    private readonly stateFile: string | null = null
  ) {}

  async ensureStarted(): Promise<{ baseUrl: string; token: string } | null> {
    if (this.server && this.baseUrl && this.token) return { baseUrl: this.baseUrl, token: this.token }
    if (!this.startPromise) this.startPromise = this.startServer().finally(() => (this.startPromise = null))
    return this.startPromise
  }

  private async startServer(): Promise<{ baseUrl: string; token: string } | null> {
    const saved = this.loadState()
    if (saved) {
      const up = await this.listen(saved.port, saved.token)
      if (up) return up
      log.debug('persisted bridge port unavailable; using a fresh one', { port: saved.port })
    }
    const fresh = await this.listen(0, randomBytes(24).toString('hex'))
    if (fresh) {
      const port = Number(new URL(fresh.baseUrl).port)
      this.saveState({ port, token: fresh.token })
    }
    return fresh
  }

  private listen(port: number, token: string): Promise<{ baseUrl: string; token: string } | null> {
    return new Promise((resolve) => {
      let settled = false
      const finish = (v: { baseUrl: string; token: string } | null): void => {
        if (settled) return
        settled = true
        resolve(v)
      }
      try {
        const server = createServer((req, res) => void this.handle(req, res))
        server.on('error', (err) => {
          if (!this.server) {
            try {
              server.close()
            } catch {
              /* never listened */
            }
            finish(null)
            return
          }
          log.warn('knowledge fabric bridge server error', err)
        })
        // Loopback only — never a routable interface.
        server.listen(port, '127.0.0.1', () => {
          const addr = server.address()
          const bound = typeof addr === 'object' && addr ? addr.port : 0
          if (!bound) {
            finish(null)
            return
          }
          this.server = server
          this.token = token
          this.baseUrl = `http://127.0.0.1:${bound}/v1`
          log.info('knowledge fabric bridge listening', { baseUrl: this.baseUrl })
          finish({ baseUrl: this.baseUrl, token: this.token })
        })
      } catch (err) {
        log.warn('knowledge fabric bridge failed to start', err)
        finish(null)
      }
    })
  }

  private loadState(): BridgeState | null {
    if (!this.stateFile) return null
    try {
      if (!existsSync(this.stateFile)) return null
      const parsed = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Partial<BridgeState>
      if (
        typeof parsed.port === 'number' &&
        Number.isInteger(parsed.port) &&
        parsed.port > 1024 &&
        parsed.port < 65536 &&
        typeof parsed.token === 'string' &&
        /^[0-9a-f]{32,128}$/.test(parsed.token)
      ) {
        return { port: parsed.port, token: parsed.token }
      }
    } catch (err) {
      log.debug('bridge state unreadable; starting fresh', err)
    }
    return null
  }

  private saveState(state: BridgeState): void {
    if (!this.stateFile) return
    try {
      mkdirSync(dirname(this.stateFile), { recursive: true })
      const tmp = `${this.stateFile}.tmp`
      writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 })
      renameSync(tmp, this.stateFile)
      chmodSync(this.stateFile, 0o600)
    } catch (err) {
      log.debug('bridge state not persisted', err)
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = req.url ?? ''
      if (req.method === 'GET' && url.startsWith('/health')) return sendJson(res, 200, { status: 'ok' })
      if (!this.authorized(req)) return sendJson(res, 401, { error: { message: 'unauthorized' } })
      if (req.method !== 'POST') return sendJson(res, 405, { error: { message: 'method not allowed' } })
      const body = await readJsonBody(req)
      if (url.startsWith('/v1/chat/completions')) return await this.chat(body, res)
      if (url.startsWith('/v1/embeddings')) return await this.embed(body, res)
      return sendJson(res, 404, { error: { message: 'not found' } })
    } catch (err) {
      log.warn('knowledge fabric bridge request failed', err instanceof Error ? err.message : String(err))
      if (!res.headersSent) sendJson(res, 500, { error: { message: 'internal error' } })
    }
  }

  private authorized(req: IncomingMessage): boolean {
    const header = String(req.headers['authorization'] ?? '')
    const m = /^Bearer\s+(.+)$/i.exec(header)
    const presented = m?.[1]?.trim()
    if (!presented || !this.token) return false
    return safeEqual(presented, this.token)
  }

  private async acquireChat(signal: AbortSignal): Promise<boolean> {
    if (this.activeChats < MAX_CONCURRENT_CHAT) {
      this.activeChats++
      return true
    }
    await new Promise<void>((resolve) => {
      const wake = (): void => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = (): void => {
        const i = this.chatWaiters.indexOf(wake)
        if (i >= 0) this.chatWaiters.splice(i, 1)
        resolve()
      }
      this.chatWaiters.push(wake)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    if (signal.aborted) return false
    this.activeChats++
    return true
  }

  private releaseChat(): void {
    this.activeChats = Math.max(0, this.activeChats - 1)
    this.chatWaiters.shift()?.()
  }

  /** /v1/chat/completions → accumulate Codexa's provider stream into one reply. */
  private async chat(body: Record<string, unknown>, res: ServerResponse): Promise<void> {
    const rawMsgs = Array.isArray(body.messages) ? (body.messages as unknown[]) : []
    const messages: ChatMessage[] = rawMsgs.map(toChatMessage).filter((m) => m.content.length > 0)
    if (messages.length === 0) return sendJson(res, 400, { error: { message: 'no messages' } })

    const ctl = new AbortController()
    res.on('close', () => {
      if (!res.writableEnded) ctl.abort()
    })
    if (!(await this.acquireChat(ctl.signal))) return
    let text = ''
    let inputTokens = 0
    let outputTokens = 0
    let errored: string | null = null
    try {
      for await (const ev of this.provider.stream(messages, [], ctl.signal, {
        priority: 'background',
        reasoningEffort: 'low'
      })) {
        if (ev.type === 'text' && ev.text) text += ev.text
        else if (ev.type === 'usage' && ev.usage) {
          inputTokens = ev.usage.inputTokens
          outputTokens = ev.usage.outputTokens
        } else if (ev.type === 'error') {
          errored = ev.message ?? 'provider error'
          break
        }
      }
    } catch (err) {
      errored = err instanceof Error ? err.message : String(err)
    } finally {
      this.releaseChat()
    }
    if (ctl.signal.aborted) return
    // Only fail the request when there is NO usable text — a late error after a
    // full reply shouldn't discard the answer LightRAG asked for.
    if (errored && !text) return sendJson(res, 502, { error: { message: errored } })
    const model =
      this.provider.activeModelInfo?.()?.id ?? (typeof body.model === 'string' ? (body.model as string) : 'codexa')
    return sendJson(res, 200, {
      id: `chatcmpl-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens
      }
    })
  }

  /** /v1/embeddings → Codexa's LOCAL embedder (bge-small, 384-dim), background priority. */
  private async embed(body: Record<string, unknown>, res: ServerResponse): Promise<void> {
    if (!this.embeddings || !this.embeddings.enabled()) {
      return sendJson(res, 503, { error: { message: 'local embeddings unavailable' } })
    }
    const raw = body.input
    const inputs: string[] = Array.isArray(raw)
      ? raw.map((x) => String(x))
      : typeof raw === 'string'
        ? [raw]
        : []
    if (inputs.length === 0) return sendJson(res, 400, { error: { message: 'no input' } })
    const ctl = new AbortController()
    res.on('close', () => {
      if (!res.writableEnded) ctl.abort()
    })
    const vecs = await this.embeddings.embed(inputs, { priority: 'background', signal: ctl.signal })
    if (ctl.signal.aborted) return
    if (!vecs || vecs.length !== inputs.length) {
      return sendJson(res, 503, { error: { message: 'local embeddings unavailable' } })
    }
    const model = typeof body.model === 'string' && body.model ? (body.model as string) : 'bge-small-en-v1.5'
    return sendJson(res, 200, {
      object: 'list',
      data: vecs.map((v, i) => ({ object: 'embedding', index: i, embedding: Array.from(v) })),
      model,
      usage: { prompt_tokens: 0, total_tokens: 0 }
    })
  }

  dispose(): void {
    try {
      this.server?.close()
    } catch (err) {
      log.debug('knowledge fabric bridge close failed', err)
    }
    this.server = null
    this.baseUrl = ''
    this.token = ''
    for (const w of this.chatWaiters.splice(0)) w()
  }
}

// ── helpers (pure/small) ─────────────────────────────────────────────────────

function sendJson(res: ServerResponse, status: number, obj: unknown): void {
  if (res.headersSent || res.writableEnded) return
  const buf = Buffer.from(JSON.stringify(obj))
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(buf.length) })
  res.end(buf)
}

/** Read + JSON-parse a request body, bounded by {@link MAX_BODY_BYTES}. */
function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        const parsed = text ? JSON.parse(text) : {}
        resolve(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {})
      } catch (err) {
        reject(err instanceof Error ? err : new Error('invalid JSON body'))
      }
    })
    req.on('error', reject)
  })
}

/** Constant-time string compare (avoids leaking the token via timing). */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ab.length !== bb.length) return false
  return timingSafeEqual(ab, bb)
}

/** Coerce an OpenAI-style chat message into Codexa's ChatMessage. */
function toChatMessage(m: unknown): ChatMessage {
  const obj = (m ?? {}) as { role?: unknown; content?: unknown }
  const role = coerceRole(obj.role)
  const content = coerceContent(obj.content)
  return { role, content }
}

function coerceRole(r: unknown): ChatRole {
  const s = String(r ?? '').toLowerCase()
  return (s === 'system' || s === 'assistant' || s === 'user' ? s : 'user') as ChatRole
}

/** OpenAI content is a string OR an array of parts ({type:'text',text}). */
function coerceContent(c: unknown): string {
  if (typeof c === 'string') return c
  if (Array.isArray(c)) {
    return c
      .map((part) => {
        if (typeof part === 'string') return part
        const p = part as { text?: unknown; content?: unknown }
        if (typeof p.text === 'string') return p.text
        if (typeof p.content === 'string') return p.content
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

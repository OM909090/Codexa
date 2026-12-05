import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { createLogger } from '@shared/logger'
import { sleep } from '@shared/utils'
import type { KnowledgeFabricSettings } from '@shared/settings'
import type {
  FabricBackendStatus,
  FabricHit,
  GraphInsertOutcome,
  IKnowledgeFabricBridge,
  ILightRagBackend,
  IngestDoc
} from '../../contracts'
import { report } from '../../core/ErrorReporter'
import { dataSubdir, venvBin } from '../../core/paths'
import { parseRetryAfter } from '../../provider/wire'
import { python, voiceEnv } from '../../voice/plugins/pythonRuntime'

const log = createLogger('kg:lightrag')

/** How long to wait for the sidecar's /health to come up (cold graph load). */
const READY_TIMEOUT_MS = 90_000
/** Health-poll interval while waiting for startup. */
const HEALTH_INTERVAL_MS = 1_500
/** Per-request HTTP timeout for insert (the endpoint only ENQUEUES; extraction
 *  runs in LightRAG's background pipeline, so this should be quick). */
const INSERT_TIMEOUT_MS = 60_000
const QUERY_TIMEOUT_MS = 60_000
/** Sidecar restart spacing after a crash / failed start: 15s, 30s, 60s … 10 min. */
const SPAWN_BACKOFF_BASE_MS = 15_000
const SPAWN_BACKOFF_MAX_MS = 10 * 60_000
/** Default wait when LightRAG signals backpressure without a Retry-After. */
const BUSY_DEFAULT_RETRY_MS = 30_000


/**
 * The `file_source` LightRAG stores a document under.
 *
 * LightRAG keys documents by the BASENAME of `file_source` and answers
 * `409 Document storage already contains '<name>'` for a name it already holds.
 * The previous code sent the SESSION TITLE, so every chunk after the first of a
 * session — and every session sharing a title like "New session" — collided
 * forever: the ingestor saw a 409, refused to advance its cursor, and re-posted
 * the same text on every pass (2 738 × 409 against 97 × 200 in the field log).
 * Titles also carried `/` (basename truncation → more collisions) and control
 * characters (422). The name is now derived from the document's stable id:
 * unique, filename-safe, and deterministic, so a retry of the same chunk is
 * recognised as a duplicate instead of a conflict. Pure.
 */
export function lightRagFileSource(id: string): string {
  const safe = String(id ?? '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_.]+|[_.]+$/g, '')
    .slice(0, 180)
  return `codexa_${safe || 'doc'}.txt`
}

/** Pull a readable message out of a FastAPI error body (`{detail: str | [{msg}]}`). Pure. */
export function lightRagErrorDetail(body: string): string {
  const raw = (body ?? '').trim()
  if (!raw) return ''
  try {
    const parsed = JSON.parse(raw) as { detail?: unknown; message?: unknown }
    const d = parsed.detail ?? parsed.message
    if (typeof d === 'string') return d.slice(0, 400)
    if (Array.isArray(d)) {
      return d
        .map((e) => (e && typeof e === 'object' && 'msg' in e ? String((e as { msg: unknown }).msg) : String(e)))
        .join('; ')
        .slice(0, 400)
    }
  } catch {
    /* not JSON */
  }
  return raw.slice(0, 400)
}

/** Parse a `Retry-After` header (seconds or HTTP date) into ms. Pure. */
export function parseRetryAfterMs(header: string | null | undefined, now = Date.now()): number | undefined {
  const ms = parseRetryAfter(header, now)
  return ms === undefined ? undefined : Math.min(ms, 15 * 60_000)
}

/**
 * Classify a `/documents/text` response. Pure, so every branch is unit-tested.
 *
 *  - 2xx                          → inserted
 *  - 409 "already contains …"     → duplicate (idempotent success — advance)
 *  - 409 otherwise                → busy (a scan/clear/delete job is running)
 *  - 429                          → busy (admission capacity / backlog full)
 *  - 503                          → busy (pipeline recovering)
 *  - 400 / 413 / 415 / 422        → rejected (this payload will never succeed)
 *  - 401 / 403                    → unavailable (API key mismatch — config)
 *  - everything else              → unavailable (server error / unexpected)
 */
export function classifyLightRagInsert(status: number, detail: string, retryAfter?: number): GraphInsertOutcome {
  if (status >= 200 && status < 300) return { status: 'inserted' }
  const why = detail || `HTTP ${status}`
  if (status === 409) {
    if (/already contains/i.test(detail)) return { status: 'duplicate' }
    return { status: 'busy', reason: `LightRAG is busy: ${why}`, retryAfterMs: retryAfter ?? BUSY_DEFAULT_RETRY_MS }
  }
  if (status === 429 || status === 503) {
    return { status: 'busy', reason: `LightRAG backpressure (HTTP ${status}): ${why}`, retryAfterMs: retryAfter ?? BUSY_DEFAULT_RETRY_MS }
  }
  if (status === 400 || status === 413 || status === 415 || status === 422) {
    return { status: 'rejected', reason: `LightRAG rejected the document (HTTP ${status}): ${why}` }
  }
  if (status === 401 || status === 403) {
    return { status: 'unavailable', reason: `LightRAG refused the request (HTTP ${status}) — check knowledgeFabric.lightrag.apiKey` }
  }
  return { status: 'unavailable', reason: `LightRAG error (HTTP ${status}): ${why}` }
}

/**
 * LIGHTRAG graph-RAG backend for the knowledge fabric.
 *
 * LightRAG is a Python framework that extracts entities + relationships from text
 * into a knowledge graph and answers with graph-aware retrieval. This backend
 * MANAGES its REST server as a local Python sidecar and talks to it over loopback.
 *
 * Failure-safe and OPTIONAL: when `lightrag-hku[api]` is not installed or the
 * server never comes up, `insert` classifies as `unavailable`, `query` returns
 * empty, and the fabric falls back to Qdrant + the SQLite graph.
 *
 * Supervision: a sidecar that exits is restarted on demand with exponential
 * backoff (never a spawn storm), its stderr tail is kept for the diagnostic, and
 * readiness is re-probed after any failed request — so a crash, an OOM or a
 * restart of the server heals without restarting Codexa.
 */
export class LightRagBackend implements ILightRagBackend {
  private child: ChildProcess | null = null
  private ready = false
  private readyPromise: Promise<boolean> | null = null
  private notified = false
  private disposed = false
  private spawnBackoffMs = 0
  private nextSpawnAt = 0
  private restarts = 0
  private spawns = 0
  private lastError: string | undefined
  private stderrTail = ''

  constructor(
    private readonly cfg: () => KnowledgeFabricSettings,
    /** Loopback bridge to Codexa's own LLM + local embedder. Used when the LLM /
     *  embedding binding is `codexa` (the default). Null ⇒ those bindings can't
     *  resolve and the owner must pick an explicit ollama/openai binding. */
    private readonly bridge: IKnowledgeFabricBridge | null = null,
    private readonly now: () => number = Date.now
  ) {}

  available(): boolean {
    return this.ready
  }

  status(): FabricBackendStatus {
    let conf: KnowledgeFabricSettings | null = null
    try {
      conf = this.cfg()
    } catch {
      conf = null
    }
    const configured = !!conf?.enabled
    const t = this.now()
    let state: FabricBackendStatus['state']
    if (!configured) state = 'off'
    else if (this.ready) state = 'ready'
    else if (this.readyPromise) state = 'connecting'
    else if (this.nextSpawnAt > t) state = 'backoff'
    else if (this.lastError) state = 'unavailable'
    else state = 'off'
    return {
      configured,
      state,
      detail: conf ? `${conf.lightrag.host}:${conf.lightrag.port}` : undefined,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.nextSpawnAt > t ? { retryAt: this.nextSpawnAt } : {}),
      extra: {
        restarts: this.restarts,
        managed: this.child !== null,
        ingest: conf?.lightrag.ingest !== false
      }
    }
  }

  private baseUrl(): string {
    const c = this.cfg().lightrag
    return `http://${c.host}:${c.port}`
  }

  private headers(): Record<string, string> {
    const key = this.cfg().lightrag.apiKey?.trim()
    return { 'content-type': 'application/json', ...(key ? { 'X-API-Key': key } : {}) }
  }

  async ensureReady(): Promise<boolean> {
    if (this.disposed) return false
    if (this.ready) return true
    if (!this.readyPromise) this.readyPromise = this.start().finally(() => (this.readyPromise = null))
    return this.readyPromise
  }

  private async start(): Promise<boolean> {
    const conf = this.cfg()
    try {
      // Already up (a pre-existing server, or a prior spawn)? Then we're done.
      if (await this.pingHealth(1)) return this.markHealthy()
      if (!conf.lightrag.autostart) {
        this.lastError = `no LightRAG server is answering at ${this.baseUrl()} (autostart is off)`
        this.noteUnavailable(new Error(this.lastError))
        return false
      }
      // A sidecar we already spawned may simply still be loading its graph.
      if (this.child && this.child.exitCode === null) {
        if (await this.waitForHealth()) return this.markHealthy()
        this.lastError = 'LightRAG did not become healthy in time — restarting it'
        this.killChild()
        this.scheduleSpawnBackoff()
        return false
      }
      if (this.now() < this.nextSpawnAt) {
        // In backoff after a crash: never respawn in a tight loop.
        return false
      }
      await this.spawnSidecar(conf)
      if (await this.waitForHealth()) return this.markHealthy()
      this.lastError = `LightRAG did not become healthy within ${READY_TIMEOUT_MS / 1000}s${this.stderrHint()}`
      this.killChild()
      this.scheduleSpawnBackoff()
      this.noteUnavailable(new Error(this.lastError))
      return false
    } catch (err) {
      this.ready = false
      this.lastError = err instanceof Error ? err.message : String(err)
      this.scheduleSpawnBackoff()
      this.noteUnavailable(err)
      return false
    }
  }

  private markHealthy(): boolean {
    if (!this.ready && (this.lastError || this.notified)) log.info('lightrag is healthy again')
    this.ready = true
    this.lastError = undefined
    this.spawnBackoffMs = 0
    this.nextSpawnAt = 0
    return true
  }

  private scheduleSpawnBackoff(): void {
    this.spawnBackoffMs = Math.min(
      SPAWN_BACKOFF_MAX_MS,
      this.spawnBackoffMs > 0 ? this.spawnBackoffMs * 2 : SPAWN_BACKOFF_BASE_MS
    )
    this.nextSpawnAt = this.now() + this.spawnBackoffMs
  }

  private stderrHint(): string {
    const tail = this.stderrTail.trim().split('\n').filter(Boolean).slice(-2).join(' | ')
    if (!tail) return ''
    if (/No module named ['"]?lightrag/i.test(tail)) return ' — lightrag-hku is not installed (run: npm run setup:knowledge-fabric)'
    if (/address already in use/i.test(tail)) return ` — port ${this.cfg().lightrag.port} is already in use by another process`
    return ` (${tail.slice(0, 300)})`
  }

  /** Resolve the working dir, ensuring it exists (LightRAG persists its graph here). */
  private resolveWorkingDir(conf: KnowledgeFabricSettings): string {
    const dir = conf.lightrag.workingDir?.trim() || dataSubdir('knowledge-fabric', 'lightrag')
    try {
      mkdirSync(dir, { recursive: true })
    } catch (err) {
      log.warn('could not create lightrag working dir', err)
    }
    return dir
  }

  private async spawnSidecar(conf: KnowledgeFabricSettings): Promise<void> {
    const workingDir = this.resolveWorkingDir(conf)
    const serverBin = venvBin('lightrag-server')
    let cmd: string
    let args: string[]
    const baseArgs = ['--host', conf.lightrag.host, '--port', String(conf.lightrag.port), '--working-dir', workingDir]
    if (existsSync(serverBin)) {
      cmd = serverBin
      args = baseArgs
    } else {
      const py = await python()
      if (!py) throw new Error('no python interpreter for LightRAG (run: npm run setup:knowledge-fabric)')
      cmd = py
      args = ['-m', 'lightrag.api.lightrag_server', ...baseArgs]
    }

    const env = await this.buildEnv(conf, workingDir)
    this.spawns++
    if (this.spawns > 1) this.restarts++
    this.stderrTail = ''
    log.info('spawning lightrag sidecar', {
      cmd,
      port: conf.lightrag.port,
      workingDir,
      llm: env.LLM_BINDING,
      embedding: env.EMBEDDING_BINDING,
      maxAsync: env.MAX_ASYNC
    })
    // stderr is PIPED (and continuously drained) so a crash can explain itself;
    // an undrained pipe would block the child once its buffer filled.
    const child = spawn(cmd, args, { env, cwd: workingDir, stdio: ['ignore', 'ignore', 'pipe'], detached: false })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4_000)
    })
    child.on('error', (err) => {
      log.warn('lightrag sidecar spawn error', err)
      this.lastError = `LightRAG could not be started: ${err.message}`
      this.ready = false
      if (this.child === child) this.child = null
    })
    child.on('exit', (code, signal) => {
      if (this.child === child) this.child = null
      this.ready = false
      if (this.disposed) return
      this.lastError = `LightRAG exited (code ${code ?? 'none'}${signal ? `, ${signal}` : ''})${this.stderrHint()}`
      log.warn(this.lastError)
      this.scheduleSpawnBackoff()
    })
    this.child = child
  }

  /**
   * Build the sidecar's environment, translating the `codexa` bindings into an
   * OpenAI binding that points at the loopback bridge (Codexa's own LLM + local
   * embedder). Explicit `ollama`/`openai` bindings are passed through verbatim.
   *
   * Concurrency is pinned LOW on purpose: LightRAG's defaults (4 LLM calls, 8
   * embedding calls, 3 parallel inserts, unbounded backlog) assume a dedicated
   * GPU. Through the `codexa` binding every one of those calls lands on the
   * owner's own model and embedder, so the defaults turned a background backfill
   * into a denial of service against the owner's chats — and still timed out.
   */
  private async buildEnv(conf: KnowledgeFabricSettings, workingDir: string): Promise<NodeJS.ProcessEnv> {
    const lr = conf.lightrag
    const env: NodeJS.ProcessEnv = {
      ...voiceEnv(),
      HOST: lr.host,
      PORT: String(lr.port),
      WORKING_DIR: workingDir,
      MAX_ASYNC: String(lr.maxAsync ?? 1),
      MAX_PARALLEL_INSERT: '1',
      EMBEDDING_FUNC_MAX_ASYNC: '2',
      EMBEDDING_BATCH_NUM: '16',
      // The local embedder is shared with interactive recall and yields to it, so
      // a background batch can legitimately wait a while.
      EMBEDDING_TIMEOUT: '180',
      MAX_PENDING_DOCUMENTS: String(lr.maxPendingDocs ?? 16),
      ...(lr.apiKey ? { LIGHTRAG_API_KEY: lr.apiKey } : {})
    }

    const usesBridge = lr.llmBinding === 'codexa' || lr.embeddingBinding === 'codexa'
    let bridge: { baseUrl: string; token: string } | null = null
    if (usesBridge && this.bridge) {
      bridge = await this.bridge.ensureStarted()
      if (!bridge) log.warn('codexa bridge unavailable; LightRAG codexa-bindings cannot resolve')
    }

    // ── LLM binding ──
    if (lr.llmBinding === 'codexa') {
      env.LLM_BINDING = 'openai'
      if (bridge) {
        env.LLM_BINDING_HOST = bridge.baseUrl
        env.LLM_MODEL = lr.llmModel || 'codexa'
        env.LLM_BINDING_API_KEY = bridge.token
        env.OPENAI_API_KEY = bridge.token
        env.OPENAI_API_BASE = bridge.baseUrl
      }
    } else {
      env.LLM_BINDING = lr.llmBinding
      env.LLM_MODEL = lr.llmModel
      env.LLM_BINDING_HOST = lr.llmHost
    }

    // ── Embedding binding ──
    // EMBEDDING_DIM must match whatever the binding actually returns; the bridge
    // serves Codexa's local model (embedDim, default 384), so pin it either way.
    env.EMBEDDING_DIM = String(conf.embedDim)
    if (lr.embeddingBinding === 'codexa') {
      env.EMBEDDING_BINDING = 'openai'
      env.EMBEDDING_MODEL = lr.embeddingModel || 'bge-small-en-v1.5'
      if (bridge) {
        env.EMBEDDING_BINDING_HOST = bridge.baseUrl
        env.EMBEDDING_BINDING_API_KEY = bridge.token
      }
    } else {
      env.EMBEDDING_BINDING = lr.embeddingBinding
      env.EMBEDDING_MODEL = lr.embeddingModel
      env.EMBEDDING_BINDING_HOST = lr.embeddingHost
    }
    return env
  }

  private async pingHealth(attempts: number): Promise<boolean> {
    const url = `${this.baseUrl()}/health`
    for (let i = 0; i < attempts; i++) {
      if (this.disposed) return false
      const ctl = new AbortController()
      const t = setTimeout(() => ctl.abort(), 3_000)
      try {
        const res = await fetch(url, { headers: this.headers(), redirect: 'error', signal: ctl.signal })
        if (res.ok) return true
      } catch {
        /* not up yet */
      } finally {
        clearTimeout(t)
      }
      // A child that already died will never answer — stop waiting early.
      if (this.child === null && i > 0 && this.cfg().lightrag.autostart) return false
      if (i < attempts - 1) await sleep(HEALTH_INTERVAL_MS)
    }
    return false
  }

  private async waitForHealth(): Promise<boolean> {
    const attempts = Math.max(1, Math.floor(READY_TIMEOUT_MS / HEALTH_INTERVAL_MS))
    return this.pingHealth(attempts)
  }

  async insert(doc: IngestDoc): Promise<GraphInsertOutcome> {
    const text = (doc.text ?? '').trim()
    if (!text) return { status: 'rejected', reason: 'empty document' }
    if (!(await this.ensureReady())) {
      return { status: 'unavailable', reason: this.lastError ?? `LightRAG is not reachable at ${this.baseUrl()}` }
    }
    // Prepend a compact provenance header so the origin (workspace / session /
    // when) is captured INTO LightRAG's own graph and can surface in its answers.
    const header = originHeader(doc)
    const body = {
      text: header ? `${header}\n${text}` : text,
      file_source: doc.fileSource ?? lightRagFileSource(doc.id)
    }
    let res: Response
    try {
      res = await this.postJson('/documents/text', body, INSERT_TIMEOUT_MS)
    } catch (err) {
      // Connection refused / timeout: the server went away. Re-probe next time.
      this.ready = false
      const reason = `LightRAG insert failed: ${err instanceof Error ? err.message : String(err)}`
      this.lastError = reason
      return { status: 'unavailable', reason }
    }
    const detail = res.ok ? '' : lightRagErrorDetail(await res.text().catch(() => ''))
    const outcome = classifyLightRagInsert(res.status, detail, parseRetryAfterMs(res.headers.get('retry-after'), this.now()))
    if (outcome.status === 'unavailable') {
      this.lastError = outcome.reason
      if (res.status >= 500) this.ready = false
    }
    return outcome
  }

  async query(text: string, opts?: { mode?: string; onlyContext?: boolean }): Promise<{ answer: string; hits: FabricHit[] }> {
    const empty = { answer: '', hits: [] as FabricHit[] }
    const q = (text ?? '').trim()
    if (!q) return empty
    if (!(await this.ensureReady())) return empty
    const mode = opts?.mode || this.cfg().lightrag.mode
    const body: Record<string, unknown> = {
      query: q,
      mode,
      ...(opts?.onlyContext ? { only_need_context: true } : {})
    }
    try {
      const timeoutMs = this.cfg().lightrag.queryTimeoutMs || QUERY_TIMEOUT_MS
      const res = await this.postJson('/query', body, timeoutMs)
      if (!res.ok) {
        log.debug('lightrag query non-ok', { status: res.status })
        if (res.status >= 500) this.ready = false
        return empty
      }
      const json = (await res.json().catch(() => null)) as { response?: unknown; data?: unknown } | null
      const answer =
        (json && typeof json.response === 'string' && json.response) ||
        (json && typeof json.data === 'string' && json.data) ||
        ''
      return { answer: String(answer), hits: [] }
    } catch (err) {
      // A query that outlives its budget is aborted by postJson's own timer —
      // that is a slow model, not a dead server, so readiness is kept.
      if (err instanceof Error && err.name === 'AbortError') {
        log.debug('lightrag query exceeded its budget')
        return empty
      }
      log.warn('lightrag query failed', err instanceof Error ? err.message : String(err))
      this.ready = false
      return empty
    }
  }

  private async postJson(path: string, body: unknown, timeoutMs: number): Promise<Response> {
    const ctl = new AbortController()
    const t = setTimeout(() => ctl.abort(), timeoutMs)
    try {
      return await fetch(`${this.baseUrl()}${path}`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        redirect: 'error',
        signal: ctl.signal
      })
    } finally {
      clearTimeout(t)
    }
  }

  private killChild(): void {
    const child = this.child
    this.child = null
    this.ready = false
    if (!child) return
    try {
      child.kill('SIGTERM')
      const hard = setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill('SIGKILL')
        } catch {
          /* already gone */
        }
      }, 5_000)
      hard.unref?.()
    } catch (err) {
      log.debug('lightrag sidecar kill failed', err)
    }
  }

  dispose(): void {
    this.disposed = true
    this.killChild()
  }

  private noteUnavailable(err: unknown): void {
    if (this.notified) {
      log.debug('lightrag still unavailable', err instanceof Error ? err.message : String(err))
      return
    }
    this.notified = true
    report({
      code: 'knowledge.fabric_unavailable',
      source: 'knowledge',
      severity: 'warning',
      userMessage: 'The knowledge fabric’s LightRAG backend is unavailable — recall is using Qdrant and the built-in graph.',
      suggestedAction:
        'Install it once with: npm run setup:knowledge-fabric. Codexa retries automatically; the Knowledge view shows its status.',
      error: err,
      recoverable: true,
      notify: true
    })
  }
}

/** Compact origin header prepended to ingested text (workspace · session · date). */
function originHeader(doc: IngestDoc): string {
  const parts: string[] = []
  if (doc.workspace) parts.push(`workspace=${doc.workspace}`)
  if (doc.scope && doc.scope !== doc.workspace) parts.push(`scope=${doc.scope}`)
  if (doc.sessionId) parts.push(`session=${doc.sessionId}`)
  if (typeof doc.createdAt === 'number' && doc.createdAt > 0) {
    parts.push(`date=${new Date(doc.createdAt).toISOString().slice(0, 10)}`)
  }
  if (doc.type) parts.push(`type=${doc.type}`)
  return parts.length > 0 ? `[origin: ${parts.join(' · ')}]` : ''
}

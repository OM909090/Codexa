import { execFile } from 'node:child_process'
import { report } from '../core/ErrorReporter'
import crypto from 'node:crypto'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { sleep } from '@shared/utils'
import type { IConfigService } from '../contracts'

const log = createLogger('extract-engine')

const CONTAINER = 'crawl4ai-codexa'
const IMAGE = 'docker.io/unclecode/crawl4ai:latest'
const READY_POLL_MS = 2_500
const READY_MAX_TRIES = 72 // ~3 min ceiling (Crawl4AI image is large; cold pull takes a while)
const DEFAULT_PORT = 11235

type Engine = 'podman' | 'docker'

/**
 * Lifecycle-managed local extraction engine (Crawl4AI in Podman/Docker).
 *
 * Mirrors SearchEngineService (SearXNG): probe the configured endpoint; if it's
 * already up (user runs their own Crawl4AI), reuse it; otherwise launch a
 * managed container bound to loopback and poll until /health answers.
 *
 * Auth: Crawl4AI 0.9+ is secure-by-default — every endpoint except /health
 * requires `Authorization: Bearer <token>`. The token lives in settings
 * (`search.extractToken`, encrypted at rest via SECRET_PATHS). On first boot
 * with an empty token we generate one, persist it via config.save, and launch
 * the container with it, so the web_extract tool can authenticate without any
 * user action. A user running their own container pastes its token into
 * Settings → Search → Crawl4AI token.
 *
 * Everything is best-effort and non-blocking: a missing runtime or slow pull
 * never blocks boot; web_extract degrades to the legacy direct-fetch path.
 */
export class ExtractEngineService {
  private managed = false
  private ready = false
  private starting = false
  private engine: Engine | null = null

  constructor(private readonly config: IConfigService) {}

  /** True once the endpoint has answered a probe (best-effort, may lag). */
  isReady(): boolean {
    return this.ready
  }

  /** Kick off startup. Returns quickly; readiness is polled in background. */
  async start(): Promise<void> {
    if (this.starting) return
    this.starting = true
    try {
      const cfg = this.config.get().search
      if (!cfg.enabled) {
        log.info('search disabled in settings — not starting extract engine')
        return
      }
      const endpoint = (cfg.extractEndpoint || '').trim()
      if (!endpoint) {
        log.info('extract endpoint empty — Crawl4AI engine disabled, web_extract uses direct fetch')
        return
      }

      if (await this.probe(endpoint)) {
        this.ready = true
        log.info('extract engine already reachable at', endpoint)
        return
      }

      if (!isLocal(endpoint)) {
        log.warn('configured extract endpoint is remote and unreachable:', endpoint)
        return
      }

      this.engine = await this.detectEngine()
      if (!this.engine) {
        log.warn(
          'no container runtime (Podman/Docker) available — cannot auto-start Crawl4AI. ' +
            'web_extract falls back to direct fetch.'
        )
        return
      }

      // Ensure we have a token to launch with AND for the tool to call with.
      const token = this.ensureToken()
      void this.launch(endpoint, token).catch((err) => swallow(err, 'extract.launch_failed', { endpoint }, 'warn'))
    } catch (err) {
      report({
        code: 'extract.start_failed',
        source: 'search',
        severity: 'warning',
        userMessage: 'Local page extractor could not be started — web extracts fall back to direct fetch.',
        suggestedAction: 'Install Podman (or Docker) to enable the local Crawl4AI extraction engine.',
        error: err,
        recoverable: false
      })
    } finally {
      this.starting = false
    }
  }

  /** Stop the container we started. Safe to call if we started nothing. */
  async stop(): Promise<void> {
    if (!this.managed || !this.engine) return
    log.info(`stopping managed Crawl4AI container (${this.engine})`)
    await this.runEngine(['stop', '-t', '3', CONTAINER], 15_000).catch((err) =>
      swallow(err, 'extract.container_stop_failed', { container: CONTAINER }, 'debug')
    )
    await this.runEngine(['rm', '-f', CONTAINER], 10_000).catch((err) =>
      swallow(err, 'extract.container_rm_failed', { container: CONTAINER }, 'debug')
    )
    this.managed = false
    this.ready = false
  }

  // ── internals ──────────────────────────────────────────────────────────

  /** Return the configured token, generating + persisting one on first boot. */
  private ensureToken(): string {
    const cfg = this.config.get().search
    const existing = (cfg.extractToken || '').trim()
    if (existing) return existing
    const token = crypto.randomBytes(32).toString('hex')
    try {
      this.config.save({ search: { extractToken: token } })
      log.info('generated + stored Crawl4AI API token')
    } catch (err) {
      log.warn('could not persist generated Crawl4AI token (continuing in-memory):', err)
    }
    return token
  }

  private async launch(endpoint: string, token: string): Promise<void> {
    const port = portOf(endpoint, DEFAULT_PORT)
    await this.runEngine(['rm', '-f', CONTAINER], 10_000).catch((err) =>
      swallow(err, 'extract.stale_container_rm_failed', { container: CONTAINER }, 'debug')
    )

    log.info(`launching Crawl4AI (${IMAGE}) via ${this.engine} on port ${port} — first run pulls the image`)
    const run = await this
      .runEngine(
        [
          'run',
          '-d',
          '--name',
          CONTAINER,
          '-p',
          `127.0.0.1:${port}:11235`,
          '--shm-size=1g',
          '-e',
          `CRAWL4AI_API_TOKEN=${token}`,
          IMAGE
        ],
        300_000
      )
      .catch((err: Error) => ({ ok: false, stdout: '', stderr: err.message }))

    if (!run.ok) {
      log.error('failed to launch Crawl4AI container:', run.stderr.slice(0, 400))
      return
    }
    this.managed = true
    log.info('Crawl4AI container started; waiting for it to become ready…')
    void this.pollReady(endpoint).catch((err) => swallow(err, 'extract.poll_ready_failed', { endpoint }, 'warn'))
  }

  private async pollReady(endpoint: string): Promise<void> {
    for (let i = 0; i < READY_MAX_TRIES; i++) {
      await sleep(READY_POLL_MS)
      if (await this.probe(endpoint)) {
        this.ready = true
        log.info('extract engine ready at', endpoint)
        return
      }
    }
    log.warn('extract engine did not become ready in time; it may still be pulling/booting')
  }

  /** Prefer Podman (rootless, no daemon), fall back to Docker. */
  private async detectEngine(): Promise<Engine | null> {
    for (const eng of ['podman', 'docker'] as Engine[]) {
      const ok = await this.probeEngine(eng)
      if (ok) return eng
    }
    return null
  }

  private probeEngine(eng: Engine): Promise<boolean> {
    return new Promise((resolve) => {
      execFile(eng, ['--version'], { timeout: 6_000, windowsHide: true }, (err, stdout) => {
        resolve(!err && String(stdout).trim().length > 0)
      })
    })
  }

  /** Probe /health (no auth needed). */
  private async probe(endpoint: string): Promise<boolean> {
    const url = `${endpoint.replace(/\/+$/, '')}/health`
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), 3_000)
    try {
      const res = await fetch(url, { signal: ctl.signal, headers: { accept: 'application/json' } })
      return res.ok
    } catch (err) {
      log.debug('extract probe failed:', err)
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  private runEngine(args: string[], timeoutMs: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    const eng = this.engine ?? 'podman'
    return new Promise((resolve, reject) => {
      execFile(eng, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(new Error(`${eng} not found`))
          return
        }
        resolve({ ok: !err, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      })
    })
  }
}

function isLocal(endpoint: string): boolean {
  try {
    const h = new URL(endpoint).hostname.toLowerCase()
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0'
  } catch (err) {
    void err
    return false
  }
}

function portOf(endpoint: string, fallback: number): number {
  try {
    const u = new URL(endpoint)
    if (u.port) return Number(u.port)
    return u.protocol === 'https:' ? 443 : 80
  } catch (err) {
    void err
    return fallback
  }
}



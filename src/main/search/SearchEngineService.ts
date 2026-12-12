import { execFile } from 'node:child_process'
import { report } from '../core/ErrorReporter'
import crypto from 'node:crypto'
import path from 'node:path'
import { promises as fsp } from 'node:fs'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { sleep } from '@shared/utils'
import { dataDir } from '../core/paths'
import type { IConfigService } from '../contracts'

const log = createLogger('search-engine')

const CONTAINER = 'searxng'
const IMAGE = 'docker.io/searxng/searxng:latest'
const READY_POLL_MS = 2_500
const READY_MAX_TRIES = 48 // ~2 min ceiling (covers a cold image pull)

type Engine = 'podman' | 'docker'

/**
 * Lifecycle-managed local search engine (SearXNG in Podman/Docker).
 *
 * On boot it makes the free web-search endpoint available without the user
 * running any commands: probe the configured endpoint; if it's already up
 * (e.g. the free-web-search skill started it), reuse it; otherwise, if a
 * container runtime is available (Podman preferred, else Docker), launch a
 * JSON-enabled SearXNG container (writing a minimal settings.yml with the JSON
 * format + limiter off so programmatic queries aren't blocked) and poll until
 * it answers.
 *
 * On shutdown it stops the container ONLY if this process started it, so a
 * container the user launched separately is left running. Everything is
 * best-effort and non-blocking: a missing runtime or a slow image pull never
 * blocks app startup; the search tool degrades to a clear error.
 */
export class SearchEngineService {
  private managed = false
  private ready = false
  private starting = false
  private engine: Engine | null = null
  private readonly configDir: string

  constructor(private readonly config: IConfigService) {
    this.configDir = path.join(dataDir(), 'searxng')
  }

  /** True once the endpoint has answered a probe (best-effort, may lag). */
  isReady(): boolean {
    return this.ready
  }

  /** Kick off startup. Returns quickly; container readiness is polled in the
   *  background so a cold image pull never blocks boot. */
  async start(): Promise<void> {
    if (this.starting) return
    this.starting = true
    try {
      const cfg = this.config.get().search
      if (!cfg.enabled) {
        log.info('search disabled in settings — not starting engine')
        return
      }
      const endpoint = cfg.endpoint

      if (await this.probe(endpoint)) {
        this.ready = true
        log.info('search engine already reachable at', endpoint)
        return
      }

      // Only self-manage a LOCAL endpoint. A remote endpoint is the user's
      // responsibility (we can't launch a container onto another host).
      if (!isLocal(endpoint)) {
        log.warn('configured search endpoint is remote and unreachable:', endpoint)
        return
      }

      this.engine = await this.detectEngine()
      if (!this.engine) {
        log.warn(
          'no container runtime (Podman/Docker) available — cannot auto-start SearXNG. ' +
            'Install Podman to enable free web search.'
        )
        return
      }

      // Fire-and-forget the launch so a cold image pull doesn't block boot.
      void this.launch(endpoint).catch((err) => swallow(err, 'search.launch_failed', { endpoint }, 'warn'))
    } catch (err) {
      // Without this the agent's web_search tool silently returns nothing, which
      // reads to the user as "the web has no answer" rather than "search never
      // started". Once per boot, so a toast is proportionate.
      report({
        code: 'search.start_failed',
        source: 'search',
        severity: 'warning',
        userMessage: 'Local web search could not be started — web results will be unavailable.',
        suggestedAction: 'Install Podman (or Docker) to enable the local SearXNG search engine.',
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
    log.info(`stopping managed SearXNG container (${this.engine})`)
    // Stop (short grace) then force-remove so no stray container/port lingers.
    await this.runEngine(['stop', '-t', '3', CONTAINER], 15_000).catch((err) =>
      swallow(err, 'search.container_stop_failed', { container: CONTAINER }, 'debug')
    )
    await this.runEngine(['rm', '-f', CONTAINER], 10_000).catch((err) =>
      swallow(err, 'search.container_rm_failed', { container: CONTAINER }, 'debug')
    )
    this.managed = false
    this.ready = false
  }

  // ── internals ──────────────────────────────────────────────────────────

  private async launch(endpoint: string): Promise<void> {
    const port = portOf(endpoint)
    try {
      await this.writeSettings()
    } catch (err) {
      log.error('failed to write SearXNG settings:', err)
      return
    }

    // Clear any stale container of the same name (crash leftover) before run.
    await this.runEngine(['rm', '-f', CONTAINER], 10_000).catch((err) =>
      swallow(err, 'search.stale_container_rm_failed', { container: CONTAINER }, 'debug')
    )

    log.info(`launching SearXNG (${IMAGE}) via ${this.engine} on port ${port} — first run pulls the image`)
    const run = await this
      .runEngine(
        [
          'run',
          '-d',
          '--name',
          CONTAINER,
          '--dns',
          '8.8.8.8',
          '--dns',
          '1.1.1.1',
          '-p',
          `127.0.0.1:${port}:8080`,
          '-v',
          `${this.configDir}:/etc/searxng:rw`,
          IMAGE
        ],
        300_000
      )
      .catch((err: Error) => ({ ok: false, stdout: '', stderr: err.message }))

    if (!run.ok) {
      log.error('failed to launch SearXNG container:', run.stderr.slice(0, 400))
      return
    }
    this.managed = true
    log.info('SearXNG container started; waiting for it to become ready…')
    void this.pollReady(endpoint).catch((err) => swallow(err, 'search.poll_ready_failed', { endpoint }, 'warn'))
  }

  private async pollReady(endpoint: string): Promise<void> {
    for (let i = 0; i < READY_MAX_TRIES; i++) {
      await sleep(READY_POLL_MS)
      if (await this.probe(endpoint)) {
        this.ready = true
        log.info('search engine ready at', endpoint)
        return
      }
    }
    log.warn('search engine did not become ready in time; it may still be pulling/booting')
  }

  /** Write a JSON-enabled SearXNG config with reliable engines, infoboxes, and outgoing timeouts. */
  private async writeSettings(): Promise<void> {
    await fsp.mkdir(this.configDir, { recursive: true })
    const file = path.join(this.configDir, 'settings.yml')
    let secret = crypto.randomBytes(32).toString('hex')
    try {
      const existing = await fsp.readFile(file, 'utf8')
      const m = /secret_key:\s*["']([^"']+)["']/.exec(existing)
      if (m?.[1]) secret = m[1]
      // If config already has outgoing timeout and enabled bing engine, keep it
      if (existing.includes('request_timeout') && existing.includes('name: bing')) {
        return
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.debug('could not read existing SearXNG settings, rewriting:', err)
      }
    }
    const yml = [
      'use_default_settings: true',
      'general:',
      '  instance_name: "Codexa Search"',
      'server:',
      `  secret_key: "${secret}"`,
      '  bind_address: "0.0.0.0"',
      '  port: 8080',
      '  limiter: false',
      '  public_instance: false',
      '  image_proxy: false',
      'search:',
      '  safe_search: 1',
      '  formats:',
      '    - html',
      '    - json',
      'outgoing:',
      '  request_timeout: 10.0',
      '  max_request_timeout: 15.0',
      '  useragent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"',
      'engines:',
      '  - name: wikipedia',
      '    display_type: ["infobox", "list"]',
      '  - name: bing',
      '    engine: bing',
      '    disabled: false',
      '    request_timeout: 10.0',
      '  - name: duckduckgo',
      '    engine: duckduckgo',
      '    request_timeout: 10.0',
      '  - name: npm',
      '    engine: npm',
      '  - name: github',
      '    engine: github',
      '  - name: stackoverflow',
      '    engine: stackoverflow',
      'ui:',
      '  static_use_hash: true',
      ''
    ].join('\n')
    try {
      await fsp.writeFile(file, yml, 'utf8')
      await fsp.chmod(file, 0o644)
      log.info('wrote SearXNG settings to', file)
    } catch (err) {
      log.warn('could not write SearXNG settings on host (permissions), container will use internal config', err)
    }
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

  /** Probe the JSON API with a short timeout. */
  private async probe(endpoint: string): Promise<boolean> {
    const url = `${endpoint.replace(/\/+$/, '')}/search?q=ping&format=json`
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), 3_000)
    try {
      const res = await fetch(url, { signal: ctl.signal, headers: { accept: 'application/json' } })
      if (!res.ok) return false
      const ct = res.headers.get('content-type') ?? ''
      return ct.includes('json')
    } catch (err) {
      log.debug('search probe failed:', err)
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

function portOf(endpoint: string): number {
  try {
    const u = new URL(endpoint)
    if (u.port) return Number(u.port)
    return u.protocol === 'https:' ? 443 : 80
  } catch (err) {
    void err
    return 8888
  }
}



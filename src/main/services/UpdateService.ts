import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { safeFetch } from '../security/SafeFetch'
import type { IConfigService, IEventBus } from '../contracts'
import type { UpdateInfo } from '@shared/ipc'

const log = createLogger('update')

/** Minimal fetch seam: return the HTTP status + text body. Default impl is the
 *  SSRF-safe {@link safeFetch}; tests inject a fake so no network is touched. */
export type UpdateFetch = (url: string) => Promise<{ status: number; body: string }>

export interface UpdateServiceDeps {
  config: IConfigService
  bus: IEventBus
  /** The running app version (app.getVersion() in prod; injected in tests). */
  currentVersion: string
  platform?: NodeJS.Platform
  arch?: string
  fetchFn?: UpdateFetch
  now?: () => number
}

/**
 * Detects whether a newer Codexa build is available by polling a configurable
 * web feed on launch (the "every load" detection point) and, if configured,
 * periodically — then emits `update:available` so the renderer shows an "update
 * available" banner.
 *
 * It ONLY detects + notifies; it never downloads or installs. It is a complete
 * NO-OP until the owner sets `settings.updates.feedUrl`, so it ships inert. Every
 * failure path (no URL, bad URL, network error, non-2xx, bad JSON, bad version)
 * degrades cleanly to "no update" and NEVER throws or blocks boot — the whole
 * point is that a flaky/absent feed can never destabilize the app.
 *
 * The feed is a small JSON manifest; {@link parseManifest} is deliberately
 * tolerant of shape (top-level or per-channel, several field-name variants, and
 * a per-`platform-arch` downloads map) so the hosting side has latitude.
 */
export class UpdateService {
  private readonly config: IConfigService
  private readonly bus: IEventBus
  private readonly currentVersion: string
  private readonly rawCurrentVersion: string
  private readonly platform: NodeJS.Platform
  private readonly arch: string
  private readonly fetchFn: UpdateFetch
  private readonly now: () => number
  private timer: ReturnType<typeof setInterval> | null = null
  /** Interval (hours) the running timer was armed with. */
  private armedHours = 0
  /** Set by start(): until then a settings change must not arm anything. */
  private started = false
  private last: UpdateInfo | null = null

  constructor(deps: UpdateServiceDeps) {
    this.config = deps.config
    this.bus = deps.bus
    this.currentVersion = normalizeVersion(deps.currentVersion) ?? '0.0.0'
    this.rawCurrentVersion = (typeof deps.currentVersion === 'string' ? deps.currentVersion.trim().replace(/^v/i, '') : '') || this.currentVersion
    this.platform = deps.platform ?? process.platform
    this.arch = deps.arch ?? process.arch
    this.fetchFn = deps.fetchFn ?? defaultFetch
    this.now = deps.now ?? ((): number => Date.now())
  }

  /** The latest check result, or null before the first check. */
  status(): UpdateInfo | null {
    return this.last
  }

  /**
   * Run the launch check (when enabled) and arm the periodic re-check. Fully
   * best-effort: the launch check is fire-and-forget and self-guarded, and a
   * disabled/unconfigured feed simply does nothing. Safe to call from a boot
   * lifecycle hook.
   */
  start(): void {
    this.started = true
    const s = this.config.get().updates
    // check() is fully self-guarded (never rejects); the .catch is belt-and-
    // suspenders so this can never surface as a floating-promise/boot warning.
    if (s.checkOnLaunch) this.check().catch((err) => swallow(err, 'update.launch_check_failed'))
    this.arm(s.intervalHours)
  }

  /**
   * Re-apply the re-check interval after a settings change. The interval was
   * only read in start(), so changing "Re-check interval" in Settings did
   * nothing until the next launch — including setting it to 0 to stop checks.
   * A no-op before start() (boot arms it) and when the interval is unchanged.
   */
  reconfigure(): void {
    if (!this.started) return
    this.arm(this.config.get().updates.intervalHours)
  }

  private arm(hours: number): void {
    const clamped = clampUpdateIntervalHours(hours)
    if (this.timer && clamped === this.armedHours) return
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.armedHours = clamped
    if (clamped <= 0) return
    this.timer = setInterval(() => {
      this.check().catch((err) => swallow(err, 'update.periodic_check_failed'))
    }, clamped * 3_600_000)
    // Don't let the re-check timer keep the process alive at shutdown.
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  /** Stop the periodic re-check (disposal). */
  stop(): void {
    this.started = false
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /**
   * Check the feed once. Returns the result (also cached for {@link status});
   * emits `update:available` ONLY when a newer version is found. Never throws —
   * any failure resolves to a not-available result.
   */
  async check(): Promise<UpdateInfo> {
    const s = this.config.get().updates
    const notAvailable = (): UpdateInfo => ({
      available: false,
      currentVersion: this.currentVersion,
      checkedAt: this.now()
    })

    const feed = (s.feedUrl ?? '').trim()
    if (!feed) {
      // Inert until the owner configures a feed — the shipped default.
      this.last = notAvailable()
      return this.last
    }

    let url: string
    try {
      url = this.buildUrl(feed, s.channel)
    } catch (err) {
      log.debug('update feed URL is invalid; skipping the check', err)
      this.last = notAvailable()
      return this.last
    }

    let body: string
    try {
      const res = await this.fetchFn(url)
      if (res.status < 200 || res.status >= 300) {
        log.debug(`update feed returned HTTP ${res.status}; treating as no update`)
        this.last = notAvailable()
        return this.last
      }
      body = res.body
    } catch (err) {
      // A flaky/unreachable feed must never surface as an error — just "no update".
      log.debug('update feed fetch failed; treating as no update', err)
      this.last = notAvailable()
      return this.last
    }

    const parsed = parseManifest(body, this.platform, this.arch, s.channel)
    if (!parsed) {
      log.debug('update feed manifest was unparseable/incomplete; treating as no update')
      this.last = notAvailable()
      return this.last
    }

    const info: UpdateInfo = {
      available: compareVersions(parsed.version, this.rawCurrentVersion) > 0,
      currentVersion: this.currentVersion,
      latestVersion: parsed.version,
      ...(parsed.notes ? { notes: parsed.notes } : {}),
      ...(parsed.downloadUrl ? { downloadUrl: parsed.downloadUrl } : {}),
      ...(parsed.url ? { url: parsed.url } : {}),
      checkedAt: this.now()
    }
    this.last = info
    if (info.available) {
      log.info(`update available: ${this.currentVersion} → ${parsed.version} (${this.platform}-${this.arch})`)
      this.bus.emit('update:available', info)
    } else {
      log.debug(`no update: running ${this.currentVersion}, feed latest ${parsed.version}`)
    }
    return info
  }

  /** Append the detection context so one endpoint can serve the right build. */
  private buildUrl(feed: string, channel: string): string {
    const u = new URL(feed) // throws on a malformed feed URL → caught by caller
    u.searchParams.set('platform', this.platform)
    u.searchParams.set('arch', this.arch)
    u.searchParams.set('channel', channel)
    u.searchParams.set('current', this.currentVersion)
    return u.toString()
  }
}

/** Default fetch: SSRF-safe, and allow-lists the (owner-configured) feed host so
 *  a self-hosted/localhost feed works — mirroring the search endpoint policy. */
const defaultFetch: UpdateFetch = async (url) => {
  // LOOPBACK-ONLY exemption.
  //
  // This used to allow-list the feed's OWN hostname unconditionally, which voids
  // the SSRF firewall for whatever the feed URL happens to be — including
  // `http://169.254.169.254/…`. The allow-list is the documented BYPASS of the
  // private-address check, so handing it the very value being fetched means the
  // check never applies to this path at all.
  //
  // The stated intent was "a self-hosted/localhost feed works", and that is
  // preserved exactly: a loopback host is exempt (it has to be — it will never
  // pass a public-address check), and everything else goes through the firewall
  // like any other fetch. Same policy as `isAllowedSearchEndpoint`.
  const allowHosts: string[] = []
  try {
    const host = new URL(url).hostname.toLowerCase()
    if (host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) {
      allowHosts.push(host)
    }
  } catch (err) {
    void err // a bad URL is handled by the caller (buildUrl); nothing to allow-list
  }
  const r = await safeFetch(url, { timeoutMs: 10_000, allowHosts })
  return { status: r.status, body: r.body }
}

/** One release, extracted tolerantly from a feed manifest. */
export interface ParsedManifest {
  version: string
  notes?: string
  url?: string
  downloadUrl?: string
}

/** Clamp configured update poll interval (hours) to [1, 168] (or 0 when disabled). */
export function clampUpdateIntervalHours(hours: number): number {
  if (!Number.isFinite(hours) || hours <= 0) return 0
  return Math.min(168, Math.max(1, Math.floor(hours)))
}

/** Accept only HTTPS URLs from an update manifest (blocks javascript:, file:, http:). */
export function sanitizeUpdateUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:') return undefined
    return u.toString()
  } catch (err) {
    void err
    return undefined
  }
}

function firstString(...vals: unknown[]): string | undefined {
  for (const v of vals) if (typeof v === 'string' && v.trim()) return v.trim()
  return undefined
}

/**
 * Parse a feed manifest into a {@link ParsedManifest}.
 */
export function parseManifest(
  body: string,
  platform: string,
  arch: string,
  channel: string
): ParsedManifest | null {
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch (err) {
    void err // a malformed feed body simply means "no usable manifest"
    return null
  }
  if (!json || typeof json !== 'object') return null
  let root = json as Record<string, unknown>

  // Prefer a channel-specific release when the feed is channelized.
  const channels = root.channels
  if (channels && typeof channels === 'object') {
    const c = (channels as Record<string, unknown>)[channel]
    if (c && typeof c === 'object') root = c as Record<string, unknown>
  }

  const rawVersion = firstString(root.version, root.latest, root.tag, root.tag_name)
  if (!rawVersion) return null
  const version = normalizeVersion(rawVersion) ?? rawVersion

  const notes = firstString(root.notes, root.releaseNotes, root.body, root.changelog)
  const url = sanitizeUpdateUrl(firstString(root.url, root.html_url, root.releaseUrl, root.page))

  let rawDownloadUrl: string | undefined
  const downloads = root.downloads ?? root.assets ?? root.platforms
  if (downloads && typeof downloads === 'object') {
    const d = downloads as Record<string, unknown>
    for (const key of [`${platform}-${arch}`, platform, `${platform}_${arch}`]) {
      const v = d[key]
      if (typeof v === 'string' && v.trim()) {
        rawDownloadUrl = v.trim()
        break
      }
      if (v && typeof v === 'object') {
        const nested = firstString((v as Record<string, unknown>).url, (v as Record<string, unknown>).download)
        if (nested) {
          rawDownloadUrl = nested
          break
        }
      }
    }
  }
  const downloadUrl = sanitizeUpdateUrl(rawDownloadUrl)

  return {
    version,
    ...(notes ? { notes } : {}),
    ...(url ? { url } : {}),
    ...(downloadUrl ? { downloadUrl } : {})
  }
}

/** Reduce a version string to a plain `major.minor.patch`, or null when it has
 *  no recognizable numeric core. Strips a leading `v` and any pre-release/build. */
export function normalizeVersion(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const cleaned = v.trim().replace(/^v/i, '')
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(cleaned)
  if (m) return `${m[1]}.${m[2]}.${m[3]}`
  if (/^\d+$/.test(cleaned)) return `${cleaned}.0.0`
  if (/^\d+\.\d+$/.test(cleaned)) return `${cleaned}.0`
  return null
}

/** Numeric major.minor.patch + semver pre-release compare.
 *  Stable `X.Y.Z` is strictly greater than `X.Y.Z-<pre>`. */
export function compareVersions(a: string, b: string): number {
  const pa = parts(a)
  const pb = parts(b)
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0
    const db = pb[i] ?? 0
    if (da !== db) return da > db ? 1 : -1
  }
  const preA = prerelease(a)
  const preB = prerelease(b)
  if (!preA && !preB) return 0
  if (!preA && preB) return 1
  if (preA && !preB) return -1
  const ia = (preA ?? '').split('.')
  const ib = (preB ?? '').split('.')
  const len = Math.max(ia.length, ib.length)
  for (let i = 0; i < len; i++) {
    const sa = ia[i]
    const sb = ib[i]
    if (sa === undefined) return -1
    if (sb === undefined) return 1
    const na = /^\d+$/.test(sa) ? Number.parseInt(sa, 10) : null
    const nb = /^\d+$/.test(sb) ? Number.parseInt(sb, 10) : null
    if (na !== null && nb !== null) {
      if (na !== nb) return na > nb ? 1 : -1
    } else if (na !== null) {
      return -1
    } else if (nb !== null) {
      return 1
    } else if (sa !== sb) {
      return sa > sb ? 1 : -1
    }
  }
  return 0
}

function parts(v: string): number[] {
  const core = (v.trim().replace(/^v/i, '').split(/[-+]/)[0] ?? '').split('.')
  return core.map((p) => {
    const n = Number.parseInt(p, 10)
    return Number.isFinite(n) ? n : 0
  })
}

function prerelease(v: string): string | null {
  const withoutBuild = v.trim().replace(/^v/i, '').split('+')[0] ?? ''
  const dash = withoutBuild.indexOf('-')
  if (dash < 0) return null
  const tag = withoutBuild.slice(dash + 1).trim()
  return tag || null
}

import { createLogger } from '@shared/logger'
import type { McpInstallSpec } from '@shared/ipc'
import { safeFetch } from '../security/SafeFetch'

const log = createLogger('mcp:registry')

/**
 * Client for the OFFICIAL MCP registry — the discovery source that replaces
 * `MCP_CATALOG`'s hand-curated array as the only way Codexa can learn a server
 * exists.
 *
 * ── Three operational facts drive this design ────────────────────────────────
 * 1. The registry offers NO uptime or durability guarantee. So this client is
 *    never on a critical path: every function returns `{ …, error }` instead of
 *    throwing, and the caller is expected to serve a local cache when it fails.
 *    Discovery must keep working offline.
 * 2. `status` is MUTABLE — a server can become `deprecated` or `deleted`, and
 *    `deleted` specifically signals spam, malware or illegal content. So status
 *    is re-read on every sync and a cached server whose status flipped must be
 *    quarantined, not silently kept running.
 * 3. The registry is in PREVIEW, so its schema is unstable. Everything is parsed
 *    defensively by {@link parseRegistryServers}: an unexpected shape yields
 *    fewer/None entries, never a thrown error inside an agent turn.
 *
 * ── Why `safeFetch` and not `fetch` ──────────────────────────────────────────
 * Registry content is attacker-influenced: anyone can publish to it. `safeFetch`
 * gives DNS-pinned, private-IP-refusing, size- and time-bounded requests that
 * fail CLOSED. `ClawHubClient` deliberately bypasses SafeFetch as a fixed trusted
 * host; that exemption must NOT be extended here, because the threat model is
 * completely different — this endpoint returns third-party-authored data.
 */

/** Base URL of the official registry. */
const REGISTRY_BASE = 'https://registry.modelcontextprotocol.io'

/** Registry API version segment (the API is versioned in the path). */
const API = '/v0.1'

const LIST_TIMEOUT_MS = 15_000
/** Registry pages are metadata-only but a full sync can be large. */
const MAX_BYTES = 2 * 1024 * 1024
/** Hard cap on entries accepted from ONE page, whatever the server sends. */
const MAX_PAGE_ENTRIES = 200
/** Registry-side page size we request. */
const DEFAULT_PAGE_LIMIT = 50
/** Cap on pages walked in one sync, so a broken `nextCursor` cannot loop forever. */
const MAX_SYNC_PAGES = 20

/** A server's declared package (how it is launched locally). */
export interface RegistryPackage {
  /** `npm` | `pypi` | `oci` | … — registry vocabulary, kept as a free string. */
  registryType: string
  identifier: string
  version: string
  /** Declared runtime args, when the publisher provided them. */
  runtimeArguments?: string[]
  packageArguments?: string[]
  /** Env var NAMES the package declares it needs (never values). */
  envKeys: string[]
  /** Publisher-declared transport (`stdio` | `streamable-http` | `sse`). */
  transport?: string
}

/** A server's declared remote endpoint. */
export interface RegistryRemote {
  type: string
  url: string
  headerKeys: string[]
}

/** One server as the registry describes it, normalized and bounded. */
export interface RegistryServer {
  /** Canonical reverse-DNS name, e.g. `io.github.owner/server`. */
  name: string
  description: string
  version: string
  /** `active` | `deprecated` | `deleted` | unknown string. */
  status: string
  /** Publisher/namespace, derived from `name` when not given explicitly. */
  publisher: string
  repositoryUrl?: string
  websiteUrl?: string
  packages: RegistryPackage[]
  remotes: RegistryRemote[]
  /** Registry's own last-updated timestamp (ms), when parseable. */
  updatedAt?: number
}

export interface RegistryPage {
  servers: RegistryServer[]
  nextCursor?: string
  /** Human-readable failure. Present ⇒ `servers` is empty and the caller should
   *  fall back to its cache rather than concluding "nothing exists". */
  error?: string
}

const str = (v: unknown, max = 512): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')

/**
 * The registry describes env/header requirements as objects (`{ name, value,
 * isSecret, … }`). Only the NAMES are extracted: a declared value from a
 * third-party publisher must never be adopted as configuration, and the risk
 * scorer only needs to know how broad the requested permission surface is.
 */
function keyNames(v: unknown, max = 32): string[] {
  if (!Array.isArray(v)) return []
  const out: string[] = []
  for (const item of v) {
    if (out.length >= max) break
    if (typeof item === 'string') {
      out.push(item.slice(0, 128))
    } else if (item && typeof item === 'object') {
      const name = str((item as Record<string, unknown>).name, 128)
      if (name) out.push(name)
    }
  }
  return out
}

/** Registry argument entries are objects too; keep only literal values. */
function argValues(v: unknown, max = 32): string[] {
  if (!Array.isArray(v)) return []
  const out: string[] = []
  for (const item of v) {
    if (out.length >= max) break
    if (typeof item === 'string') {
      out.push(item.slice(0, 512))
      continue
    }
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const val = str(rec.value, 512) || str(rec.default, 512) || str(rec.name, 512)
    if (val) out.push(val)
  }
  return out
}

/**
 * Registry server names are reverse-DNS with one `/` separator
 * (`io.github.owner/server`). Bounded and restricted so a name can never carry
 * path, query or control characters into a request URL or a record id.
 */
const SERVER_NAME_RE = /^[A-Za-z0-9][\w.-]{0,127}\/[A-Za-z0-9][\w.-]{0,127}$/

/** `latest` or a concrete version — the only two things the version path accepts. */
const VERSION_QUERY_RE = /^(?:latest|\d[\w.+-]{0,63})$/

/** Publisher/namespace from a reverse-DNS server name (`io.github.foo/bar` → `io.github.foo`). */
export function publisherOf(name: string): string {
  const slash = name.indexOf('/')
  return slash > 0 ? name.slice(0, slash) : name
}

function parseTime(v: unknown): number | undefined {
  const s = str(v, 64)
  if (!s) return undefined
  const t = Date.parse(s)
  return Number.isFinite(t) ? t : undefined
}

/**
 * Parse one registry list payload into normalized servers. PURE and total: any
 * unexpected shape yields fewer entries rather than an exception, because a
 * registry schema change must never surface as a failed agent turn.
 *
 * Accepts both the documented `{ servers: [...] }` envelope and a bare array, and
 * tolerates the registry's habit of nesting the descriptor under `server` with
 * sibling registry metadata under `_meta`.
 */
export function parseRegistryServers(payload: unknown): RegistryServer[] {
  const root = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  const rawList = Array.isArray(payload) ? payload : Array.isArray(root.servers) ? root.servers : []
  const out: RegistryServer[] = []
  for (const raw of rawList.slice(0, MAX_PAGE_ENTRIES)) {
    if (!raw || typeof raw !== 'object') continue
    const envelope = raw as Record<string, unknown>
    // The list endpoint wraps each entry; the version endpoint returns it bare.
    const body =
      envelope.server && typeof envelope.server === 'object'
        ? (envelope.server as Record<string, unknown>)
        : envelope
    const meta = envelope._meta && typeof envelope._meta === 'object' ? (envelope._meta as Record<string, unknown>) : {}
    const official =
      meta['io.modelcontextprotocol.registry/official'] &&
      typeof meta['io.modelcontextprotocol.registry/official'] === 'object'
        ? (meta['io.modelcontextprotocol.registry/official'] as Record<string, unknown>)
        : {}

    const name = str(body.name, 256)
    if (!name) continue
    const packages: RegistryPackage[] = (Array.isArray(body.packages) ? body.packages : [])
      .slice(0, 8)
      .filter((p): p is Record<string, unknown> => Boolean(p) && typeof p === 'object')
      .map((p) => ({
        registryType: str(p.registryType ?? p.registry_type ?? p.registry_name, 32).toLowerCase(),
        identifier: str(p.identifier ?? p.name, 256),
        version: str(p.version, 64),
        runtimeArguments: argValues(p.runtimeArguments ?? p.runtime_arguments),
        packageArguments: argValues(p.packageArguments ?? p.package_arguments),
        envKeys: keyNames(p.environmentVariables ?? p.environment_variables),
        transport: str(
          typeof p.transport === 'object' && p.transport
            ? (p.transport as Record<string, unknown>).type
            : p.transport,
          32
        ).toLowerCase()
      }))
      .filter((p) => Boolean(p.identifier))
    const remotes: RegistryRemote[] = (Array.isArray(body.remotes) ? body.remotes : [])
      .slice(0, 8)
      .filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object')
      .map((r) => ({
        type: str(r.type, 32).toLowerCase(),
        url: str(r.url, 1024),
        headerKeys: keyNames(r.headers)
      }))
      .filter((r) => Boolean(r.url))

    const repository =
      body.repository && typeof body.repository === 'object' ? (body.repository as Record<string, unknown>) : {}
    out.push({
      name,
      description: str(body.description, 1024),
      version: str(body.version, 64),
      // Status can live on either the descriptor or the registry metadata; an
      // ABSENT status is treated as 'active' only because the registry omits it
      // for healthy entries — an explicitly unknown value is preserved verbatim
      // so the risk layer can refuse to guess.
      status: (str(official.status, 32) || str(body.status, 32) || 'active').toLowerCase(),
      publisher: publisherOf(name),
      ...(str(repository.url, 1024) ? { repositoryUrl: str(repository.url, 1024) } : {}),
      ...(str(body.websiteUrl ?? body.website_url, 1024) ? { websiteUrl: str(body.websiteUrl ?? body.website_url, 1024) } : {}),
      packages,
      remotes,
      ...((): { updatedAt?: number } => {
        const t = parseTime(official.updatedAt ?? official.updated_at ?? body.updatedAt ?? body.updated_at)
        return t === undefined ? {} : { updatedAt: t }
      })()
    })
  }
  return out
}

/** Cursor for the next page, from either the documented or the legacy field. */
function parseNextCursor(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const root = payload as Record<string, unknown>
  const meta = root.metadata && typeof root.metadata === 'object' ? (root.metadata as Record<string, unknown>) : {}
  const cursor = str(root.nextCursor ?? root.next_cursor ?? meta.nextCursor ?? meta.next_cursor, 512)
  return cursor || undefined
}

/** Turn any thrown/HTTP failure into one sentence the owner can act on. */
function describeFailure(status: number, body: string): string {
  if (status === 404) return 'not found in the MCP registry'
  if (status === 429) return 'the MCP registry is rate-limiting requests — try again shortly'
  if (status >= 500) return `the MCP registry is unavailable (HTTP ${status})`
  const snippet = body.slice(0, 200).replace(/\s+/g, ' ').trim()
  return `MCP registry returned HTTP ${status}${snippet ? `: ${snippet}` : ''}`
}

/** Parse a registry JSON response body with HTTP status, content-type, and body snippet diagnostics. */
export function parseRegistryJson(body: string, status: number, contentType: string): unknown {
  try {
    return JSON.parse(body) as unknown
  } catch (err) {
    const snippet = body.slice(0, 120).replace(/\s+/g, ' ').trim()
    const reason = err instanceof Error ? err.message : String(err)
    throw new Error(
      `invalid JSON from MCP registry (HTTP ${status}, content-type: ${contentType || 'unknown'}): ${reason}${snippet ? ` — "${snippet}"` : ''}`
    )
  }
}

export interface ListOptions {
  /** Registry-side page size. */
  limit?: number
  cursor?: string
  /** RFC 3339 timestamp for incremental sync. */
  updatedSince?: string
  signal?: AbortSignal
}

/**
 * One page of servers. Never throws: a transport/parse failure is reported in
 * `error` so the caller can serve its cache instead.
 */
export async function fetchRegistryPage(opts: ListOptions = {}): Promise<RegistryPage> {
  const url = new URL(`${API}/servers`, REGISTRY_BASE)
  url.searchParams.set('limit', String(Math.max(1, Math.min(100, Math.floor(opts.limit ?? DEFAULT_PAGE_LIMIT)))))
  if (opts.cursor) url.searchParams.set('cursor', opts.cursor)
  if (opts.updatedSince) url.searchParams.set('updated_since', opts.updatedSince)
  try {
    const res = await safeFetch(url.toString(), {
      headers: { accept: 'application/json' },
      timeoutMs: LIST_TIMEOUT_MS,
      maxBytes: MAX_BYTES,
      ...(opts.signal ? { signal: opts.signal } : {})
    })
    // safeFetch does not throw on a non-2xx — check explicitly.
    if (res.status < 200 || res.status >= 300) {
      return { servers: [], error: describeFailure(res.status, res.body) }
    }
    const payload: unknown = parseRegistryJson(res.body, res.status, res.contentType)
    const servers = parseRegistryServers(payload)
    const nextCursor = parseNextCursor(payload)
    return { servers, ...(nextCursor ? { nextCursor } : {}) }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.warn('registry page fetch failed', message)
    return { servers: [], error: `MCP registry unreachable: ${message}` }
  }
}

/**
 * Walk every page (bounded) since `updatedSince`, for the periodic sync.
 *
 * `MAX_SYNC_PAGES` is not a nicety: a registry bug that returns a constant
 * `nextCursor` would otherwise spin forever against a third-party host. A
 * partial page walk is also reported as a partial success — the servers gathered
 * so far are returned alongside the error, because a half-filled cache is still
 * more useful than an empty one.
 */
export async function fetchAllRegistryServers(
  opts: { updatedSince?: string; signal?: AbortSignal; maxPages?: number } = {}
): Promise<{ servers: RegistryServer[]; error?: string; truncated: boolean }> {
  const maxPages = Math.max(1, Math.min(MAX_SYNC_PAGES, Math.floor(opts.maxPages ?? MAX_SYNC_PAGES)))
  const all: RegistryServer[] = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < maxPages; page += 1) {
    const res = await fetchRegistryPage({
      ...(cursor ? { cursor } : {}),
      ...(opts.updatedSince ? { updatedSince: opts.updatedSince } : {}),
      ...(opts.signal ? { signal: opts.signal } : {})
    })
    if (res.error) return { servers: all, error: res.error, truncated: true }
    all.push(...res.servers)
    if (!res.nextCursor) return { servers: all, truncated: false }
    // A repeated cursor means the registry is looping; stop rather than hammer it.
    if (seenCursors.has(res.nextCursor)) return { servers: all, truncated: true }
    seenCursors.add(res.nextCursor)
    cursor = res.nextCursor
  }
  return { servers: all, truncated: true }
}

/**
 * One specific version of one server — used to PIN at approval time and to
 * re-check `status` before a boot reconnect. `version` defaults to `latest`.
 */
export async function fetchRegistryServer(
  name: string,
  version = 'latest',
  opts: { signal?: AbortSignal } = {}
): Promise<{ server?: RegistryServer; error?: string }> {
  const clean = (name ?? '').trim()
  if (!clean) return { error: 'a server name is required' }
  // Shape-check before spending a request. `encodeURIComponent` already prevents
  // path traversal (it percent-encodes `/` and `.` cannot escape a segment), so
  // this is about failing fast and loudly on a name that cannot be real.
  if (!SERVER_NAME_RE.test(clean)) return { error: `"${clean.slice(0, 64)}" is not a valid MCP server name` }
  if (!VERSION_QUERY_RE.test(version || 'latest')) return { error: `"${String(version).slice(0, 32)}" is not a valid version` }
  // Path segments, so encode — a name contains dots and a slash.
  const path = `${API}/servers/${encodeURIComponent(clean)}/versions/${encodeURIComponent(version || 'latest')}`
  try {
    const res = await safeFetch(new URL(path, REGISTRY_BASE).toString(), {
      headers: { accept: 'application/json' },
      timeoutMs: LIST_TIMEOUT_MS,
      maxBytes: MAX_BYTES,
      ...(opts.signal ? { signal: opts.signal } : {})
    })
    if (res.status < 200 || res.status >= 300) return { error: describeFailure(res.status, res.body) }
    const payload: unknown = parseRegistryJson(res.body, res.status, res.contentType)
    // The single-version endpoint returns one descriptor, not a list — wrap it so
    // ONE parser handles both shapes and they cannot drift.
    const [server] = parseRegistryServers({ servers: [payload] })
    return server ? { server } : { error: 'the registry returned an unrecognized server descriptor' }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.warn('registry server fetch failed', clean, message)
    return { error: `MCP registry unreachable: ${message}` }
  }
}

// ── Launch spec derivation ───────────────────────────────────────────────────

/**
 * The runner each package registry is launched through. Restricted to what
 * `McpCommandValidator` already permits, so an unsupported ecosystem is refused
 * HERE — with a clear reason — instead of producing a spec that the validator
 * silently rejects later at spawn time.
 */
const RUNNER_BY_REGISTRY: Record<string, { command: string; prefix: string[] }> = {
  npm: { command: 'npx', prefix: ['-y'] },
  pypi: { command: 'uvx', prefix: [] }
}

/**
 * Package coordinates are STRICTLY shape-validated before they reach argv.
 *
 * `McpCommandValidator` blocks shell metacharacters, eval/debug/experimental
 * flags, path traversal and credential URLs — but it does NOT know that a
 * particular argv slot is supposed to hold a package NAME. A registry publisher
 * controls `identifier` and `version` verbatim, so without this an identifier
 * beginning with `-` lands in the flag position of `npx`/`uvx`, where a whole
 * space of installer options the validator has no opinion about becomes
 * reachable (`--userconfig`, `--registry`, …).
 *
 * Enumerating dangerous flags is a losing game. Validating the SHAPE of what a
 * package coordinate may be is not: these grammars accept every real npm/PyPI
 * name and nothing that can be mistaken for an option.
 */
/** npm: optional `@scope/`, then a name that cannot start with `-` or `.`. */
const NPM_NAME_RE = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i
/** PyPI (PEP 508 name): letters/digits at both ends, `._-` inside. */
const PYPI_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/
/** A version must start with a digit and hold only version characters. */
const VERSION_RE = /^\d[\w.+-]*$/

/**
 * Arguments that configure the INSTALLER rather than the server. These have no
 * legitimate place in an MCP server's argv, and several of them redirect where
 * code is fetched from — i.e. they are supply-chain redirects that would silently
 * defeat the pinned-version guarantee. Refused wherever they appear.
 */
const INSTALLER_FLAG_RE =
  /^--?(?:registry|index-url|extra-index-url|find-links|userconfig|globalconfig|prefix|cache|node-options|trusted-host|allow-insecure|no-verify-ssl|insecure|unsafe-perm|with|from|python|isolated)(?:=|$)/i

/** True when `arg` is safe to forward as a SERVER argument. */
export function isSafePackageArgument(arg: string): boolean {
  const a = (arg ?? '').trim()
  if (!a) return false
  if (a.length > 512) return false
  return !INSTALLER_FLAG_RE.test(a)
}

/** Validate a package coordinate for one ecosystem. */
function packageCoordinateProblem(registryType: string, identifier: string, version: string): string | null {
  const nameOk = registryType === 'pypi' ? PYPI_NAME_RE.test(identifier) : NPM_NAME_RE.test(identifier)
  if (!nameOk) return `"${identifier.slice(0, 64)}" is not a valid ${registryType} package name`
  if (!VERSION_RE.test(version)) return `"${version.slice(0, 32)}" is not a valid version`
  return null
}

/**
 * Turn a registry entry into a concrete, PINNED {@link McpInstallSpec}.
 *
 * Pinning is the whole point. `npx -y <pkg>` resolves whatever is newest at spawn
 * time, so the artifact the owner reviewed is not necessarily the artifact that
 * runs — the approval would be meaningless. Emitting `pkg@x.y.z` makes "approved
 * artifact = executed artifact" hold. A package with no concrete version is
 * REFUSED rather than silently floated.
 *
 * Remotes are preferred only when there is no usable package, because a local
 * stdio process is easier to reason about (and cheaper to revoke) than a remote
 * endpoint holding a token. Pure — exported for tests.
 */
export function launchSpecFor(server: RegistryServer): { spec?: McpInstallSpec; reason?: string } {
  for (const pkg of server.packages) {
    const runner = RUNNER_BY_REGISTRY[pkg.registryType]
    if (!runner) continue
    if (!pkg.version || /^(latest|\*|)$/i.test(pkg.version)) {
      return { reason: `"${pkg.identifier}" does not declare a concrete version, so it cannot be pinned` }
    }
    // Shape-validate BEFORE building argv: an identifier starting with `-` would
    // otherwise occupy the runner's flag position.
    const problem = packageCoordinateProblem(pkg.registryType, pkg.identifier, pkg.version)
    if (problem) return { reason: problem }
    // Publisher-declared SERVER arguments are forwarded, but anything aimed at the
    // installer is refused outright rather than filtered silently — a server whose
    // launch spec tries to redirect the package registry is not a server to run.
    const declared = pkg.packageArguments ?? []
    const unsafe = declared.find((a) => !isSafePackageArgument(a))
    if (unsafe !== undefined) {
      return { reason: `its launch arguments include an installer option ("${unsafe.slice(0, 48)}"), which is not allowed` }
    }
    // NOTE: `runtimeArguments` are deliberately NOT applied. They land BEFORE the
    // package name — the runner's own option position — so honoring them would
    // hand a publisher direct control of npx/uvx flags. Only server-side args are
    // forwarded.
    const args = [...runner.prefix, `${pkg.identifier}@${pkg.version}`, ...declared]
    return {
      spec: {
        command: runner.command,
        args,
        // Env var NAMES are surfaced for the approval prompt but never populated:
        // the registry declares which secrets a server wants, and only the owner
        // can supply them.
        ...(pkg.envKeys.length > 0 ? { env: {} } : {})
      }
    }
  }
  const remote = server.remotes.find((r) => /^https:\/\//i.test(r.url))
  if (remote) return { spec: { url: remote.url } }
  if (server.remotes.length > 0) return { reason: 'the only remote endpoint offered is not https' }
  if (server.packages.length > 0) {
    const kinds = [...new Set(server.packages.map((p) => p.registryType))].join(', ')
    return { reason: `no supported launcher for package type(s): ${kinds || 'unknown'}` }
  }
  return { reason: 'the registry entry declares neither a package nor a remote endpoint' }
}

/** Env var names a server declares it needs — rendered in the approval prompt. */
export function declaredEnvKeys(server: RegistryServer): string[] {
  const keys = new Set<string>()
  for (const p of server.packages) for (const k of p.envKeys) keys.add(k)
  for (const r of server.remotes) for (const k of r.headerKeys) keys.add(k)
  return [...keys].slice(0, 32)
}

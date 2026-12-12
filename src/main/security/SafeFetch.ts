import dns from 'node:dns/promises'
import net from 'node:net'
import { createRequire } from 'node:module'
import { createLogger } from '@shared/logger'

const log = createLogger('security:safe-fetch')

/**
 * Lazily load undici's Agent so we can PIN each request to the exact IP we
 * validated, closing the DNS-rebinding TOCTOU (validate resolves one IP, the
 * bare `fetch` re-resolves and could get a different, private one). Loaded via
 * require in a try/catch. If undici isn't resolvable at runtime we CANNOT pin,
 * so a fetch to a resolved (non-allow-listed) host FAILS CLOSED rather than
 * proceeding un-pinned — an un-pinned request re-resolves the hostname and can
 * be rebound to a private address between validation and connect (SSRF).
 */
const nodeRequire = createRequire(__filename)
let undiciAgent: (new (opts: unknown) => unknown) | null | undefined
function getUndiciAgent(): (new (opts: unknown) => unknown) | null {
  if (undiciAgent !== undefined) return undiciAgent
  try {
     
    const agent = (nodeRequire('undici')).Agent
    undiciAgent = (typeof agent === 'function' ? agent : null) as (new (opts: unknown) => unknown) | null
  } catch (err) {
    log.warn('undici unavailable — SafeFetch will FAIL CLOSED on pinned fetches (DNS-rebind guard):', err)
    undiciAgent = null
  }
  return undiciAgent
}

/**
 * Resolve the per-request connection pin for a validated host, failing CLOSED
 * when a pin is required but cannot be built.
 *
 *   - `pinned === null`  → allow-listed host (trusted by name); no pin needed.
 *   - `pinned` is an IP  → we MUST pin the socket to exactly that address. If
 *     the pinning transport (undici) is unavailable, `pinnedDispatcher` returns
 *     no `dispatcher`; issuing an un-pinned fetch would re-resolve the hostname
 *     and could be rebound to a private target (DNS-rebind SSRF), so we THROW.
 *
 * Returns the RequestInit fragment (`{}` or `{ dispatcher }`) to spread.
 */
function resolveDispatch(pinned: string | null): { dispatcher?: unknown } {
  if (pinned === null) return {}
  const dispatch = pinnedDispatcher(pinned)
  if (!('dispatcher' in dispatch)) {
    throw new SafeFetchError(
      'connection pinning unavailable — refusing un-pinned fetch to avoid DNS-rebind SSRF',
      'ssrf'
    )
  }
  return dispatch
}

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024 // 4 MiB body cap
const DEFAULT_MAX_REDIRECTS = 4

/**
 * Method for one hop. The FIRST hop uses the caller's method (and body). A
 * redirect follow-up is always a body-less GET — the documented contract — so a
 * POST is never replayed WITHOUT its body (a malformed request the target sees as
 * an empty submission). HEAD stays HEAD.
 */
function methodForHop(hop: number, method: string | undefined): string {
  if (hop === 0) return method ?? 'GET'
  return (method ?? 'GET').toUpperCase() === 'HEAD' ? 'HEAD' : 'GET'
}

const BODY_HEADERS: readonly string[] = ['content-type', 'content-length', 'content-encoding']

/** Drop the headers that describe a request BODY once the body itself is dropped. */
function stripBodyHeaders(headers: Record<string, string>, hop: number): Record<string, string> {
  if (hop === 0) return headers
  for (const key of Object.keys(headers)) {
    if (BODY_HEADERS.includes(key.toLowerCase())) delete headers[key]
  }
  return headers
}

/**
 * A URL hostname as the IP checks need it. WHATWG `URL.hostname` keeps the
 * brackets on an IPv6 literal (`[::1]`), which `net.isIP` does not recognise —
 * so a literal was handed to `dns.lookup` instead of being judged as an IP.
 */
function bareHost(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

export interface SafeFetchOptions {
  method?: string
  headers?: Record<string, string>
  /**
   * Optional request body (e.g. a JSON payload POSTed to a loopback engine
   * such as Crawl4AI). Dropped on redirect — a body is never replayed to a
   * redirect target (the follow-up hop becomes a GET). Honoured by both
   * {@link safeFetch} and {@link safeFetchBinary}.
   */
  body?: string
  /** Caller cancellation (composed with the internal timeout). */
  signal?: AbortSignal
  timeoutMs?: number
  maxBytes?: number
  /**
   * Hostnames that bypass the private/loopback IP firewall. Used to permit the
   * user's self-hosted SearXNG endpoint (which is localhost by design) while
   * still blocking every other private target — the core SSRF defense.
   */
  allowHosts?: string[]
  maxRedirects?: number
}

export interface SafeFetchResult {
  status: number
  finalUrl: string
  contentType: string
  body: string
  truncated: boolean
}

export class SafeFetchError extends Error {
  constructor(
    message: string,
    readonly code: 'protocol' | 'ssrf' | 'dns' | 'redirect' | 'size' | 'timeout' | 'network' | 'input'
  ) {
    super(message)
    this.name = 'SafeFetchError'
  }
}

/**
 * SSRF-hardened HTTP(S) fetch for agent web tooling.
 *
 * Defenses layered here (all applied on every redirect hop):
 *   1. Scheme allow-list — only `http:`/`https:` (blocks `file:`, `gopher:`, …).
 *   2. DNS resolution + IP firewall — the host must resolve exclusively to
 *      public unicast addresses. Loopback, private, link-local, CGNAT, and
 *      unspecified ranges are rejected unless the host is explicitly allowed
 *      (the self-hosted search endpoint). This is what stops an attacker-
 *      controlled page/redirect from pivoting to `169.254.169.254`, `127.*`,
 *      `10.*`, etc.
 *   3. Manual redirect following with a bounded hop count, re-validating each
 *      Location so a public URL can't 302 into an internal one.
 *   4. Hard body-size cap (streamed) + wall-clock timeout.
 *
 * Returns decoded text; callers strip/parse as needed. Never throws raw network
 * errors to the model — the calling tool normalizes them into a ToolResult.
 */
export async function safeFetch(rawUrl: string, opts: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  const allow = new Set((opts.allowHosts ?? []).map((h) => h.toLowerCase()))

  let current = rawUrl
  // Origin of the URL the CALLER asked for. Credential headers are scoped to it.
  const initialOrigin = originOf(rawUrl)
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const url = parseHttpUrl(current)
    // Only honor allowHosts on the first hop or same-origin redirects — an
    // external host must never be able to 302-redirect into an allow-listed
    // localhost/internal service.
    const hopAllow = hop === 0 || url.origin === initialOrigin ? allow : new Set<string>()
    const pinned = await assertPublicHost(url.hostname, hopAllow)
    const dispatch = resolveDispatch(pinned)

    const ctl = new AbortController()
    const onAbort = (): void => ctl.abort()
    if (opts.signal) {
      if (opts.signal.aborted) ctl.abort()
      else opts.signal.addEventListener('abort', onAbort, { once: true })
    }
    const timer = setTimeout(() => ctl.abort(), timeoutMs)

    let res: Response
    try {
      res = await fetch(url.toString(), {
        method: methodForHop(hop, opts.method),
        headers: stripBodyHeaders(
          headersForHop(
            {
              // A neutral desktop UA — some engines reject empty UAs.
              'user-agent': 'Mozilla/5.0 (compatible; CodexaAgent/1.0)',
              accept: 'text/html,application/json,application/xhtml+xml,*/*;q=0.8'
            },
            opts.headers,
            url.origin,
            initialOrigin
          ),
          hop
        ),
        ...(hop === 0 && opts.body !== undefined ? { body: opts.body } : {}),
        redirect: 'manual',
        signal: ctl.signal,
        ...dispatch
      })
    } catch (err) {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      closeDispatcher(dispatch)
      if (ctl.signal.aborted && !opts.signal?.aborted) {
        throw new SafeFetchError(`request timed out after ${timeoutMs}ms`, 'timeout')
      }
      throw new SafeFetchError(err instanceof Error ? err.message : String(err), 'network')
    }
    // Redirect: cancel unread body before releasing the deadline and dispatcher.
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (loc) {
        clearTimeout(timer)
        opts.signal?.removeEventListener('abort', onAbort)
        if (res.body) {
          await res.body.cancel().catch((err: unknown) => {
            log.debug('redirect body cancel failed:', err)
          })
        }
        closeDispatcher(dispatch)
        if (hop === maxRedirects) throw new SafeFetchError('too many redirects', 'redirect')
        try {
          current = new URL(loc, url).toString()
        } catch (err) {
          throw new SafeFetchError(
            `malformed redirect Location: ${err instanceof Error ? err.message : String(err)}`,
            'redirect'
          )
        }
        continue
      }
      // no Location → fall through and read the (error) body
    }

    try {
      return await readCapped(res, maxBytes, ctl.signal)
    } finally {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      closeDispatcher(dispatch)
    }
  }
  throw new SafeFetchError('too many redirects', 'redirect')
}

/**
 * The origin of `raw`, or `''` when it does not parse.
 *
 * `''` never equals a real `URL.origin`, so an unparseable input makes
 * {@link headersForHop} treat EVERY hop as cross-origin and strip credential
 * headers — the safe direction. (`parseHttpUrl` rejects the input a moment later
 * anyway; this ordering just means the failure cannot leak a header first.)
 */
function originOf(raw: string): string {
  try {
    return new URL(raw).origin
  } catch (err) {
    // Bound + traced rather than swallowed: an unparseable URL here is worth
    // knowing about, and `parseHttpUrl` will report it as the caller's error.
    log.debug('could not derive an origin for credential scoping:', err)
    return ''
  }
}

/**
 * Request headers that must NEVER survive a cross-origin redirect.
 *
 * The redirect loop re-sent `...opts.headers` verbatim on every hop, so a
 * request carrying `Authorization: Bearer <provider key>` (or a session cookie)
 * followed a `302` to an attacker-controlled host and handed over the
 * credential. Browsers strip these on cross-origin redirects for exactly this
 * reason; a manual redirect follower has to do it explicitly.
 *
 * Same-origin hops keep them — that is a normal `/a` → `/b` redirect on an
 * authenticated API and breaking it would break legitimate callers.
 */
const CREDENTIAL_HEADERS: readonly string[] = ['authorization', 'cookie', 'proxy-authorization', 'x-api-key', 'api-key']

/**
 * Headers for one hop: the caller's headers on the first request and on
 * same-origin redirects, credential headers removed once the origin changes.
 */
function headersForHop(
  base: Record<string, string>,
  caller: Record<string, string> | undefined,
  origin: string,
  initialOrigin: string
): Record<string, string> {
  const merged: Record<string, string> = { ...base, ...caller }
  if (origin === initialOrigin) return merged
  for (const key of Object.keys(merged)) {
    if (CREDENTIAL_HEADERS.includes(key.toLowerCase())) delete merged[key]
  }
  return merged
}

/** Parse + enforce the http(s) scheme allow-list. */
function parseHttpUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch (err) {
    // Rethrown as a typed SafeFetchError, so the failure is not lost — the
    // original parse detail is only useful for tracing.
    void err
    throw new SafeFetchError(`invalid URL: ${raw}`, 'input')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SafeFetchError(`blocked scheme: ${url.protocol} (only http/https allowed)`, 'protocol')
  }
  // --- Hardening: block credentials embedded in URLs ---
  // URLs like http://user:password@host/ are an exfiltration vector: a
  // prompt-injected model could encode secrets as the userinfo component
  // and have them transmitted in the Authorization header or logged by the
  // target server.
  if (url.username || url.password) {
    throw new SafeFetchError('blocked: URL contains embedded credentials (userinfo)', 'input')
  }
  // --- Hardening: block URLs with excessively long hostnames (DNS bomb) ---
  if (url.hostname.length > 253) {
    throw new SafeFetchError('blocked: hostname exceeds maximum DNS length', 'input')
  }
  // --- Hardening: block non-standard ports known for internal services ---
  const port = url.port ? parseInt(url.port, 10) : (url.protocol === 'https:' ? 443 : 80)
  if (isInternalServicePort(port)) {
    throw new SafeFetchError(`blocked: port ${port} is commonly used by internal services`, 'ssrf')
  }
  return url
}

/**
 * Ports commonly used by internal services that the agent has no legitimate
 * reason to access. Blocking these reduces the SSRF attack surface against
 * cloud metadata endpoints and internal infrastructure.
 */
function isInternalServicePort(port: number): boolean {
  const INTERNAL_PORTS = new Set([
    6379,   // Redis
    27017,  // MongoDB
    5432,   // PostgreSQL
    3306,   // MySQL
    9200,   // Elasticsearch
    9300,   // Elasticsearch transport
    2379,   // etcd
    2380,   // etcd peer
    8500,   // Consul
    8600,   // Consul DNS
    11211,  // Memcached
    6443,   // Kubernetes API
    10250,  // Kubelet
    10255,  // Kubelet read-only
    4194,   // cAdvisor
    25,     // SMTP
    587,    // SMTP submission
    465     // SMTPS
  ])
  return INTERNAL_PORTS.has(port)
}

/**
 * Reject hosts that resolve to non-public addresses. Literal IPs are checked
 * directly; hostnames are resolved and EVERY returned address must be public.
 *
 * Returns the concrete IP the caller should PIN the connection to (so the
 * socket can't be rebound to a different address between validation and
 * connect), or null when pinning is intentionally skipped — i.e. an
 * allow-listed host (the self-hosted search endpoint), which is trusted by name.
 *
 * Exported so other network-facing modules (e.g. the MCP remote-server
 * connector) can apply the SAME DNS-resolving SSRF firewall instead of a
 * literal-string-only check that DNS rebinding would bypass.
 */
export async function assertPublicHost(hostname: string, allow: Set<string> = new Set()): Promise<string | null> {
  const host = bareHost(hostname.toLowerCase())
  // An allow-list entry may be written either way (`[::1]` or `::1`).
  if (allow.has(host) || allow.has(`[${host}]`)) return null // trusted by name; don't pin

  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw new SafeFetchError(`blocked private address: ${host}`, 'ssrf')
    return host // already an IP — pin to it
  }

  // Common internal names never resolve publicly — block fast.
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new SafeFetchError(`blocked internal hostname: ${host}`, 'ssrf')
  }

  let addrs: { address: string }[]
  try {
    addrs = await dns.lookup(host, { all: true })
  } catch (err) {
    // Fail CLOSED: a host we cannot resolve cannot be proven public. Log the
    // errno so an SSRF-guard rejection is distinguishable from a real outage.
    log.debug(`DNS lookup failed for ${host} — refusing the fetch:`, err)
    throw new SafeFetchError(`DNS resolution failed for ${host}`, 'dns')
  }
  if (addrs.length === 0) throw new SafeFetchError(`no addresses for ${host}`, 'dns')
  for (const a of addrs) {
    if (isPrivateAddress(a.address)) {
      throw new SafeFetchError(`${host} resolves to a private address (${a.address})`, 'ssrf')
    }
  }
  // Pin to the first validated public address. Since ALL returned addresses
  // passed the firewall, any is safe; the connection can't be rebound elsewhere.
  return addrs[0]?.address ?? null
}

/**
 * Build a per-request undici dispatcher that forces the TCP connection to the
 * pre-validated IP via a custom `lookup`, while the URL keeps the original
 * hostname (so TLS SNI, certificate hostname validation, and the Host header
 * are all correct). This is what actually closes the DNS-rebinding window.
 * Returns `{}` when undici is unavailable (graceful degradation).
 */
function pinnedDispatcher(ip: string): { dispatcher?: unknown } {
  const Agent = getUndiciAgent()
  if (!Agent) return {}
  const family = net.isIP(ip)
  try {
    const dispatcher = new Agent({
      connect: {
        // undici's connector calls this lookup hook with `{ all: true }`, so the
        // callback must return an ARRAY of { address, family } — the same shape
        // as `dns.lookup(host, { all: true })`. The previous positional form
        // `cb(null, ip, family)` handed undici `undefined` for the address, so
        // EVERY pinned request failed with "Invalid IP address: undefined"
        // (i.e. every public fetch — all web_extract calls). We keep a positional
        // fallback for any undici build that doesn't pass `all`.
        lookup(
          _hostname: string,
          opts: { all?: boolean } | undefined,
          cb: (err: Error | null, address: string | Array<{ address: string; family: number }>, family?: number) => void
        ): void {
          const fam = family || 4
          if (opts && opts.all) cb(null, [{ address: ip, family: fam }])
          else cb(null, ip, fam)
        }
      }
    })
    return { dispatcher }
  } catch (err) {
    log.warn('could not build pinned dispatcher; proceeding un-pinned:', (err as Error).message)
    return {}
  }
}

/** Close a per-request pinned undici Agent so keep-alive sockets/pools never leak. */
function closeDispatcher(dispatch: { dispatcher?: unknown }): void {
  const d = dispatch.dispatcher as { close?: () => Promise<void> | void; destroy?: () => Promise<void> | void } | undefined
  if (!d) return
  try {
    const p = typeof d.close === 'function' ? d.close() : typeof d.destroy === 'function' ? d.destroy() : undefined
    if (p && typeof (p).catch === 'function') {
      ;(p).catch((err: unknown) => {
        log.debug('closeDispatcher: async close failed', err)
      })
    }
  } catch (err) {
    // Best-effort cleanup on an already-closed dispatcher.
    log.debug('closeDispatcher: sync close failed', err)
  }
}

/**
 * True for loopback / private / link-local / CGNAT / unspecified / reserved
 * ranges, for an IP LITERAL in any spelling (v4 or v6).
 *
 * Exported so secondary guards decide with the SAME logic instead of restating
 * ranges — the image guard had its own weaker IPv6 branch, which is how the same
 * `::ffff:a9fe:a9fe` class of bypass existed in two places at once.
 * Anything that is not a recognizable IP returns true (fail closed).
 */
export function isPrivateAddress(ip: string): boolean {
  const v = net.isIP(ip)
  if (v === 4) return isPrivateV4(ip)
  if (v === 6) return isPrivateV6(ip)
  return true // unknown → treat as unsafe
}

function isPrivateV4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts as [number, number, number, number]
  if (a === 0 || a === 127) return true // this-host / loopback
  if (a === 10) return true // private
  if (a === 172 && b >= 16 && b <= 31) return true // private
  if (a === 192 && b === 168) return true // private
  if (a === 169 && b === 254) return true // link-local (incl. cloud metadata 169.254.169.254)
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
  const c = parts[2] as number
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true // IETF protocol assignments / TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true // 6to4 relay anycast (deprecated)
  if (a === 198 && (b === 18 || b === 19)) return true // benchmarking range (common for lab/internal nets)
  if (a === 198 && b === 51 && c === 100) return true // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true // TEST-NET-3
  if (a >= 224) return true // multicast / reserved
  return false
}

/**
 * Expand an IPv6 literal to exactly 8 numeric 16-bit groups, or null if it is
 * not a well-formed address.
 *
 * Needed because IPv6 has many spellings of the SAME address, and the previous
 * implementation compared STRING PREFIXES — so every non-canonical spelling of a
 * blocked address walked straight through (`0:0:0:0:0:0:0:1` is loopback but is
 * not the string `::1`). Numeric comparison is the only way to be spelling-proof.
 *
 * A trailing dotted-quad (`::ffff:169.254.169.254`) is folded into two hex groups
 * first, so the embedded-IPv4 forms below are handled by the same code path
 * whether they were written in dotted or hex notation.
 */
function parseV6Groups(addr: string): number[] | null {
  let s = addr
  const dotted = /^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s)
  if (dotted?.[1] && dotted[2]) {
    const v4 = dotted[2].split('.').map((p) => Number(p))
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
    const hi = (((v4[0] as number) << 8) | (v4[1] as number)).toString(16)
    const lo = (((v4[2] as number) << 8) | (v4[3] as number)).toString(16)
    s = `${dotted[1]}${hi}:${lo}`
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const toNums = (raw: string | undefined): number[] | null => {
    if (!raw) return []
    const out: number[] = []
    for (const p of raw.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(p)) return null
      out.push(parseInt(p, 16))
    }
    return out
  }
  const head = toNums(halves[0])
  const tail = halves.length === 2 ? toNums(halves[1]) : []
  if (!head || !tail) return null
  // No `::` — must already be all 8 groups.
  if (halves.length === 1) return head.length === 8 ? head : null
  const fill = 8 - head.length - tail.length
  if (fill < 1) return null
  return [...head, ...new Array<number>(fill).fill(0), ...tail]
}

/** Judge an IPv4 address carried inside an IPv6 address, given its two 16-bit
 *  halves — reuses the one v4 policy rather than restating any range. */
function isPrivateEmbeddedV4(hi: number, lo: number): boolean {
  return isPrivateV4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`)
}

/**
 * True for loopback / private / link-local / multicast / reserved IPv6, INCLUDING
 * every transition format that embeds an IPv4 address.
 *
 * The embedded-IPv4 forms are the reason this must be exhaustive: `::ffff:a9fe:a9fe`
 * is the cloud metadata endpoint 169.254.169.254, and a stack that reaches it will
 * happily serve instance credentials. Prefix-string matching caught only the
 * dotted spelling of the v4-mapped form and missed the hex spelling, the
 * v4-compatible form, NAT64, 6to4 and Teredo entirely.
 */
function isPrivateV6(ip: string): boolean {
  const addr = ip.toLowerCase().split('%')[0] ?? ''
  const g = parseV6Groups(addr)
  if (!g || g.length !== 8) return true // unparseable → fail closed
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number]
  // The top 96 bits are zero: `::`, `::1`, and the v4-COMPATIBLE form `::a.b.c.d`.
  const topZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0
  if (topZero && g5 === 0) {
    if (g6 === 0 && g7 <= 1) return true // :: (unspecified) / ::1 (loopback), any spelling
    return isPrivateEmbeddedV4(g6, g7) // ::/96 IPv4-compatible (legacy, still routed)
  }
  if ((g0 & 0xffc0) === 0xfe80) return true // fe80::/10 link-local (fe80–febf, not just fe80)
  if ((g0 & 0xfe00) === 0xfc00) return true // fc00::/7 unique-local (fc00–fdff)
  if ((g0 & 0xff00) === 0xff00) return true // ff00::/8 multicast
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true // 100::/64 discard-only
  if (topZero && g5 === 0xffff) return isPrivateEmbeddedV4(g6, g7) // ::ffff:0:0/96 IPv4-mapped
  // ::ffff:0:0:0/96 IPv4-TRANSLATED (SIIT): a stateless translator turns it into
  // a plain v4 connection exactly like the mapped form.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return isPrivateEmbeddedV4(g6, g7)
  // 64:ff9b::/96 NAT64 — a translator turns this into a plain v4 connection.
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPrivateEmbeddedV4(g6, g7)
  }
  // 64:ff9b:1::/48 LOCAL-USE NAT64 (RFC 8215): a site's own translator, by
  // definition pointing into that site's network — never a public target.
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true
  if (g0 === 0x2001 && g1 === 0x0db8) return true // 2001:db8::/32 documentation
  if (g0 === 0x2002) return isPrivateEmbeddedV4(g1, g2) // 2002::/16 6to4
  // 2001::/32 Teredo — the tunnelled v4 client address is stored ONE'S-COMPLEMENT.
  if (g0 === 0x2001 && g1 === 0) return isPrivateEmbeddedV4(~g6 & 0xffff, ~g7 & 0xffff)
  return false
}

/** Stream the body with a hard byte cap so a huge/hostile response can't OOM.
 *  `signal` (the request deadline) aborts a slow body read; a genuine mid-stream
 *  failure THROWS instead of returning a silently-partial body. */
async function readCapped(res: Response, maxBytes: number, signal?: AbortSignal): Promise<SafeFetchResult> {
  const contentType = res.headers.get('content-type') ?? ''
  const finalUrl = res.url || ''
  const reader = res.body?.getReader()
  if (!reader) {
    const text = await res.text().catch(() => '')
    return { status: res.status, finalUrl, contentType, body: text.slice(0, maxBytes), truncated: text.length > maxBytes }
  }
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  try {
    for (;;) {
      if (signal?.aborted) throw new SafeFetchError('request timed out during body read', 'timeout')
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        chunks.push(value.slice(0, Math.max(0, value.byteLength - (total - maxBytes))))
        truncated = true
        break
      }
      chunks.push(value)
    }
  } catch (err) {
    if (err instanceof SafeFetchError) throw err
    // A mid-stream network error/abort is NOT a complete body — surface it
    // rather than returning what happened to buffer as if it were the answer.
    throw new SafeFetchError(
      signal?.aborted ? 'request timed out during body read' : err instanceof Error ? err.message : String(err),
      signal?.aborted ? 'timeout' : 'network'
    )
  } finally {
    try {
      await reader.cancel()
    } catch (err) {
      // Cleanup of an already-failed/closed stream. Absorbed deliberately: the
      // caller's real error is what matters and must not be masked by this one.
      void err
    }
  }
  const buf = Buffer.concat(chunks.map((c) => Buffer.from(c)))
  return { status: res.status, finalUrl, contentType, body: buf.toString('utf8'), truncated }
}

export interface SafeFetchBinaryResult {
  status: number
  finalUrl: string
  contentType: string
  buffer: Buffer
  truncated: boolean
  /**
   * Response headers, lower-cased. Present so a caller can implement correct
   * HTTP behaviour (honouring `Retry-After` on a 429/503, reading
   * `Content-Length`) WITHOUT reaching for a bare `fetch` to get at the live
   * Response — which is how an unguarded request path gets reintroduced.
   */
  headers: Record<string, string>
}

const DEFAULT_BINARY_MAX_BYTES = 16 * 1024 * 1024 // 16 MiB — generous for media attachments

/**
 * SSRF-hardened fetch that returns the raw response body as a Buffer instead
 * of utf8-decoded text — required for binary payloads (images/video/audio)
 * where `safeFetch`'s text decoding would corrupt the data. Shares every
 * defense with `safeFetch` (scheme allow-list, DNS/IP firewall + pinning,
 * validated redirect hops, byte cap) — this is the only difference.
 *
 * Use this whenever an agent tool or bridge needs to fetch a REMOTE URL and
 * hand the bytes to a third-party API/library (e.g. WhatsApp media send) —
 * never let that library `fetch()` the URL itself, or the SSRF firewall is
 * bypassed entirely.
 */
export async function safeFetchBinary(rawUrl: string, opts: SafeFetchOptions = {}): Promise<SafeFetchBinaryResult> {
  const maxBytes = opts.maxBytes ?? DEFAULT_BINARY_MAX_BYTES
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  const allow = new Set((opts.allowHosts ?? []).map((h) => h.toLowerCase()))

  let current = rawUrl
  const initialOrigin = originOf(rawUrl)
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const url = parseHttpUrl(current)
    const hopAllow = hop === 0 || url.origin === initialOrigin ? allow : new Set<string>()
    const pinned = await assertPublicHost(url.hostname, hopAllow)
    const dispatch = resolveDispatch(pinned)

    const ctl = new AbortController()
    const onAbort = (): void => ctl.abort()
    if (opts.signal) {
      if (opts.signal.aborted) ctl.abort()
      else opts.signal.addEventListener('abort', onAbort, { once: true })
    }
    const timer = setTimeout(() => ctl.abort(), timeoutMs)

    let res: Response
    try {
      res = await fetch(url.toString(), {
        method: methodForHop(hop, opts.method),
        headers: stripBodyHeaders(
          headersForHop(
            { 'user-agent': 'Mozilla/5.0 (compatible; CodexaAgent/1.0)', accept: '*/*' },
            opts.headers,
            url.origin,
            initialOrigin
          ),
          hop
        ),
        ...(hop === 0 && opts.body !== undefined ? { body: opts.body } : {}),
        redirect: 'manual',
        signal: ctl.signal,
        ...dispatch
      })
    } catch (err) {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      closeDispatcher(dispatch)
      if (ctl.signal.aborted && !opts.signal?.aborted) {
        throw new SafeFetchError(`request timed out after ${timeoutMs}ms`, 'timeout')
      }
      throw new SafeFetchError(err instanceof Error ? err.message : String(err), 'network')
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (loc) {
        clearTimeout(timer)
        opts.signal?.removeEventListener('abort', onAbort)
        closeDispatcher(dispatch)
        if (hop === maxRedirects) throw new SafeFetchError('too many redirects', 'redirect')
        current = new URL(loc, url).toString()
        continue
      }
    }

    try {
      return await readCappedBinary(res, maxBytes, ctl.signal)
    } finally {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      closeDispatcher(dispatch)
    }
  }
  throw new SafeFetchError('too many redirects', 'redirect')
}

/** Like `readCapped` but preserves the raw bytes instead of utf8-decoding them. */
async function readCappedBinary(res: Response, maxBytes: number, signal?: AbortSignal): Promise<SafeFetchBinaryResult> {
  const contentType = res.headers.get('content-type') ?? ''
  const finalUrl = res.url || ''
  const headers: Record<string, string> = {}
  res.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v
  })
  const reader = res.body?.getReader()
  if (!reader) {
    const buf = Buffer.from(await res.arrayBuffer().catch(() => new ArrayBuffer(0)))
    const truncated = buf.byteLength > maxBytes
    return { status: res.status, finalUrl, contentType, headers, buffer: truncated ? buf.subarray(0, maxBytes) : buf, truncated }
  }
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  try {
    for (;;) {
      if (signal?.aborted) throw new SafeFetchError('request timed out during body read', 'timeout')
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        chunks.push(value.slice(0, Math.max(0, value.byteLength - (total - maxBytes))))
        truncated = true
        break
      }
      chunks.push(value)
    }
  } catch (err) {
    if (err instanceof SafeFetchError) throw err
    throw new SafeFetchError(
      signal?.aborted ? 'request timed out during body read' : err instanceof Error ? err.message : String(err),
      signal?.aborted ? 'timeout' : 'network'
    )
  } finally {
    try {
      await reader.cancel()
    } catch (err) {
      // Cleanup of an already-failed/closed stream. Absorbed deliberately: the
      // caller's real error is what matters and must not be masked by this one.
      void err
    }
  }
  const buffer = Buffer.concat(chunks.map((c) => Buffer.from(c)))
  return { status: res.status, finalUrl, contentType, headers, buffer, truncated }
}

/**
 * True when `ip` is a link-local address (IPv4 169.254.0.0/16 — including cloud
 * metadata 169.254.169.254 — or IPv6 fe80::/10, or an IPv4-mapped/embedded
 * IPv6 representation of 169.254.0.0/16).
 */
export function isLinkLocalAddress(ip: string): boolean {
  const host = bareHost(ip.trim().toLowerCase()).split('%')[0] ?? ''
  const v = net.isIP(host)
  if (v === 4) {
    const parts = host.split('.').map(Number)
    return parts.length === 4 && parts[0] === 169 && parts[1] === 254
  }
  if (v === 6) {
    const g = parseV6Groups(host)
    if (!g || g.length !== 8) return true
    const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number]
    if ((g0 & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
    const topZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0
    if (topZero && (g5 === 0 || g5 === 0xffff)) {
      const a = (g6 >> 8) & 0xff
      const b = g6 & 0xff
      if (a === 169 && b === 254) return true
    }
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
      const a = (g6 >> 8) & 0xff
      const b = g6 & 0xff
      if (a === 169 && b === 254) return true
    }
    void g7
    return false
  }
  return false
}

/**
 * Validate a user-configured service base URL (e.g., remote GPU TTS/STT or
 * local sidecar). Allows loopback and LAN hosts explicitly configured by the
 * owner, while rejecting non-http(s) schemes, embedded userinfo credentials,
 * excessive hostnames, and link-local / cloud metadata IPs (`169.254.169.254`,
 * `fe80::/10`, `::ffff:169.254.169.254`).
 *
 * Returns the normalized base URL without trailing slashes, or `null` if
 * empty, malformed, or blocked.
 */
export function validateConfiguredEndpoint(raw: string): string | null {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '')
  if (!trimmed) return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch (err) {
    log.debug('validateConfiguredEndpoint: malformed URL', err)
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username || url.password) return null
  if (url.hostname.length === 0 || url.hostname.length > 253) return null
  const host = bareHost(url.hostname.toLowerCase())
  if (net.isIP(host) && isLinkLocalAddress(host)) return null
  if (host === 'metadata.google.internal' || host === 'metadata.goog') return null
  return trimmed
}

/**
 * Read a Fetch `Response` body into a Buffer with a strict maximum byte ceiling.
 * Cancels the stream and throws `SafeFetchError(..., 'size')` as soon as the
 * cap is exceeded so a hostile or misconfigured endpoint cannot OOM the main
 * process. Tolerates test mocks that expose `arrayBuffer()` without `body`.
 */
export async function readResponseCapped(res: Response, maxBytes: number): Promise<Buffer> {
  const contentLength = Number(res.headers?.get?.('content-length'))
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    try {
      await res.body?.cancel()
    } catch (err) {
      log.debug('readResponseCapped: body cancel failed', err)
    }
    throw new SafeFetchError(`response exceeds ${maxBytes} byte limit`, 'size')
  }
  const reader = res.body?.getReader?.()
  if (!reader) {
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      throw new SafeFetchError(`response exceeds ${maxBytes} byte limit`, 'size')
    }
    return buf
  }
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        throw new SafeFetchError(`response exceeds ${maxBytes} byte limit`, 'size')
      }
      chunks.push(value)
    }
  } finally {
    try {
      await reader.cancel()
    } catch (err) {
      log.debug('readResponseCapped: reader cancel failed', err)
    }
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)))
}

/**
 * True when `hostname` refers strictly to the local loopback interface
 * (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`, or IPv4-mapped loopback
 * `::ffff:127.x.x.x`). Used to decide when plaintext `http://` is acceptable
 * for local sidecars while requiring `https://` for all remote endpoints.
 */
export function isLoopbackHostname(hostname: string): boolean {
  const host = bareHost((hostname ?? '').trim().toLowerCase()).split('%')[0] ?? ''
  if (!host) return false
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const v = net.isIP(host)
  if (v === 4) {
    return host.startsWith('127.')
  }
  if (v === 6) {
    const g = parseV6Groups(host)
    if (!g || g.length !== 8) return false
    const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number]
    const topZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0
    if (topZero && g5 === 0 && g6 === 0 && g7 === 1) return true // ::1
    if (topZero && g5 === 0xffff && ((g6 >> 8) & 0xff) === 127) return true // ::ffff:127.x.x.x
  }
  return false
}

/**
 * Validate a configured cloud service endpoint (e.g. remote TTS / STT server).
 *
 * Extends {@link validateConfiguredEndpoint} with transport & port hardening:
 *  - Rejects plaintext `http://` for ALL non-loopback hosts so bearer tokens
 *    and user audio are never transmitted in cleartext over a network.
 *  - Rejects unspecified addresses (`0.0.0.0`, `::`) and internal service ports.
 *  - Retains cloud-metadata / link-local / userinfo / scheme checks.
 */
export function validateSecureEndpoint(raw: string): string | null {
  const base = validateConfiguredEndpoint(raw)
  if (!base) return null
  let url: URL
  try {
    url = new URL(base)
  } catch (err) {
    log.debug('validateSecureEndpoint: URL re-parse failed', err)
    return null
  }
  const host = bareHost(url.hostname.toLowerCase())
  if (host === '0.0.0.0' || host === '::') return null
  const port = url.port ? parseInt(url.port, 10) : (url.protocol === 'https:' ? 443 : 80)
  if (isInternalServicePort(port)) {
    log.warn(`validateSecureEndpoint: blocked internal service port ${port}`)
    return null
  }
  if (url.protocol === 'http:' && !isLoopbackHostname(url.hostname)) {
    log.warn(`validateSecureEndpoint: refusing plaintext http:// for non-loopback host "${host}" — use https://`)
    return null
  }
  return base
}

/**
 * Read an HTTP error response body with a strict byte ceiling so a hostile or
 * misconfigured server cannot cause unbounded memory allocation via `res.text()`.
 */
export async function readErrorTextCapped(res: Response, maxBytes = 4096): Promise<string> {
  try {
    if (res.body || typeof res.arrayBuffer === 'function') {
      const buf = await readResponseCapped(res, maxBytes)
      return buf.toString('utf8')
    }
    if (typeof res.text === 'function') {
      return (await res.text()).slice(0, maxBytes)
    }
    return ''
  } catch (err) {
    // Size cap exceeded or stream failed — body already cancelled inside readResponseCapped.
    log.debug('readErrorTextCapped: error body read aborted or failed', err)
    return ''
  }
}

/**
 * Cancel an unread Fetch response body so undici/keep-alive sockets return cleanly
 * to the connection pool instead of leaking or stalling.
 */
export async function cancelResponseBody(res: Response, context: string): Promise<void> {
  if (!res.body) return
  try {
    await res.body.cancel()
  } catch (err) {
    log.debug(`cancelResponseBody(${context}): cancel failed`, err)
  }
}

/**
 * Create a Fetch wrapper that re-validates every request URL against the SSRF
 * firewall (`assertPublicHost` for non-loopback hosts, or strict loopback check)
 * and pins the resolved IP address into a per-request undici dispatcher so DNS
 * rebinding cannot bypass a one-time connect check (BUG-170).
 */
export function createPinnedFetch(opts: { allowHosts?: string[]; allowLoopback?: boolean } = {}): typeof fetch {
  const allowSet = new Set((opts.allowHosts ?? []).map((h) => h.toLowerCase()))
  const allowLoopback = opts.allowLoopback === true
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new SafeFetchError(`Blocked protocol "${parsed.protocol}" in pinned fetch`, 'protocol')
    }
    const host = bareHost(parsed.hostname.toLowerCase())
    if (isLoopbackHostname(host)) {
      if (!allowLoopback && !allowSet.has(host)) {
        throw new SafeFetchError(`Blocked loopback host "${host}" in pinned fetch`, 'ssrf')
      }
      return fetch(input, { ...init, redirect: 'error' })
    }
    if (parsed.protocol !== 'https:') {
      throw new SafeFetchError(`Refusing plaintext http:// to non-loopback host "${host}"`, 'protocol')
    }
    const pinnedIp = await assertPublicHost(parsed.hostname, allowSet)
    const dispatch = resolveDispatch(pinnedIp)
    try {
      const undiciInit: RequestInit & { dispatcher?: unknown } = {
        ...init,
        redirect: 'error',
        ...dispatch
      }
      return await fetch(input, undiciInit)
    } finally {
      closeDispatcher(dispatch)
    }
  }
}



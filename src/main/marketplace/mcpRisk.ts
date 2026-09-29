import { createLogger } from '@shared/logger'
import type { McpInstallSpec } from '@shared/ipc'
import { declaredEnvKeys, publisherOf, type RegistryServer } from './mcpRegistryClient'

const log = createLogger('mcp:risk')

/**
 * RISK SCORING for a candidate MCP server — deliberately separate from relevance.
 *
 * ── Why two scores and not one ───────────────────────────────────────────────
 * A highly relevant server can be completely unacceptable to install, and
 * averaging relevance with risk hides exactly that case: the most tempting
 * candidate is precisely the one whose risk must stay legible. So relevance is
 * scored by `skillIndex.scoreSkill` (lexical match against the capability the
 * agent needs) and risk is scored here, and the two are NEVER combined into a
 * single number. The agent sees both.
 *
 * ── Why a band and not a bare number ────────────────────────────────────────
 * `0.62` means nothing to a model deciding whether to ask the owner. The band is
 * what drives policy:
 *
 *   • `trusted`   (≥0.75) — eligible for an agent-initiated approval request
 *   • `caution`   (0.45–0.75) — eligible, but the approval MUST show the reasons
 *   • `untrusted` (<0.45) — refused for agent-initiated install entirely; the
 *     owner can still add it by hand in Settings, which is a deliberate choice
 *     rather than something an agent talked itself into.
 *
 * ── Hard blocks are not scores ───────────────────────────────────────────────
 * Some conditions are disqualifying regardless of how well a server scores
 * elsewhere, so they are returned as a `blocked` reason rather than as lost
 * points. A high score must never be able to outvote them.
 *
 * Pure module: no I/O, no clock except an injected `now`.
 */

export type RiskBand = 'trusted' | 'caution' | 'untrusted'

export interface RiskWeights {
  sourceAuthenticity: number
  publisher: number
  permissionBreadth: number
  toolSurface: number
  maintenance: number
  versionHygiene: number
  transport: number
  adoption: number
  license: number
}

/**
 * Weights sum to 1.0 so the score is directly interpretable. Source authenticity
 * leads because provenance is the signal that gates every other one: a claim
 * about maintenance or license means little if the source itself is unverified.
 */
export const RISK_WEIGHTS: RiskWeights = {
  sourceAuthenticity: 0.2,
  publisher: 0.15,
  permissionBreadth: 0.15,
  toolSurface: 0.15,
  maintenance: 0.1,
  versionHygiene: 0.1,
  transport: 0.05,
  adoption: 0.05,
  license: 0.05
}

export const TRUSTED_MIN = 0.75
export const CAUTION_MIN = 0.45

/** Where a candidate came from. Ordered by how much the origin itself attests. */
export type CandidateSource = 'official-registry' | 'curated-catalog' | 'github' | 'manual-url'

const DAY_MS = 86_400_000
/** Releases older than this score 0 on maintenance (abandoned in practice). */
const STALE_RELEASE_DAYS = 540
/** Env keys requested beyond this count is treated as maximally broad. */
const PERMISSION_CEILING = 8

const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0)

/** Everything the scorer needs. Every field optional except `source`: an unknown
 *  signal must cost points rather than be assumed good. */
export interface RiskInput {
  source: CandidateSource
  /** Registry status: `active` | `deprecated` | `deleted` | unknown. */
  status?: string
  /** True when the registry/package host verified publisher ownership. */
  publisherVerified?: boolean
  /** Server name, for the typosquat check. */
  name?: string
  publisher?: string
  /** Env var / header names the server asks for. */
  envKeys?: readonly string[]
  /** Tool inventory from `probe()`. Absent = not yet inspected. */
  tools?: ReadonlyArray<{ name: string; destructive: boolean }>
  /** Last release / repo push time (ms). */
  lastReleaseAt?: number
  /** The concrete launch spec that would be persisted. */
  spec?: McpInstallSpec
  /** Result of running the spec past `McpCommandValidator`. */
  launchAllowed?: boolean
  launchRejection?: string
  /** Downloads or stars, whichever the source provides. */
  adoption?: number
  license?: string
  /** Known-good names to typosquat-check against (catalog + registry names). */
  knownNames?: readonly string[]
}

export interface RiskAssessment {
  /** [0,1] — HIGHER IS SAFER. */
  score: number
  band: RiskBand
  /** Why the score is not 1.0, in descending order of cost. Shown to the owner. */
  reasons: string[]
  /** Present ⇒ disqualified outright; `band` is forced to `untrusted`. */
  blocked?: string
  /** Per-dimension breakdown, for tests and for the Settings UI. */
  signals: Record<keyof RiskWeights, number>
}

const SOURCE_SCORE: Record<CandidateSource, number> = {
  'official-registry': 1,
  'curated-catalog': 1,
  github: 0.5,
  // A raw URL the agent found somewhere attests nothing about itself.
  'manual-url': 0.15
}

/** OSI-recognized identifiers worth crediting. Presence matters more than which. */
const KNOWN_LICENSES = new Set([
  'mit', 'apache-2.0', 'apache 2.0', 'bsd-2-clause', 'bsd-3-clause', 'isc',
  'mpl-2.0', 'gpl-2.0', 'gpl-3.0', 'lgpl-3.0', 'agpl-3.0', 'unlicense', '0bsd'
])

/**
 * Levenshtein distance, bounded: returns `max + 1` as soon as it is certain the
 * distance exceeds `max`, so a long-name comparison stops early. Pure.
 */
export function editDistance(a: string, b: string, max = 3): number {
  if (a === b) return 0
  if (Math.abs(a.length - b.length) > max) return max + 1
  const n = b.length
  // Two rolling rows. `?? 0` on every read is not defensiveness — the project
  // compiles with `noUncheckedIndexedAccess`, and every index below is provably in
  // bounds, so the fallback is unreachable and costs nothing.
  let prev = new Int32Array(n + 1)
  let curr = new Int32Array(n + 1)
  for (let j = 0; j <= n; j += 1) prev[j] = j
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i
    let rowMin = i
    for (let j = 1; j <= n; j += 1) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1
      const v = Math.min((curr[j - 1] ?? 0) + 1, (prev[j] ?? 0) + 1, (prev[j - 1] ?? 0) + cost)
      curr[j] = v
      if (v < rowMin) rowMin = v
    }
    // Every remaining path must pass through this row, so if the whole row already
    // exceeds `max` the final distance does too.
    if (rowMin > max) return max + 1
    const swap = prev
    prev = curr
    curr = swap
  }
  return prev[n] ?? max + 1
}

/** The bare server segment of a reverse-DNS name (`io.github.foo/bar` → `bar`). */
function serverSegment(name: string): string {
  const slash = name.indexOf('/')
  return (slash > 0 ? name.slice(slash + 1) : name).toLowerCase()
}

/**
 * A name that is suspiciously close to a known server's but published by SOMEONE
 * ELSE — the classic typosquat. Same publisher is fine (that is just a rename or
 * a sibling package). Returns the name it is impersonating, or null.
 */
export function typosquatOf(
  name: string,
  knownNames: readonly string[],
  maxDistance = 2
): string | null {
  const candidate = serverSegment(name)
  if (candidate.length < 4) return null
  const mine = publisherOf(name).toLowerCase()
  for (const known of knownNames) {
    if (known === name) return null
    const target = serverSegment(known)
    if (target.length < 4) continue
    if (publisherOf(known).toLowerCase() === mine) continue
    const d = editDistance(candidate, target, maxDistance)
    if (d > 0 && d <= maxDistance) return known
  }
  return null
}

/**
 * Parse a URL without throwing. A malformed URL is reported as `null`, and every
 * caller treats that as unsafe rather than as "no opinion" — an endpoint we cannot
 * even parse is not an endpoint we should launch.
 */
function parseUrl(raw: string): { protocol: string; host: string } | null {
  try {
    const u = new URL(raw)
    return { protocol: u.protocol, host: u.hostname.toLowerCase().replace(/^\[|\]$/g, '') }
  } catch (err) {
    // Reason only, not the stack: a malformed endpoint is an expected input
    // condition from a third-party registry, not a defect in this process.
    log.warn(`unparseable MCP endpoint url "${raw.slice(0, 120)}": ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

const isLoopback = (host: string): boolean => host === 'localhost' || host === '::1' || /^127\./.test(host)

/** Non-loopback, non-https remote — refused outright, not merely penalized. */
function insecureRemote(spec: McpInstallSpec | undefined): boolean {
  if (!spec?.url) return false
  const u = parseUrl(spec.url)
  if (!u) return true
  return !isLoopback(u.host) && u.protocol !== 'https:'
}

/**
 * Assess one candidate. `now` is injected so tests are deterministic.
 */
export function assessMcpRisk(input: RiskInput, now = Date.now()): RiskAssessment {
  const reasons: string[] = []

  // ── Hard blocks, checked before scoring ───────────────────────────────────
  // These are not "very risky", they are disqualifying — so they cannot be
  // outvoted by a strong score elsewhere.
  let blocked: string | undefined
  if (input.status === 'deleted') {
    blocked = 'the registry has DELETED this server, which signals spam, malware or illegal content'
  } else if (input.launchAllowed === false) {
    blocked = `its launch command is refused by the command validator${input.launchRejection ? `: ${input.launchRejection}` : ''}`
  } else if (insecureRemote(input.spec)) {
    blocked = 'its remote endpoint is not https (and is not loopback)'
  } else if (input.name && input.knownNames && input.knownNames.length > 0) {
    const squat = typosquatOf(input.name, input.knownNames)
    if (squat) blocked = `its name is suspiciously close to "${squat}" but from a different publisher (possible typosquat)`
  }

  // ── Dimension scores (1 = safest) ─────────────────────────────────────────
  const sourceAuthenticity = SOURCE_SCORE[input.source] ?? 0.15
  if (sourceAuthenticity < 1) reasons.push(`source is ${input.source.replace(/-/g, ' ')}, not the official registry`)

  const publisher = input.publisherVerified === true ? 1 : input.publisherVerified === false ? 0.3 : 0.5
  if (publisher < 1) {
    reasons.push(input.publisherVerified === false ? 'publisher ownership is NOT verified' : 'publisher verification is unknown')
  }

  const envKeys = input.envKeys ?? []
  const permissionBreadth = clamp01(1 - envKeys.length / PERMISSION_CEILING)
  if (envKeys.length > 0) {
    reasons.push(
      `asks for ${envKeys.length} environment secret${envKeys.length === 1 ? '' : 's'}: ${envKeys.slice(0, 6).join(', ')}`
    )
  }

  // Tool surface: the destructive fraction of what it exposes. NOT inspected yet
  // is scored as the midpoint — unknown must cost something, or skipping the
  // probe would look safer than doing it.
  let toolSurface = 0.5
  if (input.tools) {
    if (input.tools.length === 0) {
      toolSurface = 0.4
      reasons.push('exposes no tools at all, so it would add nothing')
    } else {
      const destructive = input.tools.filter((t) => t.destructive).length
      toolSurface = clamp01(1 - destructive / input.tools.length)
      if (destructive > 0) {
        reasons.push(`${destructive} of ${input.tools.length} tools can modify things (approval-gated on every call)`)
      }
    }
  } else {
    reasons.push('tool surface not inspected yet — run inspect_mcp_server before installing')
  }

  let maintenance = 0.4
  if (typeof input.lastReleaseAt === 'number' && input.lastReleaseAt > 0) {
    const ageDays = Math.max(0, (now - input.lastReleaseAt) / DAY_MS)
    maintenance = clamp01(1 - ageDays / STALE_RELEASE_DAYS)
    if (ageDays > 365) reasons.push(`last updated ${Math.round(ageDays / 30)} months ago`)
  } else {
    reasons.push('no release date available, so maintenance is unknown')
  }

  // Version hygiene: a pinned `pkg@1.2.3` is the whole basis of "approved
  // artifact = executed artifact". A floating tag voids it.
  const args = input.spec?.args ?? []
  const pinned = args.some((a) => /@\d+\.\d+\.\d+/.test(a))
  const floating = args.some((a) => /@(latest|next|beta|\*)$/i.test(a))
  const versionHygiene = input.spec?.url ? 0.6 : pinned && !floating ? 1 : floating ? 0 : 0.3
  if (versionHygiene < 1) {
    reasons.push(
      input.spec?.url
        ? 'a remote endpoint cannot be version-pinned, so its behaviour can change without notice'
        : floating
          ? 'the launch command uses a FLOATING version tag, so what runs may differ from what you approve'
          : 'the launch command is not version-pinned'
    )
  }

  let transport = 0.6
  if (input.spec?.url) {
    const u = parseUrl(input.spec.url)
    transport = u ? (isLoopback(u.host) ? 1 : 0.6) : 0
  } else if (input.spec?.command) {
    // A local stdio child process is the most containable transport.
    transport = 1
  }

  const adoption = clamp01(Math.log1p(Math.max(0, input.adoption ?? 0)) / Math.log1p(1000))
  if ((input.adoption ?? 0) <= 0) reasons.push('no adoption signal (downloads/stars) available')

  const licenseId = (input.license ?? '').trim().toLowerCase()
  const license = licenseId ? (KNOWN_LICENSES.has(licenseId) ? 1 : 0.6) : 0.2
  if (license < 1) reasons.push(licenseId ? `unrecognized license "${input.license}"` : 'no license declared')

  if (input.status === 'deprecated') {
    reasons.push('the registry marks this server DEPRECATED')
  }

  const signals: Record<keyof RiskWeights, number> = {
    sourceAuthenticity,
    publisher,
    permissionBreadth,
    toolSurface,
    maintenance,
    versionHygiene,
    transport,
    adoption,
    license
  }

  let score = 0
  for (const key of Object.keys(RISK_WEIGHTS) as Array<keyof RiskWeights>) {
    score += RISK_WEIGHTS[key] * clamp01(signals[key])
  }
  // A deprecated server is still installable but should never read as trusted.
  if (input.status === 'deprecated') score = Math.min(score, CAUTION_MIN + 0.1)
  score = clamp01(score)

  return {
    score,
    band: blocked ? 'untrusted' : bandFor(score),
    reasons,
    ...(blocked ? { blocked } : {}),
    signals
  }
}

/** Band for a bare score (no hard blocks considered). */
export function bandFor(score: number): RiskBand {
  if (score >= TRUSTED_MIN) return 'trusted'
  if (score >= CAUTION_MIN) return 'caution'
  return 'untrusted'
}

/** True when the agent may ASK the owner to install this. */
export function agentMayRequestInstall(assessment: RiskAssessment): boolean {
  return !assessment.blocked && assessment.band !== 'untrusted'
}

/**
 * Build the risk input for a registry server. Kept here (not in the client) so
 * the client stays a pure transport and this module owns every risk judgement.
 */
export function riskInputForRegistryServer(
  server: RegistryServer,
  extra: {
    spec?: McpInstallSpec
    launchAllowed?: boolean
    launchRejection?: string
    tools?: ReadonlyArray<{ name: string; destructive: boolean }>
    knownNames?: readonly string[]
    publisherVerified?: boolean
    adoption?: number
    license?: string
  } = {}
): RiskInput {
  return {
    source: 'official-registry',
    status: server.status,
    name: server.name,
    publisher: server.publisher,
    envKeys: declaredEnvKeys(server),
    ...(server.updatedAt === undefined ? {} : { lastReleaseAt: server.updatedAt }),
    ...extra
  }
}

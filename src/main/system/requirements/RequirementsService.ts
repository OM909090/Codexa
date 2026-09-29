import { createLogger } from '@shared/logger'
import { buildRegistry } from './registry'
import { defaultDetector } from './detect'
import type {
  Feature,
  FeatureReadiness,
  Requirement,
  RequirementDetector,
  RequirementStatus,
  RequirementsReport
} from './types'

const log = createLogger('requirements')

/**
 * Cross-platform preflight for the external runtime requirements Codexa's
 * optional features depend on (voice, web search, video, desktop control,
 * terminal, marketplace, semantic recall).
 *
 * It (1) DETECTS what is present on this machine and (2) aggregates that into
 * per-feature READINESS, so the UI can show exactly what to install before a
 * feature is enabled — the "check" half of the first-run check → install →
 * enable flow. It reports readiness; it never enforces it, matching the app's
 * existing graceful-degradation model.
 *
 * Detection is injected (see {@link RequirementDetector}) so the service is
 * fully unit-testable without spawning anything, and the same code path works
 * identically on Linux, macOS, and Windows via the platform-aware registry.
 */
export class RequirementsService {
  private readonly detector: RequirementDetector
  private readonly platform: NodeJS.Platform
  private cached: RequirementsReport | null = null

  constructor(opts: { detector?: RequirementDetector; platform?: NodeJS.Platform } = {}) {
    this.detector = opts.detector ?? defaultDetector
    this.platform = opts.platform ?? process.platform
  }

  /**
   * Run every applicable probe and build the readiness report. Best-effort: a
   * detector that throws marks that one requirement missing and never aborts the
   * overall check. Probes run in parallel.
   */
  async check(): Promise<RequirementsReport> {
    const registry = buildRegistry(this.platform)
    const requirements = await Promise.all(registry.map((req) => this.detectOne(req)))
    const features = aggregateReadiness(registry, requirements)
    const report: RequirementsReport = {
      platform: this.platform,
      requirements,
      features,
      checkedAt: Date.now()
    }
    this.cached = report
    const notReady = features.filter((f) => f.status !== 'ready')
    if (notReady.length > 0) {
      log.info(
        'feature readiness:',
        notReady.map((f) => `${f.feature}=${f.status}`).join(', ')
      )
    }
    return report
  }

  /** The most recent report, or null before the first {@link check}. */
  last(): RequirementsReport | null {
    return this.cached
  }

  private async detectOne(req: Requirement): Promise<RequirementStatus> {
    let present = false
    let resolved: string | undefined
    try {
      const r = await this.detector(req)
      present = r.present
      resolved = r.resolved
    } catch (err) {
      // A probe that throws is treated as "missing" — a preflight check must
      // never itself become a boot/runtime failure.
      log.debug(`requirement probe failed for ${req.id}; treating as missing`, err)
    }
    return {
      id: req.id,
      label: req.label,
      features: req.features,
      optional: req.optional,
      present,
      ...(resolved ? { resolved } : {}),
      ...(present ? {} : { detail: req.installHint })
    }
  }
}

/**
 * Aggregate requirement statuses into per-feature readiness. PURE (no I/O) so it
 * is directly unit-testable.
 *
 *   ready       — every requirement for the feature is present.
 *   unavailable — a REQUIRED requirement is missing (no fallback exists).
 *   degraded    — only OPTIONAL requirements are missing (a fallback keeps the
 *                 feature useful, e.g. web search via a hosted endpoint when no
 *                 container runtime is installed).
 */
export function aggregateReadiness(
  registry: Requirement[],
  statuses: RequirementStatus[]
): FeatureReadiness[] {
  const byId = new Map(statuses.map((s) => [s.id, s]))
  const features = new Set<Feature>()
  for (const req of registry) for (const f of req.features) features.add(f)

  const out: FeatureReadiness[] = []
  for (const feature of features) {
    const reqs = registry.filter((r) => r.features.includes(feature))
    const missingRequired: string[] = []
    const missingOptional: string[] = []
    for (const req of reqs) {
      if (byId.get(req.id)?.present) continue
      if (req.optional) missingOptional.push(req.id)
      else missingRequired.push(req.id)
    }
    const status: FeatureReadiness['status'] =
      missingRequired.length > 0 ? 'unavailable' : missingOptional.length > 0 ? 'degraded' : 'ready'
    out.push({ feature, status, missingRequired, missingOptional })
  }
  // Deterministic order (stable output + stable tests).
  out.sort((a, b) => a.feature.localeCompare(b.feature))
  return out
}

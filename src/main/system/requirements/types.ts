/**
 * Types for the cross-platform requirements preflight.
 *
 * A "requirement" is an external runtime dependency (a binary, a container
 * engine, the voice venv, …) that one or more optional FEATURES need. The
 * service detects what's present on this machine and aggregates it into
 * per-feature readiness so the UI can show exactly what to install before a
 * feature is enabled — the "check" half of the check → install → enable flow.
 */

/** A user-facing capability whose availability depends on external requirements. */
export type Feature =
  | 'voice'
  | 'search'
  | 'desktop'
  | 'terminal'
  | 'recall'
  | 'marketplace'

/** How a requirement's presence is detected. */
export type RequirementKind =
  | 'binary' // an executable resolvable on PATH (`which` / `where`)
  | 'containerRuntime' // a WORKING container engine (`docker info` / `podman info`)
  | 'venvPython' // the voice venv's python interpreter file
  | 'venvBin' // a console script inside the voice venv
  | 'file' // a specific absolute file exists

/** A single external requirement the app can detect + guide the user to install. */
export interface Requirement {
  /** Stable id (e.g. 'ffmpeg', 'container-runtime'). */
  id: string
  /** Short human label for the UI. */
  label: string
  /** The feature(s) this requirement gates. */
  features: Feature[]
  /** Detection method. */
  kind: RequirementKind
  /**
   * Detection target(s), interpreted per {@link kind}:
   *  - binary: candidate executable names to look up (first found wins)
   *  - containerRuntime: engine names to try (`docker`, `podman`)
   *  - venvBin: the script name inside the venv (probes[0])
   *  - file: the absolute path (probes[0])
   *  - venvPython: ignored (the path is derived from paths.venvPython())
   */
  probes: string[]
  /**
   * When true, the feature still provides value WITHOUT this requirement (a
   * graceful fallback exists), so its absence DEGRADES rather than DISABLES the
   * feature. When false, the feature is unavailable until it is installed.
   */
  optional: boolean
  /** Platforms this requirement applies to. */
  platforms: NodeJS.Platform[]
  /** One-line, platform-aware install hint shown when it is missing. */
  installHint: string
}

/** The detected state of one requirement on this machine. */
export interface RequirementStatus {
  id: string
  label: string
  features: Feature[]
  optional: boolean
  present: boolean
  /** Where it was found (resolved binary path / engine name / file path). */
  resolved?: string
  /** The install hint, surfaced only when the requirement is missing. */
  detail?: string
}

/** Readiness of one feature, aggregated from its requirements. */
export interface FeatureReadiness {
  feature: Feature
  /**
   * ready       — every requirement present.
   * degraded    — only OPTIONAL requirements missing (a fallback keeps it useful).
   * unavailable — at least one REQUIRED requirement missing.
   */
  status: 'ready' | 'degraded' | 'unavailable'
  missingRequired: string[]
  missingOptional: string[]
}

/** The full preflight report for this machine. */
export interface RequirementsReport {
  platform: NodeJS.Platform
  requirements: RequirementStatus[]
  features: FeatureReadiness[]
  /** Epoch ms when the check ran. */
  checkedAt: number
}

/**
 * Resolves whether ONE requirement is present. Injected into the service so the
 * detection I/O (spawning `which`/`where`/`docker info`, stat-ing files) can be
 * faked in tests — the aggregation logic is then exercised without any spawns.
 */
export type RequirementDetector = (
  req: Requirement
) => Promise<{ present: boolean; resolved?: string }>

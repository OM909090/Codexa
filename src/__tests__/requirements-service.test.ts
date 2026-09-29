import { describe, it, expect } from 'vitest'
import { buildRegistry } from '../main/system/requirements/registry'
import { RequirementsService, aggregateReadiness } from '../main/system/requirements/RequirementsService'
import type { Requirement, RequirementDetector, RequirementStatus } from '../main/system/requirements/types'

/**
 * The requirements preflight is the "check" half of the Windows-port first-run
 * check → install → enable flow. These tests pin the two properties that must
 * hold on EVERY platform without spawning a single process:
 *   1. the registry surfaces the right, platform-appropriate requirements, and
 *   2. per-feature readiness is derived correctly (ready / degraded / unavailable)
 *      from whatever the (injected) detector reports.
 */

/** A detector driven by a present-id allow-list — no real probing. */
function fakeDetector(presentIds: Set<string>): RequirementDetector {
  return async (req: Requirement) =>
    presentIds.has(req.id) ? { present: true, resolved: `/fake/${req.id}` } : { present: false }
}

/** All requirement ids for a platform (so "everything present" is easy to build). */
function allIds(platform: NodeJS.Platform): Set<string> {
  return new Set(buildRegistry(platform).map((r) => r.id))
}

describe('requirements registry (platform filtering)', () => {
  it('surfaces X11 desktop tools on linux and not on windows', () => {
    const linux = buildRegistry('linux').map((r) => r.id)
    expect(linux).toContain('xdotool')
    expect(linux).toContain('wmctrl')
    expect(linux).toContain('imagemagick-import')
    expect(linux).not.toContain('terminal-shell')
    expect(linux).not.toContain('cua-driver')
  })

  it('surfaces Windows shell + driver on windows and not the X11 tools', () => {
    const win = buildRegistry('win32').map((r) => r.id)
    expect(win).toContain('terminal-shell')
    expect(win).toContain('cua-driver')
    expect(win).not.toContain('xdotool')
    expect(win).not.toContain('wmctrl')
  })

  it('keeps the cross-platform core on both', () => {
    for (const p of ['linux', 'win32'] as const) {
      const ids = buildRegistry(p).map((r) => r.id)
      for (const core of ['python', 'voice-venv', 'ffmpeg', 'container-runtime', 'git', 'node']) {
        expect(ids).toContain(core)
      }
    }
  })
})

describe('aggregateReadiness (pure)', () => {
  const registry = buildRegistry('linux')
  const statusesFrom = (present: Set<string>): RequirementStatus[] =>
    registry.map((r) => ({
      id: r.id,
      label: r.label,
      features: r.features,
      optional: r.optional,
      present: present.has(r.id)
    }))

  it('reports every feature ready when all requirements are present', () => {
    const readiness = aggregateReadiness(registry, statusesFrom(allIds('linux')))
    expect(readiness.every((f) => f.status === 'ready')).toBe(true)
  })

  it('marks a feature UNAVAILABLE when a REQUIRED requirement is missing', () => {
    const present = allIds('linux')
    present.delete('voice-venv') // no local TTS/STT without the venv
    const voice = aggregateReadiness(registry, statusesFrom(present)).find((f) => f.feature === 'voice')
    expect(voice?.status).toBe('unavailable')
    expect(voice?.missingRequired).toContain('voice-venv')
  })

  it('marks a feature DEGRADED when only an OPTIONAL requirement is missing', () => {
    const present = allIds('linux')
    present.delete('container-runtime') // optional for search (hosted fallback)
    const search = aggregateReadiness(registry, statusesFrom(present)).find((f) => f.feature === 'search')
    expect(search?.status).toBe('degraded')
    expect(search?.missingOptional).toContain('container-runtime')
    expect(search?.missingRequired).toHaveLength(0)
  })

  it('only DEGRADES voice when ffmpeg is missing (mic capture never needs it)', () => {
    const present = allIds('linux')
    present.delete('ffmpeg')
    const voice = aggregateReadiness(registry, statusesFrom(present)).find((f) => f.feature === 'voice')
    expect(voice?.status).toBe('degraded')
    expect(voice?.missingOptional).toContain('ffmpeg')
    expect(voice?.missingRequired).toHaveLength(0)
  })

  it('no longer carries the retired Content Studio requirements', () => {
    const ids = buildRegistry('linux').map((r) => r.id)
    expect(ids).not.toContain('yt-dlp')
    expect(ids).not.toContain('ffprobe')
    const features = new Set(buildRegistry('linux').flatMap((r) => r.features as string[]))
    expect(features.has('video')).toBe(false)
  })

  it('emits features in a stable, sorted order', () => {
    const readiness = aggregateReadiness(registry, statusesFrom(allIds('linux')))
    const names = readiness.map((f) => f.feature)
    expect(names).toEqual([...names].sort())
  })
})

describe('RequirementsService.check()', () => {
  it('builds a full report for the given platform using the injected detector', async () => {
    const svc = new RequirementsService({ platform: 'win32', detector: fakeDetector(allIds('win32')) })
    const report = await svc.check()
    expect(report.platform).toBe('win32')
    expect(report.requirements.length).toBe(buildRegistry('win32').length)
    expect(report.features.every((f) => f.status === 'ready')).toBe(true)
    expect(report.checkedAt).toBeGreaterThan(0)
    expect(svc.last()).toBe(report)
  })

  it('attaches the install hint as detail only when a requirement is missing', async () => {
    const present = allIds('linux')
    present.delete('git')
    const svc = new RequirementsService({ platform: 'linux', detector: fakeDetector(present) })
    const report = await svc.check()
    const git = report.requirements.find((r) => r.id === 'git')
    const ffmpeg = report.requirements.find((r) => r.id === 'ffmpeg')
    expect(git?.present).toBe(false)
    expect(git?.detail).toBeTruthy()
    expect(ffmpeg?.present).toBe(true)
    expect(ffmpeg?.detail).toBeUndefined()
  })

  it('treats a throwing detector as "missing" without aborting the whole check', async () => {
    const detector: RequirementDetector = async (req) => {
      if (req.id === 'python') throw new Error('probe blew up')
      return { present: true, resolved: `/fake/${req.id}` }
    }
    const svc = new RequirementsService({ platform: 'linux', detector })
    const report = await svc.check()
    const python = report.requirements.find((r) => r.id === 'python')
    expect(python?.present).toBe(false)
    // voice depends on python (required) → unavailable, but the check still ran.
    const voice = report.features.find((f) => f.feature === 'voice')
    expect(voice?.status).toBe('unavailable')
    expect(report.requirements.filter((r) => r.id !== 'python').every((r) => r.present)).toBe(true)
  })
})

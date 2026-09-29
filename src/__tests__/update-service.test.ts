import { describe, it, expect } from 'vitest'
import {
  UpdateService,
  parseManifest,
  compareVersions,
  normalizeVersion,
  type UpdateFetch
} from '../main/services/UpdateService'
import { EventBus } from '../main/core/EventBus'
import { defaultSettings, type UpdateSettings } from '@shared/settings'
import type { IConfigService } from '../main/contracts'
import type { UpdateInfo } from '@shared/ipc'

/**
 * The update-detection service: on launch it checks a configurable web feed and,
 * when a newer version is published, emits `update:available`. These tests pin
 * the two guarantees that matter — CORRECT detection (semver compare + tolerant
 * manifest parsing, per platform) and TOTAL error recovery (empty URL / network
 * failure / non-2xx / bad JSON all degrade to "no update" and never throw) —
 * without touching the network.
 */

function fakeConfig(updates: Partial<UpdateSettings>): IConfigService {
  const base = defaultSettings()
  const snapshot = { ...base, updates: { ...base.updates, ...updates } }
  return { get: () => snapshot } as unknown as IConfigService
}

interface BuildOpts {
  updates?: Partial<UpdateSettings>
  current?: string
  body?: string
  status?: number
  throwFetch?: boolean
  platform?: NodeJS.Platform
  arch?: string
}

function build(opts: BuildOpts = {}): {
  svc: UpdateService
  emitted: UpdateInfo[]
  fetchCalls: string[]
} {
  const bus = new EventBus()
  const emitted: UpdateInfo[] = []
  bus.on('update:available', (i) => {
    emitted.push(i as UpdateInfo)
  })
  const fetchCalls: string[] = []
  const fetchFn: UpdateFetch = async (url) => {
    fetchCalls.push(url)
    if (opts.throwFetch) throw new Error('network down')
    return { status: opts.status ?? 200, body: opts.body ?? '{}' }
  }
  const svc = new UpdateService({
    config: fakeConfig({ feedUrl: 'https://updates.example.com/latest.json', ...opts.updates }),
    bus,
    currentVersion: opts.current ?? '0.1.0',
    fetchFn,
    platform: opts.platform ?? 'linux',
    arch: opts.arch ?? 'x64',
    now: () => 1000
  })
  return { svc, emitted, fetchCalls }
}

describe('version helpers', () => {
  it('normalizeVersion strips v and prerelease, pads short versions', () => {
    expect(normalizeVersion('v1.2.3')).toBe('1.2.3')
    expect(normalizeVersion('1.2.3-beta.1')).toBe('1.2.3')
    expect(normalizeVersion('2')).toBe('2.0.0')
    expect(normalizeVersion('2.5')).toBe('2.5.0')
    expect(normalizeVersion('nonsense')).toBeNull()
    expect(normalizeVersion(undefined)).toBeNull()
  })

  it('compareVersions orders correctly', () => {
    expect(compareVersions('1.2.4', '1.2.3')).toBe(1)
    expect(compareVersions('1.3.0', '1.2.9')).toBe(1)
    expect(compareVersions('2.0.0', '1.9.9')).toBe(1)
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0)
    expect(compareVersions('1.2.2', '1.2.3')).toBe(-1)
  })
})

describe('parseManifest (tolerant)', () => {
  it('reads a per-platform download and notes', () => {
    const body = JSON.stringify({
      version: '1.0.0',
      notes: 'Faster boot',
      url: 'https://site/releases',
      downloads: { 'win32-x64': 'https://site/Codexa-Setup.exe', 'linux-x64': 'https://site/Codexa.AppImage' }
    })
    expect(parseManifest(body, 'win32', 'x64', 'stable')).toEqual({
      version: '1.0.0',
      notes: 'Faster boot',
      url: 'https://site/releases',
      downloadUrl: 'https://site/Codexa-Setup.exe'
    })
    expect(parseManifest(body, 'linux', 'x64', 'stable')?.downloadUrl).toBe('https://site/Codexa.AppImage')
  })

  it('supports a channelized manifest and field-name variants', () => {
    const body = JSON.stringify({ channels: { beta: { latest: 'v2.1.0', releaseNotes: 'beta build' } } })
    expect(parseManifest(body, 'linux', 'x64', 'beta')).toMatchObject({ version: '2.1.0', notes: 'beta build' })
  })

  it('returns null for junk / no version', () => {
    expect(parseManifest('not json', 'linux', 'x64', 'stable')).toBeNull()
    expect(parseManifest('{}', 'linux', 'x64', 'stable')).toBeNull()
  })
})

describe('UpdateService.check', () => {
  it('detects and emits when the feed advertises a newer version', async () => {
    const { svc, emitted } = build({
      current: '0.1.0',
      body: JSON.stringify({ version: '0.2.0', notes: 'New stuff', downloads: { 'linux-x64': 'https://site/app' } })
    })
    const info = await svc.check()
    expect(info.available).toBe(true)
    expect(info.latestVersion).toBe('0.2.0')
    expect(info.downloadUrl).toBe('https://site/app')
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.latestVersion).toBe('0.2.0')
    expect(svc.status()).toBe(info)
  })

  it('does NOT emit when the feed version is older or equal', async () => {
    const older = build({ current: '1.0.0', body: JSON.stringify({ version: '0.9.0' }) })
    expect((await older.svc.check()).available).toBe(false)
    expect(older.emitted).toHaveLength(0)

    const equal = build({ current: '1.0.0', body: JSON.stringify({ version: '1.0.0' }) })
    expect((await equal.svc.check()).available).toBe(false)
    expect(equal.emitted).toHaveLength(0)
  })

  it('sends platform/arch/channel/current as query params', async () => {
    const { svc, fetchCalls } = build({ current: '0.1.0', platform: 'win32', arch: 'x64', updates: { channel: 'beta' } })
    await svc.check()
    const u = new URL(fetchCalls[0]!)
    expect(u.searchParams.get('platform')).toBe('win32')
    expect(u.searchParams.get('arch')).toBe('x64')
    expect(u.searchParams.get('channel')).toBe('beta')
    expect(u.searchParams.get('current')).toBe('0.1.0')
  })

  it('is INERT with an empty feedUrl (never fetches, never available)', async () => {
    const { svc, emitted, fetchCalls } = build({ updates: { feedUrl: '' } })
    const info = await svc.check()
    expect(info.available).toBe(false)
    expect(fetchCalls).toHaveLength(0)
    expect(emitted).toHaveLength(0)
  })

  it('recovers from a network failure without throwing', async () => {
    const { svc, emitted } = build({ throwFetch: true })
    const info = await svc.check()
    expect(info.available).toBe(false)
    expect(emitted).toHaveLength(0)
  })

  it('recovers from a non-2xx response', async () => {
    const { svc } = build({ status: 503, body: JSON.stringify({ version: '9.9.9' }) })
    expect((await svc.check()).available).toBe(false)
  })

  it('recovers from an unparseable manifest', async () => {
    const { svc } = build({ body: '<html>not json</html>' })
    expect((await svc.check()).available).toBe(false)
  })
})

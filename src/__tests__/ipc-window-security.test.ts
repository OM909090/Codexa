import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { beforeEach, describe, expect, it } from 'vitest'
import { IPC } from '@shared/ipc'
import {
  configureTrustedSenderEntries,
  isTrustedSenderUrl
} from '../main/security/IpcSenderGuard'

const backendSource = readFileSync(new URL('../main/backend/ipc.ts', import.meta.url), 'utf8')
const indexSource = readFileSync(new URL('../main/index.ts', import.meta.url), 'utf8')
const lockdownSource = readFileSync(new URL('../main/windows/lockdown.ts', import.meta.url), 'utf8')

interface WindowLike {
  readonly webContents: object
  isDestroyed(): boolean
}

interface IpcWindowPolicyModule {
  readonly ISLAND_INVOKE_CHANNELS: ReadonlySet<string>
  resolveIpcWindowRole(
    sender: object,
    windows: { main: WindowLike | null; island: WindowLike | null }
  ): 'main' | 'island' | null
  assertIpcWindowAuthorized(
    sender: object,
    channel: string,
    windows: { main: WindowLike | null; island: WindowLike | null }
  ): 'main' | 'island'
}

interface RendererEntryTrustModule {
  rendererEntryUrlsForDev(devUrl: string): readonly string[]
  isExactTrustedRendererUrl(candidate: string, entries: readonly string[]): boolean
}

interface PermissionPolicyModule {
  readonly ALLOWED_PERMISSIONS: ReadonlySet<string>
  readonly DENIED_PERMISSIONS: ReadonlySet<string>
  decideAppPermission(
    input: {
      permission: string
      webContentsUrl?: string
      requestingUrl?: string
      requestingOrigin?: string
      isMainFrame?: boolean
    },
    isTrustedUrl: (url: string) => boolean
  ): boolean
}

async function loadWindowPolicy(): Promise<IpcWindowPolicyModule> {
  const modulePath = '../main/security/IpcWindowPolicy'
  return import(modulePath) as Promise<IpcWindowPolicyModule>
}

async function loadEntryTrust(): Promise<RendererEntryTrustModule> {
  const modulePath = '../main/security/RendererEntryTrust'
  return import(modulePath) as Promise<RendererEntryTrustModule>
}

async function loadPermissionPolicy(): Promise<PermissionPolicyModule> {
  const modulePath = '../main/security/PermissionPolicy'
  return import(modulePath) as Promise<PermissionPolicyModule>
}

function fakeWindow(webContents: object, destroyed = false): WindowLike {
  return { webContents, isDestroyed: () => destroyed }
}

function canonical(raw: string): string | null {
  try {
    const url = new URL(raw)
    url.search = ''
    url.hash = ''
    return url.href
  } catch {
    return null
  }
}

describe('IPC window-role policy', () => {
  it('resolves roles only from exact registered BrowserWindow webContents identities', async () => {
    const { resolveIpcWindowRole } = await loadWindowPolicy()
    const mainContents = {}
    const islandContents = {}
    const windows = {
      main: fakeWindow(mainContents),
      island: fakeWindow(islandContents)
    }

    expect(resolveIpcWindowRole(mainContents, windows)).toBe('main')
    expect(resolveIpcWindowRole(islandContents, windows)).toBe('island')
    expect(resolveIpcWindowRole({}, windows)).toBeNull()
    expect(resolveIpcWindowRole(mainContents, { ...windows, main: fakeWindow(mainContents, true) })).toBeNull()
  })

  it('keeps the island invoke surface equal to its current eight genuine calls', async () => {
    const { ISLAND_INVOKE_CHANNELS } = await loadWindowPolicy()
    expect([...ISLAND_INVOKE_CHANNELS].sort()).toEqual(
      [
        IPC.logClient,
        IPC.settingsGet,
        IPC.windowControl,
        IPC.voiceControl,
        IPC.voiceAudio,
        IPC.voiceAudioInterim,
        IPC.voicePlaybackIdle,
        IPC.voiceActivity
      ].sort()
    )
  })

  it('lets the island report mic voice activity — hands-free turn-taking runs there', async () => {
    // Regression: the live engine's VAD signal was added without an island
    // grant, so every start/end from the island was denied and replies could
    // neither be held while the owner spoke nor cut when they talked over them.
    const { assertIpcWindowAuthorized } = await loadWindowPolicy()
    const islandContents = {}
    const windows = { main: fakeWindow({}), island: fakeWindow(islandContents) }
    expect(assertIpcWindowAuthorized(islandContents, IPC.voiceActivity, windows)).toBe('island')
  })

  it('allows the main full API, limits island to its allowlist, and fails closed for auxiliaries', async () => {
    const { assertIpcWindowAuthorized } = await loadWindowPolicy()
    const mainContents = {}
    const islandContents = {}
    const auxiliaryContents = {}
    const windows = {
      main: fakeWindow(mainContents),
      island: fakeWindow(islandContents)
    }

    expect(assertIpcWindowAuthorized(mainContents, IPC.fileWrite, windows)).toBe('main')
    expect(assertIpcWindowAuthorized(islandContents, IPC.voiceAudio, windows)).toBe('island')
    expect(() => assertIpcWindowAuthorized(islandContents, IPC.settingsSave, windows)).toThrow(/denied|island/i)
    expect(() => assertIpcWindowAuthorized(islandContents, IPC.terminalCreate, windows)).toThrow(/denied|island/i)
    expect(() => assertIpcWindowAuthorized(auxiliaryContents, IPC.settingsGet, windows)).toThrow(/denied|window/i)
  })

  it('wires role authorization before guard checks and handler dispatch for the sole ipcMain.handle boundary', () => {
    expect(backendSource.match(/ipcMain\.handle\(/g)).toHaveLength(1)
    const wrapperStart = backendSource.indexOf('const handle: typeof ipcMain.handle')
    const wrapperEnd = backendSource.indexOf('/** Coerce an untrusted', wrapperStart)
    const wrapper = backendSource.slice(wrapperStart, wrapperEnd)
    const senderAuth = wrapper.indexOf('assertTrustedIpcSender(e, channel)')
    const roleAuth = wrapper.indexOf('assertIpcWindowAuthorized(')
    const lockout = wrapper.indexOf('guard.checkLockout')
    const dispatch = wrapper.indexOf('listener(e, ...args)')

    expect(senderAuth).toBeGreaterThan(-1)
    expect(roleAuth).toBeGreaterThan(senderAuth)
    expect(lockout).toBeGreaterThan(roleAuth)
    expect(dispatch).toBeGreaterThan(lockout)
  })
})

describe('exact renderer-entry trust shared by IPC and navigation', () => {
  const mainHref = pathToFileURL('/opt/codexa/out/renderer/index.html').href
  const islandHref = pathToFileURL('/opt/codexa/out/renderer/island.html').href

  beforeEach(() => {
    configureTrustedSenderEntries([mainHref, islandHref])
  })

  it('accepts exact packaged entries with legitimate query/hash state', () => {
    expect(isTrustedSenderUrl(mainHref)).toBe(true)
    expect(isTrustedSenderUrl(`${mainHref}?theme=dark#settings`)).toBe(true)
    expect(isTrustedSenderUrl(`${islandHref}#listening`)).toBe(true)
  })

  it('rejects evil suffix lookalikes and the deleted overlay entry', () => {
    expect(isTrustedSenderUrl('file:///tmp/evil/renderer/index.html')).toBe(false)
    expect(isTrustedSenderUrl('file:///tmp/evil/renderer/island.html')).toBe(false)
    expect(isTrustedSenderUrl('file:///opt/codexa/out/renderer/overlay.html')).toBe(false)
  })

  it('trusts only the two exact dev entry paths, not every same-origin path', async () => {
    const { rendererEntryUrlsForDev, isExactTrustedRendererUrl } = await loadEntryTrust()
    const entries = rendererEntryUrlsForDev('http://127.0.0.1:5173')

    expect(isExactTrustedRendererUrl('http://127.0.0.1:5173/?x=1#home', entries)).toBe(true)
    expect(isExactTrustedRendererUrl('http://127.0.0.1:5173/island.html#voice', entries)).toBe(true)
    expect(isExactTrustedRendererUrl('http://127.0.0.1:5173/admin', entries)).toBe(false)
    expect(isExactTrustedRendererUrl('http://127.0.0.1:5174/', entries)).toBe(false)
    expect(rendererEntryUrlsForDev('not a url')).toEqual([])
  })

  it('makes lockdown reuse the sender guard predicate and removes every stale overlay allowlist', () => {
    expect(lockdownSource).toContain("import { isTrustedSenderUrl } from '../security/IpcSenderGuard'")
    expect(lockdownSource).not.toContain('APP_ENTRY_SUFFIXES')
    expect(lockdownSource).not.toContain('overlay.html')
    expect(indexSource).not.toContain("../renderer/overlay.html")
  })
})

describe('top-frame permission decision', () => {
  const entries = [
    'file:///opt/codexa/out/renderer/index.html',
    'file:///opt/codexa/out/renderer/island.html'
  ]
  const trusted = (raw: string): boolean => {
    const value = canonical(raw)
    return value !== null && entries.includes(value)
  }

  it('keeps the permission allowlist for trusted top-frame requests', async () => {
    const { decideAppPermission } = await loadPermissionPolicy()
    const base = {
      webContentsUrl: entries[0],
      requestingUrl: `${entries[0]}#composer`,
      requestingOrigin: 'null',
      isMainFrame: true
    }

    expect(decideAppPermission({ ...base, permission: 'media' }, trusted)).toBe(true)
    expect(decideAppPermission({ ...base, permission: 'clipboard-read' }, trusted)).toBe(true)
    expect(decideAppPermission({ ...base, permission: 'fullscreen' }, trusted)).toBe(true)
    expect(decideAppPermission({ ...base, permission: 'geolocation' }, trusted)).toBe(false)
  })

  it('does not list a permission as both allowed and denied', async () => {
    const { ALLOWED_PERMISSIONS, DENIED_PERMISSIONS } = await loadPermissionPolicy()
    for (const permission of ALLOWED_PERMISSIONS) {
      expect(DENIED_PERMISSIONS.has(permission)).toBe(false)
    }
  })

  it('fails closed for subframes, untrusted requesting URLs, and origin mismatches', async () => {
    const { decideAppPermission } = await loadPermissionPolicy()
    const base = {
      permission: 'media',
      webContentsUrl: entries[0],
      requestingUrl: entries[0],
      requestingOrigin: 'null',
      isMainFrame: true
    }

    expect(decideAppPermission({ ...base, isMainFrame: false }, trusted)).toBe(false)
    expect(decideAppPermission({ ...base, requestingUrl: 'https://attacker.example/index.html' }, trusted)).toBe(false)
    expect(decideAppPermission({ ...base, permission: 'fullscreen', isMainFrame: false }, trusted)).toBe(false)
    expect(
      decideAppPermission(
        { ...base, permission: 'fullscreen', requestingUrl: 'https://attacker.example/index.html' },
        trusted
      )
    ).toBe(false)
    expect(decideAppPermission({ ...base, webContentsUrl: entries[1] }, trusted)).toBe(false)
    expect(decideAppPermission({ ...base, requestingOrigin: 'https://attacker.example' }, trusted)).toBe(false)
  })

  it('uses Electron request/check details instead of authorizing from webContents.getURL alone', () => {
    expect(indexSource).toContain('decideAppPermission')
    expect(indexSource).toMatch(/setPermissionRequestHandler\(\(wc, permission, cb, details\)/)
    expect(indexSource).toMatch(/setPermissionCheckHandler\(\(wc, permission, requestingOrigin, details\)/)
    expect(indexSource).toContain('requestingUrl: details.requestingUrl')
    expect(indexSource).toContain('isMainFrame: details.isMainFrame')
  })
})

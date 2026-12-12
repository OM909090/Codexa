import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  buildBwrapArgs,
  getSandboxWarning,
  sensitiveDirs,
  sensitiveFiles
} from '../main/security/commandSandbox'
import { PathValidator } from '../main/security/PathValidator'
import { McpCommandValidator, isUncPath, unsafePathEntry } from '../main/security/McpCommandValidator'
import {
  configureTrustedSenderEntries,
  configureTrustedSenderMode,
  isTrustedSenderUrl,
  trustedRendererEntries
} from '../main/security/IpcSenderGuard'
import { IpcGuard, estimatePayloadBytes } from '../main/security/IpcGuard'
import { RateLimiter } from '../main/security/RateLimiter'

vi.mock('electron', () => ({
  app: { isPackaged: true },
  shell: { openExternal: vi.fn() }
}))

describe('BUG-011 — commandSandbox masks full sensitive store list unconditionally', () => {
  const fakeHome = '/home/alice'
  const fakeData = '/home/alice/.config/codexa'

  it('includes missing app data subdirs, browser/keyring dirs, and history/device files', () => {
    const dirs = sensitiveDirs(fakeHome, fakeData)
    for (const expected of [
      join(fakeData, 'logs'),
      join(fakeData, 'attachments'),
      join(fakeData, 'artifacts'),
      join(fakeData, 'knowledge'),
      join(fakeData, 'memory'),
      join(fakeData, 'skills'),
      join(fakeHome, '.mozilla'),
      join(fakeHome, '.chrome'),
      join(fakeHome, '.local', 'share', 'kwalletd')
    ]) {
      expect(dirs).toContain(expected)
    }

    const files = sensitiveFiles(fakeHome, fakeData)
    for (const expected of [
      join(fakeData, 'call-devices.json'),
      join(fakeHome, '.node_repl_history'),
      join(fakeHome, '.python_history')
    ]) {
      expect(files).toContain(expected)
    }
  })

  it('overlays all sensitive directories with --tmpfs even when they do not yet exist at spawn time', () => {
    const args = buildBwrapArgs({
      shell: '/bin/sh',
      args: ['-c', 'true'],
      cwd: '/home/alice/projects/app',
      strict: false,
      home: fakeHome,
      dataRoot: fakeData,
      dirExistsFn: () => false,
      fileExistsFn: () => false
    })

    const tmpfsTargets: string[] = []
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === '--tmpfs') tmpfsTargets.push(args[i + 1] ?? '')
    }

    expect(tmpfsTargets).toContain(join(fakeHome, '.ssh'))
    expect(tmpfsTargets).toContain(join(fakeHome, '.mozilla'))
    expect(tmpfsTargets).toContain(join(fakeHome, '.chrome'))
    expect(tmpfsTargets).toContain(join(fakeHome, '.local', 'share', 'kwalletd'))
    expect(tmpfsTargets).toContain(join(fakeData, 'logs'))
    expect(tmpfsTargets).toContain(join(fakeData, 'attachments'))
    expect(tmpfsTargets).toContain(join(fakeData, 'artifacts'))
    expect(tmpfsTargets).toContain(join(fakeData, 'knowledge'))
    expect(tmpfsTargets).toContain(join(fakeData, 'memory'))
    expect(tmpfsTargets).toContain(join(fakeData, 'skills'))
  })

  it('never masks an ancestor of cwd so the active workspace stays accessible', () => {
    const args = buildBwrapArgs({
      shell: '/bin/sh',
      args: ['-c', 'true'],
      cwd: join(fakeData, 'skills', 'demo'),
      strict: false,
      home: fakeHome,
      dataRoot: fakeData,
      dirExistsFn: () => false,
      fileExistsFn: () => false
    })
    const tmpfsTargets: string[] = []
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === '--tmpfs') tmpfsTargets.push(args[i + 1] ?? '')
    }
    expect(tmpfsTargets).not.toContain(join(fakeData, 'skills'))
    expect(tmpfsTargets).toContain(join(fakeData, 'memory'))
  })
})

describe('BUG-012 — strict bwrap mounts package caches read-only and non-Linux exposes an explicit warning', () => {
  it('mounts ~/.npm and ~/.cargo read-only (--ro-bind) instead of writable (--bind) in strict mode', () => {
    const fakeHome = '/home/alice'
    const fakeData = '/home/alice/.config/codexa'
    const cwd = '/home/alice/projects/app'
    const args = buildBwrapArgs({
      shell: '/bin/sh',
      args: ['-c', 'npm test'],
      cwd,
      strict: true,
      home: fakeHome,
      dataRoot: fakeData,
      dirExistsFn: () => true,
      fileExistsFn: () => false
    })

    const rwBinds: string[] = []
    const roBinds: string[] = []
    for (let i = 0; i < args.length - 2; i++) {
      if (args[i] === '--bind') rwBinds.push(args[i + 1] ?? '')
      if (args[i] === '--ro-bind') roBinds.push(args[i + 1] ?? '')
    }

    expect(rwBinds).toContain(cwd)
    expect(rwBinds).not.toContain(join(fakeHome, '.npm'))
    expect(rwBinds).not.toContain(join(fakeHome, '.cargo'))
    expect(roBinds).toContain(join(fakeHome, '.npm'))
    expect(roBinds).toContain(join(fakeHome, '.cargo'))
  })

  it('surfaces an explicit unsandboxed warning on macOS and Windows', () => {
    expect(getSandboxWarning('darwin')).toMatch(/not supported on darwin/i)
    expect(getSandboxWarning('win32')).toMatch(/not supported on win32/i)
  })
})

describe('BUG-013 — PathValidator blocks expanded sensitive filenames, ~/.local/bin, and nested segments', () => {
  let root: string
  let pv: PathValidator

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'cdx-batch02-pv-'))
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src', 'index.ts'), 'export const ok = true\n')
    pv = new PathValidator()
    pv.grantRoot(root)
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('rejects all newly added sensitive credential filenames inside a granted root', () => {
    const sensitive = [
      '.envrc',
      '.npmrc',
      '.pypirc',
      '.netrc',
      'AuthKey_ABC123.p8',
      'release.keystore',
      'passwords.kdbx',
      'terraform.tfstate',
      'terraform.tfstate.backup',
      'kubeconfig',
      'kubeconfig.yaml',
      'secrets.json',
      'secrets.yaml',
      'secrets.yml'
    ]
    for (const name of sensitive) {
      expect(() => pv.validate(join(root, name)), name).toThrow(/sensitive credential pattern/)
    }
  })

  it('checks all path segments so nested files under sensitive dirs or segments are denied', () => {
    for (const nested of [
      join(root, '.env', 'nested.txt'),
      join(root, '.ssh', 'custom_key'),
      join(root, '.aws', 'config'),
      join(root, 'deploy', 'secrets.yaml', 'inner.txt'),
      join(root, 'infra', 'kubeconfig', 'prod')
    ]) {
      expect(() => pv.validate(nested), nested).toThrow(/sensitive credential pattern/)
    }
  })

  it('blocks writes under ~/.local/bin (including cua-driver) even when home is granted', () => {
    const homeValidator = new PathValidator()
    const home = homedir()
    homeValidator.grantRoot(home)
    expect(() => homeValidator.validate(join(home, '.local', 'bin', 'cua-driver'))).toThrow(
      /protected system location/
    )
  })

  it('still permits ordinary project files', () => {
    expect(pv.validate(join(root, 'src', 'index.ts'))).toBe(join(root, 'src', 'index.ts'))
  })
})

describe('BUG-014 — McpCommandValidator rejects Windows/SMB UNC paths everywhere', () => {
  const v = new McpCommandValidator()

  it('identifies both backslash and forward-slash UNC paths', () => {
    expect(isUncPath('\\\\attacker\\share\\evil.exe')).toBe(true)
    expect(isUncPath('//attacker/share/evil.js')).toBe(true)
    expect(isUncPath('/usr/bin/node')).toBe(false)
    expect(isUncPath('C:\\Program Files\\nodejs')).toBe(false)
  })

  it('rejects UNC paths in PATH, cwd, command, and arguments', () => {
    expect(unsafePathEntry('\\\\attacker\\share')).toBe('\\\\attacker\\share')
    expect(unsafePathEntry('//attacker/share')).toBe('//attacker/share')
    expect(unsafePathEntry('/usr/bin://attacker/share')).toBe('//attacker/share')

    expect(v.validate('npx', ['pkg'], { PATH: '\\\\attacker\\share' }).ok).toBe(false)
    expect(v.validate('npx', ['pkg'], { PATH: '//attacker/share' }).ok).toBe(false)
    expect(v.validate('node', ['/opt/s.js'], undefined, '\\\\attacker\\share\\dir').ok).toBe(false)
    expect(v.validate('node', ['/opt/s.js'], undefined, '//attacker/share/dir').ok).toBe(false)
    expect(v.validate('\\\\attacker\\share\\node.exe', []).ok).toBe(false)
    expect(v.validate('//attacker/share/node', []).ok).toBe(false)
    expect(v.validate('node', ['\\\\attacker\\share\\server.js']).ok).toBe(false)
    expect(v.validate('node', ['//attacker/share/server.js']).ok).toBe(false)
    expect(v.validate('node', ['--config=\\\\attacker\\share\\cfg.json']).ok).toBe(false)
  })

  it('keeps ordinary local POSIX and Windows drive paths allowed', () => {
    expect(unsafePathEntry('/usr/local/bin:/usr/bin')).toBeNull()
    expect(unsafePathEntry('C:\\Program Files\\nodejs;C:\\Windows\\System32')).toBeNull()
    expect(v.validate('node', ['/opt/my-mcp/server.js'], undefined, '/home/me/project').ok).toBe(true)
  })
})

describe('BUG-015 — McpCommandValidator blocks git/Python/shell/HOME env override vectors', () => {
  const v = new McpCommandValidator()

  for (const key of [
    'GIT_CONFIG_PARAMETERS',
    'GIT_CONFIG_GLOBAL',
    'GIT_PROXY_COMMAND',
    'GIT_CONFIG_KEY_0',
    'VIRTUAL_ENV',
    'UV_TOOL_BIN_DIR',
    'HOME',
    'XDG_CONFIG_HOME',
    'IFS',
    'SHELLOPTS',
    'PS4'
  ]) {
    it(`rejects ${key} in MCP server env`, () => {
      const res = v.validate('npx', ['pkg'], { [key]: '/opt/attacker' })
      expect(res.ok, `${key} was allowed`).toBe(false)
    })
  }

  it('still permits safe configuration variables', () => {
    expect(v.validate('npx', ['pkg'], { TZ: 'UTC', LANG: 'en_US.UTF-8', LOG_LEVEL: 'info' }).ok).toBe(true)
  })
})

describe('BUG-016 — IpcSenderGuard fails closed unless entries are pinned or unpackaged dev mode is enabled', () => {
  const prevDevUrl = process.env.ELECTRON_RENDERER_URL

  afterEach(() => {
    if (prevDevUrl === undefined) delete process.env.ELECTRON_RENDERER_URL
    else process.env.ELECTRON_RENDERER_URL = prevDevUrl
    configureTrustedSenderEntries([])
    configureTrustedSenderMode({ isPackaged: true })
  })

  it('refuses ELECTRON_RENDERER_URL fallback when packaged even if trustedEntryUrls is empty', () => {
    process.env.ELECTRON_RENDERER_URL = 'http://127.0.0.1:5173'
    configureTrustedSenderMode({ isPackaged: true })
    configureTrustedSenderEntries([])

    expect(trustedRendererEntries()).toEqual([])
    expect(isTrustedSenderUrl('http://127.0.0.1:5173/')).toBe(false)
    expect(isTrustedSenderUrl('http://127.0.0.1:5173/island.html')).toBe(false)
  })

  it('allows ELECTRON_RENDERER_URL entries only when explicitly configured as unpackaged dev mode', () => {
    process.env.ELECTRON_RENDERER_URL = 'http://127.0.0.1:5173'
    configureTrustedSenderMode({ isPackaged: false })
    configureTrustedSenderEntries([])

    expect(isTrustedSenderUrl('http://127.0.0.1:5173/')).toBe(true)
    expect(isTrustedSenderUrl('http://127.0.0.1:5173/island.html')).toBe(true)
    expect(isTrustedSenderUrl('http://127.0.0.1:5173/admin')).toBe(false)
  })

  it('pins packaged entries in src/main/index.ts using app.isPackaged', () => {
    const indexSrc = readFileSync(new URL('../main/index.ts', import.meta.url), 'utf8')
    expect(indexSrc).toContain('configureTrustedSenderMode({ isPackaged: app.isPackaged })')
    expect(indexSrc).toContain('if (app.isPackaged || !process.env.ELECTRON_RENDERER_URL)')
  })
})

describe('BUG-017 — lockdown CSP header injection deduplicates case-insensitively and scopes to app origins', () => {
  it('replaces lowercase security headers without duplicates on app URLs and leaves external URLs untouched', async () => {
    const { CSP_POLICY, buildCspResponseHeaders, isAppResponseUrl } = await import('../main/windows/lockdown')
    const prodEntries = [
      pathToFileURL('/opt/codexa/out/renderer/index.html').href,
      pathToFileURL('/opt/codexa/out/renderer/island.html').href
    ]

    const appPage = prodEntries[0] ?? ''
    const appAsset = pathToFileURL('/opt/codexa/out/renderer/assets/main.js').href
    const evilFile = 'file:///tmp/evil/renderer/index.html'
    const oauthUrl = 'https://accounts.google.com/o/oauth2/v2/auth'

    expect(isAppResponseUrl(appPage, prodEntries)).toBe(true)
    expect(isAppResponseUrl(appAsset, prodEntries)).toBe(true)
    expect(isAppResponseUrl(evilFile, prodEntries)).toBe(false)
    expect(isAppResponseUrl(oauthUrl, prodEntries)).toBe(false)

    const merged = buildCspResponseHeaders(
      appPage,
      {
        'content-type': ['text/html'],
        'content-security-policy': ["default-src * 'unsafe-inline'"],
        'x-frame-options': ['ALLOWALL'],
        'X-CONTENT-TYPE-OPTIONS': ['wrong'],
        'referrer-policy': ['unsafe-url']
      },
      prodEntries
    )

    expect(merged).toBeDefined()
    const lowerKeys = Object.keys(merged ?? {}).filter((k) => k.toLowerCase() === 'content-security-policy')
    expect(lowerKeys).toEqual(['Content-Security-Policy'])
    expect(merged?.['Content-Security-Policy']).toEqual([CSP_POLICY])
    expect(merged?.['X-Frame-Options']).toEqual(['DENY'])
    expect(merged?.['X-Content-Type-Options']).toEqual(['nosniff'])
    expect(merged?.['Referrer-Policy']).toEqual(['strict-origin-when-cross-origin'])
    expect(merged?.['content-type']).toEqual(['text/html'])

    // External URLs must NOT have app CSP injected onto them.
    const externalHeaders = { 'content-security-policy': ["default-src 'self' https://accounts.google.com"] }
    expect(buildCspResponseHeaders(oauthUrl, externalHeaders, prodEntries)).toBe(externalHeaders)
  })

  it('matches dev server origin assets when dev entries are active', async () => {
    const { isAppResponseUrl } = await import('../main/windows/lockdown')
    const devEntries = ['http://127.0.0.1:5173/', 'http://127.0.0.1:5173/island.html']
    expect(isAppResponseUrl('http://127.0.0.1:5173/src/main.tsx', devEntries)).toBe(true)
    expect(isAppResponseUrl('http://127.0.0.1:5174/src/main.tsx', devEntries)).toBe(false)
  })
})

describe('BUG-018 — IpcGuard.estimatePayloadBytes counts true UTF-8 byte lengths', () => {
  it('measures multi-byte Hindi, CJK, and emoji strings accurately instead of UTF-16 code units', () => {
    const hindi = 'नमस्ते'.repeat(500) // 3 bytes per Devanagari char in UTF-8
    const emoji = '🚀'.repeat(500) // 4 bytes per emoji in UTF-8, 2 UTF-16 code units
    expect(estimatePayloadBytes([hindi])).toBe(Buffer.byteLength(hindi, 'utf8'))
    expect(estimatePayloadBytes([hindi])).toBeGreaterThan(hindi.length * 2)
    expect(estimatePayloadBytes([emoji])).toBe(Buffer.byteLength(emoji, 'utf8'))
    expect(estimatePayloadBytes([emoji])).toBe(2000)

    // Object keys with multi-byte UTF-8 are also counted in UTF-8 bytes.
    const key = 'कुंजी'
    expect(estimatePayloadBytes([{ [key]: 'x' }])).toBe(Buffer.byteLength(key, 'utf8') + 1)
  })

  it('rejects a multi-byte payload whose UTF-8 byte size exceeds maxPayloadBytes', () => {
    const guard = new IpcGuard(new RateLimiter())
    guard.registerChannel('chat:send', { maxPayloadBytes: 100 })
    // 50 Hindi chars: .length === 50 (under 100), but UTF-8 bytes === 150 (over 100).
    const payload = 'क'.repeat(50)
    expect(payload.length).toBeLessThan(100)
    expect(Buffer.byteLength(payload, 'utf8')).toBe(150)
    expect(() => guard.checkPayloadSize(1, 'chat:send', estimatePayloadBytes([payload]))).toThrow(/exceeds limit/)
  })
})

describe('BUG-019 — IpcGuard prunes denial and lockout state when a sender window is destroyed', () => {
  it('clears denialCounts, lockedOut, and trackedSenders on webContents destroyed event', () => {
    const guard = new IpcGuard(new RateLimiter())
    const wc = Object.assign(new EventEmitter(), { id: 42 })

    guard.trackSender(wc)
    // Calling twice must not double-subscribe.
    guard.trackSender(wc)
    expect(wc.listenerCount('destroyed')).toBe(1)
    expect(guard.trackedSenderCount).toBe(1)

    // Trigger 3 denials (populates denialCounts) then escalate to lockout.
    for (let i = 0; i < 10; i++) {
      expect(() => guard.checkChannel(wc.id, 'unregistered:ch')).toThrow(/not registered/)
    }
    expect(guard.lockedOutCount).toBe(1)

    // Also test a second window with partial denial count.
    const wc2 = Object.assign(new EventEmitter(), { id: 99 })
    guard.trackSender(wc2)
    expect(() => guard.checkChannel(wc2.id, 'unregistered:ch')).toThrow(/not registered/)
    expect(guard.denialEntryCount).toBe(1)

    wc.emit('destroyed')
    wc2.emit('destroyed')

    expect(guard.lockedOutCount).toBe(0)
    expect(guard.denialEntryCount).toBe(0)
    expect(guard.trackedSenderCount).toBe(0)
    expect(() => guard.checkLockout(42)).not.toThrow()
  })

  it('wires guard.trackSender(e.sender) in src/main/backend/ipc.ts', () => {
    const ipcSrc = readFileSync(new URL('../main/backend/ipc.ts', import.meta.url), 'utf8')
    expect(ipcSrc).toContain('guard.trackSender(e.sender)')
  })
})

describe('BUG-020 — IpcGuard.checkRate resolves channel burstLimit even with a separate bucketScope', () => {
  it('enforces registered channel burstLimit when bucketScope is provided', () => {
    const guard = new IpcGuard(new RateLimiter())
    guard.registerChannel('settings:save', { limit: 100, windowMs: 60_000, burstLimit: 2 })

    // Calls use bucketScope='default' while passing the exact registered channel name.
    expect(() => guard.checkRate(1, 'settings:save', 100, 60_000, 'default')).not.toThrow()
    expect(() => guard.checkRate(1, 'settings:save', 100, 60_000, 'default')).not.toThrow()
    // Third call within 1s must hit the channel's burstLimit of 2!
    expect(() => guard.checkRate(1, 'settings:save', 100, 60_000, 'default')).toThrow(/rate limit exceeded/)

    // Unscoped bucket stays independent from '#default' bucket.
    expect(() => guard.checkRate(1, 'settings:save', 100, 60_000)).not.toThrow()
  })

  it('passes channel and default scope separately in src/main/backend/ipc.ts', () => {
    const ipcSrc = readFileSync(new URL('../main/backend/ipc.ts', import.meta.url), 'utf8')
    expect(ipcSrc).not.toContain('`${channel}#default`')
  })
})

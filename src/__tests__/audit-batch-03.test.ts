import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  compileSafeSearchRegex,
  compileSearchGlobs,
  sanitizeIpcErrorMessage,
  validateSafeSearchRegex
} from '../main/security/ipcErrorSanitizer'
import {
  assertTrustedIpcSender,
  configureTrustedSenderEntries,
  configureTrustedSenderMode,
  getRecentViolations
} from '../main/security/IpcSenderGuard'
import { RateLimiter } from '../main/security/RateLimiter'
import { PathValidator } from '../main/security/PathValidator'
import { McpCommandValidator } from '../main/security/McpCommandValidator'
import { SafeFetchError, safeFetch } from '../main/security/SafeFetch'
import { InputSanitizer } from '../main/security/InputSanitizer'
import { createShellTools, guiControlBinary } from '../main/agent/tools/builtin/ShellTools'
import { CUA_DRIVER_LOCATIONS } from '../main/system/ComputerUseEngine'
import type { WorkspaceId } from '@shared/types'

vi.mock('electron', () => ({
  app: { isPackaged: true },
  shell: { openExternal: vi.fn() }
}))

describe('BUG-021 — sanitizeIpcErrorMessage scrubs paths, SQLite internals, stacks, and secrets', () => {
  it('strips stack frames, POSIX/Windows/UNC paths, SQLite details, and bearer tokens', () => {
    const raw = new Error(
      [
        'SQLITE_CONSTRAINT_UNIQUE: UNIQUE constraint failed: secrets.token at /Users/alice/.config/codexa/codexa.db',
        'also C:\\Users\\alice\\AppData\\Roaming\\Codexa\\settings.json and \\\\corp-fs\\share\\secret.env',
        'Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789',
        '    at Database.exec (/home/alice/app/src/main/db.ts:42:11)'
      ].join('\n')
    )
    const clean = sanitizeIpcErrorMessage(raw)
    expect(clean).not.toContain('SQLITE_CONSTRAINT_UNIQUE')
    expect(clean).toContain('a local storage error occurred')
    expect(clean).not.toContain('/Users/alice')
    expect(clean).not.toContain('C:\\Users\\alice')
    expect(clean).not.toContain('\\\\corp-fs')
    expect(clean).not.toContain('sk-ant-api03-')
    expect(clean).not.toContain('at Database.exec')
  })

  it('preserves benign user-facing error messages and clamps excessive lengths', () => {
    expect(sanitizeIpcErrorMessage(new Error('Workspace name cannot be empty'))).toBe(
      'Workspace name cannot be empty'
    )
    const huge = 'x'.repeat(1000)
    const clamped = sanitizeIpcErrorMessage(new Error(huge))
    expect(clamped.length).toBeLessThanOrEqual(400)
    expect(clamped.endsWith('...')).toBe(true)
  })
})

describe('BUG-022 — benchSampleWav verifies file existence and cleans up on will-quit', () => {
  it('re-checks existsSync on cached benchSamplePath and registers a will-quit unlink handler', () => {
    const ipcSrc = readFileSync(join(process.cwd(), 'src/main/backend/ipc.ts'), 'utf8')
    expect(ipcSrc).toMatch(/if\s*\(\s*benchSamplePath\s*\)[\s\S]{0,80}existsSync\(benchSamplePath\)/)
    expect(ipcSrc).toMatch(/registerBenchSampleCleanup/)
    expect(ipcSrc).toMatch(/app\?\.once\?\.\(\s*['"]will-quit['"]/)
    expect(ipcSrc).toMatch(/unlinkSync\(p\)/)
  })
})

describe('BUG-023 — preload push multiplexer unregisters ipcRenderer listener on last unsubscribe', () => {
  it('calls ipcRenderer.removeListener and removes empty channel subscription sets', async () => {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
    const exposed: Record<string, unknown> = {}

    vi.resetModules()
    vi.doMock('electron', () => ({
      contextBridge: {
        exposeInMainWorld: (key: string, api: unknown) => {
          exposed[key] = api
        }
      },
      ipcRenderer: {
        invoke: vi.fn(),
        on: vi.fn((channel: string, fn: (...args: unknown[]) => void) => {
          let set = listeners.get(channel)
          if (!set) {
            set = new Set()
            listeners.set(channel, set)
          }
          set.add(fn)
        }),
        removeListener: vi.fn((channel: string, fn: (...args: unknown[]) => void) => {
          listeners.get(channel)?.delete(fn)
        })
      }
    }))

    await import('../preload/index')
    const api = exposed.codexa as {
      onAppError: (cb: (msg: string) => void) => () => void
    }
    expect(api).toBeDefined()

    const cb1 = vi.fn()
    const cb2 = vi.fn()
    const unsub1 = api.onAppError(cb1)
    const unsub2 = api.onAppError(cb2)

    const channel = [...listeners.keys()][0]!
    expect(listeners.get(channel)?.size).toBe(1)

    // Removing one subscriber keeps the shared ipcRenderer listener attached.
    unsub1()
    expect(listeners.get(channel)?.size).toBe(1)

    // Removing the last subscriber detaches ipcRenderer listener cleanly.
    unsub2()
    expect(listeners.get(channel)?.size).toBe(0)

    // Re-subscribing after empty re-attaches cleanly.
    const unsub3 = api.onAppError(vi.fn())
    expect(listeners.get(channel)?.size).toBe(1)
    unsub3()
    expect(listeners.get(channel)?.size).toBe(0)

    vi.doUnmock('electron')
    vi.resetModules()
  })
})

describe('BUG-024 — PathValidator requires explicit baseDir for relative paths and supports O_NOFOLLOW', () => {
  let tmpRoot: string

  beforeAll(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'codexa-batch03-path-'))
    mkdirSync(join(tmpRoot, 'sub'), { recursive: true })
    writeFileSync(join(tmpRoot, 'sub', 'ok.txt'), 'hello')
    symlinkSync(join(tmpRoot, 'sub', 'ok.txt'), join(tmpRoot, 'sub', 'link.txt'))
  })

  afterAll(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('rejects relative paths when no explicit baseDir is supplied, and accepts them with an absolute baseDir', () => {
    const pv = new PathValidator()
    pv.grantRoot(tmpRoot)

    expect(() => pv.validate('sub/ok.txt')).toThrow(/relative path requires an explicit absolute baseDir/i)
    expect(() => pv.validate('sub/ok.txt', { baseDir: 'relative/base' })).toThrow(
      /relative path requires an explicit absolute baseDir/i
    )
    const resolved = pv.validate('sub/ok.txt', { baseDir: tmpRoot })
    expect(resolved.endsWith(join('sub', 'ok.txt'))).toBe(true)
  })

  it('openNoFollow opens regular files cleanly and refuses symlink targets atomically', () => {
    const pv = new PathValidator()
    pv.grantRoot(tmpRoot)

    const fd = pv.openNoFollow(join(tmpRoot, 'sub', 'ok.txt'))
    try {
      expect(typeof fd).toBe('number')
      expect(fd).toBeGreaterThanOrEqual(0)
    } finally {
      closeSync(fd)
    }

    if (process.platform !== 'win32') {
      expect(() => pv.openNoFollow(join(tmpRoot, 'sub', 'link.txt'))).toThrow()
    }
  })
})

describe('BUG-025 — PathValidator folds protected paths case-insensitively on all platforms & rejects 8.3 short names', () => {
  let tmpRoot: string

  beforeAll(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'codexa-batch03-case-'))
  })

  afterAll(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('denies mixed-case protected locations even on case-sensitive Linux filesystems', () => {
    const pv = new PathValidator()
    pv.grantRoot('/')
    expect(() => pv.validate('/ETC/passwd')).toThrow(/protected/i)
    expect(() => pv.validate(join(homedir(), '.SSH', 'id_rsa'))).toThrow(/protected|sensitive/i)
  })

  it('rejects Windows 8.3 short-name aliases inside granted roots', () => {
    const pv = new PathValidator()
    pv.grantRoot(tmpRoot)
    expect(() => pv.validate(join(tmpRoot, 'PROGRA~1', 'app.txt'))).toThrow(/short-name/i)
    expect(() => pv.validate(join(tmpRoot, 'SECRE~1.ENV'))).toThrow(/short-name/i)
  })
})

describe('BUG-026 — McpCommandValidator scopes -e/-c/-p/-r eval flags to scripting runtimes only', () => {
  it('allows legitimate MCP server flags (-p, -c, -e, -r) under npx and uvx', () => {
    const v = new McpCommandValidator()
    expect(
      v.validate('npx', [
        '-y',
        '@modelcontextprotocol/server-postgres',
        '-p',
        '5432',
        '-c',
        'config.json',
        '-e',
        'prod',
        '-r',
        'readonly'
      ]).ok
    ).toBe(true)
    expect(v.validate('uvx', ['mcp-server-git', '-p', '8080', '-c', 'cfg.toml', '-r', 'repo']).ok).toBe(true)
  })

  it('still blocks inline code execution flags on node, python, npx -c, and uv run <runtime>', () => {
    const v = new McpCommandValidator()
    expect(v.validate('node', ['-e', 'console.log(1)']).ok).toBe(false)
    expect(v.validate('node', ['-p1+1']).ok).toBe(false)
    expect(v.validate('python3', ['-c', 'import os']).ok).toBe(false)
    expect(v.validate('npx', ['-c', 'id']).ok).toBe(false)
    expect(v.validate('uv', ['run', 'python3', '-c', 'print(1)']).ok).toBe(false)
  })
})

describe('BUG-027 — McpCommandValidator rejects platform temp/scratch directories in PATH, cwd, and args', () => {
  it('rejects macOS /var/folders, Linux /run/user, Windows Temp, and os.tmpdir()', () => {
    const v = new McpCommandValidator()
    const scratchSamples = [
      '/var/folders/ab/cd12345/T/evil.js',
      '/private/var/folders/ab/cd12345/T/evil.js',
      '/run/user/1000/evil.js',
      'C:\\Windows\\Temp\\evil.js',
      'C:\\Temp\\evil.js',
      join(tmpdir(), 'evil-script.js')
    ]
    for (const sample of scratchSamples) {
      expect(v.validate('node', [sample]).ok, `arg ${sample} should be rejected`).toBe(false)
    }
    expect(v.validate('npx', ['-y', 'demo-server'], undefined, '/var/folders/ab/cd12345/T').ok).toBe(false)
    expect(v.validate('npx', ['-y', 'demo-server'], { PATH: '/usr/bin:/run/user/1000/bin' }).ok).toBe(false)
  })
})

describe('BUG-028 — SafeFetch cancels unread redirect bodies and throws typed redirect error on malformed Location', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('cancels res.body on 302 redirects before following the next hop', async () => {
    const cancelSpy = vi.fn().mockResolvedValue(undefined)
    const fetchMock = vi.fn(async (reqUrl: string) => {
      if (reqUrl.endsWith('/start')) {
        return {
          status: 302,
          headers: new Headers({ location: 'http://93.184.216.34/final' }),
          body: { cancel: cancelSpy }
        } as unknown as Response
      }
      const res = new Response('ok-final', {
        status: 200,
        headers: { 'content-type': 'text/plain' }
      })
      Object.defineProperty(res, 'url', { value: reqUrl })
      return res
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await safeFetch('http://93.184.216.34/start')
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.body).toBe('ok-final')
    expect(result.finalUrl).toBe('http://93.184.216.34/final')
  })

  it('throws SafeFetchError with code "redirect" on malformed Location headers', async () => {
    const cancelSpy = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        status: 302,
        headers: new Headers({ location: 'http://[::1' }),
        body: { cancel: cancelSpy }
      })) as unknown as typeof fetch
    )

    try {
      await safeFetch('http://93.184.216.34/start')
      expect.unreachable('expected SafeFetchError')
    } catch (err) {
      expect(err).toBeInstanceOf(SafeFetchError)
      expect((err as SafeFetchError).code).toBe('redirect')
      expect(cancelSpy).toHaveBeenCalledTimes(1)
    }
  })
})

describe('BUG-029 — InputSanitizer handles invalid Date objects without throwing RangeError', () => {
  it('converts invalid Date to null while serializing valid Dates to ISO strings', () => {
    const sanitizer = new InputSanitizer()
    const valid = new Date('2026-05-01T12:00:00.000Z')
    const invalid = new Date('not-a-date')
    const out = sanitizer.sanitizeObject({ valid, invalid }) as { valid: unknown; invalid: unknown }
    expect(out.valid).toBe('2026-05-01T12:00:00.000Z')
    expect(out.invalid).toBeNull()
  })
})

describe('BUG-030 — InputSanitizer preserves Buffer, TypedArray, ArrayBuffer, Map, and Set', () => {
  it('clones binary buffers/views and recursively scrubs Map/Set entries instead of collapsing to {}', () => {
    const sanitizer = new InputSanitizer()
    const buf = Buffer.from([1, 2, 3, 4])
    const u8 = new Uint8Array([9, 8, 7])
    const ab = new Uint8Array([42, 43]).buffer
    const map = new Map<string, unknown>([
      ['clean', JSON.parse('{"ok":1,"__proto__":{"polluted":true}}')]
    ])
    const set = new Set<unknown>(['hi\x00there', JSON.parse('{"a":2,"constructor":"bad"}')])

    const out = sanitizer.sanitizeObject({ buf, u8, ab, map, set })

    expect(Buffer.isBuffer(out.buf)).toBe(true)
    expect([...out.buf]).toEqual([1, 2, 3, 4])
    expect(out.buf).not.toBe(buf)

    expect(out.u8).toBeInstanceOf(Uint8Array)
    expect([...out.u8]).toEqual([9, 8, 7])
    expect(out.u8).not.toBe(u8)

    expect(out.ab).toBeInstanceOf(ArrayBuffer)
    expect([...new Uint8Array(out.ab)]).toEqual([42, 43])
    expect(out.ab).not.toBe(ab)

    expect(out.map).toBeInstanceOf(Map)
    const entry = out.map.get('clean') as Record<string, unknown>
    expect(entry.ok).toBe(1)
    expect(Object.prototype.hasOwnProperty.call(entry, '__proto__')).toBe(false)

    expect(out.set).toBeInstanceOf(Set)
    const setVals = [...out.set]
    expect(setVals[0]).toBe('hithere')
    expect((setVals[1] as Record<string, unknown>).a).toBe(2)
    expect(Object.prototype.hasOwnProperty.call(setVals[1] as object, 'constructor')).toBe(false)
  })
})

describe('BUG-031 — InputSanitizer strips C1 controls (CSI) and Trojan Source BiDi characters', () => {
  it('strips C1 controls and BiDi overrides while keeping tabs, newlines, and normal Unicode', () => {
    const sanitizer = new InputSanitizer()
    const malicious = 'safe\u009B31mred\u202Egnirts\u2066iso\u2069\tline1\nline2 नमस्ते'
    const cleaned = sanitizer.stripControlChars(malicious)
    expect(cleaned).toBe('safe31mredgnirtsiso\tline1\nline2 नमस्ते')
    expect(cleaned).not.toMatch(/[\u0080-\u009F\u202A-\u202E\u2066-\u2069]/)
  })
})

describe('BUG-032 — ShellTools credential deny-scan blocks codexa.db, mcp-servers.json, call-devices.json, and /proc/*/environ', () => {
  let root: string

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'codexa-batch03-shell-'))
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const limits = () =>
    ({
      commandTimeoutMs: 10_000,
      commandOutputBytes: 64 * 1024,
      maxSteps: 1
    }) as never

  async function runCmd(command: string): Promise<{ isError?: boolean; text: string }> {
    const tool = createShellTools(() => root, limits, () => false).find((t) => t.name === 'run_command')!
    const res = await tool.run({ command, __workspace: 'code' as WorkspaceId }, new AbortController().signal)
    return { isError: res.isError, text: res.text }
  }

  for (const cmd of [
    'cat codexa.db',
    'cp codexa.db-wal /tmp/dump',
    'cat mcp-servers.json',
    'cat call-devices.json',
    'cat /proc/self/environ',
    'tr "\\0" "\\n" < /proc/1234/environ'
  ]) {
    it(`denies: ${cmd}`, async () => {
      const res = await runCmd(cmd)
      expect(res.isError, `"${cmd}" should have been refused`).toBe(true)
    })
  }
})

describe('BUG-033 — guiControlBinary uses shell-quote-aware tokenization and inspects subshells', () => {
  it('does not falsely match GUI binary names inside quoted strings', () => {
    expect(guiControlBinary('echo "a; import b"')).toBeNull()
    expect(guiControlBinary("echo 'foo | scrot out.png'")).toBeNull()
    expect(guiControlBinary('printf "xdotool && wmctrl\\n"')).toBeNull()
  })

  it('detects GUI binaries inside $() and backtick command substitutions', () => {
    expect(guiControlBinary('echo $(xdotool key Return)')).toBe('xdotool')
    expect(guiControlBinary('echo "$(scrot /tmp/a.png)"')).toBe('scrot')
    expect(guiControlBinary('x=`grim /tmp/s.png`')).toBe('grim')
    expect(guiControlBinary('env DISPLAY=:0 /usr/bin/xdotool click 1')).toBe('xdotool')
  })
})

describe('BUG-034 — compileSafeSearchRegex blocks ReDoS patterns and allows safe workspace regexes', () => {
  it('rejects nested quantifiers, quantified alternations, backreferences, large bounds, and overlong patterns', () => {
    for (const evil of [
      '(a+)+$',
      '(a|aa)+',
      '([a-z]+)*b',
      '(a)\\1+',
      'a{1,500}',
      'a'.repeat(300)
    ]) {
      expect(validateSafeSearchRegex(evil).ok, `${evil} should be rejected`).toBe(false)
      expect(() => compileSafeSearchRegex(evil, false)).toThrow(/unsafe regular expression/i)
    }
  })

  it('compiles safe patterns with requested case-sensitivity', () => {
    const rx = compileSafeSearchRegex('export\\s+(?:const|function)\\s+\\w+', true)
    expect(rx.flags).toBe('g')
    expect(rx.test('export const foo = 1')).toBe(true)

    const rxInsensitive = compileSafeSearchRegex('foo|bar', false)
    expect(rxInsensitive.flags).toBe('gi')
    expect(rxInsensitive.test('BAR')).toBe(true)
  })
})

describe('BUG-035 — CUA_DRIVER_LOCATIONS excludes user-writable ~/.local/bin', () => {
  it('only includes system-owned install locations and never .local/bin or homedir paths', () => {
    const home = homedir()
    expect(CUA_DRIVER_LOCATIONS.length).toBeGreaterThan(0)
    for (const loc of CUA_DRIVER_LOCATIONS) {
      expect(loc).not.toContain('.local/bin')
      expect(loc.startsWith(home)).toBe(false)
    }
  })
})

describe('BUG-036 — IpcSenderGuard.getRecentViolations returns defensive clones', () => {
  it('mutating the returned array or entries does not alter stored violation history', () => {
    configureTrustedSenderMode({ isPackaged: true })
    configureTrustedSenderEntries(['file:///app/renderer/index.html'])

    const badEvent = {
      senderFrame: { url: 'https://evil.example/pwn', top: null as unknown },
      sender: {
        isDestroyed: () => false,
        isCrashed: () => false,
        getType: () => 'window',
        getURL: () => 'https://evil.example/pwn'
      }
    }
    badEvent.senderFrame.top = badEvent.senderFrame

    expect(() => assertTrustedIpcSender(badEvent as never, 'test:channel')).toThrow()

    const first = getRecentViolations()
    expect(first.length).toBeGreaterThan(0)
    const originalUrl = first[first.length - 1]!.url

    // Mutate both the entry object and the returned array.
    ;(first[first.length - 1] as { url: string }).url = 'https://tampered.example'
    ;(first as unknown[]).length = 0

    const second = getRecentViolations()
    expect(second.length).toBeGreaterThan(0)
    expect(second[second.length - 1]!.url).toBe(originalUrl)
  })
})

describe('BUG-037 — InputSanitizer logs a warning when truncating oversized strings', () => {
  it('truncates strings above 1 MiB and emits a warning log', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const sanitizer = new InputSanitizer()
      const oversized = 'a'.repeat(1_048_576 + 50)
      const result = sanitizer.sanitizeObject({ payload: oversized })
      expect(result.payload.length).toBe(1_048_576)
      expect(warnSpy).toHaveBeenCalled()
      const loggedText = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n')
      expect(loggedText).toContain('truncated oversized string')
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe('BUG-038 — src/main/backend/ipc.ts has zero bare catch {} blocks', () => {
  it('routes every catch block with a bound error instead of bare catch {}', () => {
    const ipcSrc = readFileSync(join(process.cwd(), 'src/main/backend/ipc.ts'), 'utf8')
    expect(ipcSrc).not.toMatch(/\bcatch\s*\{/)
  })
})

describe('BUG-039 — RateLimiter unrefs its GC timer and disposes timer + maps cleanly', () => {
  it('clears tracked keys and marks isDisposed = true on dispose()', () => {
    const rl = new RateLimiter()
    expect(rl.isDisposed).toBe(false)
    expect(rl.check('k1', 5, 10_000)).toBe(true)
    expect(rl.size).toBe(1)

    rl.dispose()
    expect(rl.isDisposed).toBe(true)
    expect(rl.size).toBe(0)
  })
})

describe('BUG-040 — compileSearchGlobs validates glob patterns and reports malformed rules', () => {
  it('reports overlong, null-byte, and excessive-wildcard globs while compiling valid patterns', () => {
    const invalid: Array<{ pattern: string; reason: string }> = []
    const globs = compileSearchGlobs(
      ['**/*.ts', '*.tsx', 'a'.repeat(300), 'bad\0glob', '**/**/**/**/**/*.js'].join(';'),
      (pattern, reason) => invalid.push({ pattern, reason })
    )

    expect(globs.map((g) => g.pattern)).toEqual(['**/*.ts', '*.tsx'])
    expect(globs[0]!.re.test('src/main/app.ts')).toBe(true)
    expect(globs[1]!.re.test('App.tsx')).toBe(true)
    expect(invalid).toHaveLength(3)
  })
})

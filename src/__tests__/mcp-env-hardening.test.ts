import { describe, expect, it } from 'vitest'
import { McpCommandValidator, scratchPathIn, unsafePathEntry } from '../main/security/McpCommandValidator'

/**
 * MCP CHILD-PROCESS ENVIRONMENT HARDENING
 * ───────────────────────────────────────
 * `McpCommandValidator` protects the argv surface well (allow-listed launcher
 * names, no absolute/relative command paths, no shell metacharacters, no eval or
 * debugger flags). The ENV surface had gaps that make all of that moot, because
 * several environment variables inject code or redirect resolution BEFORE the
 * child ever parses its arguments:
 *
 *   • `PATH` decides which binary the allow-listed NAME `npx` resolves to, so
 *     `PATH=/tmp/evil` turns a permitted launcher into arbitrary code with no
 *     argv check tripping. It cannot simply be denied — real configs add a
 *     version-manager or Homebrew bin dir — so each ENTRY is validated instead.
 *   • `NODE_TLS_REJECT_UNAUTHORIZED=0` silently disables certificate
 *     verification for every outbound request the server makes.
 *   • `PYTHONUSERBASE` relocates user site-packages, so an attacker-controlled
 *     `sitecustomize.py` is imported automatically at interpreter startup —
 *     PYTHONPATH by another name, and PYTHONPATH was already blocked.
 *
 * These call the real validator; a config that passes here is a config the app
 * will actually spawn.
 */

const v = new McpCommandValidator()
const ok = (env: Record<string, string>): boolean => v.validate('npx', ['pkg'], env).ok

describe('unsafePathEntry — PATH entry validation', () => {
  it('accepts ordinary absolute directories', () => {
    expect(unsafePathEntry('/usr/bin')).toBeNull()
    expect(unsafePathEntry('/usr/local/bin:/usr/bin:/bin')).toBeNull()
    // The real reason PATH cannot just be denied: version managers and Homebrew.
    expect(unsafePathEntry('/opt/homebrew/bin:/Users/me/.nvm/versions/node/v20.11.0/bin:/usr/bin')).toBeNull()
  })

  it('rejects world-writable scratch directories', () => {
    expect(unsafePathEntry('/tmp')).toBe('/tmp')
    expect(unsafePathEntry('/tmp/evil')).toBe('/tmp/evil')
    expect(unsafePathEntry('/var/tmp/x')).toBe('/var/tmp/x')
    expect(unsafePathEntry('/dev/shm')).toBe('/dev/shm')
    expect(unsafePathEntry('/private/tmp/evil')).toBe('/private/tmp/evil')
  })

  it('rejects a scratch dir hidden AFTER a legitimate one', () => {
    // Order does not matter: any entry is a candidate for name resolution.
    expect(unsafePathEntry('/usr/bin:/tmp/evil')).toBe('/tmp/evil')
  })

  it('rejects a scratch dir reached by traversal', () => {
    // `/usr/bin/../../tmp` normalizes to `/tmp`.
    expect(unsafePathEntry('/usr/bin/../../tmp')).toBe('/usr/bin/../../tmp')
  })

  it('rejects relative entries', () => {
    expect(unsafePathEntry('.')).toBe('.')
    expect(unsafePathEntry('bin')).toBe('bin')
    expect(unsafePathEntry('/usr/bin:../evil')).toBe('../evil')
  })

  it('rejects the EMPTY entry, which POSIX resolves as the current directory', () => {
    // A trailing or doubled separator is the classic way to smuggle `.` in.
    expect(unsafePathEntry('/usr/bin:')).not.toBeNull()
    expect(unsafePathEntry('/usr/bin::/bin')).not.toBeNull()
    expect(unsafePathEntry('')).not.toBeNull()
  })

  it('splits on BOTH separators so a posix entry cannot hide in a Windows value', () => {
    expect(unsafePathEntry('C:\\Windows;/tmp/evil')).toBe('/tmp/evil')
  })
})

describe('McpCommandValidator — PATH', () => {
  it('still allows a safe PATH (the documented behaviour)', () => {
    expect(ok({ PATH: '/usr/bin', TZ: 'UTC' })).toBe(true)
  })

  it('refuses a PATH that hijacks name resolution', () => {
    expect(ok({ PATH: '/tmp/evil:/usr/bin' })).toBe(false)
  })

  it('reports WHY the PATH was refused rather than a generic denial', () => {
    const res = v.validate('npx', ['pkg'], { PATH: '/tmp/evil' })
    expect(res.ok).toBe(false)
    expect(res.reason).toContain('/tmp/evil')
  })

  it('is case-insensitive about the key name', () => {
    // Windows env keys are case-insensitive; the check normalizes before testing.
    expect(ok({ Path: '/tmp/evil' })).toBe(false)
  })
})

describe('McpCommandValidator — newly blocked injection variables', () => {
  for (const key of [
    'NODE_TLS_REJECT_UNAUTHORIZED',
    'PYTHONUSERBASE',
    'PYTHONPLATLIBDIR',
    'NODE_ICU_DATA',
    'RUBYOPT',
    'RUBYLIB',
    'PERL5OPT',
    'PERL5LIB',
    'GEM_PATH',
    'GEM_HOME',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'REQUESTS_CA_BUNDLE',
    'CURL_CA_BUNDLE',
    'PATHEXT',
    'COMSPEC'
  ]) {
    it(`refuses ${key}`, () => {
      expect(ok({ [key]: '0' })).toBe(false)
    })
  }

  it('still refuses the originally covered variables', () => {
    // Regression guard: the deny-set was restructured, so re-assert the old set.
    for (const key of ['NODE_OPTIONS', 'PYTHONSTARTUP', 'PYTHONPATH', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'ELECTRON_RUN_AS_NODE']) {
      expect(ok({ [key]: 'x' })).toBe(false)
    }
  })

  it('still allows ordinary configuration variables', () => {
    // Hardening must not make legitimate MCP servers unlaunchable.
    // (HOME is intentionally excluded: overriding HOME redirects ~/.gitconfig,
    // ~/.npmrc, ~/.ssh, etc. — see BUG-015.)
    expect(ok({ TZ: 'UTC', LANG: 'en_US.UTF-8', API_BASE: 'https://api.example.com', LOG_LEVEL: 'debug' })).toBe(true)
  })
})

describe('unsafePathEntry — Windows values are not mangled', () => {
  it('accepts a normal Windows PATH', () => {
    // A naive /[;:]/ split tears `C:\Windows` into `C` + `\Windows`, so `C` looks
    // relative and EVERY Windows PATH gets refused. Drive-qualified chunks are
    // therefore not re-split on ':'.
    expect(unsafePathEntry('C:\\Windows\\System32;C:\\Program Files\\nodejs')).toBeNull()
  })

  it('accepts a mixed-case drive letter', () => {
    expect(unsafePathEntry('c:/tools/bin;D:\\bin')).toBeNull()
  })
})

describe('scratchPathIn — arguments pointing at a temp directory', () => {
  it('flags a bare scratch path', () => {
    expect(scratchPathIn('/tmp/evil.js')).toBe('/tmp/evil.js')
    expect(scratchPathIn('/var/tmp/x.js')).toBe('/var/tmp/x.js')
    expect(scratchPathIn('/dev/shm/x.js')).toBe('/dev/shm/x.js')
  })

  it('flags an attached key=value scratch path', () => {
    // How most real configs pass paths — checking only bare args would miss it.
    expect(scratchPathIn('--config=/tmp/evil.json')).toBe('/tmp/evil.json')
    // A loader hook that runs code, and one the eval-flag list does not enumerate.
    expect(scratchPathIn('--import=/tmp/x.mjs')).toBe('/tmp/x.mjs')
  })

  it('sees through traversal', () => {
    expect(scratchPathIn('/usr/lib/../../tmp/evil.js')).not.toBeNull()
  })

  it('does NOT flag a legitimate absolute server path', () => {
    // The reason absolute args cannot be blanket-denied.
    expect(scratchPathIn('/opt/my-mcp/server.js')).toBeNull()
    expect(scratchPathIn('/home/me/projects/mcp/dist/index.js')).toBeNull()
    expect(scratchPathIn('--config=/etc/my-mcp/config.json')).toBeNull()
  })

  it('does NOT flag ordinary non-path arguments', () => {
    for (const arg of ['--stdio', 'serve', '-y', '@modelcontextprotocol/server-filesystem', 'key=value', '--port=3000']) {
      expect(scratchPathIn(arg), arg).toBeNull()
    }
  })

  it('does not confuse a path that merely CONTAINS "tmp"', () => {
    // `/opt/tmpl` and `/home/tmp-user` are not the temp directory.
    expect(scratchPathIn('/opt/tmpl/server.js')).toBeNull()
    expect(scratchPathIn('/home/tmpuser/server.js')).toBeNull()
  })
})

describe('McpCommandValidator — arguments', () => {
  it('REFUSES an allow-listed launcher pointed at a script in /tmp', () => {
    // `node` is allow-listed and the path was never inspected, so this was
    // accepted: the command allow-list was bypassable one level down.
    const res = v.validate('node', ['/tmp/evil.js'])
    expect(res.ok).toBe(false)
    expect(res.reason).toContain('/tmp/evil.js')
  })

  it('REFUSES the attached-value form too', () => {
    expect(v.validate('node', ['--import=/tmp/x.mjs']).ok).toBe(false)
  })

  it('still ALLOWS a real local MCP server invocation', () => {
    // The case a blanket absolute-path deny would have broken.
    expect(v.validate('node', ['/opt/my-mcp/server.js', '--stdio']).ok).toBe(true)
    expect(v.validate('npx', ['-y', '@modelcontextprotocol/server-filesystem', '/home/me/docs']).ok).toBe(true)
  })

  it('still allows the catalog-style invocation used by this app', () => {
    // ComputerUseEngine launches `node <shim> mcp` (the shim execs cua-driver);
    // BrowserOS uses a url. Neither must regress.
    expect(v.validate('node', ['/home/user/.config/codexa/cua-driver-launch.cjs', 'mcp']).ok).toBe(true)
  })
})

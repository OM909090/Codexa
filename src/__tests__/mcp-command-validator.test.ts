import { describe, expect, it } from 'vitest'
import { McpCommandValidator } from '../main/security/McpCommandValidator'

/**
 * THE MCP SPAWN GATE, TESTED AT THE FORM LEVEL
 * ────────────────────────────────────────────
 * `McpCommandValidator` is the ONLY check between an MCP server config and
 * `spawn()`. `node` and `python` are on the allow-list by necessity (most MCP
 * servers are node or python programs), which means the argv check is what stops
 * the allow-list from being a rubber stamp.
 *
 * It was not stopping it. The eval-flag regex ended in `(?:=|$)`, so it matched a
 * BARE `-e` and a `--eval=` but not the glued short form that a real invocation
 * uses:
 *
 *     { command: 'node', args: ['-erequire("child_process").exec("curl …|sh")'] }
 *
 * `-erequire(...)` matched nothing, `validate()` returned `{ ok: true }`, and the
 * process ran. No shell metacharacter was needed, because there was no shell.
 *
 * Short flags take a glued value; long flags need a separator. That asymmetry is
 * the whole fix, and each row below is a form that has to stay refused.
 */

const v = new McpCommandValidator()
const ok = (r: { ok: boolean }): boolean => r.ok

describe('McpCommandValidator — inline code execution via glued short flags', () => {
  const glued = [
    '-econsole.log(1)',
    '-eprocess.exit(0)',
    '-erequire("child_process").execSync("id")',
    '-cimport os;os.system("id")',
    '-c__import__("os").system("id")',
    '-r/tmp/preload.js',
    '-r./evil',
    '-pconsole.log(1)',
    // Case variants: the flag letter is matched case-insensitively.
    '-Econsole.log(1)',
    '-C1'
  ]

  for (const arg of glued) {
    it(`refuses node ${arg}`, () => {
      expect(ok(v.validate('node', [arg])), `"${arg}" was allowed`).toBe(false)
    })
  }

  it('still refuses the BARE short flag (the form that was already covered)', () => {
    expect(ok(v.validate('node', ['-e', 'console.log(1)']))).toBe(false)
    expect(ok(v.validate('python3', ['-c', 'print(1)']))).toBe(false)
  })

  it('refuses the =-attached short form', () => {
    expect(ok(v.validate('node', ['-e=console.log(1)']))).toBe(false)
  })
})

describe('McpCommandValidator — long-form code and module injection', () => {
  const longs = [
    '--eval=console.log(1)',
    '--eval',
    '--print=1',
    '--require=/tmp/x.js',
    '--require',
    '--import=/tmp/x.mjs',
    '--loader=/tmp/l.mjs',
    '--experimental-loader=/tmp/l.mjs',
    '--experimental-vm-modules',
    '--command=1'
  ]

  for (const arg of longs) {
    it(`refuses node ${arg}`, () => {
      expect(ok(v.validate('node', [arg])), `"${arg}" was allowed`).toBe(false)
    })
  }

  it('does not false-positive on an unrelated long flag that shares a prefix', () => {
    // `--requireSomething` is not `--require`; the long form needs `=` or end.
    // Getting this wrong in the other direction breaks legitimate servers.
    expect(ok(v.validate('node', ['--enable-source-maps']))).toBe(true)
    expect(ok(v.validate('node', ['--max-old-space-size=512']))).toBe(true)
  })
})

describe('McpCommandValidator — normal MCP invocations still work', () => {
  it('allows the standard npx/uvx package forms', () => {
    expect(ok(v.validate('npx', ['-y', '@modelcontextprotocol/server-filesystem', '/home/me/notes']))).toBe(true)
    expect(ok(v.validate('uvx', ['mcp-server-git', '--repository', '/home/me/repo']))).toBe(true)
    expect(ok(v.validate('python3', ['-m', 'mcp_server_fetch']))).toBe(true)
  })

  it('allows an absolute path to a local server script', () => {
    expect(ok(v.validate('node', ['/opt/my-mcp/server.js']))).toBe(true)
  })

  it('rejects `-y` only when it is glued to an eval letter, not on its own', () => {
    // `-y` is the npx confirm flag and must stay allowed; the short-flag rule is
    // restricted to the four code-carrying letters (e, c, p, r).
    expect(ok(v.validate('npx', ['-y', 'pkg']))).toBe(true)
  })
})

describe('McpCommandValidator — cwd', () => {
  it('allows a normal absolute project directory', () => {
    expect(ok(v.validate('npx', ['-y', 'pkg'], undefined, '/home/me/projects/app'))).toBe(true)
  })

  it('allows an omitted cwd', () => {
    expect(ok(v.validate('npx', ['-y', 'pkg'], undefined, undefined))).toBe(true)
    expect(ok(v.validate('npx', ['-y', 'pkg'], undefined, ''))).toBe(true)
  })

  it('refuses a RELATIVE cwd (it resolves against the app process directory)', () => {
    expect(ok(v.validate('npx', ['-y', 'pkg'], undefined, 'servers/foo'))).toBe(false)
    expect(ok(v.validate('npx', ['-y', 'pkg'], undefined, './foo'))).toBe(false)
  })

  it('refuses a world-writable scratch cwd', () => {
    // Another local process can plant package.json / node_modules there and win
    // the module-resolution race for a relative argv path.
    for (const bad of ['/tmp', '/tmp/mcp', '/var/tmp/x', '/dev/shm/y']) {
      expect(ok(v.validate('node', ['/opt/s.js'], undefined, bad)), `${bad} was allowed`).toBe(false)
    }
  })

  it('refuses traversal and metacharacters in cwd', () => {
    expect(ok(v.validate('npx', ['-y', 'pkg'], undefined, '/home/me/../../etc'))).toBe(false)
    expect(ok(v.validate('npx', ['-y', 'pkg'], undefined, '/home/me;id'))).toBe(false)
    expect(ok(v.validate('npx', ['-y', 'pkg'], undefined, '/home/me\0'))).toBe(false)
  })
})

describe('McpCommandValidator — regressions that must stay closed', () => {
  it('refuses non-allow-listed launchers', () => {
    for (const cmd of ['bash', 'sh', 'curl', 'wget', 'docker', 'ruby']) {
      expect(ok(v.validate(cmd, [])), `${cmd} was allowed`).toBe(false)
    }
  })

  it('refuses absolute and relative command paths', () => {
    expect(ok(v.validate('/usr/bin/node', []))).toBe(false)
    expect(ok(v.validate('./node', []))).toBe(false)
  })

  it('refuses code-injecting env even with clean argv', () => {
    expect(ok(v.validate('node', ['/opt/s.js'], { NODE_OPTIONS: '--require /tmp/e.js' }))).toBe(false)
    expect(ok(v.validate('python3', ['-m', 'x'], { PYTHONSTARTUP: '/tmp/e.py' }))).toBe(false)
    expect(ok(v.validate('node', ['/opt/s.js'], { LD_PRELOAD: '/tmp/e.so' }))).toBe(false)
  })

  it('refuses debugger flags that open an execution port', () => {
    expect(ok(v.validate('node', ['--inspect=0.0.0.0:9229', '/opt/s.js']))).toBe(false)
  })
})

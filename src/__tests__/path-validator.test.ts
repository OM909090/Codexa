import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PathValidator } from '../main/security/PathValidator'

/**
 * PathValidator — the filesystem firewall every agent file operation passes
 * through. It had NO test coverage at all (audit §"missing test floor").
 *
 * The property these tests exist for (Wave 2.5) is FAIL-CLOSED resolution.
 * `toRealPath` used to catch EVERY realpath failure and fall through to "the leaf
 * probably doesn't exist yet", walking up to an ancestor and re-attaching the
 * unresolved tail. For ENOENT that is correct — a file about to be created. For
 * EACCES or ELOOP it meant the validator could not tell what the path pointed at
 * and approved it anyway: a symlink check that fails open, in the one module
 * whose docstring promises "symlink games can't smuggle a path inside a root that
 * actually points elsewhere".
 */

let root: string
let outside: string
let v: PathValidator

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'cdx-pv-root-'))
  outside = mkdtempSync(join(tmpdir(), 'cdx-pv-out-'))
  writeFileSync(join(outside, 'secret.txt'), 'do not read me')
  mkdirSync(join(root, 'sub'), { recursive: true })
  writeFileSync(join(root, 'sub', 'ok.txt'), 'fine')

  v = new PathValidator()
  v.grantRoot(root)
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

describe('PathValidator — fail-closed resolution (Wave 2.5)', () => {
  it('DENIES a self-referential symlink instead of resolving around it', () => {
    // realpathSync throws ELOOP here. Before the fix that landed in the same
    // catch as "file does not exist yet": the walk-up returned `<root>/loop`,
    // which passed the root check, so the caller went on to operate on a path
    // whose real target was never established.
    const loop = join(root, 'loop')
    symlinkSync(loop, loop)
    expect(() => v.validate(loop)).toThrow(/could not be resolved/)
  })

  it('DENIES a symlink cycle between two entries', () => {
    const a = join(root, 'cyc-a')
    const b = join(root, 'cyc-b')
    symlinkSync(b, a)
    symlinkSync(a, b)
    expect(() => v.validate(a)).toThrow(/could not be resolved/)
    expect(() => v.validate(b)).toThrow(/could not be resolved/)
  })

  it('DENIES a path whose unresolvable component is in the MIDDLE, not the leaf', () => {
    // The walk-up is what made this dangerous: an unresolvable middle component
    // was stepped over, and the tail was re-attached to a higher ancestor — so
    // the symlink resolution of the component that failed never happened.
    const dirLoop = join(root, 'dirloop')
    symlinkSync(dirLoop, dirLoop)
    expect(() => v.validate(join(dirLoop, 'child', 'file.txt'))).toThrow(/could not be resolved/)
  })

  it('still allows a NON-EXISTENT leaf inside a granted root (the ENOENT case must keep working)', () => {
    // The regression guard for the fix: creating a new file is the legitimate
    // reason realpath fails, and it must not have been swept up by failing closed.
    const target = join(root, 'sub', 'about-to-be-written.txt')
    expect(v.validate(target)).toBe(target)
  })

  it('still allows several levels of non-existent path inside a root', () => {
    const target = join(root, 'a', 'b', 'c', 'new.txt')
    expect(v.validate(target)).toBe(target)
  })
})

describe('PathValidator — containment', () => {
  it('resolves an existing file inside a root', () => {
    expect(v.validate(join(root, 'sub', 'ok.txt'))).toBe(join(root, 'sub', 'ok.txt'))
  })

  it('denies a path outside every granted root', () => {
    expect(() => v.validate(join(outside, 'secret.txt'))).toThrow(/outside every granted root/)
  })

  it('denies a symlink that points OUT of the root — the smuggling case', () => {
    const escape = join(root, 'escape')
    symlinkSync(outside, escape)
    // The symlink itself sits inside the root; only realpath resolution reveals
    // that its target does not.
    expect(() => v.validate(join(escape, 'secret.txt'))).toThrow(/outside every granted root/)
  })

  it('denies traversal out of the root via ..', () => {
    expect(() => v.validate(join(root, '..', '..', 'etc', 'passwd'))).toThrow()
  })
})

describe('PathValidator — pre-resolution guards', () => {
  it('denies a null byte', () => {
    expect(() => v.validate(`${root}/a\0b`)).toThrow(/null byte/)
  })

  it('denies an over-long path', () => {
    expect(() => v.validate(`${root}/${'a'.repeat(5000)}`)).toThrow(/maximum length/)
  })

  it('denies percent-encoded traversal but allows a lone encoded dot', () => {
    expect(() => v.validate(join(root, 'a%2fb'))).toThrow(/percent-encoded/)
    expect(() => v.validate(join(root, '%2e%2e', 'x'))).toThrow(/percent-encoded/)
    // A single %2e is harmless and must not false-flag an ordinary filename.
    expect(() => v.validate(join(root, 'file%2ename.txt'))).not.toThrow()
  })
})

describe('PathValidator — protected locations and sensitive names', () => {
  it('denies protected system locations', () => {
    for (const p of ['/etc/passwd', '/proc/self/environ', '/sys/kernel']) {
      expect(() => v.validate(p)).toThrow()
    }
  })

  it('denies credential filename patterns inside a granted root', () => {
    for (const name of ['.env', '.env.production', 'id_rsa', 'server.pem', 'app.key', 'credentials.json']) {
      expect(() => v.validate(join(root, name))).toThrow(/sensitive credential pattern/)
    }
  })

  it('validateForListing sees the NAME but validate still refuses the content', () => {
    const envFile = join(root, '.env')
    expect(v.validateForListing(envFile)).toBe(envFile)
    expect(() => v.validate(envFile)).toThrow(/sensitive credential pattern/)
  })

  it('restores the sensitivity flag even when listing throws', () => {
    expect(() => v.validateForListing(join(outside, 'secret.txt'))).toThrow()
    // If the flag had leaked, this would now pass.
    expect(() => v.validate(join(root, '.env'))).toThrow(/sensitive credential pattern/)
  })
})

describe('PathValidator — grantRoot', () => {
  it('rejects a relative root, a null byte, and an over-long root', () => {
    const p = new PathValidator()
    expect(() => p.grantRoot('relative/path')).toThrow(/must be absolute/)
    expect(() => p.grantRoot('/tmp/a\0b')).toThrow(/null byte/)
    expect(() => p.grantRoot(`/tmp/${'a'.repeat(5000)}`)).toThrow(/maximum length/)
  })

  it('refuses a root it cannot resolve, rather than storing it unresolved', () => {
    // Storing an unresolved root is the same fail-open in reverse: every later
    // containment check would compare against a path whose real target is unknown.
    const p = new PathValidator()
    const loopRoot = join(root, 'root-loop')
    symlinkSync(loopRoot, loopRoot)
    expect(() => p.grantRoot(loopRoot)).toThrow(/could not be resolved/)
  })
})

import { describe, it, expect } from 'vitest'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync, existsSync, statSync, mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import {
  PROTECTED_PATHS,
  isUnderProtectedPath,
  tokenizeSafeCommand
} from '../shared/path-utils'
import {
  resolveAbs,
  safeCwd,
  safePath,
  safeReal,
  safeWriteFileSync,
  isInside
} from '../shared/path-secure'

describe('path-utils', () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'codexa-test-'))

  afterAll(() => {
    try { rmSync(projectRoot, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  it('PROTECTED_PATHS covers the system roots', () => {
    expect(PROTECTED_PATHS.has('/etc')).toBe(true)
    expect(PROTECTED_PATHS.has('/root')).toBe(true)
    expect(PROTECTED_PATHS.has('/home')).toBe(true)
    expect(PROTECTED_PATHS.has('/')).toBe(true)
  })

  it('resolveAbs handles relative + absolute paths', () => {
    expect(resolveAbs('/home/u', 'foo/bar')).toBe('/home/u/foo/bar')
    expect(resolveAbs('/home/u', '/etc/passwd')).toBe('/etc/passwd')
  })

  it('isUnderProtectedPath detects root + descendants', () => {
    expect(isUnderProtectedPath('/etc')).toBe(true)
    expect(isUnderProtectedPath('/etc/sshd_config')).toBe(true)
    expect(isUnderProtectedPath('/home/u/file')).toBe(true)
    expect(isUnderProtectedPath('/tmp/x')).toBe(true)
  })

  it('safeCwd allows project root + descendants, rejects /etc and sensitive dirs', () => {
    mkdirSync(join(projectRoot, '.ssh'), { recursive: true })
    expect(safeCwd(projectRoot)).toBe(projectRoot)
    expect(safeCwd(projectRoot, '.')).toBe(projectRoot)
    expect(safeCwd(projectRoot, projectRoot)).toBe(projectRoot)
    expect(safeCwd(projectRoot, '/etc/passwd')).toBeNull()
    expect(safeCwd(projectRoot, '.ssh')).toBeNull()
  })

  it('safePath allows project + grants, rejects otherwise', () => {
    const grantedRoot = mkdtempSync(join(tmpdir(), 'codexa-grant-'))
    const siblingRoot = mkdtempSync(join(tmpdir(), 'codexa-sibling-'))
    expect(safePath(projectRoot, 'src/index.ts')).toBe(`${projectRoot}/src/index.ts`)
    expect(safePath(projectRoot, join(grantedRoot, 'file.txt'), [grantedRoot])).toBe(join(grantedRoot, 'file.txt'))
    expect(safePath(projectRoot, join(siblingRoot, 'file.txt'), [grantedRoot])).toBeNull()
    expect(safePath(projectRoot, '/etc/passwd')).toBeNull()
    expect(safePath(projectRoot, '')).toBeNull()
    rmSync(grantedRoot, { recursive: true, force: true })
    rmSync(siblingRoot, { recursive: true, force: true })
  })

  it('safePath rejects sensitive dirs and symlink escapes under the project', () => {
    const outsideRoot = mkdtempSync(join(tmpdir(), 'codexa-outside-'))
    const linkPath = join(projectRoot, 'outside-link')
    mkdirSync(join(projectRoot, '.aws'), { recursive: true })
    try { symlinkSync(outsideRoot, linkPath) } catch { /* symlinks may be unavailable */ }

    expect(safePath(projectRoot, '.aws/credentials')).toBeNull()
    if (existsSync(linkPath)) {
      expect(safePath(projectRoot, 'outside-link/new-file.txt')).toBeNull()
    }
    rmSync(outsideRoot, { recursive: true, force: true })
  })

  it('safeReal returns the realpath or null', () => {
    expect(safeReal('/nonexistent-path-xyz')).toBeNull()
    expect(safeReal(projectRoot)).toBe(projectRoot)
  })

  it('isInside is correct for parent/child + same path', () => {
    expect(isInside('/a/b', '/a/b/c')).toBe(true)
    expect(isInside('/a/b', '/a/bc')).toBe(false)
    expect(isInside('/a/b', '/a/b')).toBe(true)
  })

  it('safeWriteFileSync writes + chmod 0600', () => {
    const target = join(projectRoot, 'config.json')
    safeWriteFileSync(target, '{"x":1}')
    const st = statSync(target)
    expect(st.isFile()).toBe(true)
    // chmod 0600 means owner read/write only; on POSIX, mask out group/other.
    // We just check it's not world-readable (0o077 bits are clear).
    expect(st.mode & 0o077).toBe(0)
  })

  it('safeWriteFileSync is atomic (no leftover .tmp)', () => {
    const target = join(projectRoot, 'atomic.json')
    safeWriteFileSync(target, 'ok')
    const tmps = require('node:fs').readdirSync(projectRoot).filter((f: string) => f.includes('.tmp.'))
    expect(tmps).toEqual([])
  })

  describe('tokenizeSafeCommand', () => {
    it('accepts a simple command + flags', () => {
      expect(tokenizeSafeCommand('ls -la /tmp')).toEqual(['ls', '-la', '/tmp'])
    })
    it('preserves quoted args', () => {
      expect(tokenizeSafeCommand('grep "a b" file')).toEqual(['grep', 'a b', 'file'])
    })
    it('rejects shell metacharacters', () => {
      expect(tokenizeSafeCommand('ls; rm -rf /')).toBeNull()
      expect(tokenizeSafeCommand('ls && rm -rf /')).toBeNull()
      expect(tokenizeSafeCommand('ls | grep x')).toBeNull()
      expect(tokenizeSafeCommand('echo $(rm -rf /)')).toBeNull()
      expect(tokenizeSafeCommand('echo `id`')).toBeNull()
      expect(tokenizeSafeCommand('cat > /etc/x')).toBeNull()
      expect(tokenizeSafeCommand('rm -rf $HOME')).toBeNull()
      expect(tokenizeSafeCommand('echo a\\b')).toBeNull()
    })
    it('returns null for empty / non-string', () => {
      expect(tokenizeSafeCommand('')).toBeNull()
      expect(tokenizeSafeCommand(null as unknown as string)).toBeNull()
    })
  })
})

// Used by the import-only assertion above.
import { afterAll } from 'vitest'

// Suppress unused import warning for `existsSync` which is intentionally
// imported for cross-reference in this test file.
void existsSync

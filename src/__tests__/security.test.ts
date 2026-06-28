import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { homedir } from 'node:os'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { PathValidator } from '../main/security/PathValidator'
import {
  validateMcpCommand,
  validateMcpArgs,
  isAllowedCommand,
} from '../main/security/McpCommandValidator'
import { BaseHandler } from '../main/ipc/BaseHandler'
import { z } from 'zod'
import type { WorkspaceId } from '@shared/types'

// ─── PathValidator ───────────────────────────────────────────────────────────

describe('PathValidator', () => {
  let roots: string[] = []

  // Use a path that's NOT under /tmp or another protected dir — the validator
  // refuses to operate on protected paths.
  beforeEach(() => {
    const r = mkdtempSync(join(homedir(), '.codexa-pv-'))
    roots.push(r)
  })

  afterAll(() => {
    for (const r of roots) {
      try { rmSync(r, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })

  function currentRoot(): string {
    const r = roots[roots.length - 1]
    if (!r) throw new Error('no root')
    return r
  }

  it('isGranted returns true only after grantRoot', () => {
    const v = new PathValidator()
    const root = currentRoot()
    expect(v.isGranted(root)).toBe(false)
    v.grantRoot(root)
    expect(v.isGranted(root)).toBe(true)
    expect(v.isGranted(root + '/sub/file.txt')).toBe(true)
    expect(v.isGranted(root + 'other')).toBe(false) // not a child
  })

  it('revokeRoot removes a previously granted root', () => {
    const v = new PathValidator()
    const root = currentRoot()
    v.grantRoot(root)
    expect(v.isGranted(root)).toBe(true)
    v.revokeRoot(root)
    expect(v.isGranted(root)).toBe(false)
  })

  it('multiple roots are tracked independently', () => {
    const v = new PathValidator()
    const root = currentRoot()
    const other = mkdtempSync(join(homedir(), '.codexa-pv-'))
    roots.push(other)
    try {
      v.grantRoot(root)
      v.grantRoot(other)
      expect(v.isGranted(root)).toBe(true)
      expect(v.isGranted(other)).toBe(true)
      v.revokeRoot(root)
      expect(v.isGranted(root)).toBe(false)
      expect(v.isGranted(other)).toBe(true)
    } finally {
      try { rmSync(other, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })

  it('verifyRealPath returns null for paths under protected directories', () => {
    // /home, /tmp, /etc, etc. are protected. The validator must refuse them
    // even when they exist, because the whole point of verifyRealPath is to
    // catch symlink-escapes into protected territory.
    const v = new PathValidator()
    expect(v.verifyRealPath('/etc/passwd')).toBeNull()
    expect(v.verifyRealPath('/tmp/anything')).toBeNull()
    expect(v.verifyRealPath('/home/.bashrc')).toBeNull()
  })

  it('verifyRealPath returns null for a missing file', () => {
    const v = new PathValidator()
    expect(v.verifyRealPath('/nonexistent/xyzzy.txt')).toBeNull()
  })

  it('resolve returns the canonical path inside a granted root', () => {
    const v = new PathValidator()
    const root = currentRoot()
    v.grantRoot(root)
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'src/a.ts'), 'export const a = 1')
    const resolved = v.resolve(root, join(root, 'src/a.ts'))
    expect(resolved).toBe(join(root, 'src/a.ts'))
  })

  it('resolve rejects paths outside the granted root', () => {
    const v = new PathValidator()
    const root = currentRoot()
    v.grantRoot(root)
    const other = mkdtempSync(join(homedir(), '.codexa-pv-other-'))
    roots.push(other)
    try {
      writeFileSync(join(other, 'secret.txt'), 'no')
      const resolved = v.resolve(root, join(other, 'secret.txt'))
      expect(resolved).toBeNull()
    } finally {
      try { rmSync(other, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })
})

// ─── McpCommandValidator ────────────────────────────────────────────────────

describe('McpCommandValidator', () => {
  it('accepts a command in allowedPrefixes (basename match)', () => {
    expect(() => validateMcpCommand('npx', ['npx'], 'MCP')).not.toThrow()
  })

  it('accepts an absolute path under an allowed absolute prefix', () => {
    expect(() =>
      validateMcpCommand('/usr/bin/git', ['/usr/bin'], 'MCP')
    ).not.toThrow()
  })

  it('rejects a command not in allowedPrefixes', () => {
    expect(() => validateMcpCommand('curl', ['npx', 'git'], 'MCP')).toThrow(
      /not in allowedCommandPrefixes/
    )
  })

  it('rejects an empty command', () => {
    expect(() => validateMcpCommand('', ['npx'], 'MCP')).toThrow(/required/)
  })

  it('rejects a command containing shell metacharacters', () => {
    expect(() => validateMcpCommand('npx; rm -rf /', ['npx'], 'MCP')).toThrow(
      /shell metacharacter|allowedCommandPrefixes/
    )
  })

  it('rejects args containing shell metacharacters', () => {
    expect(() => validateMcpArgs(['--flag', 'value; rm -rf /'], 'MCP')).toThrow(
      /shell metacharacter/
    )
  })

  it('accepts args without shell metacharacters', () => {
    expect(() => validateMcpArgs(['--port', '3000', '-y'], 'MCP')).not.toThrow()
  })

  it('treats undefined args as valid (no-op)', () => {
    expect(() => validateMcpArgs(undefined, 'MCP')).not.toThrow()
  })

  it('isAllowedCommand mirrors validateMcpCommand for the allow check', () => {
    expect(isAllowedCommand('npx', ['npx'])).toBe(true)
    expect(isAllowedCommand('wget', ['npx'])).toBe(false)
  })
})

// ─── BaseHandler zod validation ──────────────────────────────────────────────

// Test subclass that re-exposes protected helpers so we can unit-test them
// without running through ipcMain.handle.
class TestHandler extends BaseHandler {
  public testAssertType(value: unknown, type: string, name: string): void {
    this.assertType(value, type, name)
  }
  public testAssertZod(value: unknown, schema: Parameters<BaseHandler['assertZod']>[1], name: string): void {
    this.assertZod(value, schema, name)
  }
  public testAssertDefined<T>(value: T | null | undefined, name: string): T {
    return this.assertDefined(value, name)
  }
  public testAssertOwnership(
    map: Map<number, WorkspaceId>,
    senderId: number,
    required?: WorkspaceId
  ): void {
    this.assertWorkspaceOwnership(map, senderId, required)
  }
  public testValidate<T>(schema: { safeParse: (v: unknown) => { success: boolean; data?: T; error?: { message: string } } }, value: unknown, name: string): T {
    return this.validate(schema, value, name)
  }
}

describe('BaseHandler zod validation', () => {
  it('validate returns the parsed payload on success', () => {
    const h = new TestHandler()
    const schema = z.object({ name: z.string(), age: z.number() })
    const parsed = h.testValidate(schema, { name: 'om', age: 30 }, 'user')
    expect(parsed.name).toBe('om')
    expect(parsed.age).toBe(30)
  })

  it('validate throws TypeError with the field name on failure', () => {
    const h = new TestHandler()
    const schema = z.object({ name: z.string() })
    expect(() => h.testValidate(schema, { name: 123 }, 'user')).toThrow(
      /Invalid user/
    )
  })

  it('assertZod throws on parse failure but is silent on success', () => {
    const h = new TestHandler()
    const schema = z.object({ ok: z.boolean() })
    expect(() => h.testAssertZod({ ok: true }, schema, 'flag')).not.toThrow()
    expect(() => h.testAssertZod({ ok: 'yes' }, schema, 'flag')).toThrow(/Invalid flag/)
  })

  it('assertDefined throws on null/undefined and returns the value otherwise', () => {
    const h = new TestHandler()
    expect(() => h.testAssertDefined(null, 'thing')).toThrow(/not available/)
    expect(() => h.testAssertDefined(undefined, 'thing')).toThrow(/not available/)
    expect(h.testAssertDefined(42, 'thing')).toBe(42)
  })

  it('assertType throws when types do not match', () => {
    const h = new TestHandler()
    expect(() => h.testAssertType('hi', 'string', 'greeting')).not.toThrow()
    expect(() => h.testAssertType(123, 'string', 'greeting')).toThrow(/must be string/)
  })
})

// ─── SecurityGateway.isSafeProviderUrl ───────────────────────────────────────

import { SecurityGateway } from '../main/security/SecurityGateway'

describe('SecurityGateway.isSafeProviderUrl', () => {
  const gw = new SecurityGateway()

  it('accepts https URLs', () => {
    expect(gw.isSafeProviderUrl('https://api.openrouter.ai/v1')).toBe(true)
  })

  it('accepts localhost on http', () => {
    expect(gw.isSafeProviderUrl('http://localhost:11434/v1')).toBe(true)
    expect(gw.isSafeProviderUrl('http://127.0.0.1:11434/v1')).toBe(true)
  })

  it('rejects private IP ranges', () => {
    // Even over HTTPS, private IPs are rejected outright.
    expect(gw.isSafeProviderUrl('https://10.0.0.5/v1')).toBe(false)
    expect(gw.isSafeProviderUrl('https://192.168.1.1/v1')).toBe(false)
    expect(gw.isSafeProviderUrl('https://169.254.169.254/')).toBe(false) // link-local / AWS metadata
    expect(gw.isSafeProviderUrl('https://172.16.0.1/v1')).toBe(false)
    expect(gw.isSafeProviderUrl('https://172.31.255.255/v1')).toBe(false)
    expect(gw.isSafeProviderUrl('https://172.32.0.1/v1')).toBe(true) // outside 172.16-31
  })

  it('rejects unsafe schemes', () => {
    expect(gw.isSafeProviderUrl('file:///etc/passwd')).toBe(false)
    expect(gw.isSafeProviderUrl('data:text/plain,foo')).toBe(false)
    expect(gw.isSafeProviderUrl('javascript:alert(1)')).toBe(false)
  })

  it('rejects invalid URLs', () => {
    expect(gw.isSafeProviderUrl('not a url')).toBe(false)
    expect(gw.isSafeProviderUrl('')).toBe(false)
  })
})

// ─── Workspace ownership (BaseHandler) ───────────────────────────────────────

describe('BaseHandler assertWorkspaceOwnership', () => {
  function makeHandler(): TestHandler {
    return new TestHandler()
  }

  it('passes when no requiredWorkspace is given', () => {
    const h = makeHandler()
    const map = new Map<number, WorkspaceId>()
    map.set(1, 'code')
    expect(() => h.testAssertOwnership(map, 1, undefined)).not.toThrow()
  })

  it('passes when the window workspace matches the required workspace', () => {
    const h = makeHandler()
    const map = new Map<number, WorkspaceId>()
    map.set(1, 'code')
    expect(() => h.testAssertOwnership(map, 1, 'code')).not.toThrow()
  })

  it('throws when the window workspace differs from the required workspace', () => {
    const h = makeHandler()
    const map = new Map<number, WorkspaceId>()
    map.set(1, 'assistant')
    expect(() => h.testAssertOwnership(map, 1, 'code')).toThrow(
      /workspace ownership mismatch/
    )
  })

  it('throws when the window is not tracked', () => {
    const h = makeHandler()
    const map = new Map<number, WorkspaceId>()
    expect(() => h.testAssertOwnership(map, 99, 'code')).toThrow(
      /workspace ownership mismatch/
    )
  })
})
// ─── IPC rate limiting (BaseHandler) ───────────────────────────────────────

describe('BaseHandler rate limiting', () => {
  // We can't easily exercise the ipcMain.handle path without electron, so we
  // verify the underlying counting/reset logic via a thin test subclass.
  class RateLimitTester extends BaseHandler {
    public testRateLimit(channel: string, config: { windowMs: number; maxCalls: number }, times: number): void {
      for (let i = 0; i < times; i++) {
        // @ts-expect-error: invoking the private method for testing
        this.checkRateLimit(channel, config)
      }
    }
  }

  it('allows calls up to the limit, then throws on the (limit+1)th', () => {
    const h = new RateLimitTester()
    expect(() => h.testRateLimit('test', { windowMs: 1000, maxCalls: 3 }, 3)).not.toThrow()
    expect(() => h.testRateLimit('test', { windowMs: 1000, maxCalls: 3 }, 4)).toThrow(/rate limit/i)
  })

  it('different channels have independent counters', () => {
    const h = new RateLimitTester()
    expect(() => h.testRateLimit('a', { windowMs: 1000, maxCalls: 2 }, 2)).not.toThrow()
    expect(() => h.testRateLimit('b', { windowMs: 1000, maxCalls: 2 }, 2)).not.toThrow()
    // channel 'a' is at limit, 'b' is at limit
    expect(() => h.testRateLimit('a', { windowMs: 1000, maxCalls: 2 }, 1)).toThrow(/rate limit/i)
    expect(() => h.testRateLimit('b', { windowMs: 1000, maxCalls: 2 }, 1)).toThrow(/rate limit/i)
  })
})
